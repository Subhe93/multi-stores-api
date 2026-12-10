import type { NormalizedStock } from '../connectors/supplier-connector';
import { cleanStockDate, localDate, mergeStock } from './stock-merge';
import { STOCK_QTY_CAP } from './stock.types';

/*
 * T-U1 (PHASE4-DESIGN 3.2): every row of the merge table.
 */

const row = (sku: string, over: Partial<NormalizedStock> = {}): NormalizedStock => ({
  sku,
  onhand: 10,
  incoming: null,
  incoming_qty: null,
  state: null,
  brand: 'roly',
  ...over,
});

const TODAY = '2026-12-10';
const answers = (entries: [string, NormalizedStock[]][]) => new Map(entries);

describe('mergeStock', () => {
  it('sums onhand over the chosen warehouses and counts rows per warehouse', () => {
    const r = mergeStock(
      answers([
        ['MU', [row('A', { onhand: 5 }), row('B', { onhand: 1 })]],
        ['AL', [row('A', { onhand: 7 })]],
        // Not chosen: ignored.
        ['XX', [row('A', { onhand: 1000 })]],
      ]),
      ['MU', 'AL'],
      TODAY,
    );
    expect(r.rows_by_warehouse).toEqual({ MU: 2, AL: 1 });
    expect(r.by_sku.get('A')?.qty).toBe(12);
    expect(r.by_sku.get('B')?.qty).toBe(1);
    expect(Object.keys(r.by_sku.get('A')!.detail)).toEqual(['MU', 'AL']);
  });

  it('a warehouse without an answer counts zero rows', () => {
    const r = mergeStock(answers([['MU', [row('A')]]]), ['MU', 'AL'], TODAY);
    expect(r.rows_by_warehouse).toEqual({ MU: 1, AL: 0 });
  });

  it('a negative onhand counts as 0 and is counted', () => {
    const r = mergeStock(
      answers([
        ['MU', [row('A', { onhand: -3 })]],
        ['AL', [row('A', { onhand: 4 })]],
      ]),
      ['MU', 'AL'],
      TODAY,
    );
    expect(r.by_sku.get('A')?.qty).toBe(4);
    expect(r.by_sku.get('A')?.detail.MU.onhand).toBe(0);
    expect(r.counters.negative).toBe(1);
  });

  it('rows without a readable onhand give unknown (null), counted once per sku', () => {
    const r = mergeStock(
      answers([
        ['MU', [row('A', { onhand: null })]],
        ['AL', [row('A', { onhand: Number.NaN })]],
      ]),
      ['MU', 'AL'],
      TODAY,
    );
    expect(r.by_sku.get('A')?.qty).toBeNull();
    expect(r.counters.unparsed).toBe(1);
  });

  it('one readable onhand is enough for a number', () => {
    const r = mergeStock(
      answers([
        ['MU', [row('A', { onhand: null })]],
        ['AL', [row('A', { onhand: 0 })]],
      ]),
      ['MU', 'AL'],
      TODAY,
    );
    expect(r.by_sku.get('A')?.qty).toBe(0);
    expect(r.counters.unparsed).toBe(0);
  });

  it('the same sku twice in one answer: the first row is kept, counted', () => {
    const r = mergeStock(
      answers([['MU', [row('A', { onhand: 2 }), row('A', { onhand: 99 })]]]),
      ['MU'],
      TODAY,
    );
    expect(r.by_sku.get('A')?.qty).toBe(2);
    expect(r.counters.duplicate_rows).toBe(1);
    expect(r.rows_by_warehouse.MU).toBe(2);
  });

  it('caps an absurd quantity and counts it', () => {
    const r = mergeStock(
      answers([
        ['MU', [row('A', { onhand: STOCK_QTY_CAP })]],
        ['AL', [row('A', { onhand: 5 })]],
      ]),
      ['MU', 'AL'],
      TODAY,
    );
    expect(r.by_sku.get('A')?.qty).toBe(STOCK_QTY_CAP);
    expect(r.counters.capped).toBe(1);
  });

  it('incoming: the earliest date today or later; quantities of that date summed', () => {
    const r = mergeStock(
      answers([
        ['MU', [row('A', { incoming: '2026-12-20', incoming_qty: 100 })]],
        ['AL', [row('A', { incoming: '2026-12-20', incoming_qty: 50 })]],
        ['VA', [row('A', { incoming: '2027-01-05', incoming_qty: 999 })]],
      ]),
      ['MU', 'AL', 'VA'],
      TODAY,
    );
    expect(r.by_sku.get('A')).toMatchObject({
      incoming_on: '2026-12-20',
      incoming_qty: 150,
    });
  });

  it('today counts as a future date; a past date is dropped', () => {
    const today = mergeStock(
      answers([['MU', [row('A', { incoming: TODAY, incoming_qty: 3 })]]]),
      ['MU'],
      TODAY,
    );
    expect(today.by_sku.get('A')?.incoming_on).toBe(TODAY);
    const past = mergeStock(
      answers([
        ['MU', [row('A', { incoming: '2026-12-09', incoming_qty: 3 })]],
      ]),
      ['MU'],
      TODAY,
    );
    expect(past.by_sku.get('A')).toMatchObject({
      incoming_on: null,
      incoming_qty: null,
    });
    expect(past.counters.incoming_past_dropped).toBe(1);
  });

  it('a date more than 400 days ahead is dropped and counted', () => {
    const r = mergeStock(
      answers([
        ['MU', [row('A', { incoming: '2028-02-01', incoming_qty: 3 })]],
        ['AL', [row('B', { incoming: '2028-01-14', incoming_qty: 3 })]],
      ]),
      ['MU', 'AL'],
      TODAY,
    );
    expect(r.by_sku.get('A')?.incoming_on).toBeNull();
    // 400 days exactly is kept.
    expect(r.by_sku.get('B')?.incoming_on).toBe('2028-01-14');
    expect(r.counters.incoming_far_dropped).toBe(1);
  });

  it('an invalid date is ignored; a date without a quantity has a null quantity', () => {
    const r = mergeStock(
      answers([
        ['MU', [row('A', { incoming: '2026-02-30', incoming_qty: 3 })]],
        ['AL', [row('B', { incoming: '2026-12-24', incoming_qty: null })]],
      ]),
      ['MU', 'AL'],
      TODAY,
    );
    expect(r.by_sku.get('A')?.incoming_on).toBeNull();
    expect(r.by_sku.get('B')).toMatchObject({
      incoming_on: '2026-12-24',
      incoming_qty: null,
    });
  });

  it('keeps state per warehouse, cut to 32 characters', () => {
    const r = mergeStock(
      answers([['MU', [row('A', { state: ` ${'x'.repeat(40)} ` })]]]),
      ['MU'],
      TODAY,
    );
    expect(r.by_sku.get('A')?.detail.MU.state).toBe('x'.repeat(32));
  });

  it('skips a row without a sku', () => {
    const r = mergeStock(
      answers([['MU', [row(''), row('  ')]]]),
      ['MU'],
      TODAY,
    );
    expect(r.by_sku.size).toBe(0);
    expect(r.rows_by_warehouse.MU).toBe(2);
  });
});

describe('dates', () => {
  it('cleanStockDate accepts real dates only', () => {
    expect(cleanStockDate('2026-12-31')).toBe('2026-12-31');
    expect(cleanStockDate('2026-13-01')).toBeNull();
    expect(cleanStockDate('2026-1-01')).toBeNull();
    expect(cleanStockDate(20261231)).toBeNull();
  });

  it('localDate follows the time zone and falls back to UTC', () => {
    const late = new Date('2026-12-10T23:30:00Z');
    expect(localDate(late, 'Europe/Stockholm')).toBe('2026-12-11');
    expect(localDate(late, 'UTC')).toBe('2026-12-10');
    expect(localDate(late, 'Not/AZone')).toBe('2026-12-10');
  });
});
