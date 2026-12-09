// Constants of the supplier_sync app, phase 1
// (plans/namez-business/PHASE1-DESIGN.md) and of the move to the supplier's
// official client API (plans/namez-business/WSCLIENTS-CONNECTOR-DESIGN.md).

export const SUPPLIER_SYNC_APP_KEY = 'supplier_sync' as const;

export const CONNECTION_STATUSES = [
  'UNVERIFIED',
  'ACTIVE',
  'NEEDS_RECONNECT',
  'DISABLED',
] as const;
export type ConnectionStatus = (typeof CONNECTION_STATUSES)[number];

export const RUN_STATUSES = [
  'QUEUED',
  'RUNNING',
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export const ACTIVE_RUN_STATUSES: RunStatus[] = ['QUEUED', 'RUNNING'];

// Phase 1 accepts exactly this pair.
export const RUN_KIND_IMPORT = 'IMPORT' as const;
export const RUN_MODE_DRY_RUN = 'DRY_RUN' as const;

export const ISSUE_LEVELS = ['INFO', 'WARN', 'ERROR'] as const;
export type IssueLevel = (typeof ISSUE_LEVELS)[number];

// Every catalogue row says whether it is an outlet item, so one pass is
// enough: outlet rows are either left out or kept.
export const OUTLET_MODES = ['exclude', 'include'] as const;
export type OutletMode = (typeof OUTLET_MODES)[number];

/** Lease of save / verify / remove on the connection row. */
export const CONNECTION_LEASE_MS = 60_000;
/** Shortest time between two Verify calls of the same saved login. */
export const VERIFY_COOLDOWN_MS = 30_000;

// -- Call budget (plan 3.4, design 2.2) ---------------------------------------
export const DEFAULT_PAUSE_MS = 1_000;
export const MIN_PAUSE_MS = 250;
export const MAX_PAUSE_MS = 10_000;
export const RETRY_WAITS_MS = [2_000, 8_000, 30_000] as const;
/** Wait before the single retry of an answer the supplier calls "wrong request". */
export const WRONG_REQUEST_RETRY_WAIT_MS = 8_000;
export const MAX_RETRY_AFTER_MS = 120_000;
export const MAX_FAILURE_STREAK = 5;
export const MAX_CALLS_PER_RUN = 400;
/** Calls kept free for retries when a run's planned calls are checked. */
export const CALL_RETRY_RESERVE = 20;

export const DEFAULT_DETAIL_BATCH = 25;
export const MAX_DETAIL_BATCH = 50;
export const MAX_MODEL_LIMIT = 5_000;

// -- Runs ---------------------------------------------------------------------
export const MAX_DRY_RUNS_PER_DAY = 6;
export const RUN_HEARTBEAT_MS = 15_000;
export const RUN_STALE_MS = 90_000;
export const RUN_MAX_ATTEMPTS = 3;
/** The dashboard shows "runner not running" past this age of the last heartbeat. */
export const RUNNER_SEEN_WINDOW_MS = 120_000;

// -- Report and issues --------------------------------------------------------
export const REPORT_MAX_BYTES = 256 * 1024;
export const CURSOR_MAX_BYTES = 256 * 1024;
export const MAX_ISSUES_PER_RUN = 500;
export const ISSUE_MESSAGE_MAX = 500;
export const RUN_ERROR_MAX = 2_000;
export const SAMPLE_TEXT_MAX = 200;

export const PRICE_BASES = ['confidential', 'customer'] as const;
export type PriceBase = (typeof PRICE_BASES)[number];
export const PRICE_TIERS = ['box', 'pack', 'unit'] as const;
export type PriceTier = (typeof PRICE_TIERS)[number];
export const FETCH_MODES = ['batched', 'brand_stream'] as const;
export type FetchMode = (typeof FETCH_MODES)[number];
/** Most warehouses one connection may count as stock. */
export const MAX_WAREHOUSES = 4;

/** SupplierConnection.config with every default filled in. */
export interface ConnectionConfig {
  /** 'production' | 'development' for the WSCLIENTS connector. */
  environment: string;
  /** 'roly' | 'stamina' | 'roly_stamina' (stored as `catalog` before). */
  brand: string;
  include_outlet: boolean;
  source_langs: string[];
  /** Warehouse codes whose stock is summed. */
  warehouses: string[];
  price_base: PriceBase;
  price_tier: PriceTier;
  fetch_mode: FetchMode;
  pause_ms: number;
  detail_batch: number;
}

export interface RunOptions {
  outlet: OutletMode;
  langs: string[];
  model_limit: number | null;
  /** Read the stock of the chosen warehouses (counted, not stored). */
  stock_check: boolean;
}
