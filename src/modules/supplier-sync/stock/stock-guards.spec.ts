import {
  evaluateStockGuards,
  preGuards,
  stockGuardError,
  stockGuardText,
} from './stock-guards';
import type { StockGuardInput } from './stock.types';

/*
 * T-U2 (PHASE4-DESIGN 3.5): each guard at its boundary; the comparisons
 * with the last good run are not judged on a first run or after a change of
 * warehouses or brand; accept_guard downgrades the three share guards only.
 */

function input(over: Partial<StockGuardInput> = {}): StockGuardInput {
  return {
    rows_by_warehouse: { MU: 1000 },
    previous: {
      rows_by_warehouse: { MU: 1000 },
      matched_share: 0.95,
      warehouses: ['MU'],
      brand: 'roly',
    },
    warehouses: ['MU'],
    brand: 'roly',
    active_variants: 1000,
    matched_variants: 950,
    had_stock: 500,
    lose_stock: 10,
    accept_guard: false,
    ...over,
  };
}

describe('evaluateStockGuards', () => {
  it('passes a normal run', () => {
    expect(evaluateStockGuards(input())).toEqual({
      blocking: [],
      accepted: [],
    });
  });

  it('STOCK_ANSWER_EMPTY: a chosen warehouse with zero rows; never accepted', () => {
    const r = evaluateStockGuards(
      input({
        warehouses: ['MU', 'AL'],
        rows_by_warehouse: { MU: 1000, AL: 0 },
        accept_guard: true,
      }),
    );
    expect(r.blocking).toEqual(['STOCK_ANSWER_EMPTY']);
    // A first run too.
    expect(
      evaluateStockGuards(
        input({ previous: null, rows_by_warehouse: { MU: 0 } }),
      ).blocking,
    ).toEqual(['STOCK_ANSWER_EMPTY']);
  });

  it('STOCK_ANSWER_SHORT: under half of the last count blocks, half does not', () => {
    expect(
      evaluateStockGuards(input({ rows_by_warehouse: { MU: 499 } })).blocking,
    ).toEqual(['STOCK_ANSWER_SHORT']);
    expect(
      evaluateStockGuards(input({ rows_by_warehouse: { MU: 500 } })).blocking,
    ).toEqual([]);
  });

  it('STOCK_ANSWER_SHORT is not judged under a baseline of 50', () => {
    const prev = input().previous!;
    expect(
      evaluateStockGuards(
        input({
          rows_by_warehouse: { MU: 10 },
          previous: { ...prev, rows_by_warehouse: { MU: 49 } },
        }),
      ).blocking,
    ).toEqual([]);
    expect(
      evaluateStockGuards(
        input({
          rows_by_warehouse: { MU: 24 },
          previous: { ...prev, rows_by_warehouse: { MU: 50 } },
        }),
      ).blocking,
    ).toEqual(['STOCK_ANSWER_SHORT']);
  });

  it('the comparisons are not judged on a first run or after a change', () => {
    const short = { rows_by_warehouse: { MU: 10 }, matched_variants: 10 };
    expect(
      evaluateStockGuards(input({ ...short, previous: null })).blocking,
    ).toEqual([]);
    const prev = input().previous!;
    expect(
      evaluateStockGuards(
        input({ ...short, previous: { ...prev, brand: 'stamina' } }),
      ).blocking,
    ).toEqual([]);
    expect(
      evaluateStockGuards(
        input({
          ...short,
          warehouses: ['MU', 'AL'],
          rows_by_warehouse: { MU: 10, AL: 10 },
        }),
      ).blocking,
    ).toEqual([]);
    // The same warehouses in another order are the same choice.
    expect(
      evaluateStockGuards(
        input({
          ...short,
          warehouses: ['AL', 'MU'],
          rows_by_warehouse: { MU: 10, AL: 900 },
          previous: {
            ...prev,
            warehouses: ['MU', 'AL'],
            rows_by_warehouse: { MU: 1000, AL: 900 },
          },
        }),
      ).blocking,
    ).toEqual(['STOCK_ANSWER_SHORT', 'STOCK_MATCH_LOW']);
  });

  it('STOCK_MATCH_LOW: under half matched while the last run matched 80 %', () => {
    expect(
      evaluateStockGuards(input({ matched_variants: 499 })).blocking,
    ).toEqual(['STOCK_MATCH_LOW']);
    expect(
      evaluateStockGuards(input({ matched_variants: 500 })).blocking,
    ).toEqual([]);
    const prev = input().previous!;
    expect(
      evaluateStockGuards(
        input({
          matched_variants: 100,
          previous: { ...prev, matched_share: 0.79 },
        }),
      ).blocking,
    ).toEqual([]);
  });

  it('STOCK_MATCH_LOW: zero matches stop every run, a first run too', () => {
    expect(
      evaluateStockGuards(input({ matched_variants: 0, previous: null }))
        .blocking,
    ).toEqual(['STOCK_MATCH_LOW']);
    const prev = input().previous!;
    expect(
      evaluateStockGuards(
        input({ matched_variants: 0, previous: { ...prev, matched_share: 0 } }),
      ).blocking,
    ).toEqual(['STOCK_MATCH_LOW']);
    // Not doubled when the comparison also hits.
    expect(
      evaluateStockGuards(input({ matched_variants: 0 })).blocking,
    ).toEqual(['STOCK_MATCH_LOW']);
    // One match on a first run is not judged here; no active variant, no guard.
    expect(
      evaluateStockGuards(input({ matched_variants: 1, previous: null }))
        .blocking,
    ).toEqual([]);
    expect(
      evaluateStockGuards(
        input({ active_variants: 0, matched_variants: 0, previous: null }),
      ).blocking,
    ).toEqual([]);
    // The owner may accept it for one manual run.
    expect(
      evaluateStockGuards(
        input({ matched_variants: 0, previous: null, accept_guard: true }),
      ),
    ).toEqual({ blocking: [], accepted: ['STOCK_MATCH_LOW'] });
    const text = stockGuardText('STOCK_MATCH_LOW', {
      rows_by_warehouse: { MU: 900 },
      previous_rows_by_warehouse: null,
      active_variants: 120,
      matched_variants: 0,
      had_stock: 0,
      lose_stock: 0,
    });
    expect(text).toContain('none of the 120 active variants');
  });

  it('STOCK_ZERO_SHARE: more than 40 % of at least 100 lose their stock', () => {
    expect(
      evaluateStockGuards(input({ had_stock: 100, lose_stock: 41 })).blocking,
    ).toEqual(['STOCK_ZERO_SHARE']);
    expect(
      evaluateStockGuards(input({ had_stock: 100, lose_stock: 40 })).blocking,
    ).toEqual([]);
    expect(
      evaluateStockGuards(input({ had_stock: 99, lose_stock: 99 })).blocking,
    ).toEqual([]);
    // Judged on a first run too.
    expect(
      evaluateStockGuards(
        input({ previous: null, had_stock: 100, lose_stock: 41 }),
      ).blocking,
    ).toEqual(['STOCK_ZERO_SHARE']);
  });

  it('accept_guard downgrades the three share guards only', () => {
    const r = evaluateStockGuards(
      input({
        rows_by_warehouse: { MU: 100 },
        matched_variants: 100,
        had_stock: 200,
        lose_stock: 200,
        accept_guard: true,
      }),
    );
    expect(r.blocking).toEqual([]);
    expect(r.accepted).toEqual([
      'STOCK_ANSWER_SHORT',
      'STOCK_MATCH_LOW',
      'STOCK_ZERO_SHARE',
    ]);
  });
});

describe('preGuards and texts', () => {
  it('names the phase 2 guards with the phase 2 codes', () => {
    expect(
      preGuards({ app_on: false, store_readable: false, env_refused: true }),
    ).toEqual([
      'GUARD_STORE_UNREADABLE',
      'GUARD_APP_OFF',
      'GUARD_ENV_DEVELOPMENT',
    ]);
    expect(
      preGuards({ app_on: true, store_readable: true, env_refused: false }),
    ).toEqual([]);
  });

  it('texts hold counts only and start the error with the code', () => {
    const facts = {
      rows_by_warehouse: { MU: 0, AL: 30 },
      previous_rows_by_warehouse: { MU: 1000, AL: 900 },
      active_variants: 1000,
      matched_variants: 30,
      had_stock: 500,
      lose_stock: 400,
    };
    expect(stockGuardError('STOCK_ZERO_SHARE', facts)).toBe(
      'STOCK_ZERO_SHARE: 400 of 500 variants with stock would go to zero or unknown; nothing was written',
    );
    expect(stockGuardText('STOCK_ANSWER_EMPTY', facts)).toContain('1 of 2');
    expect(stockGuardText('STOCK_ANSWER_SHORT', facts)).toContain(
      '30 rows now, 1900 then',
    );
    expect(stockGuardText('GUARD_APP_OFF', null)).toMatch(/not in effect/);
  });
});
