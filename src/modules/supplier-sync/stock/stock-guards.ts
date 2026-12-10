import { guardText } from '../runs/apply-guards';
import {
  STOCK_ACCEPTABLE_GUARDS,
  STOCK_ANSWER_SHORT_MIN_BASELINE,
  STOCK_ANSWER_SHORT_SHARE,
  STOCK_MATCH_LOW_BASELINE_SHARE,
  STOCK_MATCH_LOW_SHARE,
  STOCK_ZERO_SHARE,
  STOCK_ZERO_SHARE_MIN_VARIANTS,
  type StockGuardCode,
  type StockGuardInput,
  type StockGuardResult,
} from './stock.types';

/*
 * Guards of a stock run (plans/namez-business/PHASE4-DESIGN.md, section
 * 3.5). Judged over the whole diff, before the first write. Pure.
 *
 *  STOCK_ANSWER_EMPTY  a chosen warehouse answered zero rows (never accepted)
 *  STOCK_ANSWER_SHORT  a warehouse answered under half of its last good count
 *  STOCK_MATCH_LOW     under half of the active ledger variants got a row,
 *                      while the last good run matched at least 80 %; or
 *                      not one active variant got a row (judged on every
 *                      run, a first run too: a sku form the catalogue does
 *                      not share must not end as a silent success)
 *  STOCK_ZERO_SHARE    more than 40 % of the variants with stock would go to
 *                      zero or unknown (at least 100 had stock)
 *
 * The two comparisons with the last good run are not judged on a first run
 * or after a change of warehouses or brand. A manual run's `accept_guard`
 * downgrades the three share guards to WARN for that run only.
 */

const ACCEPTABLE = new Set<string>(STOCK_ACCEPTABLE_GUARDS);

const sameSet = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length &&
  [...a].sort().join('\u0000') === [...b].sort().join('\u0000');

/** The last good run is comparable with this one (same warehouses, same brand). */
export function comparablePrevious(input: StockGuardInput): boolean {
  const prev = input.previous;
  return (
    prev !== null &&
    prev.brand === input.brand &&
    sameSet(prev.warehouses, input.warehouses)
  );
}

export function evaluateStockGuards(input: StockGuardInput): StockGuardResult {
  const hits: StockGuardCode[] = [];
  const rows = (w: string) => input.rows_by_warehouse[w] ?? 0;

  if (input.warehouses.some((w) => rows(w) === 0)) {
    hits.push('STOCK_ANSWER_EMPTY');
  }
  const comparable = comparablePrevious(input);
  if (comparable && input.previous) {
    const prev = input.previous;
    const short = input.warehouses.some((w) => {
      const last = prev.rows_by_warehouse[w];
      return (
        typeof last === 'number' &&
        last >= STOCK_ANSWER_SHORT_MIN_BASELINE &&
        rows(w) > 0 &&
        rows(w) < last * STOCK_ANSWER_SHORT_SHARE
      );
    });
    if (short) hits.push('STOCK_ANSWER_SHORT');
    if (
      input.active_variants > 0 &&
      prev.matched_share >= STOCK_MATCH_LOW_BASELINE_SHARE &&
      input.matched_variants < input.active_variants * STOCK_MATCH_LOW_SHARE
    ) {
      hits.push('STOCK_MATCH_LOW');
    }
  }
  // No active variant matched at all: never a real answer (PROBE-FINDINGS
  // item 32, stock skus may not be the catalogue itemcodes). Judged without
  // a previous run, so a first run cannot succeed with zero matches.
  if (
    input.active_variants > 0 &&
    input.matched_variants === 0 &&
    !hits.includes('STOCK_MATCH_LOW') &&
    // An empty warehouse answer already names the cause.
    !hits.includes('STOCK_ANSWER_EMPTY')
  ) {
    hits.push('STOCK_MATCH_LOW');
  }
  if (
    input.had_stock >= STOCK_ZERO_SHARE_MIN_VARIANTS &&
    input.lose_stock > input.had_stock * STOCK_ZERO_SHARE
  ) {
    hits.push('STOCK_ZERO_SHARE');
  }

  const blocking: StockGuardCode[] = [];
  const accepted: StockGuardCode[] = [];
  for (const code of hits) {
    if (input.accept_guard && ACCEPTABLE.has(code)) accepted.push(code);
    else blocking.push(code);
  }
  return { blocking, accepted };
}

/** The guards every attempt judges before a supplier call. */
export function preGuards(input: {
  app_on: boolean;
  store_readable: boolean;
  /** The run writes (APPLY) and its environment is not a write environment. */
  env_refused: boolean;
}): StockGuardCode[] {
  const out: StockGuardCode[] = [];
  if (!input.store_readable) out.push('GUARD_STORE_UNREADABLE');
  if (!input.app_on) out.push('GUARD_APP_OFF');
  if (input.env_refused) out.push('GUARD_ENV_DEVELOPMENT');
  return out;
}

/** Counts that explain a guard; never a quantity of a sku. */
export interface StockGuardFacts {
  rows_by_warehouse: Record<string, number>;
  previous_rows_by_warehouse: Record<string, number> | null;
  active_variants: number;
  matched_variants: number;
  had_stock: number;
  lose_stock: number;
}

/** Fixed text of a guard, with counts only. */
export function stockGuardText(
  code: StockGuardCode,
  facts: StockGuardFacts | null,
): string {
  switch (code) {
    case 'GUARD_APP_OFF':
    case 'GUARD_STORE_UNREADABLE':
    case 'GUARD_ENV_DEVELOPMENT':
      return guardText(code);
    case 'STOCK_ANSWER_EMPTY': {
      const empty = facts
        ? Object.entries(facts.rows_by_warehouse)
            .filter(([, n]) => n === 0)
            .map(([w]) => w)
        : [];
      return `a chosen warehouse answered no stock rows (${empty.length} of ${
        facts ? Object.keys(facts.rows_by_warehouse).length : 0
      }); nothing was written`;
    }
    case 'STOCK_ANSWER_SHORT': {
      const now = facts
        ? Object.values(facts.rows_by_warehouse).reduce((a, b) => a + b, 0)
        : 0;
      const before = facts?.previous_rows_by_warehouse
        ? Object.values(facts.previous_rows_by_warehouse).reduce(
            (a, b) => a + b,
            0,
          )
        : 0;
      return `a warehouse answered under half of the rows of the last good stock run (${now} rows now, ${before} then); nothing was written`;
    }
    case 'STOCK_MATCH_LOW':
      if (facts && facts.active_variants > 0 && facts.matched_variants === 0) {
        return `none of the ${facts.active_variants} active variants has a stock row (the stock article numbers may not match the catalogue); nothing was written`;
      }
      return `only ${facts?.matched_variants ?? 0} of ${facts?.active_variants ?? 0} active variants have a stock row, while the last good run matched most of them; nothing was written`;
    case 'STOCK_ZERO_SHARE':
      return `${facts?.lose_stock ?? 0} of ${facts?.had_stock ?? 0} variants with stock would go to zero or unknown; nothing was written`;
  }
}

/** `error` of a run a stock guard stopped: the code, then the fixed text. */
export const stockGuardError = (
  code: StockGuardCode,
  facts: StockGuardFacts | null,
): string => `${code}: ${stockGuardText(code, facts)}`;
