import {
  MAIL_CODE_GROUP,
  MAIL_REASON_GROUPS,
  escapeHtml,
  mailLocaleOf,
  reasonGroupOf,
  renderSyncMail,
} from './sync-mail.templates';
import { SYNC_MAIL_LOCALES, type SyncMailContent } from './sync-mail.types';
import { RunnerSyncMailPort, SYNC_MAIL_EVENT } from './runner-mail';

// T-U7 (PHASE4-DESIGN 17): the texts of the failure mail.

const content = (over: Partial<SyncMailContent> = {}): SyncMailContent => ({
  event: 'slot_lost',
  kind: 'CATALOG',
  locale: 'sv',
  store_name: 'Namez Business',
  slot_at: '2026-12-10T01:47:00.000Z',
  timezone: 'Europe/Stockholm',
  tries: 3,
  error_code: 'SUPPLIER_UNAVAILABLE',
  issues_by_level: { ERROR: 1, WARN: 4 },
  top_issue_codes: [{ code: 'MODEL_NOT_RETURNED', count: 4 }],
  next_slot_at: '2026-12-11T01:31:00.000Z',
  stock_last_ok_at: null,
  stock_ask_us_from: null,
  dashboard_url: 'https://dashboard.example.test/creator/supplier-sync?run=r-1',
  ...over,
});

const all = (m: { subject: string; html: string; text: string }) =>
  `${m.subject}\n${m.html}\n${m.text}`;

describe('renderSyncMail', () => {
  it('renders the six locales, with the store name in the subject', () => {
    for (const locale of SYNC_MAIL_LOCALES) {
      for (const event of ['slot_lost', 'recovered', 'rate_limited'] as const) {
        for (const kind of ['CATALOG', 'STOCK'] as const) {
          const m = renderSyncMail(content({ locale, event, kind }), 'owner');
          expect(m.subject.startsWith('[Namez Business] ')).toBe(true);
          expect(m.html).toContain(`lang="${locale}"`);
          expect(m.text.length).toBeGreaterThan(20);
        }
      }
    }
    expect(renderSyncMail(content({ locale: 'ar' }), 'owner').html).toContain('dir="rtl"');
  });

  it('the admin copy is English and names the store', () => {
    const m = renderSyncMail(content({ locale: 'sv' }), 'admin', 'store-123');
    expect(m.html).toContain('lang="en"');
    expect(m.text).toContain('Store: Namez Business (store-123)');
    expect(m.subject).toContain('nightly catalogue update did not run');
  });

  it('escapes every inserted value', () => {
    const m = renderSyncMail(
      content({ store_name: '<script>alert("x")</script> & Co', locale: 'en' }),
      'owner',
    );
    expect(m.html).not.toContain('<script>');
    expect(m.html).toContain('&lt;script&gt;');
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe(
      '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;',
    );
  });

  it('a poisoned input reaches no output', () => {
    const poison = [
      'jdoe@supplier-login.example',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl',
      'Hunter2!password',
      'api.gorfactory.es',
      '12.3456 EUR',
      'stock 9876 pcs',
      'Model CAMISETA BEAGLE',
    ];
    const c = content({
      locale: 'en',
      error_code: `SUPPLIER_UNAVAILABLE: ${poison.join(' ')}`,
      top_issue_codes: poison.map((p) => ({ code: p, count: 2 })),
      timezone: 'Europe/Stockholm',
    });
    for (const audience of ['owner', 'admin'] as const) {
      const out = all(renderSyncMail(c, audience));
      for (const p of poison) expect(out).not.toContain(p);
    }
    // A link that is not http(s) is left out.
    const js = all(renderSyncMail(content({ dashboard_url: 'javascript:alert(1)' }), 'owner'));
    expect(js).not.toContain('javascript:');
  });

  it('explains only the codes of its table; anything else as "other"', () => {
    for (const code of Object.keys(MAIL_CODE_GROUP)) {
      expect(MAIL_REASON_GROUPS).toContain(reasonGroupOf(code));
    }
    expect(reasonGroupOf('GUARD_SHORT_LIST')).toBe('guard');
    expect(reasonGroupOf('SOMETHING_ELSE')).toBe('other');
    expect(reasonGroupOf(null)).toBe('other');
  });

  it('a stock mail says from when the shop shows "ask us"', () => {
    const m = renderSyncMail(
      content({
        locale: 'en',
        kind: 'STOCK',
        stock_last_ok_at: '2026-12-08T03:41:00.000Z',
        stock_ask_us_from: '2026-12-13T03:41:00.000Z',
      }),
      'owner',
    );
    expect(m.text).toContain('Last good stock read');
    expect(m.text).toContain('ask us');
    const none = renderSyncMail(content({ locale: 'en', kind: 'STOCK' }), 'owner');
    expect(none.text).toContain('No stock read has succeeded yet.');
  });

  it('maps store locales to mail locales', () => {
    expect(mailLocaleOf('sv')).toBe('sv');
    expect(mailLocaleOf('sv-SE')).toBe('sv');
    expect(mailLocaleOf('ku')).toBe('en');
    expect(mailLocaleOf(null)).toBe('en');
  });
});

describe('RunnerSyncMailPort', () => {
  it('sends through the platform sender only, tagged with the store', async () => {
    const send = jest.fn().mockResolvedValue({ sent: true });
    const port = new RunnerSyncMailPort({ send });
    const r = await port.send({
      connection_id: 'c',
      store_id: 's-1',
      recipient: 'owner',
      to: ['a@example.test', 'b@example.test'],
      content: content(),
    });
    expect(r).toBe('sent');
    expect(send).toHaveBeenCalledTimes(2);
    for (const [opts] of send.mock.calls) {
      expect(opts).toMatchObject({
        platformSenderOnly: true,
        storeId: 's-1',
        event: SYNC_MAIL_EVENT,
      });
    }
  });

  it('answers failed when nothing went out', async () => {
    const port = new RunnerSyncMailPort({
      send: jest.fn().mockRejectedValue(new Error('smtp')),
    });
    expect(
      await port.send({
        connection_id: 'c',
        store_id: 's',
        recipient: 'admin',
        to: ['x@example.test'],
        content: content(),
      }),
    ).toBe('failed');
  });
});
