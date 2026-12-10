import type { StockAbsentMeans } from '../connectors/supplier-connector';
import {
  isStockKnown,
  type MergedStock,
  type StockDetail,
  type StockLedgerChange,
  type StockLedgerRow,
  type StockShopTarget,
} from './stock.types';

/*
 * The comparison of the merged answer with the stored ledger rows
 * (plans/namez-business/PHASE4-DESIGN.md, sections 3.2 to 3.4). Pure.
 *
 *  - a sku with a row in a chosen warehouse takes the merged value and loses
 *    its absent mark;
 *  - a sku absent from every answer: under 'unknown' the stored value is kept
 *    and the absent mark is set once; under 'zero' it becomes 0 with no
 *    incoming stock;
 *  - only a row whose stock columns change is written (an unchanged variant
 *    costs no write);
 *  - the shop target of a variant is its ledger number when that number is
 *    known (isStockKnown), else null.
 */

/** The stock columns of a ledger row, as stored or as they will be. */
export interface StockColumns {
  stock_qty: number | null;
  stock_detail: StockDetail | null;
  stock_incoming_on: string | null;
  stock_incoming_qty: number | null;
  stock_absent_since: Date | null;
  stock_changed_at: Date | null;
}

/** Counters of the diff; counts only. */
export interface StockDiffCounters {
  ledger_variants: number;
  /** ACTIVE ledger variants (the guards' base). */
  active_variants: number;
  /** ACTIVE ledger variants that got a row in at least one warehouse. */
  matched_variants: number;
  /** Changed ledger rows (to be written). */
  ledger_rows: number;
  to_known: number;
  to_unknown: number;
  to_zero: number;
  absent_marked: number;
  absent_cleared: number;
  /** ACTIVE variants that were known with stock above 0 ... */
  had_stock: number;
  /** ... and of those, the ones going to 0 or unknown. */
  lose_stock: number;
}

export const emptyDiffCounters = (): StockDiffCounters => ({
  ledger_variants: 0,
  active_variants: 0,
  matched_variants: 0,
  ledger_rows: 0,
  to_known: 0,
  to_unknown: 0,
  to_zero: 0,
  absent_marked: 0,
  absent_cleared: 0,
  had_stock: 0,
  lose_stock: 0,
});

export interface StockDiffContext {
  by_sku: ReadonlyMap<string, MergedStock>;
  absent_means: StockAbsentMeans;
  stale_after_h: number;
  now: Date;
}

export interface StockDiffResult {
  changes: StockLedgerChange[];
  /** One per ledger row with a shop variant (`variant_id` set). */
  targets: StockShopTarget[];
  /** Skus of the answer that are ledger variants (to count `unmatched`). */
  matched_skus: string[];
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** A stored stock_detail read leniently (an odd value is null). */
export function readStockDetail(raw: unknown): StockDetail | null {
  if (!isObject(raw)) return null;
  const out: StockDetail = {};
  for (const [warehouse, entry] of Object.entries(raw)) {
    if (!isObject(entry)) continue;
    const num = (v: unknown) =>
      typeof v === 'number' && Number.isFinite(v) ? v : null;
    const text = (v: unknown) => (typeof v === 'string' ? v : null);
    out[warehouse] = {
      onhand: num(entry.onhand),
      incoming: text(entry.incoming),
      incoming_qty: num(entry.incoming_qty),
      state: text(entry.state),
    };
  }
  return out;
}

/** Order-independent text of a detail, to compare two of them. */
export function detailKey(detail: StockDetail | null): string {
  if (!detail) return '';
  const keys = Object.keys(detail).sort();
  return JSON.stringify(
    keys.map((k) => {
      const e = detail[k];
      return [k, e.onhand, e.incoming, e.incoming_qty, e.state];
    }),
  );
}

const sameTime = (a: Date | null, b: Date | null): boolean =>
  a === null || b === null ? a === b : a.getTime() === b.getTime();

/** The stored stock columns of a ledger row. */
export function storedColumns(row: StockLedgerRow): StockColumns {
  return {
    stock_qty: row.stock_qty,
    stock_detail: readStockDetail(row.stock_detail),
    stock_incoming_on: row.stock_incoming_on,
    stock_incoming_qty: row.stock_incoming_qty,
    stock_absent_since: row.stock_absent_since,
    stock_changed_at: row.stock_changed_at,
  };
}

/** The next stock columns of one ledger row; `matched` = the sku had a row. */
export function nextColumns(
  stored: StockColumns,
  merged: MergedStock | undefined,
  absentMeans: StockAbsentMeans,
  now: Date,
): { next: StockColumns; matched: boolean } {
  let next: StockColumns;
  if (merged) {
    next = {
      stock_qty: merged.qty,
      stock_detail: merged.detail,
      stock_incoming_on: merged.incoming_on,
      stock_incoming_qty: merged.incoming_qty,
      stock_absent_since: null,
      stock_changed_at: stored.stock_changed_at,
    };
  } else if (absentMeans === 'zero') {
    next = {
      stock_qty: 0,
      stock_detail: null,
      stock_incoming_on: null,
      stock_incoming_qty: null,
      stock_absent_since: null,
      stock_changed_at: stored.stock_changed_at,
    };
  } else {
    // Absence says nothing: the stored value stays, the mark is set once.
    next = { ...stored, stock_absent_since: stored.stock_absent_since ?? now };
  }
  const valueChanged =
    next.stock_qty !== stored.stock_qty ||
    next.stock_incoming_on !== stored.stock_incoming_on ||
    next.stock_incoming_qty !== stored.stock_incoming_qty ||
    detailKey(next.stock_detail) !== detailKey(stored.stock_detail);
  if (valueChanged) next.stock_changed_at = now;
  return { next, matched: merged !== undefined };
}

/** Whether the stored row must be written. */
export function columnsDiffer(a: StockColumns, b: StockColumns): boolean {
  return (
    a.stock_qty !== b.stock_qty ||
    a.stock_incoming_on !== b.stock_incoming_on ||
    a.stock_incoming_qty !== b.stock_incoming_qty ||
    !sameTime(a.stock_absent_since, b.stock_absent_since) ||
    !sameTime(a.stock_changed_at, b.stock_changed_at) ||
    detailKey(a.stock_detail) !== detailKey(b.stock_detail)
  );
}

/**
 * Compares one page of ledger rows with the merged answer. Adds to
 * `counters`; returns the rows to write, the shop targets of the page and
 * the matched skus.
 */
export function diffStockPage(
  rows: readonly StockLedgerRow[],
  ctx: StockDiffContext,
  counters: StockDiffCounters,
): StockDiffResult {
  const changes: StockLedgerChange[] = [];
  const targets: StockShopTarget[] = [];
  const matched_skus: string[] = [];
  for (const row of rows) {
    counters.ledger_variants += 1;
    const active = row.state === 'ACTIVE';
    if (active) counters.active_variants += 1;
    const stored = storedColumns(row);
    const merged = ctx.by_sku.get(row.supplier_sku);
    const { next, matched } = nextColumns(
      stored,
      merged,
      ctx.absent_means,
      ctx.now,
    );
    if (matched) {
      matched_skus.push(row.supplier_sku);
      if (active) counters.matched_variants += 1;
    }
    const wasKnown = isStockKnown(stored, ctx.stale_after_h, ctx.now);
    const isKnown = isStockKnown(next, ctx.stale_after_h, ctx.now);
    if (!wasKnown && isKnown) counters.to_known += 1;
    if (wasKnown && !isKnown) counters.to_unknown += 1;
    if (isKnown && next.stock_qty === 0 && !(wasKnown && stored.stock_qty === 0)) {
      counters.to_zero += 1;
    }
    if (active && wasKnown && (stored.stock_qty ?? 0) > 0) {
      counters.had_stock += 1;
      if (!isKnown || next.stock_qty === 0) counters.lose_stock += 1;
    }
    if (!stored.stock_absent_since && next.stock_absent_since) {
      counters.absent_marked += 1;
    }
    if (stored.stock_absent_since && !next.stock_absent_since) {
      counters.absent_cleared += 1;
    }
    if (columnsDiffer(stored, next)) {
      counters.ledger_rows += 1;
      changes.push({
        supplier_sku: row.supplier_sku,
        model_code: row.model_code,
        stock_qty: next.stock_qty,
        stock_detail: next.stock_detail,
        stock_incoming_on: next.stock_incoming_on,
        stock_incoming_qty: next.stock_incoming_qty,
        stock_absent_since: next.stock_absent_since,
        stock_changed_at: next.stock_changed_at ?? ctx.now,
      });
    }
    if (row.variant_id) {
      targets.push({
        supplier_sku: row.supplier_sku,
        model_code: row.model_code,
        variant_id: row.variant_id,
        target: isKnown ? next.stock_qty : null,
      });
    }
  }
  return { changes, targets, matched_skus };
}
