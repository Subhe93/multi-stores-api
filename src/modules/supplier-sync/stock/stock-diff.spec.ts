import {
  diffStockPage,
  emptyDiffCounters,
  type StockDiffContext,
} from './stock-diff';
import type { MergedStock, StockLedgerRow } from './stock.types';

/*
 * T-U3 (PHASE4-DESIGN 3.2 to 3.4): unchanged rows produce no write, the
 * absent mark is set once and cleared on return, a stale absent turns the
 * shop target to null, a never-known variant stays null.
 */

const NOW = new Date('2026-12-10T04:00:00Z');
const H = 3_600_000;

let n = 0;
function ledgerRow(over: Partial<StockLedgerRow> = {}): StockLedgerRow {
  n += 1;
  return {
    id: `id-${n}`,
    supplier_sku: `SKU-${n}`,
    model_code: 'CA6502',
    state: 'ACTIVE',
    variant_id: `variant-${n}`,
    stock_qty: null,
    stock_detail: null,
    stock_incoming_on: null,
    stock_incoming_qty: null,
    stock_absent_since: null,
    stock_changed_at: null,
    ...over,
  };
}

const merged = (qty: number | null, over: Partial<MergedStock> = {}): MergedStock => ({
  qty,
  detail: { MU: { onhand: qty, incoming: null, incoming_qty: null, state: null } },
  incoming_on: null,
  incoming_qty: null,
  ...over,
});

function ctx(
  entries: [string, MergedStock][],
  over: Partial<StockDiffContext> = {},
): StockDiffContext {
  return {
    by_sku: new Map(entries),
    absent_means: 'unknown',
    stale_after_h: 120,
    now: NOW,
    ...over,
  };
}

describe('diffStockPage', () => {
  it('a never-known variant gets its number, is written and targeted', () => {
    const row = ledgerRow();
    const c = emptyDiffCounters();
    const r = diffStockPage([row], ctx([[row.supplier_sku, merged(12)]]), c);
    expect(r.changes).toHaveLength(1);
    expect(r.changes[0]).toMatchObject({
      supplier_sku: row.supplier_sku,
      stock_qty: 12,
      stock_absent_since: null,
      stock_changed_at: NOW,
    });
    expect(r.targets).toEqual([
      {
        supplier_sku: row.supplier_sku,
        model_code: 'CA6502',
        variant_id: row.variant_id,
        target: 12,
      },
    ]);
    expect(c).toMatchObject({
      ledger_rows: 1,
      to_known: 1,
      matched_variants: 1,
      active_variants: 1,
    });
  });

  it('an unchanged row produces no write but keeps its shop target', () => {
    const changedAt = new Date('2026-12-01T00:00:00Z');
    const row = ledgerRow({
      stock_qty: 12,
      stock_detail: {
        MU: { onhand: 12, incoming: null, incoming_qty: null, state: null },
      },
      stock_changed_at: changedAt,
    });
    const c = emptyDiffCounters();
    const r = diffStockPage([row], ctx([[row.supplier_sku, merged(12)]]), c);
    expect(r.changes).toEqual([]);
    expect(c.ledger_rows).toBe(0);
    expect(r.targets[0].target).toBe(12);
  });

  it('a detail stored in another key order compares as equal', () => {
    const row = ledgerRow({
      stock_qty: 3,
      stock_detail: {
        MU: { state: null, incoming_qty: null, incoming: null, onhand: 3 },
      },
      stock_changed_at: new Date('2026-12-01T00:00:00Z'),
    });
    const r = diffStockPage(
      [row],
      ctx([[row.supplier_sku, merged(3)]]),
      emptyDiffCounters(),
    );
    expect(r.changes).toEqual([]);
  });

  it('absent under "unknown": the value stays, the mark is set once', () => {
    const changedAt = new Date('2026-12-01T00:00:00Z');
    const row = ledgerRow({ stock_qty: 8, stock_changed_at: changedAt });
    const c = emptyDiffCounters();
    const first = diffStockPage([row], ctx([]), c);
    expect(first.changes[0]).toMatchObject({
      stock_qty: 8,
      stock_absent_since: NOW,
      // The value did not change: its stamp stays.
      stock_changed_at: changedAt,
    });
    expect(c.absent_marked).toBe(1);
    expect(first.targets[0].target).toBe(8);

    // The next run: already marked, nothing to write.
    const marked = ledgerRow({
      stock_qty: 8,
      stock_changed_at: changedAt,
      stock_absent_since: new Date(NOW.getTime() - 48 * H),
    });
    const again = diffStockPage([marked], ctx([]), emptyDiffCounters());
    expect(again.changes).toEqual([]);
    expect(again.targets[0].target).toBe(8);
  });

  it('a stale absent mark turns the shop target to null', () => {
    const row = ledgerRow({
      stock_qty: 8,
      stock_changed_at: new Date('2026-11-01T00:00:00Z'),
      stock_absent_since: new Date(NOW.getTime() - 121 * H),
    });
    const r = diffStockPage([row], ctx([]), emptyDiffCounters());
    expect(r.changes).toEqual([]);
    expect(r.targets[0].target).toBeNull();
  });

  it('the absent mark is cleared when a row returns', () => {
    const row = ledgerRow({
      stock_qty: 8,
      stock_detail: {
        MU: { onhand: 8, incoming: null, incoming_qty: null, state: null },
      },
      stock_changed_at: new Date('2026-11-01T00:00:00Z'),
      stock_absent_since: new Date(NOW.getTime() - 200 * H),
    });
    const c = emptyDiffCounters();
    const r = diffStockPage([row], ctx([[row.supplier_sku, merged(8)]]), c);
    expect(r.changes[0].stock_absent_since).toBeNull();
    expect(c.absent_cleared).toBe(1);
    // It was unknown (stale), it is known again.
    expect(c.to_known).toBe(1);
    expect(r.targets[0].target).toBe(8);
  });

  it('a never-known variant absent from the answer stays null', () => {
    const row = ledgerRow();
    const r = diffStockPage([row], ctx([]), emptyDiffCounters());
    expect(r.changes[0]).toMatchObject({
      stock_qty: null,
      stock_absent_since: NOW,
    });
    expect(r.targets[0].target).toBeNull();
  });

  it('absent under "zero": none on hand, incoming cleared', () => {
    const row = ledgerRow({
      stock_qty: 5,
      stock_incoming_on: '2026-12-20',
      stock_incoming_qty: 10,
      stock_changed_at: new Date('2026-12-01T00:00:00Z'),
    });
    const c = emptyDiffCounters();
    const r = diffStockPage([row], ctx([], { absent_means: 'zero' }), c);
    expect(r.changes[0]).toMatchObject({
      stock_qty: 0,
      stock_detail: null,
      stock_incoming_on: null,
      stock_incoming_qty: null,
      stock_absent_since: null,
      stock_changed_at: NOW,
    });
    expect(r.targets[0].target).toBe(0);
    expect(c.to_zero).toBe(1);
    expect(c).toMatchObject({ had_stock: 1, lose_stock: 1 });
  });

  it('counts the guard inputs over ACTIVE variants only', () => {
    const active = ledgerRow({ stock_qty: 4, stock_changed_at: NOW });
    const missing = ledgerRow({
      state: 'MISSING',
      stock_qty: 4,
      stock_changed_at: NOW,
    });
    const c = emptyDiffCounters();
    diffStockPage(
      [active, missing],
      ctx([
        [active.supplier_sku, merged(0)],
        [missing.supplier_sku, merged(0)],
      ]),
      c,
    );
    expect(c).toMatchObject({
      ledger_variants: 2,
      active_variants: 1,
      matched_variants: 1,
      had_stock: 1,
      lose_stock: 1,
      ledger_rows: 2,
    });
  });

  it('a variant without a shop variant gets no target', () => {
    const row = ledgerRow({ variant_id: null });
    const r = diffStockPage(
      [row],
      ctx([[row.supplier_sku, merged(1)]]),
      emptyDiffCounters(),
    );
    expect(r.targets).toEqual([]);
    expect(r.changes).toHaveLength(1);
    expect(r.matched_skus).toEqual([row.supplier_sku]);
  });

  it('a change of the incoming date alone is a value change', () => {
    const changedAt = new Date('2026-12-01T00:00:00Z');
    const row = ledgerRow({
      stock_qty: 0,
      stock_detail: {
        MU: { onhand: 0, incoming: null, incoming_qty: null, state: null },
      },
      stock_changed_at: changedAt,
    });
    const r = diffStockPage(
      [row],
      ctx([
        [
          row.supplier_sku,
          merged(0, {
            detail: {
              MU: {
                onhand: 0,
                incoming: '2026-12-24',
                incoming_qty: 40,
                state: null,
              },
            },
            incoming_on: '2026-12-24',
            incoming_qty: 40,
          }),
        ],
      ]),
      emptyDiffCounters(),
    );
    expect(r.changes[0]).toMatchObject({
      stock_incoming_on: '2026-12-24',
      stock_incoming_qty: 40,
      stock_changed_at: NOW,
    });
  });
});
