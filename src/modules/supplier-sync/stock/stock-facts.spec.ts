import { buildFactsStockBlock, type FactsStockLedgerRow } from './stock-facts';

/*
 * T-U15, pure part (PHASE4-DESIGN 3.7, 3.8): the `stock` block of the facts
 * answer. Known / unknown, incoming, stale at read time; absent when
 * `publish` is off, when no run succeeded, or without synced variants; never
 * a quantity on hand.
 */

const NOW = new Date('2026-12-10T12:00:00Z');
const H = 3_600_000;
const V1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const V2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const V3 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const row = (over: Partial<FactsStockLedgerRow>): FactsStockLedgerRow => ({
  variant_id: V1,
  stock_qty: 4321,
  stock_absent_since: null,
  stock_incoming_on: null,
  stock_incoming_qty: null,
  ...over,
});

const schedule = (over: { last_ok_at?: Date | null; settings?: unknown } = {}) => ({
  last_ok_at: new Date(NOW.getTime() - 10 * H),
  settings: {},
  ...over,
});

describe('buildFactsStockBlock', () => {
  it('known, unknown, incoming and the stamp', () => {
    const block = buildFactsStockBlock({
      schedule: schedule(),
      variantIds: [V1, V2, V3],
      ledger: [
        row({ variant_id: V1 }),
        row({
          variant_id: V2,
          stock_qty: 0,
          stock_incoming_on: '2026-12-20',
          stock_incoming_qty: 1200,
        }),
        row({ variant_id: V3, stock_qty: null }),
      ],
      now: NOW,
    });
    expect(block).toEqual({
      checked_at: '2026-12-10T02:00:00.000Z',
      stale: false,
      variants: {
        [V1]: { known: true },
        [V2]: { known: true, incoming: { date: '2026-12-20', qty: 1200 } },
        [V3]: { known: false },
      },
    });
    // No quantity on hand, no warehouse, no state.
    const text = JSON.stringify(block);
    expect(text).not.toContain('4321');
    expect(text).not.toMatch(/onhand|stock_qty|detail|state|warehouse/);
  });

  it('a variant without a ledger row is unknown', () => {
    const block = buildFactsStockBlock({
      schedule: schedule(),
      variantIds: [V1, V2],
      ledger: [row({ variant_id: V1 })],
      now: NOW,
    });
    expect(block?.variants[V2]).toEqual({ known: false });
  });

  it('stale after stale_after_h, computed at read time', () => {
    const at = (h: number) =>
      buildFactsStockBlock({
        schedule: schedule({
          last_ok_at: new Date(NOW.getTime() - h * H),
          settings: { stale_after_h: 48 },
        }),
        variantIds: [V1],
        ledger: [row({})],
        now: NOW,
      });
    expect(at(48)?.stale).toBe(false);
    expect(at(49)?.stale).toBe(true);
    // Default 120 h.
    const def = buildFactsStockBlock({
      schedule: schedule({ last_ok_at: new Date(NOW.getTime() - 121 * H) }),
      variantIds: [V1],
      ledger: [row({})],
      now: NOW,
    });
    expect(def?.stale).toBe(true);
  });

  it('an absent mark older than the limit makes the variant unknown', () => {
    const block = buildFactsStockBlock({
      schedule: schedule(),
      variantIds: [V1, V2],
      ledger: [
        row({
          variant_id: V1,
          stock_absent_since: new Date(NOW.getTime() - 121 * H),
        }),
        row({
          variant_id: V2,
          stock_absent_since: new Date(NOW.getTime() - 20 * H),
        }),
      ],
      now: NOW,
    });
    expect(block?.variants[V1]).toEqual({ known: false });
    expect(block?.variants[V2]).toEqual({ known: true });
  });

  it('incoming is left out when switched off, passed, or not above zero', () => {
    const build = (r: Partial<FactsStockLedgerRow>, settings: unknown = {}) =>
      buildFactsStockBlock({
        schedule: schedule({ settings }),
        variantIds: [V1],
        ledger: [row({ stock_qty: 0, ...r })],
        now: NOW,
      })?.variants[V1];
    const incoming = { stock_incoming_on: '2026-12-20', stock_incoming_qty: 5 };
    expect(build(incoming)).toHaveProperty('incoming');
    expect(build(incoming, { show_incoming: false })).toEqual({ known: true });
    expect(
      build({ stock_incoming_on: '2026-12-09', stock_incoming_qty: 5 }),
    ).toEqual({ known: true });
    expect(
      build({ stock_incoming_on: '2026-12-20', stock_incoming_qty: 0 }),
    ).toEqual({ known: true });
    expect(
      build({ stock_incoming_on: '2026-12-20', stock_incoming_qty: null }),
    ).toEqual({ known: true });
    // Today in the store's time zone still counts.
    expect(
      build({ stock_incoming_on: '2026-12-10', stock_incoming_qty: 5 }),
    ).toHaveProperty('incoming');
  });

  it('is absent when publish is off, no run succeeded, or no synced variant', () => {
    const base = { variantIds: [V1], ledger: [row({})], now: NOW };
    expect(
      buildFactsStockBlock({
        ...base,
        schedule: schedule({ settings: { publish: false } }),
      }),
    ).toBeNull();
    expect(
      buildFactsStockBlock({ ...base, schedule: schedule({ last_ok_at: null }) }),
    ).toBeNull();
    expect(buildFactsStockBlock({ ...base, schedule: null })).toBeNull();
    expect(
      buildFactsStockBlock({ ...base, schedule: schedule(), variantIds: [] }),
    ).toBeNull();
  });
});
