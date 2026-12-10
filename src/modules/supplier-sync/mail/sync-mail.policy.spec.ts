import { decideMail, streakMailDueDays } from './sync-mail.policy';
import { mailKindStampsOf } from './sync-mail.service';
import type { MailPolicyInput, MailPolicyRow } from './sync-mail.types';

// T-U6 (PHASE4-DESIGN 17): when the failure mail goes out.

const H = 60 * 60 * 1000;
const DAY = 24 * H;
const t0 = new Date('2026-12-01T02:40:00Z');
const at = (ms: number) => new Date(t0.getTime() + ms);

const row = (over: Partial<MailPolicyRow> = {}): MailPolicyRow => ({
  kind: 'CATALOG',
  fail_streak: 1,
  down_since: t0,
  mail_count: 0,
  last_mail_at: null,
  last_mail_code: null,
  ...over,
});

const input = (over: Partial<MailPolicyInput> = {}): MailPolicyInput => ({
  row: row(),
  event: 'slot_lost',
  error_code: 'SUPPLIER_UNAVAILABLE',
  scheduled: true,
  connection_mails_24h: 0,
  owner_mail_on: true,
  now: t0,
  ...over,
});

describe('decideMail', () => {
  it('mails the first lost slot to the owner and the admin', () => {
    expect(decideMail(input())).toEqual({
      send: true,
      recipients: ['owner', 'admin'],
      reason: 'first_lost_slot',
    });
  });

  it('the owner can switch off only the store copy', () => {
    const d = decideMail(input({ owner_mail_on: false }));
    expect(d).toMatchObject({ send: true, recipients: ['admin'] });
  });

  it('a manual run never mails', () => {
    expect(decideMail(input({ scheduled: false }))).toEqual({
      send: false,
      reason: 'manual',
    });
  });

  it('nothing inside 24 h of the last mail of the kind', () => {
    const d = decideMail(
      input({
        row: row({
          mail_count: 1,
          last_mail_at: t0,
          last_mail_code: 'SUPPLIER_UNAVAILABLE',
        }),
        now: at(12 * H),
      }),
    );
    expect(d).toEqual({ send: false, reason: 'window' });
  });

  it('reminds at days 1, 3, 7, then weekly (with the slack of a jittered slot)', () => {
    expect([0, 1, 2, 3, 4, 5].map(streakMailDueDays)).toEqual([
      0, 1, 3, 7, 14, 21,
    ]);
    const mailed = (count: number, lastAt: Date) =>
      row({
        mail_count: count,
        last_mail_at: lastAt,
        last_mail_code: 'SUPPLIER_UNAVAILABLE',
      });
    // Night 1, 23 h 40 later: the day-1 reminder goes out.
    expect(
      decideMail(input({ row: mailed(1, t0), now: at(DAY - 20 * 60_000) }))
        .send,
    ).toBe(true);
    // Night 2 after the day-1 reminder: thinned until day 3.
    expect(
      decideMail(input({ row: mailed(2, at(DAY)), now: at(2 * DAY) })),
    ).toEqual({
      send: false,
      reason: 'thinned',
    });
    expect(
      decideMail(input({ row: mailed(2, at(DAY)), now: at(3 * DAY) })).send,
    ).toBe(true);
    expect(
      decideMail(input({ row: mailed(3, at(3 * DAY)), now: at(6 * DAY) })).send,
    ).toBe(false);
    expect(
      decideMail(input({ row: mailed(3, at(3 * DAY)), now: at(7 * DAY) })).send,
    ).toBe(true);
    expect(
      decideMail(input({ row: mailed(4, at(7 * DAY)), now: at(13 * DAY) }))
        .send,
    ).toBe(false);
    expect(
      decideMail(input({ row: mailed(4, at(7 * DAY)), now: at(14 * DAY) }))
        .send,
    ).toBe(true);
  });

  it('a new error code mails, but never within 6 h of the last mail', () => {
    const r = row({
      mail_count: 1,
      last_mail_at: t0,
      last_mail_code: 'SUPPLIER_UNAVAILABLE',
    });
    expect(
      decideMail(
        input({ row: r, error_code: 'SUPPLIER_AUTH_REJECTED', now: at(5 * H) }),
      ).send,
    ).toBe(false);
    expect(
      decideMail(
        input({ row: r, error_code: 'SUPPLIER_AUTH_REJECTED', now: at(6 * H) }),
      ),
    ).toMatchObject({ send: true, reason: 'code_changed' });
  });

  it('caps the mails of a connection at three in 24 h', () => {
    expect(decideMail(input({ connection_mails_24h: 3 }))).toEqual({
      send: false,
      reason: 'cap',
    });
    expect(decideMail(input({ connection_mails_24h: 2 })).send).toBe(true);
  });

  it('a recovery after a mailed streak mails once (the recorder decides "mailed")', () => {
    expect(
      decideMail(input({ event: 'recovered', error_code: null })),
    ).toMatchObject({
      send: true,
      reason: 'recovered',
    });
    expect(
      decideMail(
        input({ event: 'recovered', error_code: null, scheduled: false }),
      ).send,
    ).toBe(false);
  });

  it('a rise of the throttle level mails the admin only', () => {
    expect(decideMail(input({ event: 'rate_limited' }))).toEqual({
      send: true,
      recipients: ['admin'],
      reason: 'rate_limited',
    });
  });
  it('a rate-limit mail of the same night does not swallow the first lost-slot mail (verify MINOR 1)', () => {
    // The recorder mailed the admin about the rate limit a moment ago: the
    // take moved last_mail_at, mail_count stayed 0.
    const afterRate = row({
      last_mail_at: t0,
      last_rate_mail_at: t0,
      last_fail_mail_at: null,
    });
    expect(decideMail(input({ row: afterRate, now: at(1000) }))).toMatchObject({
      send: true,
      reason: 'first_lost_slot',
    });
    // The next rate limit still waits for its own window.
    expect(
      decideMail(
        input({ row: afterRate, event: 'rate_limited', now: at(4 * H) }),
      ),
    ).toEqual({ send: false, reason: 'window' });
    // And a failure mail does not hold back the rate-limit mail.
    const afterFail = row({
      last_mail_at: t0,
      mail_count: 1,
      last_fail_mail_at: t0,
      last_rate_mail_at: null,
    });
    expect(
      decideMail(
        input({ row: afterFail, event: 'rate_limited', now: at(1000) }),
      ),
    ).toMatchObject({ send: true, reason: 'rate_limited' });
  });

  it('rows written before the separate stamps fall back to last_mail_at', () => {
    const legacy = row({ last_mail_at: t0 });
    expect(decideMail(input({ row: legacy, now: at(1000) }))).toEqual({
      send: false,
      reason: 'window',
    });
    expect(
      decideMail(input({ row: legacy, event: 'rate_limited', now: at(1000) })),
    ).toEqual({ send: false, reason: 'window' });
  });
});

describe('mailKindStampsOf', () => {
  it('reads both stamps; none at all means a row from before the stamps', () => {
    expect(mailKindStampsOf(null)).toEqual({});
    expect(mailKindStampsOf({ mails: [] })).toEqual({});
    expect(mailKindStampsOf({ rate_mail_at: t0.toISOString() })).toEqual({
      last_fail_mail_at: null,
      last_rate_mail_at: t0,
    });
    expect(
      mailKindStampsOf({ fail_mail_at: 'x', rate_mail_at: t0.toISOString() }),
    ).toEqual({ last_fail_mail_at: null, last_rate_mail_at: t0 });
  });
});
