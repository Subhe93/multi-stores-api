import type { Prisma } from '@prisma/client';
import type { StockAbsentMeans } from '../connectors/supplier-connector';
import {
  DEFAULT_WRITE_PAUSE_MS,
  MAX_WAREHOUSES,
  MAX_WRITE_PAUSE_MS,
  MIN_WRITE_PAUSE_MS,
  type IssueLevel,
  type RunTrigger,
} from '../supplier-sync.constants';

// Contracts of the STOCK run (plans/namez-business/PHASE4-DESIGN.md,
// sections 3 and 4): constants, the shapes every part exchanges, the run's
// options and queued settings, the ports of the two writers and of the
// executor, and the `stock` block of the storefront facts answer.
//
// Never in a storefront answer, a log line, a mail or an issue text: a
// stock quantity of a warehouse (`stock_detail`), the `state` words, a cost.

// =============================================================================
// 1. Constants
// =============================================================================

/** An absurd number must not reach a public page: capped and counted. */
export const STOCK_QTY_CAP = 9_999_999;
/** An incoming date further ahead than this is dropped and counted. */
export const STOCK_INCOMING_MAX_DAYS = 400;
/** `state` is kept per warehouse at most this long, and never shown. */
export const STOCK_STATE_MAX = 32;
/** Ledger variants read per page in the diff stage. */
export const STOCK_LEDGER_PAGE = 2_000;
/** Changed ledger rows per UPDATE ... FROM (VALUES ...) statement. */
export const STOCK_LEDGER_CHUNK = 400;
/** Models per shop batch (one Product read, one ProductVariant read). */
export const STOCK_SHOP_BATCH_MODELS = 25;

/** Default and bounds of `stale_after_h` (PHASE4-DESIGN 3.8). */
export const STOCK_STALE_AFTER_H_DEFAULT = 120;
export const STOCK_STALE_AFTER_H_MIN = 24;
export const STOCK_STALE_AFTER_H_MAX = 720;

// Guards (PHASE4-DESIGN 3.5).
/** A warehouse answering fewer than this share of its last good count stops the run. */
export const STOCK_ANSWER_SHORT_SHARE = 0.5;
/** STOCK_ANSWER_SHORT is not judged when the last count was under this. */
export const STOCK_ANSWER_SHORT_MIN_BASELINE = 50;
/** Fewer than this share of active ledger variants matched stops the run ... */
export const STOCK_MATCH_LOW_SHARE = 0.5;
/** ... but only when the last good run matched at least this share. */
export const STOCK_MATCH_LOW_BASELINE_SHARE = 0.8;
/** More than this share of variants with stock going to zero / unknown stops the run ... */
export const STOCK_ZERO_SHARE = 0.4;
/** ... but only when at least this many variants had stock. */
export const STOCK_ZERO_SHARE_MIN_VARIANTS = 100;

/** Report key of the stock block in SupplierSyncRun.report. */
export const REPORT_KEY_STOCK = 'stock';

// =============================================================================
// 2. Issue and guard codes
// =============================================================================

export const STOCK_ISSUE_CODES = [
  // A negative `onhand` counted as 0 (count only).
  'STOCK_NEGATIVE',
  // Rows exist for the sku but no `onhand` is readable: unknown.
  'STOCK_UNPARSED',
  // The same sku twice in one warehouse answer: the first row is kept.
  'STOCK_DUPLICATE_ROW',
  // A quantity above STOCK_QTY_CAP.
  'STOCK_CAPPED',
  // An incoming date more than STOCK_INCOMING_MAX_DAYS ahead.
  'STOCK_INCOMING_FAR',
  // The owner switched stock tracking off for the product (once per model).
  'STOCK_TRACKING_OFF',
  // Guards: the run stops before the first write.
  'STOCK_ANSWER_EMPTY',
  'STOCK_ANSWER_SHORT',
  'STOCK_MATCH_LOW',
  'STOCK_ZERO_SHARE',
  // Shared with phase 2 (same code, same dashboard text).
  'GUARD_APP_OFF',
  'GUARD_STORE_UNREADABLE',
  'GUARD_ENV_DEVELOPMENT',
  'WRITE_LOCK_TIMEOUT',
  'WRITE_FAILED',
] as const;
export type StockIssueCode = (typeof STOCK_ISSUE_CODES)[number];

export const STOCK_ISSUE_LEVEL: Readonly<Record<StockIssueCode, IssueLevel>> = {
  STOCK_NEGATIVE: 'WARN',
  STOCK_UNPARSED: 'WARN',
  STOCK_DUPLICATE_ROW: 'INFO',
  STOCK_CAPPED: 'WARN',
  STOCK_INCOMING_FAR: 'INFO',
  STOCK_TRACKING_OFF: 'INFO',
  STOCK_ANSWER_EMPTY: 'ERROR',
  STOCK_ANSWER_SHORT: 'ERROR',
  STOCK_MATCH_LOW: 'ERROR',
  STOCK_ZERO_SHARE: 'ERROR',
  GUARD_APP_OFF: 'ERROR',
  GUARD_STORE_UNREADABLE: 'ERROR',
  GUARD_ENV_DEVELOPMENT: 'ERROR',
  WRITE_LOCK_TIMEOUT: 'WARN',
  WRITE_FAILED: 'ERROR',
};

/** Guards that stop a stock run (a subset of the issue codes). */
export const STOCK_GUARD_CODES = [
  'STOCK_ANSWER_EMPTY',
  'STOCK_ANSWER_SHORT',
  'STOCK_MATCH_LOW',
  'STOCK_ZERO_SHARE',
  'GUARD_APP_OFF',
  'GUARD_STORE_UNREADABLE',
  'GUARD_ENV_DEVELOPMENT',
] as const satisfies readonly StockIssueCode[];
export type StockGuardCode = (typeof STOCK_GUARD_CODES)[number];

/** The three share guards a manual run's `accept_guard` downgrades to WARN. */
export const STOCK_ACCEPTABLE_GUARDS = [
  'STOCK_ANSWER_SHORT',
  'STOCK_MATCH_LOW',
  'STOCK_ZERO_SHARE',
] as const satisfies readonly StockGuardCode[];

// =============================================================================
// 3. Run options and queued settings
// =============================================================================

/** Options of a STOCK run as stored in SupplierSyncRun.options (next to `queued`). */
export interface StockRunOptions {
  /** Manual runs only: the three share guards become WARN for this run. */
  accept_guard: boolean;
  trigger: RunTrigger;
}

export const DEFAULT_STOCK_OPTIONS: Readonly<StockRunOptions> = Object.freeze({
  accept_guard: false,
  trigger: 'manual',
});

/** Lenient reader of stored (or requested) STOCK options; never throws. */
export function resolveStockOptions(raw: unknown): StockRunOptions {
  const o = (
    raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  ) as Record<string, unknown>;
  const trigger: RunTrigger = o.trigger === 'schedule' ? 'schedule' : 'manual';
  return {
    // A scheduled run never carries it, whatever the row says.
    accept_guard: o.accept_guard === true && trigger === 'manual',
    trigger,
  };
}

/**
 * What the API (or the scheduler) records under `options.queued` of a STOCK
 * run. The run executes from this record, never from the live connection
 * row (R3).
 */
export interface StockQueuedSettings {
  environment: string;
  brand: string;
  /** Warehouse codes in the stored order, 1 to MAX_WAREHOUSES. */
  warehouses: string[];
  /** The connector's capability when the run was queued. */
  stock_absent_means: StockAbsentMeans;
  stale_after_h: number;
  write_pause_ms: number;
  /** The connector's shapes source when the run was queued. */
  shapes_source: string;
  /** Apply only: the stock dry run that allowed a manual apply. */
  dry_run_id: string | null;
}

/** Bounds `stale_after_h`; anything unreadable is the default. */
export function clampStaleAfterH(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    return STOCK_STALE_AFTER_H_DEFAULT;
  }
  return Math.min(
    STOCK_STALE_AFTER_H_MAX,
    Math.max(STOCK_STALE_AFTER_H_MIN, Math.floor(v)),
  );
}

/** `options.queued` of a STOCK run row; null when a key is missing. */
export function storedStockQueued(
  rawOptions: unknown,
): StockQueuedSettings | null {
  if (!rawOptions || typeof rawOptions !== 'object') return null;
  const q = (rawOptions as Record<string, unknown>).queued;
  if (!q || typeof q !== 'object' || Array.isArray(q)) return null;
  const o = q as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === 'string' && v ? v : null);
  const environment = text(o.environment);
  const brand = text(o.brand);
  if (environment === null || brand === null) return null;
  if (!Array.isArray(o.warehouses)) return null;
  const warehouses: string[] = [];
  for (const w of o.warehouses) {
    if (typeof w !== 'string' || !w || w.length > 16) continue;
    if (!warehouses.includes(w)) warehouses.push(w);
  }
  if (!warehouses.length || warehouses.length > MAX_WAREHOUSES) return null;
  const pause =
    typeof o.write_pause_ms === 'number' && Number.isFinite(o.write_pause_ms)
      ? Math.min(
          MAX_WRITE_PAUSE_MS,
          Math.max(MIN_WRITE_PAUSE_MS, Math.floor(o.write_pause_ms)),
        )
      : DEFAULT_WRITE_PAUSE_MS;
  return {
    environment,
    brand,
    warehouses,
    // Only an explicit 'zero' turns absence into zero.
    stock_absent_means: o.stock_absent_means === 'zero' ? 'zero' : 'unknown',
    stale_after_h: clampStaleAfterH(o.stale_after_h),
    write_pause_ms: pause,
    shapes_source: text(o.shapes_source) ?? 'documented',
    dry_run_id: text(o.dry_run_id),
  };
}

// =============================================================================
// 4. Merge, diff and the ledger columns
// =============================================================================

/** One warehouse's row of a sku, as kept in SupplierVariant.stock_detail. */
export interface StockDetailEntry {
  onhand: number | null;
  /** 'YYYY-MM-DD' or null. */
  incoming: string | null;
  incoming_qty: number | null;
  /** At most STOCK_STATE_MAX characters; kept, never shown. */
  state: string | null;
}

/** SupplierVariant.stock_detail: warehouse code -> its row. */
export type StockDetail = Record<string, StockDetailEntry>;

/** The merged answer of all chosen warehouses for one sku (stock-merge.ts). */
export interface MergedStock {
  /** Sum of the numeric `onhand` values; null when none is readable. */
  qty: number | null;
  detail: StockDetail;
  /** Earliest date today or later (store time zone), or null. */
  incoming_on: string | null;
  /** Sum of `incoming_qty` of the warehouses naming exactly that date. */
  incoming_qty: number | null;
}

/** Counters of one merge; counts only. */
export interface StockMergeCounters {
  negative: number;
  unparsed: number;
  duplicate_rows: number;
  capped: number;
  incoming_past_dropped: number;
  incoming_far_dropped: number;
}

export interface StockMergeResult {
  by_sku: Map<string, MergedStock>;
  /** Rows each warehouse answered (the STOCK_ANSWER_SHORT baseline). */
  rows_by_warehouse: Record<string, number>;
  counters: StockMergeCounters;
}

/** Columns the stock run reads of a ledger variant (diff stage). */
export const STOCK_LEDGER_SELECT = {
  id: true,
  supplier_sku: true,
  model_code: true,
  state: true,
  variant_id: true,
  stock_qty: true,
  stock_detail: true,
  stock_incoming_on: true,
  stock_incoming_qty: true,
  stock_absent_since: true,
  stock_changed_at: true,
} as const satisfies Prisma.SupplierVariantSelect;

export type StockLedgerRow = Prisma.SupplierVariantGetPayload<{
  select: typeof STOCK_LEDGER_SELECT;
}>;

/**
 * The next stored stock of one ledger variant. Only rows whose stock
 * columns change are written; `state`, `missing_count`, `source_hash` and
 * `last_seen_run_id` are never part of a stock write.
 */
export interface StockLedgerChange {
  supplier_sku: string;
  model_code: string;
  stock_qty: number | null;
  stock_detail: StockDetail | null;
  stock_incoming_on: string | null;
  stock_incoming_qty: number | null;
  stock_absent_since: Date | null;
  stock_changed_at: Date;
}

/**
 * Known = a number exists and the sku was not absent for longer than the
 * stale limit (PHASE4-DESIGN 3.4). The one definition the shop writer and
 * the facts read share.
 */
export function isStockKnown(
  row: {
    stock_qty: number | null;
    stock_absent_since: Date | null;
  },
  staleAfterH: number,
  now: Date,
): boolean {
  if (row.stock_qty === null) return false;
  if (!row.stock_absent_since) return true;
  return (
    now.getTime() - row.stock_absent_since.getTime() <=
    clampStaleAfterH(staleAfterH) * 3_600_000
  );
}

/** The value the shop variant should hold: the ledger number when known, else null. */
export interface StockShopTarget {
  supplier_sku: string;
  model_code: string;
  /** ProductVariant.id (SupplierVariant.variant_id). */
  variant_id: string;
  target: number | null;
}

// =============================================================================
// 5. Guards
// =============================================================================

export interface StockGuardInput {
  /** Rows per chosen warehouse in this run. */
  rows_by_warehouse: Record<string, number>;
  /** Of the last successful stock run (schedule row `state`); null on the first run. */
  previous: {
    rows_by_warehouse: Record<string, number>;
    /** Share of active ledger variants matched, 0..1. */
    matched_share: number;
    warehouses: string[];
    brand: string;
  } | null;
  warehouses: string[];
  brand: string;
  /** Active ledger variants of the connection, and how many got a row. */
  active_variants: number;
  matched_variants: number;
  /** Variants with stock above zero before the run, and how many go to 0 / unknown. */
  had_stock: number;
  lose_stock: number;
  accept_guard: boolean;
}

export interface StockGuardResult {
  /** Guards that stop the run. */
  blocking: StockGuardCode[];
  /** Share guards downgraded by `accept_guard`. */
  accepted: StockGuardCode[];
}

// =============================================================================
// 6. Run state
// =============================================================================

export const STOCK_STAGES = [
  'token',
  'warehouses',
  'diff',
  'guards',
  'ledger',
  'shop',
  'finalize',
  'report',
] as const;
export type StockStage = (typeof STOCK_STAGES)[number];

/**
 * Resume point. A run that died anywhere before `finalize` starts again at
 * `warehouses` (the diff compares with stored rows, so nothing is written
 * twice). `batch_i` is informative only.
 */
export interface StockCursor {
  stage: StockStage;
  batch_i: number;
}

/** RunStats.stock_run: counts only, never a quantity of a sku. */
export interface StockRunStats {
  warehouses: Record<string, { rows: number; matched: number }>;
  merge: StockMergeCounters;
  /** Answer rows whose sku is not a ledger variant. */
  unmatched: number;
  ledger_variants: number;
  matched_variants: number;
  changes: {
    ledger_rows: number;
    to_known: number;
    to_unknown: number;
    to_zero: number;
    absent_marked: number;
    absent_cleared: number;
  };
  shop: {
    models_read: number;
    models_written: number;
    variants_written: number;
    skipped_tracking_off: number;
    skipped_gone: number;
    lock_timeouts: number;
  };
  guards: { blocking: string[]; accepted: string[] };
  /** Published products whose index rows were rebuilt. */
  index_products: number;
  /** The storefront was flushed once for this run. */
  revalidated: boolean;
  /** Set before the first shop write of a published product (R6). */
  public_pending: boolean;
}

export const emptyStockRunStats = (): StockRunStats => ({
  warehouses: {},
  merge: {
    negative: 0,
    unparsed: 0,
    duplicate_rows: 0,
    capped: 0,
    incoming_past_dropped: 0,
    incoming_far_dropped: 0,
  },
  unmatched: 0,
  ledger_variants: 0,
  matched_variants: 0,
  changes: {
    ledger_rows: 0,
    to_known: 0,
    to_unknown: 0,
    to_zero: 0,
    absent_marked: 0,
    absent_cleared: 0,
  },
  shop: {
    models_read: 0,
    models_written: 0,
    variants_written: 0,
    skipped_tracking_off: 0,
    skipped_gone: 0,
    lock_timeouts: 0,
  },
  guards: { blocking: [], accepted: [] },
  index_products: 0,
  revalidated: false,
  public_pending: false,
});

// =============================================================================
// 7. Ports (bound in the runner module only; the API module never provides them)
// =============================================================================

/** Who a stock write belongs to. Built by the executor from the run row. */
export interface StockWriteScope {
  run_id: string;
  /** RunClaimService.owner(): every transaction re-checks the claim. */
  owner: string;
  connection_id: string;
  store_id: string;
  /** Creator of the run's store: every Product read is scoped by it. */
  creator_id: string;
}

/** Reads and writes the stock columns of the app's own ledger table. */
export abstract class StockLedgerStore {
  /** Ledger variants of the connection after `afterId` (id order), at most `limit`. */
  abstract readPage(
    connectionId: string,
    afterId: string | null,
    limit: number,
  ): Promise<StockLedgerRow[]>;
  /**
   * One chunk (at most STOCK_LEDGER_CHUNK rows) in its own short transaction
   * with the claim check. Returns the rows written.
   */
  abstract writeChunk(
    scope: StockWriteScope,
    changes: StockLedgerChange[],
  ): Promise<number>;
}

export interface StockShopBatchResult {
  models_read: number;
  models_written: number;
  variants_written: number;
  skipped_tracking_off: string[];
  skipped_gone: number;
  lock_timeouts: string[];
  /** Products that are PUBLISHED and had a variant written (index + flush). */
  published_product_ids: string[];
}

/**
 * Writes ProductVariant.stock_quantity of the store's synced variants, one
 * transaction per model, nothing else (PHASE4-DESIGN 3.4).
 */
export abstract class StockShopWriter {
  abstract writeBatch(
    scope: StockWriteScope,
    /** Targets of at most STOCK_SHOP_BATCH_MODELS models. */
    targets: StockShopTarget[],
    opts: { pauseMs: number; signal: AbortSignal },
  ): Promise<StockShopBatchResult>;
}

// The STOCK executor port lives in stock/stock-run-executor.ts (runner
// only): this contract file must not reach the executors, so the API
// program that imports it never loads them.

// =============================================================================
// 8. Storefront: the `stock` block of the supplier facts answer (3.7)
// =============================================================================

export interface SupplierFactsStockVariant {
  known: boolean;
  /** Left out when `show_incoming` is off, the date passed, or the qty is not above 0. */
  incoming?: { date: string; qty: number };
}

/**
 * Optional block of GET /storefront/:slug/supplier/products/:id/facts.
 * Holds NO quantity on hand, no warehouse, no `state`, no cost: the number
 * is the product payload's. Left out when the setting `publish` is off,
 * when no stock run ever succeeded, or when the product has no synced
 * variant.
 */
export interface SupplierFactsStockBlock {
  /** ISO time: end of the last successful STOCK apply. */
  checked_at: string;
  /** `checked_at` older than `stale_after_h`, computed at read time. */
  stale: boolean;
  /** By ProductVariant.id. */
  variants: Record<string, SupplierFactsStockVariant>;
}

// =============================================================================
// 9. Owner route: GET /stock/summary (counts only)
// =============================================================================

export interface StockSummaryView {
  variants: number;
  known: number;
  unknown: number;
  zero: number;
  with_incoming: number;
  /** ISO time of the last good stock read; null before the first one. */
  last_ok_at: string | null;
  stale: boolean;
  stale_after_h: number;
  warehouses: string[];
}
