import type { IssueLevel } from '../supplier-sync.constants';
import {
  REPORT_KEY_STOCK,
  STOCK_ISSUE_LEVEL,
  type StockIssueCode,
  type StockMergeCounters,
  type StockRunStats,
} from './stock.types';

/*
 * The issues and the report block of a stock run (plans/namez-business/
 * PHASE4-DESIGN.md, sections 3.1 and 14.2). Counts and codes only: never a
 * quantity of a sku, a warehouse's own number, a `state` word or a cost.
 */

/** One issue row of a stock run. `ref` is a model code or null, never a value. */
export interface StockIssue {
  level: IssueLevel;
  code: StockIssueCode;
  ref: string | null;
  message: string;
}

export const stockIssue = (
  code: StockIssueCode,
  message: string,
  ref: string | null = null,
): StockIssue => ({ level: STOCK_ISSUE_LEVEL[code], code, ref, message });

/** One issue per merge counter that is above zero (count only). */
export function mergeIssues(c: StockMergeCounters): StockIssue[] {
  const out: StockIssue[] = [];
  if (c.negative > 0) {
    out.push(
      stockIssue(
        'STOCK_NEGATIVE',
        `${c.negative} stock rows had a negative quantity on hand; each counted as 0`,
      ),
    );
  }
  if (c.unparsed > 0) {
    out.push(
      stockIssue(
        'STOCK_UNPARSED',
        `${c.unparsed} items had stock rows without a readable quantity on hand; their stock is unknown`,
      ),
    );
  }
  if (c.duplicate_rows > 0) {
    out.push(
      stockIssue(
        'STOCK_DUPLICATE_ROW',
        `${c.duplicate_rows} stock rows repeated an item of the same warehouse answer; the first row was kept`,
      ),
    );
  }
  if (c.capped > 0) {
    out.push(
      stockIssue(
        'STOCK_CAPPED',
        `${c.capped} items had an implausibly large quantity; it was capped`,
      ),
    );
  }
  if (c.incoming_far_dropped > 0) {
    out.push(
      stockIssue(
        'STOCK_INCOMING_FAR',
        `${c.incoming_far_dropped} incoming dates were more than 400 days ahead and were ignored`,
      ),
    );
  }
  return out;
}

export interface StockReportMeta {
  connector: string;
  mode: string;
  environment: string;
  brand: string;
  warehouses: string[];
  stock_absent_means: string;
  stale_after_h: number;
  trigger: string;
  accept_guard: boolean;
  /** The run stopped at this code; null when it finished. */
  failed_code: string | null;
  /** The last stage the run reached. */
  stage: string;
}

/** SupplierSyncRun.report of a stock run: `{ stock: {...} }`. */
export function buildStockReport(
  meta: StockReportMeta,
  stats: StockRunStats,
): Record<string, unknown> {
  return {
    [REPORT_KEY_STOCK]: {
      v: 1,
      meta: { ...meta, warehouses: [...meta.warehouses] },
      warehouses: Object.fromEntries(
        Object.entries(stats.warehouses).map(([w, s]) => [
          w,
          { rows: s.rows, matched: s.matched },
        ]),
      ),
      merge: { ...stats.merge },
      unmatched: stats.unmatched,
      ledger_variants: stats.ledger_variants,
      matched_variants: stats.matched_variants,
      changes: { ...stats.changes },
      shop: { ...stats.shop },
      guards: {
        blocking: [...stats.guards.blocking],
        accepted: [...stats.guards.accepted],
      },
      index_products: stats.index_products,
      revalidated: stats.revalidated,
    },
  };
}

/** Bytes of a report as stored (JSON text). */
export const reportBytes = (report: Record<string, unknown>): number =>
  Buffer.byteLength(JSON.stringify(report), 'utf8');
