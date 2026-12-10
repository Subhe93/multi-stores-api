import {
  RUN_KIND_CATALOG,
  RUN_KIND_IMPORT,
  RUN_MODE_APPLY,
  RUN_MODE_DRY_RUN,
  storedRunTrigger,
} from '../supplier-sync.constants';
import { RETENTION } from './maintenance.types';

// What the retention pass of the runner may remove
// (plans/namez-business/PHASE4-DESIGN.md, 8.2). Pure: the pass reads a
// connection's run rows (scalar columns and options only) and asks these
// functions; the cut-offs are in maintenance.types.ts (RETENTION).

/** One run row as the rules read it. */
export interface RetentionRun {
  id: string;
  kind: string;
  mode: string;
  status: string;
  created_at: Date;
  /** The report is still stored (report_bytes set, not pruned). */
  has_report: boolean;
  options: unknown;
}

const ACTIVE = new Set(['QUEUED', 'RUNNING']);

/**
 * A whole successful read of the supplier: the baseline of the list stop
 * and of the missing sweep (runs/dry-run.executor.ts, previousWholeRead).
 */
export function isWholeRead(run: RetentionRun): boolean {
  if (run.status !== 'SUCCEEDED') return false;
  if (run.kind !== RUN_KIND_IMPORT && run.kind !== RUN_KIND_CATALOG) return false;
  const o =
    run.options && typeof run.options === 'object' && !Array.isArray(run.options)
      ? (run.options as Record<string, unknown>)
      : {};
  if (typeof o.model_limit === 'number' && o.model_limit > 0) return false;
  if (run.mode === RUN_MODE_APPLY && o.source === 'ledger') return false;
  return true;
}

const newestFirst = (runs: readonly RetentionRun[]): RetentionRun[] =>
  [...runs].sort(
    (a, b) => b.created_at.getTime() - a.created_at.getTime() || (a.id < b.id ? 1 : -1),
  );

/** Ids every rule keeps whatever their age (section 8.2, "always kept"). */
export interface KeptRuns {
  /** Reports never pruned. */
  reports: Set<string>;
  /** Runs whose issues are never deleted. */
  issues: Set<string>;
  /** Run rows never deleted. */
  rows: Set<string>;
}

/**
 * The "always kept" sets of one connection. `named` are the run ids a
 * schedule row names (last_run_id, last_ok_run_id).
 */
export function keptRuns(
  runs: readonly RetentionRun[],
  named: Iterable<string | null | undefined>,
): KeptRuns {
  const sorted = newestFirst(runs);
  const reports = new Set<string>();
  const issues = new Set<string>();
  const rows = new Set<string>();

  // The newest reports, the newest runs' issues, the newest rows.
  sorted
    .filter((r) => r.has_report)
    .slice(0, RETENTION.report_keep_newest)
    .forEach((r) => reports.add(r.id));
  sorted.slice(0, RETENTION.issue_keep_newest_runs).forEach((r) => issues.add(r.id));
  sorted.slice(0, RETENTION.run_keep_newest).forEach((r) => rows.add(r.id));

  // The last successful run of each kind, and the last successful dry run
  // of each kind (the basis an apply is allowed on).
  const lastOk = new Map<string, string>();
  const lastDry = new Map<string, string>();
  for (const r of sorted) {
    if (r.status !== 'SUCCEEDED') continue;
    if (!lastOk.has(r.kind)) lastOk.set(r.kind, r.id);
    if (r.mode === RUN_MODE_DRY_RUN && !lastDry.has(r.kind)) lastDry.set(r.kind, r.id);
  }
  const whole = sorted.find(isWholeRead);
  const always = [
    ...lastOk.values(),
    ...lastDry.values(),
    ...(whole ? [whole.id] : []),
  ];
  for (const id of always) {
    reports.add(id);
    rows.add(id);
  }
  for (const id of named) {
    if (typeof id === 'string' && id) {
      rows.add(id);
      reports.add(id);
    }
  }
  // A run in progress is never touched.
  for (const r of runs) {
    if (ACTIVE.has(r.status)) {
      rows.add(r.id);
      reports.add(r.id);
      issues.add(r.id);
    }
  }
  return { reports, issues, rows };
}

/** Reports to remove: 30 days, 14 for a clean scheduled run. */
export function reportsToPrune(
  runs: readonly RetentionRun[],
  kept: KeptRuns,
  now: Date,
): string[] {
  const general = now.getTime() - RETENTION.report_ms;
  const clean = now.getTime() - RETENTION.report_clean_scheduled_ms;
  return newestFirst(runs)
    .reverse()
    .filter((r) => {
      if (!r.has_report || kept.reports.has(r.id) || ACTIVE.has(r.status)) return false;
      const t = r.created_at.getTime();
      if (t < general) return true;
      return (
        r.status === 'SUCCEEDED' &&
        storedRunTrigger(r.options) === 'schedule' &&
        t < clean
      );
    })
    .map((r) => r.id);
}

/** Cut-offs of the issue rule: INFO 14 days, WARN and ERROR 90 days. */
export function issueCutoffs(now: Date): { info: Date; other: Date } {
  return {
    info: new Date(now.getTime() - RETENTION.issue_info_ms),
    other: new Date(now.getTime() - RETENTION.issue_other_ms),
  };
}

/** Runs whose issues may be looked at (old enough for the INFO rule, not kept). */
export function issueRunsToScan(
  runs: readonly RetentionRun[],
  kept: KeptRuns,
  now: Date,
): string[] {
  const { info } = issueCutoffs(now);
  return newestFirst(runs)
    .reverse()
    .filter((r) => !kept.issues.has(r.id) && r.created_at.getTime() < info.getTime())
    .map((r) => r.id);
}

/** Run rows to delete: 400 days, outside every kept set. */
export function runsToDelete(
  runs: readonly RetentionRun[],
  kept: KeptRuns,
  now: Date,
): string[] {
  const cut = now.getTime() - RETENTION.run_ms;
  return newestFirst(runs)
    .reverse()
    .filter(
      (r) =>
        !kept.rows.has(r.id) &&
        !ACTIVE.has(r.status) &&
        r.created_at.getTime() < cut,
    )
    .map((r) => r.id);
}

/**
 * A MISSING ledger variant 180 days after it was last seen, and only when
 * its shop variant is gone or inactive.
 */
export function missingVariantDeletable(
  ledger: { state: string; last_seen_at: Date; variant_id: string | null },
  shop: { is_active: boolean } | null,
  now: Date,
): boolean {
  if (ledger.state !== 'MISSING') return false;
  if (ledger.last_seen_at.getTime() >= now.getTime() - RETENTION.missing_variant_ms) {
    return false;
  }
  if (ledger.variant_id === null) return true;
  return shop === null || shop.is_active === false;
}

/**
 * The rows of a connection whose store no longer exists go 30 days after
 * the connection last changed (the runner removes the login and disables
 * the connection as soon as it sees the store gone, which stamps
 * `updated_at`). A store row that still exists is never an orphan.
 */
export function isOrphanConnection(
  input: { store_exists: boolean; updated_at: Date },
  now: Date,
): boolean {
  if (input.store_exists) return false;
  return input.updated_at.getTime() < now.getTime() - RETENTION.orphan_store_ms;
}
