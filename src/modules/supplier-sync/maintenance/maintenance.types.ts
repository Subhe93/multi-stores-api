// Contracts of the retention pass of the runner
// (plans/namez-business/PHASE4-DESIGN.md, section 8). Runs in the runner
// process only, at most once in 24 h, only on an idle pass, and stops as
// soon as a run is queued. Deletes only rows of this app's own tables.

/** Maintenance runs at most this often in one process (stamp in memory). */
export const MAINTENANCE_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Ids selected per delete statement. */
export const MAINTENANCE_DELETE_BATCH = 500;
/** Run reports nulled per statement (large JSON values). */
export const MAINTENANCE_REPORT_BATCH = 100;
export const MAINTENANCE_PAUSE_MS = 200;
/** Per pass, whichever comes first; the rest waits for the next day. */
export const MAINTENANCE_MAX_ROWS = 20_000;
export const MAINTENANCE_MAX_MS = 60_000;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Cut-offs of section 8.2. */
export const RETENTION = Object.freeze({
  report_ms: 30 * DAY_MS,
  /** A scheduled run that ended SUCCEEDED. */
  report_clean_scheduled_ms: 14 * DAY_MS,
  /** Newest reports of a connection always kept. */
  report_keep_newest: 10,
  issue_info_ms: 14 * DAY_MS,
  issue_other_ms: 90 * DAY_MS,
  /** Issues of the newest runs of a connection always kept. */
  issue_keep_newest_runs: 10,
  run_ms: 400 * DAY_MS,
  /** Newest run rows of a connection always kept. */
  run_keep_newest: 50,
  /** MISSING ledger variants, after last_seen_at, when the shop variant is gone or inactive. */
  missing_variant_ms: 180 * DAY_MS,
  /** Rows of a store that no longer exists, after the runner first saw it gone. */
  orphan_store_ms: 30 * DAY_MS,
});

/**
 * The only Prisma delegates a maintenance file may delete from (a static
 * spec asserts the list). `store`, `product`, `productVariant` are read only.
 */
export const MAINTENANCE_DELETE_DELEGATES = [
  'supplierSyncRun',
  'supplierSyncIssue',
  'supplierVariant',
  'supplierModel',
  'supplierCategoryMap',
  'supplierAutoCollection',
  'supplierSyncSchedule',
  'supplierConnection',
] as const;
export type MaintenanceDelegate = (typeof MAINTENANCE_DELETE_DELEGATES)[number];

/** Counts of one pass (logged with logJobTick; counts only). */
export interface MaintenanceCounts {
  reports_pruned: number;
  issues_deleted: number;
  runs_deleted: number;
  missing_variants_deleted: number;
  orphan_rows_deleted: number;
  /** Why the pass ended early: 'run_queued' | 'max_rows' | 'max_time' | 'signal' | null. */
  stopped: string | null;
  ms: number;
}

export const emptyMaintenanceCounts = (): MaintenanceCounts => ({
  reports_pruned: 0,
  issues_deleted: 0,
  runs_deleted: 0,
  missing_variants_deleted: 0,
  orphan_rows_deleted: 0,
  stopped: null,
  ms: 0,
});

/** The retention pass as the runner loop (and `--maintain`) calls it. */
export abstract class SupplierMaintenancePort {
  abstract run(now: Date, signal: AbortSignal): Promise<MaintenanceCounts>;
}
