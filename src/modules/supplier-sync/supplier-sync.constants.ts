// Constants of the supplier_sync app, phase 1
// (plans/namez-business/PHASE1-DESIGN.md), of the move to the supplier's
// official client API (plans/namez-business/WSCLIENTS-CONNECTOR-DESIGN.md)
// and of the import writer (plans/namez-business/PHASE2-DESIGN.md: the run
// mode APPLY, its options and the limits the API checks before it queues).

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

// One kind, two modes: a dry run writes the ledger only, an apply also
// writes shop products (in the runner process, never in the API).
export const RUN_KIND_IMPORT = 'IMPORT' as const;
export const RUN_MODE_DRY_RUN = 'DRY_RUN' as const;
export const RUN_MODE_APPLY = 'APPLY' as const;
export const RUN_MODES = [RUN_MODE_DRY_RUN, RUN_MODE_APPLY] as const;
export type RunMode = (typeof RUN_MODES)[number];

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
/** Apply runs one connection may queue in 24 hours. */
export const MAX_APPLY_RUNS_PER_DAY = 6;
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
  /**
   * Platform category every imported product is filed under. Null until the
   * owner chose one; an apply is refused without it. Optional in the type
   * only until the resolver of the stored config fills both import settings.
   */
  platform_category_id?: string | null;
  /** Pause between two model transactions of an apply, in ms. */
  write_pause_ms?: number;
}

export interface RunOptions {
  outlet: OutletMode;
  langs: string[];
  model_limit: number | null;
  /** Read the stock of the chosen warehouses (counted, not stored). */
  stock_check: boolean;
}

// -- Import writer: run options (PHASE2-DESIGN 9.1) ---------------------------

/** 'fetch': read the supplier, then write. 'ledger': write from the ledger only. */
export const APPLY_SOURCES = ['fetch', 'ledger'] as const;
export type ApplySource = (typeof APPLY_SOURCES)[number];
export const IMAGE_MODES = ['none', 'supplier_url'] as const;
export type ImageMode = (typeof IMAGE_MODES)[number];
export const PUBLISH_MODES = ['never', 'when_ready'] as const;
export type PublishMode = (typeof PUBLISH_MODES)[number];
/** Values of SupplierModel.origin a run may be limited to. */
export const SUPPLIER_ORIGINS = ['roly', 'stamina'] as const;
export type SupplierOrigin = (typeof SUPPLIER_ORIGINS)[number];

/** Most model codes one run may name (the allowlist). */
export const MAX_MODEL_CODES = 200;
export const MODEL_CODE_MAX = 64;
/** Largest allowlist that may use supplier image addresses. */
export const IMAGE_PILOT_MAX_MODELS = 50;
/** Largest allowlist while the connector's shapes are still 'documented'. */
export const SHAPES_UNVERIFIED_MAX_MODELS = 50;
/** An apply needs a successful dry run of the connection not older than this. */
export const DRY_RUN_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** `source: 'ledger'` needs a whole successful read not older than this. */
export const LEDGER_MAX_AGE_MS = 48 * 60 * 60 * 1000;

export const DEFAULT_WRITE_PAUSE_MS = 50;
export const MIN_WRITE_PAUSE_MS = 0;
export const MAX_WRITE_PAUSE_MS = 2_000;

/**
 * The options of the import writer. They are stored on the run row next to
 * the fetch options (RunOptions), for a dry run too: its preview is planned
 * with the same options the apply will use.
 */
export interface ApplyOptions {
  source: ApplySource;
  /** The allowlist; null = every model of the ledger. */
  model_codes: string[] | null;
  origin: SupplierOrigin | null;
  image_mode: ImageMode;
  publish: PublishMode;
  refresh_text: boolean;
}

export const DEFAULT_APPLY_OPTIONS: Readonly<ApplyOptions> = Object.freeze({
  source: 'fetch',
  model_codes: null,
  origin: null,
  image_mode: 'none',
  publish: 'never',
  refresh_text: false,
});

/** Everything stored in SupplierSyncRun.options, without `queued`. */
export type ApplyRunOptions = RunOptions & ApplyOptions;

const pick = <T extends string>(
  value: unknown,
  list: readonly T[],
  fallback: T,
): T =>
  typeof value === 'string' && (list as readonly string[]).includes(value)
    ? (value as T)
    : fallback;

/** Model codes as a run stores them: trimmed, distinct, bounded. */
export function normalizeModelCodes(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const out = new Set<string>();
  for (const v of raw) {
    if (typeof v !== 'string') continue;
    const code = v.trim();
    if (!code || code.length > MODEL_CODE_MAX) continue;
    out.add(code);
    if (out.size >= MAX_MODEL_CODES) break;
  }
  return out.size ? [...out] : null;
}

/**
 * The stored (or requested) import options with every default filled in.
 * Lenient, never throws: an unknown value is the default. The API refuses
 * bad values before it queues (code SUPPLIER_RUN_OPTIONS_INVALID); this is
 * the reader of what is already stored.
 */
export function resolveApplyOptions(raw: unknown): ApplyOptions {
  const o = (
    raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  ) as Record<string, unknown>;
  return {
    source: pick(o.source, APPLY_SOURCES, DEFAULT_APPLY_OPTIONS.source),
    model_codes: normalizeModelCodes(o.model_codes),
    origin:
      typeof o.origin === 'string' &&
      (SUPPLIER_ORIGINS as readonly string[]).includes(o.origin)
        ? (o.origin as SupplierOrigin)
        : null,
    image_mode: pick(
      o.image_mode,
      IMAGE_MODES,
      DEFAULT_APPLY_OPTIONS.image_mode,
    ),
    publish: pick(o.publish, PUBLISH_MODES, DEFAULT_APPLY_OPTIONS.publish),
    refresh_text: o.refresh_text === true,
  };
}

/**
 * What the API records under `options.queued` when it queues a run. The
 * first four keys exist since the connector move (runs/missing-sweep.ts
 * reads them); the rest is written for every run queued from phase 2 on.
 * An apply executes from this record, never from the live connection row
 * (a settings save is refused while a run is queued or running).
 */
export interface QueuedSettings {
  environment: string;
  brand: string;
  price_base: string;
  price_tier: string;
  include_outlet: boolean;
  source_langs: string[];
  /** Null on a dry run queued before the owner chose one. */
  platform_category_id: string | null;
  write_pause_ms: number;
  /** The connector's shapes source when the run was queued. */
  shapes_source: string;
  /**
   * `source: 'ledger'`: the whole successful production read the run writes
   * from. `source: 'fetch'`: null, the run is its own read.
   */
  ledger_run_id: string | null;
  /** Apply only: the dry run whose preview allowed it. */
  dry_run_id: string | null;
}

/** `options.queued` of a run row; null when a phase 2 key is missing. */
export function storedQueuedSettings(
  rawOptions: unknown,
): QueuedSettings | null {
  if (!rawOptions || typeof rawOptions !== 'object') return null;
  const q = (rawOptions as Record<string, unknown>).queued;
  if (!q || typeof q !== 'object' || Array.isArray(q)) return null;
  const o = q as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === 'string' && v ? v : null);
  const environment = text(o.environment);
  const brand = text(o.brand);
  if (environment === null || brand === null) return null;
  if (typeof o.include_outlet !== 'boolean') return null;
  if (
    !Array.isArray(o.source_langs) ||
    !o.source_langs.length ||
    !o.source_langs.every((l) => typeof l === 'string')
  ) {
    return null;
  }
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
    price_base: text(o.price_base) ?? '',
    price_tier: text(o.price_tier) ?? '',
    include_outlet: o.include_outlet,
    source_langs: o.source_langs.slice(0, 2),
    platform_category_id: text(o.platform_category_id),
    write_pause_ms: pause,
    shapes_source: text(o.shapes_source) ?? 'documented',
    ledger_run_id: text(o.ledger_run_id),
    dry_run_id: text(o.dry_run_id),
  };
}

// -- Import writer: coded refusals of the owner routes ------------------------

/**
 * Why the API does not queue an apply (PHASE2-DESIGN 9.2). Each is answered
 * as `{ code, message }`; the dashboard has a friendly text per code.
 */
export const APPLY_REFUSAL_CODES = [
  'SUPPLIER_NOT_VERIFIED',
  'SUPPLIER_ENV_DEVELOPMENT',
  'SUPPLIER_PLATFORM_CATEGORY_REQUIRED',
  'SUPPLIER_DRY_RUN_REQUIRED',
  // `source: 'ledger'` without a whole successful production read in 48 h.
  'SUPPLIER_LEDGER_STALE',
  'SUPPLIER_SHAPES_UNVERIFIED',
  'SUPPLIER_IMAGE_MODE_REFUSED',
  'SUPPLIER_RUN_OPTIONS_INVALID',
  'SUPPLIER_RUN_ACTIVE',
  'SUPPLIER_RUN_LIMIT',
] as const;
export type ApplyRefusalCode = (typeof APPLY_REFUSAL_CODES)[number];

/** Coded refusals of the models and categories routes (PHASE2-DESIGN 17). */
export const MAPPING_ERROR_CODES = [
  'SUPPLIER_MODEL_NOT_FOUND',
  // Exclude / include / unlock while a run of the connection is active.
  'SUPPLIER_RUN_ACTIVE',
  'SUPPLIER_LOCK_FIELD_INVALID',
  'SUPPLIER_CATEGORY_NOT_FOUND',
  'SUPPLIER_CATEGORY_MODE_INVALID',
  // MAPPED without a collection, or a collection of another store.
  'SUPPLIER_COLLECTION_NOT_FOUND',
] as const;
export type MappingErrorCode = (typeof MAPPING_ERROR_CODES)[number];

// -- Sync process (PHASE2-DESIGN 11, 13) --------------------------------------

/** Env flag of the loop mode: the runner loops only when it is exactly 'on'. */
export const SYNC_WORKER_ENV = 'SUPPLIER_SYNC_WORKER';
export const SYNC_WORKER_ON = 'on';
/** Job name of the runner's beacon row (OpsJobTick.job). */
export const SYNC_JOB_NAME = 'supplier_sync';
/** Wait between two passes of the loop. */
export const SYNC_LOOP_WAIT_MS = 10_000;
/** The orphan-login sweep runs at most this often in loop mode. */
export const SYNC_ORPHAN_SWEEP_MS = 5 * 60 * 1000;
/** The dashboard shows "sync process not running" past this age of the beacon. */
export const SYNC_PROCESS_SEEN_WINDOW_MS = 120_000;
