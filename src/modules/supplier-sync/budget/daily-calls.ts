import type { PrismaService } from '../../../prisma/prisma.service';
import {
  MAX_WAREHOUSES,
  RUN_KIND_CATALOG,
  resolveCallsPerDay,
} from '../supplier-sync.constants';
import {
  PLANNED_CALLS_CATALOG_PER_LANG,
  PLANNED_CALLS_STOCK_BASE,
  type DailyCallsInput,
  type DailyCallsResult,
  type DailyCallsRun,
  type ScheduleKind,
} from '../schedule/schedule.types';

// The daily call budget of a connection (plans/namez-business/
// PHASE4-DESIGN.md, 11.2): the sum of `stats.calls.total` over the
// connection's runs started in any 24 h window, from the run rows (no new
// table). Verify calls of the connection screen are not run rows and are
// not counted. The reducer is pure; `loadDailyCalls` is the one query.

export const DAILY_WINDOW_MS = 24 * 60 * 60 * 1000;

/** stats.calls.total of a stored run; 0 when unreadable. */
export function runCallsOf(stats: unknown): number {
  if (!stats || typeof stats !== 'object') return 0;
  const calls = (stats as Record<string, unknown>).calls;
  if (!calls || typeof calls !== 'object') return 0;
  const total = (calls as Record<string, unknown>).total;
  return typeof total === 'number' && Number.isFinite(total) && total > 0
    ? Math.floor(total)
    : 0;
}

/**
 * Whether a run planning `planned` calls fits: `used + planned <= cap -
 * reserved`. When it does not fit, `frees_at` is the first instant at which
 * enough of the window has expired (null when even an empty window is too
 * small).
 */
export function dailyCalls(input: DailyCallsInput): DailyCallsResult {
  const now = input.now.getTime();
  const from = now - DAILY_WINDOW_MS;
  const inWindow = input.runs
    .filter((r) => r.created_at.getTime() > from && r.created_at.getTime() <= now)
    .sort((a, b) => a.created_at.getTime() - b.created_at.getTime());
  const used = inWindow.reduce((sum, r) => sum + Math.max(0, r.calls), 0);
  const cap = Math.max(0, Math.floor(input.cap));
  const reserved = Math.max(0, Math.floor(input.reserved));
  const planned = Math.max(0, Math.floor(input.planned));
  const limit = cap - reserved;
  if (used + planned <= limit) {
    return { used, cap, reserved, allowed: true, frees_at: null };
  }
  if (planned > limit) {
    return { used, cap, reserved, allowed: false, frees_at: null };
  }
  // The oldest runs leave the window first.
  let remaining = used;
  for (const r of inWindow) {
    remaining -= Math.max(0, r.calls);
    if (remaining + planned <= limit) {
      return {
        used,
        cap,
        reserved,
        allowed: false,
        frees_at: new Date(r.created_at.getTime() + DAILY_WINDOW_MS + 1),
      };
    }
  }
  return { used, cap, reserved, allowed: false, frees_at: null };
}

/** Planned calls of one scheduled run, for the reserve (section 11.1). */
export function plannedScheduledCalls(
  kind: ScheduleKind,
  input: { langs: number; warehouses: number },
): number {
  if (kind === RUN_KIND_CATALOG) {
    return PLANNED_CALLS_CATALOG_PER_LANG * Math.max(1, Math.min(2, input.langs));
  }
  const warehouses = Math.max(1, Math.min(MAX_WAREHOUSES, input.warehouses));
  return PLANNED_CALLS_STOCK_BASE + warehouses;
}

/** A schedule row as the reserve reads it. */
export interface ReserveRow {
  kind: ScheduleKind;
  enabled: boolean;
  due_at: Date | null;
}

/**
 * Calls kept for the scheduled runs due in the next 24 h. A manual run is
 * checked against `cap - reserved`; a scheduled run against the cap alone.
 * A STOCK schedule with a short interval may come more than once a day: it
 * is counted as often as it fits in the window, at most four times.
 */
export function reservedCalls(
  rows: readonly ReserveRow[],
  now: Date,
  input: { langs: number; warehouses: number; stock_interval_h?: number },
): number {
  const until = now.getTime() + DAILY_WINDOW_MS;
  let total = 0;
  for (const row of rows) {
    if (!row.enabled || !row.due_at) continue;
    if (row.due_at.getTime() > until) continue;
    const per = plannedScheduledCalls(row.kind, input);
    let times = 1;
    if (row.kind !== RUN_KIND_CATALOG && input.stock_interval_h) {
      const left = until - Math.max(now.getTime(), row.due_at.getTime());
      times = Math.min(
        4,
        1 + Math.floor(left / (input.stock_interval_h * 60 * 60 * 1000)),
      );
    }
    total += per * times;
  }
  return total;
}

/** The connection's runs of the last 24 h, as the reducer reads them. */
export async function loadWindowRuns(
  prisma: Pick<PrismaService, 'supplierSyncRun'>,
  connectionId: string,
  now: Date,
): Promise<DailyCallsRun[]> {
  const rows = await prisma.supplierSyncRun.findMany({
    where: {
      connection_id: connectionId,
      created_at: { gt: new Date(now.getTime() - DAILY_WINDOW_MS) },
    },
    orderBy: { created_at: 'asc' },
    select: { created_at: true, stats: true },
    take: 500,
  });
  return rows.map((r) => ({ created_at: r.created_at, calls: runCallsOf(r.stats) }));
}

/**
 * The whole check in one call: runs of the window, the connection's cap.
 * Used by the planner (reserve 0) and by the owner routes (with the reserve
 * of the night).
 */
export async function loadDailyCalls(
  prisma: Pick<PrismaService, 'supplierSyncRun'>,
  input: {
    connection_id: string;
    config: unknown;
    now: Date;
    planned: number;
    reserved: number;
  },
): Promise<DailyCallsResult> {
  const runs = await loadWindowRuns(prisma, input.connection_id, input.now);
  return dailyCalls({
    runs,
    now: input.now,
    cap: resolveCallsPerDay(input.config),
    reserved: input.reserved,
    planned: input.planned,
  });
}
