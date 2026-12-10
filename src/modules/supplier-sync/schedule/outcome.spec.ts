import { classifyError, decideOutcome, errorCodeOf, mergeState, type OutcomeRow } from './outcome';
import {
  LOGIN_ERROR_CODES,
  NOT_OURS_ERROR_CODES,
  OUTCOME_CLASSES,
  STOP_ERROR_CODES,
  TRANSIENT_ERROR_CODES,
} from './schedule.types';

// T-U5 (PHASE4-DESIGN 17): outcome classes and the tries of a slot.

const TZ = 'Europe/Stockholm';
const MIN = 60_000;

const row = (over: Partial<OutcomeRow> = {}): OutcomeRow => ({
  kind: 'STOCK',
  slot_tries: 1,
  fail_streak: 0,
  down_since: null,
  mail_count: 0,
  throttle_level: 0,
  due_at: new Date('2026-12-12T03:30:00Z'),
  state: {},
  ...over,
});

const fail = (
  r: OutcomeRow,
  code: string,
  now = new Date('2026-12-10T03:40:00Z'),
  extra: { rate_limited?: boolean; scheduled?: boolean } = {},
) =>
  decideOutcome({
    row: r,
    status: 'FAILED',
    error_code: code,
    scheduled: extra.scheduled ?? true,
    rate_limited: extra.rate_limited ?? false,
    timezone: TZ,
    now,
  });

describe('errorCodeOf / classifyError', () => {
  it('reads the code of `CODE: text` only', () => {
    expect(errorCodeOf('SUPPLIER_TIMEOUT: login: timed out')).toBe('SUPPLIER_TIMEOUT');
    expect(errorCodeOf('GUARD_SHORT_LIST')).toBe('GUARD_SHORT_LIST');
    expect(errorCodeOf('not a code: x')).toBeNull();
    expect(errorCodeOf(null)).toBeNull();
  });

  it('puts every listed code in exactly one class', () => {
    const lists: Array<[string, readonly string[]]> = [
      ['transient', TRANSIENT_ERROR_CODES],
      ['login', LOGIN_ERROR_CODES],
      ['stop', STOP_ERROR_CODES],
      ['not_ours', NOT_OURS_ERROR_CODES],
    ];
    const seen = new Map<string, string>();
    for (const [cls, codes] of lists) {
      for (const code of codes) {
        expect(seen.has(code)).toBe(false);
        seen.set(code, cls);
        expect(classifyError(code)).toBe(cls);
      }
    }
    expect(classifyError('GUARD_PRICE_JUMP')).toBe('stop');
    expect(classifyError('SOMETHING_NEW')).toBe('stop');
    expect(classifyError('SUPPLIER_RUN_ACTIVE')).toBe('not_ours');
    for (const c of ['X', 'GUARD_A', 'SUPPLIER_TIMEOUT', null]) {
      expect(OUTCOME_CLASSES).toContain(classifyError(c));
    }
  });
});

describe('decideOutcome', () => {
  it('a transient failure is tried again after 30 min, then after 2 h, then lost', () => {
    const now = new Date('2026-12-10T03:40:00Z');
    const first = fail(row({ slot_tries: 1 }), 'SUPPLIER_TIMEOUT', now);
    expect(first.result).toBe('retry');
    expect(first.patch.due_at!.getTime() - now.getTime()).toBe(30 * MIN);
    expect(first.patch.state?.next_regular_at).toBe('2026-12-12T03:30:00.000Z');
    expect(first.patch.fail_streak).toBeUndefined();

    const second = fail(row({ slot_tries: 2 }), 'SUPPLIER_UNAVAILABLE', now);
    expect(second.result).toBe('retry');
    expect(second.patch.due_at!.getTime() - now.getTime()).toBe(120 * MIN);

    const third = fail(row({ slot_tries: 3 }), 'SUPPLIER_UNAVAILABLE', now);
    expect(third.result).toBe('lost');
    expect(third.patch.fail_streak).toBe(1);
    expect(third.patch.down_since).toEqual(now);
    expect(third.patch.slot_tries).toBe(0);
    expect(third.tries).toBe(3);
  });

  it('no catalogue try is planned at or after 06:00 local', () => {
    // 04:00 local + 2 h = 06:00 -> lost instead of a third try.
    const now = new Date('2026-12-10T03:00:00Z');
    const d = fail(
      row({ kind: 'CATALOG', slot_tries: 2, due_at: new Date('2026-12-11T01:40:00Z') }),
      'SUPPLIER_TIMEOUT',
      now,
    );
    expect(d.result).toBe('lost');
    const early = fail(
      row({ kind: 'CATALOG', slot_tries: 1, due_at: new Date('2026-12-11T01:40:00Z') }),
      'SUPPLIER_TIMEOUT',
      new Date('2026-12-10T01:40:00Z'),
    );
    expect(early.result).toBe('retry');
  });

  it('a login refusal never produces a try', () => {
    for (const code of LOGIN_ERROR_CODES) {
      const d = fail(row({ slot_tries: 1 }), code);
      expect(d.result).toBe('lost');
      expect(d.outcome_class).toBe('login');
    }
  });

  it('a stop loses the slot at once', () => {
    const d = fail(row(), 'SUPPLIER_LIST_SHORT');
    expect(d.result).toBe('lost');
    expect(fail(row(), 'GUARD_SHORT_LIST').result).toBe('lost');
  });

  it('one try per slot from the second lost slot in a row', () => {
    const d = fail(row({ slot_tries: 1, fail_streak: 2 }), 'SUPPLIER_TIMEOUT');
    expect(d.result).toBe('lost');
    expect(d.patch.fail_streak).toBe(3);
    const one = fail(row({ slot_tries: 1, fail_streak: 1 }), 'SUPPLIER_TIMEOUT');
    expect(one.result).toBe('retry');
  });

  it('a throttled connection is not retried inside the slot', () => {
    const d = fail(row({ slot_tries: 1, throttle_level: 1 }), 'SUPPLIER_TIMEOUT');
    expect(d.result).toBe('lost');
  });

  it('a retry that would come after the next regular slot is no retry', () => {
    const now = new Date('2026-12-10T03:40:00Z');
    const d = fail(
      row({ slot_tries: 1, due_at: new Date(now.getTime() + 10 * MIN) }),
      'SUPPLIER_TIMEOUT',
      now,
    );
    expect(d.result).toBe('lost');
  });

  it('a not-ours code closes the slot without touching the streak', () => {
    const d = decideOutcome({
      row: row({ fail_streak: 2 }),
      status: 'CANCELLED',
      error_code: null,
      scheduled: true,
      rate_limited: false,
      timezone: TZ,
      now: new Date(),
    });
    expect(d.result).toBe('closed');
    expect(d.patch.fail_streak).toBeUndefined();
    expect(fail(row(), 'SUPPLIER_APP_OFF').result).toBe('closed');
    expect(fail(row(), 'SUPPLIER_ON_HOLD').result).toBe('closed');
  });

  it('a success clears the streak and says whether it was mailed', () => {
    const since = new Date('2026-12-01T00:00:00Z');
    const ok = decideOutcome({
      row: row({ fail_streak: 3, down_since: since, mail_count: 2 }),
      status: 'SUCCEEDED',
      error_code: null,
      scheduled: true,
      rate_limited: false,
      timezone: TZ,
      now: new Date(),
    });
    expect(ok.result).toBe('ok');
    expect(ok.patch).toMatchObject({
      last_ok: true,
      fail_streak: 0,
      down_since: null,
      mail_count: 0,
      slot_tries: 0,
    });
    expect(ok.recovered_after_mail).toBe(true);
    const quiet = decideOutcome({
      row: row({ fail_streak: 1, down_since: since, mail_count: 0 }),
      status: 'SUCCEEDED',
      error_code: null,
      scheduled: true,
      rate_limited: false,
      timezone: TZ,
      now: new Date(),
    });
    expect(quiet.recovered_after_mail).toBe(false);
  });

  it('a manual run only moves the stamp on success', () => {
    const ok = decideOutcome({
      row: row({ fail_streak: 2 }),
      status: 'SUCCEEDED',
      error_code: null,
      scheduled: false,
      rate_limited: true,
      timezone: TZ,
      now: new Date(),
    });
    expect(ok.patch).toEqual({ last_ok: true });
    expect(fail(row(), 'SUPPLIER_TIMEOUT', new Date(), { scheduled: false }).patch).toEqual({});
  });

  it('the throttle level rises with a rate-limit signal and falls after 7 clean runs', () => {
    const rose = fail(row({ throttle_level: 0 }), 'SUPPLIER_RATE_LIMITED', new Date(), {
      rate_limited: true,
    });
    expect(rose.throttle_rose).toBe(true);
    expect(rose.patch.throttle_level).toBe(1);
    const capped = fail(row({ throttle_level: 3 }), 'SUPPLIER_RATE_LIMITED', new Date(), {
      rate_limited: true,
    });
    expect(capped.patch.throttle_level).toBe(3);
    expect(capped.throttle_rose).toBe(false);
    const ok = (clean: number) =>
      decideOutcome({
        row: row({ throttle_level: 2, state: { clean_runs: clean } }),
        status: 'SUCCEEDED',
        error_code: null,
        scheduled: true,
        rate_limited: false,
        timezone: TZ,
        now: new Date(),
      });
    expect(ok(5).patch.throttle_level).toBe(2);
    expect(ok(5).patch.state?.clean_runs).toBe(6);
    expect(ok(6).patch.throttle_level).toBe(1);
    expect(ok(6).patch.state?.clean_runs).toBe(0);
  });
});

describe('mergeState', () => {
  it('merges keys and removes the ones set to undefined', () => {
    expect(mergeState({ a: 1, b: 2 }, { b: undefined, c: 3 })).toEqual({ a: 1, c: 3 });
    expect(mergeState(null, { a: 1 })).toEqual({ a: 1 });
  });
});
