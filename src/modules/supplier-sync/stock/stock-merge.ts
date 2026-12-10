import type { NormalizedStock } from '../connectors/supplier-connector';
import {
  STOCK_INCOMING_MAX_DAYS,
  STOCK_QTY_CAP,
  STOCK_STATE_MAX,
  type MergedStock,
  type StockDetail,
  type StockDetailEntry,
  type StockMergeCounters,
  type StockMergeResult,
} from './stock.types';

/*
 * Merging the stock answers of the chosen warehouses into one value per sku
 * (plans/namez-business/PHASE4-DESIGN.md, section 3.2). Pure: no database,
 * no clock (the caller passes the local date of "today").
 *
 *  - qty: sum of the numeric `onhand` values over the warehouses; a negative
 *    `onhand` counts as 0 (counted); no readable `onhand` at all is null
 *    (unknown, counted); above STOCK_QTY_CAP it is capped (counted);
 *  - the same sku twice in one warehouse answer: the first row is kept;
 *  - incoming: the earliest date that is today or later, and the sum of the
 *    quantities of the warehouses naming exactly that date; a past date is
 *    dropped, a date more than STOCK_INCOMING_MAX_DAYS ahead is dropped and
 *    counted;
 *  - state: kept per warehouse, at most STOCK_STATE_MAX characters, never
 *    shown.
 */

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;

/** A real calendar date 'YYYY-MM-DD', else null. */
export function cleanStockDate(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const m = DATE.exec(v.trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = Date.UTC(y, mo - 1, d);
  const back = new Date(t);
  if (
    back.getUTCFullYear() !== y ||
    back.getUTCMonth() !== mo - 1 ||
    back.getUTCDate() !== d
  ) {
    return null;
  }
  return `${m[1]}-${m[2]}-${m[3]}`;
}

/** Whole days from `from` to `to` (both 'YYYY-MM-DD'). */
function daysBetween(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  return Math.round((b - a) / DAY_MS);
}

/**
 * The calendar date of `now` in a time zone, 'YYYY-MM-DD'. An unknown zone
 * falls back to UTC (never throws).
 */
export function localDate(now: Date, timeZone: string): string {
  const format = (tz: string) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
  try {
    return format(timeZone);
  } catch {
    return format('UTC');
  }
}

/** A whole, finite number; anything else is null. */
function whole(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  return Math.trunc(v);
}

export const emptyMergeCounters = (): StockMergeCounters => ({
  negative: 0,
  unparsed: 0,
  duplicate_rows: 0,
  capped: 0,
  incoming_past_dropped: 0,
  incoming_far_dropped: 0,
});

/**
 * Merges the rows of every chosen warehouse. `rowsPerWarehouse` holds the
 * answer of each warehouse code; a warehouse of `warehouses` without an
 * entry answered nothing. Warehouses not in `warehouses` are ignored.
 */
export function mergeStock(
  rowsPerWarehouse: ReadonlyMap<string, readonly NormalizedStock[]>,
  warehouses: readonly string[],
  today: string,
): StockMergeResult {
  const counters = emptyMergeCounters();
  const rows_by_warehouse: Record<string, number> = {};
  // sku -> warehouse -> entry, in the order of `warehouses`.
  const details = new Map<string, StockDetail>();

  for (const warehouse of warehouses) {
    const rows = rowsPerWarehouse.get(warehouse) ?? [];
    rows_by_warehouse[warehouse] = rows.length;
    const seen = new Set<string>();
    for (const row of rows) {
      const sku = typeof row.sku === 'string' ? row.sku.trim() : '';
      if (!sku) continue;
      if (seen.has(sku)) {
        counters.duplicate_rows += 1;
        continue;
      }
      seen.add(sku);
      let onhand = whole(row.onhand);
      if (onhand !== null && onhand < 0) {
        counters.negative += 1;
        onhand = 0;
      }
      const incomingQty = whole(row.incoming_qty);
      const entry: StockDetailEntry = {
        onhand,
        incoming: cleanStockDate(row.incoming),
        incoming_qty: incomingQty !== null && incomingQty >= 0 ? incomingQty : null,
        state:
          typeof row.state === 'string' && row.state.trim()
            ? row.state.trim().slice(0, STOCK_STATE_MAX)
            : null,
      };
      let detail = details.get(sku);
      if (!detail) {
        detail = {};
        details.set(sku, detail);
      }
      detail[warehouse] = entry;
    }
  }

  const by_sku = new Map<string, MergedStock>();
  for (const [sku, detail] of details) {
    let qty: number | null = null;
    let earliest: string | null = null;
    for (const entry of Object.values(detail)) {
      if (entry.onhand !== null) qty = (qty ?? 0) + entry.onhand;
      if (entry.incoming === null) continue;
      const ahead = daysBetween(today, entry.incoming);
      if (ahead < 0) {
        counters.incoming_past_dropped += 1;
        continue;
      }
      if (ahead > STOCK_INCOMING_MAX_DAYS) {
        counters.incoming_far_dropped += 1;
        continue;
      }
      if (earliest === null || entry.incoming < earliest) {
        earliest = entry.incoming;
      }
    }
    if (qty === null) counters.unparsed += 1;
    else if (qty > STOCK_QTY_CAP) {
      counters.capped += 1;
      qty = STOCK_QTY_CAP;
    }
    let incomingQty: number | null = null;
    if (earliest !== null) {
      for (const entry of Object.values(detail)) {
        if (entry.incoming === earliest && entry.incoming_qty !== null) {
          incomingQty = (incomingQty ?? 0) + entry.incoming_qty;
        }
      }
      if (incomingQty !== null && incomingQty > STOCK_QTY_CAP) {
        incomingQty = STOCK_QTY_CAP;
      }
    }
    by_sku.set(sku, {
      qty,
      detail,
      incoming_on: earliest,
      incoming_qty: earliest === null ? null : incomingQty,
    });
  }
  return { by_sku, rows_by_warehouse, counters };
}
