import type { Prisma } from '@prisma/client';
import {
  PUBLISH_MODES,
  RUN_KIND_CATALOG,
  RUN_KIND_STOCK,
  type PublishMode,
} from '../supplier-sync.constants';
import {
  STOCK_STALE_AFTER_H_DEFAULT,
  clampStaleAfterH,
} from '../stock/stock.types';

// Contracts of the schedules (plans/namez-business/PHASE4-DESIGN.md,
// sections 5, 6, 11, 12, 13, 14): settings and their readers, the slot and
// try constants, the outcome classes, the daily call budget, the ports the
// runner loop calls (planner, outcome recorder) and the owner / admin views.
// Only the runner queues a due run; the API writes plain rows.

// =============================================================================
// 1. Kinds and settings
// =============================================================================

export const SCHEDULE_KINDS = [RUN_KIND_CATALOG, RUN_KIND_STOCK] as const;
export type ScheduleKind = (typeof SCHEDULE_KINDS)[number];

export const isScheduleKind = (v: unknown): v is ScheduleKind =>
  typeof v === 'string' && (SCHEDULE_KINDS as readonly string[]).includes(v);

/** ISO weekdays, 1 = Monday ... 7 = Sunday. */
export const ALL_WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const;

export const SCHEDULE_TIMEZONE_DEFAULT = 'Europe/Stockholm';
export const SCHEDULE_TIMEZONE_MAX = 64;
export const JITTER_MIN_MIN = 0;
export const JITTER_MIN_MAX = 120;

/** Catalogue slots only inside this local window (PHASE4-DESIGN 11.5). */
export const CATALOG_TIME_EARLIEST = '00:00';
export const CATALOG_TIME_LATEST = '05:30';
/** No catalogue try starts at or after this local time: the slot is lost. */
export const CATALOG_TRY_DEADLINE = '06:00';
export const CATALOG_TIME_DEFAULT = '02:30';
export const CATALOG_JITTER_DEFAULT = 45;

export const STOCK_INTERVAL_H_DEFAULT = 48;
export const STOCK_INTERVAL_H_MIN = 6;
export const STOCK_INTERVAL_H_MAX = 168;
/** Anchor of stock intervals of 24 h and more. */
export const STOCK_TIME_DEFAULT = '04:30';
export const STOCK_JITTER_DEFAULT = 30;

/** HH:MM, 00:00 to 23:59. */
export const HHMM_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

/** SupplierSyncSchedule.settings of a CATALOG row. */
export interface CatalogScheduleSettings {
  time: string;
  timezone: string;
  /** 1 to 7 ISO weekdays, ascending, distinct. */
  days: number[];
  jitter_min: number;
  /** `never` until phase 3 prices are live on the pilot. */
  publish: PublishMode;
}

/** SupplierSyncSchedule.settings of a STOCK row. */
export interface StockScheduleSettings {
  interval_h: number;
  time: string;
  timezone: string;
  jitter_min: number;
  /** The facts block's `stock` is served. */
  publish: boolean;
  show_incoming: boolean;
  stale_after_h: number;
}

export type ScheduleSettings = CatalogScheduleSettings | StockScheduleSettings;

export const DEFAULT_CATALOG_SCHEDULE: Readonly<CatalogScheduleSettings> =
  Object.freeze({
    time: CATALOG_TIME_DEFAULT,
    timezone: SCHEDULE_TIMEZONE_DEFAULT,
    days: [...ALL_WEEKDAYS],
    jitter_min: CATALOG_JITTER_DEFAULT,
    publish: 'never',
  });

export const DEFAULT_STOCK_SCHEDULE: Readonly<StockScheduleSettings> =
  Object.freeze({
    interval_h: STOCK_INTERVAL_H_DEFAULT,
    time: STOCK_TIME_DEFAULT,
    timezone: SCHEDULE_TIMEZONE_DEFAULT,
    jitter_min: STOCK_JITTER_DEFAULT,
    publish: true,
    show_incoming: true,
    stale_after_h: STOCK_STALE_AFTER_H_DEFAULT,
  });

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** An IANA zone the runtime accepts. */
export function isValidTimezone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz || tz.length > SCHEDULE_TIMEZONE_MAX) {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const intIn = (v: unknown, min: number, max: number): number | null =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max
    ? v
    : null;

const catalogTimeOk = (v: unknown): v is string =>
  typeof v === 'string' &&
  HHMM_PATTERN.test(v) &&
  v >= CATALOG_TIME_EARLIEST &&
  v <= CATALOG_TIME_LATEST;

function readDays(v: unknown): number[] | null {
  if (!Array.isArray(v) || !v.length || v.length > 7) return null;
  const out = new Set<number>();
  for (const d of v) {
    const n = intIn(d, 1, 7);
    if (n === null) return null;
    out.add(n);
  }
  return [...out].sort((a, b) => a - b);
}

/** Stored CATALOG settings with every default filled in. Lenient, never throws. */
export function resolveCatalogSchedule(raw: unknown): CatalogScheduleSettings {
  const o = isObject(raw) ? raw : {};
  const d = DEFAULT_CATALOG_SCHEDULE;
  return {
    time: catalogTimeOk(o.time) ? o.time : d.time,
    timezone: isValidTimezone(o.timezone) ? o.timezone : d.timezone,
    days: readDays(o.days) ?? [...d.days],
    jitter_min:
      intIn(o.jitter_min, JITTER_MIN_MIN, JITTER_MIN_MAX) ?? d.jitter_min,
    publish:
      typeof o.publish === 'string' &&
      (PUBLISH_MODES as readonly string[]).includes(o.publish)
        ? (o.publish as PublishMode)
        : d.publish,
  };
}

/** Stored STOCK settings with every default filled in. Lenient, never throws. */
export function resolveStockSchedule(raw: unknown): StockScheduleSettings {
  const o = isObject(raw) ? raw : {};
  const d = DEFAULT_STOCK_SCHEDULE;
  return {
    interval_h:
      intIn(o.interval_h, STOCK_INTERVAL_H_MIN, STOCK_INTERVAL_H_MAX) ??
      d.interval_h,
    time:
      typeof o.time === 'string' && HHMM_PATTERN.test(o.time) ? o.time : d.time,
    timezone: isValidTimezone(o.timezone) ? o.timezone : d.timezone,
    jitter_min:
      intIn(o.jitter_min, JITTER_MIN_MIN, JITTER_MIN_MAX) ?? d.jitter_min,
    publish: o.publish === false ? false : d.publish,
    show_incoming: o.show_incoming === false ? false : d.show_incoming,
    stale_after_h:
      o.stale_after_h === undefined
        ? d.stale_after_h
        : clampStaleAfterH(o.stale_after_h),
  };
}

export type ScheduleSettingsParse =
  | { ok: true; settings: ScheduleSettings }
  /** The first key that is not acceptable (the value is never echoed). */
  | { ok: false; field: string };

/**
 * Strict check of what the owner sends to PUT /schedule/:kind. Keys left
 * out keep the defaults; an unknown key or a value out of range is refused
 * (code SUPPLIER_SCHEDULE_SETTINGS_INVALID with `field`).
 */
export function parseScheduleSettings(
  kind: ScheduleKind,
  raw: unknown,
): ScheduleSettingsParse {
  const o = raw === undefined || raw === null ? {} : raw;
  if (!isObject(o)) return { ok: false, field: 'settings' };
  const allowed =
    kind === RUN_KIND_CATALOG
      ? ['time', 'timezone', 'days', 'jitter_min', 'publish']
      : [
          'interval_h',
          'time',
          'timezone',
          'jitter_min',
          'publish',
          'show_incoming',
          'stale_after_h',
        ];
  for (const key of Object.keys(o)) {
    if (!allowed.includes(key)) return { ok: false, field: key };
  }
  const has = (k: string): boolean =>
    Object.prototype.hasOwnProperty.call(o, k) as boolean;
  if (has('timezone') && !isValidTimezone(o.timezone)) {
    return { ok: false, field: 'timezone' };
  }
  if (
    has('jitter_min') &&
    intIn(o.jitter_min, JITTER_MIN_MIN, JITTER_MIN_MAX) === null
  ) {
    return { ok: false, field: 'jitter_min' };
  }
  if (kind === RUN_KIND_CATALOG) {
    if (has('time') && !catalogTimeOk(o.time))
      return { ok: false, field: 'time' };
    if (has('days') && readDays(o.days) === null)
      return { ok: false, field: 'days' };
    if (
      has('publish') &&
      !(
        typeof o.publish === 'string' &&
        (PUBLISH_MODES as readonly string[]).includes(o.publish)
      )
    ) {
      return { ok: false, field: 'publish' };
    }
    return { ok: true, settings: resolveCatalogSchedule(o) };
  }
  if (
    has('interval_h') &&
    intIn(o.interval_h, STOCK_INTERVAL_H_MIN, STOCK_INTERVAL_H_MAX) === null
  ) {
    return { ok: false, field: 'interval_h' };
  }
  if (
    has('time') &&
    !(typeof o.time === 'string' && HHMM_PATTERN.test(o.time))
  ) {
    return { ok: false, field: 'time' };
  }
  for (const k of ['publish', 'show_incoming'] as const) {
    if (has(k) && typeof o[k] !== 'boolean') return { ok: false, field: k };
  }
  if (has('stale_after_h') && intIn(o.stale_after_h, 24, 720) === null) {
    return { ok: false, field: 'stale_after_h' };
  }
  return { ok: true, settings: resolveStockSchedule(o) };
}

// =============================================================================
// 2. Slots, tries, caps (sections 5.2 to 5.4, 11, 12)
// =============================================================================

/** The planner is asked at most once in this time. */
export const PLANNER_TICK_MS = 60_000;
/** Due rows one tick reads, oldest first. */
export const PLANNER_BATCH = 20;
/** A CATALOG slot found later than this is skipped (CATALOG_SLOT_SKIPPED). */
export const CATALOG_LATE_SKIP_MS = 4 * 60 * 60 * 1000;
/** Waits before the 2nd and 3rd try of a slot after a transient failure. */
export const SLOT_TRY_WAITS_MS = [30 * 60 * 1000, 2 * 60 * 60 * 1000] as const;
export const MAX_TRIES_PER_SLOT = 3;
/** From this many lost slots in a row: one try per slot. */
export const SINGLE_TRY_FROM_STREAK = 2;
/** The unique index refused the run row (a run is active): wait, at most four times. */
export const RUN_ACTIVE_WAIT_MS = 15 * 60 * 1000;
export const RUN_ACTIVE_MAX_WAITS = 4;
/** Not enough daily budget left: try the slot again after this. */
export const DAILY_BUDGET_RETRY_MS = 60 * 60 * 1000;
/** Run rows of a connection one kind may create in 24 h, whatever the row says. */
export const SCHEDULE_SAFETY_CAP: Readonly<Record<ScheduleKind, number>> = {
  CATALOG: 3,
  STOCK: 8,
};
/** While down (or throttled to level 2+), the stock interval is at least this. */
export const STOCK_DOWN_MIN_INTERVAL_H = 24;
export const THROTTLE_LEVEL_MAX = 3;
/** Successful scheduled runs in a row without a rate-limit signal that lower the level by one. */
export const THROTTLE_RELIEF_RUNS = 7;

/** Info lines of the planner (no mail). */
export const SCHEDULE_INFO_CODES = [
  'CATALOG_SLOT_SKIPPED',
  'SUPPLIER_RUN_ACTIVE',
  'SUPPLIER_DAILY_BUDGET',
  'SUPPLIER_SCHEDULE_CAP',
] as const;

// =============================================================================
// 3. Outcome classes (section 5.4)
// =============================================================================

export const OUTCOME_CLASSES = [
  'transient',
  'login',
  'stop',
  'not_ours',
] as const;
export type OutcomeClass = (typeof OUTCOME_CLASSES)[number];

/** A new try after 30 min, then 2 h; the third failure loses the slot. */
export const TRANSIENT_ERROR_CODES = [
  'SUPPLIER_UNAVAILABLE',
  'SUPPLIER_TIMEOUT',
  'SUPPLIER_NOT_JSON',
  'SUPPLIER_RATE_LIMITED',
  'SUPPLIER_BUDGET_EXCEEDED',
  'RUN_ATTEMPTS_EXHAUSTED',
  'INTERNAL_ERROR',
] as const;
/** Never a new try: a refused login is never repeated by a timer. */
export const LOGIN_ERROR_CODES = [
  'SUPPLIER_AUTH_REJECTED',
  'SUPPLIER_FORBIDDEN',
] as const;
/** No new try in this slot (the same answer would come back). */
export const STOP_ERROR_CODES = [
  'SUPPLIER_LIST_SHORT',
  'SUPPLIER_LIST_EMPTY',
  'SUPPLIER_CATALOG_HOLLOW',
  'STOCK_ANSWER_EMPTY',
  'STOCK_ANSWER_SHORT',
  'STOCK_MATCH_LOW',
  'STOCK_ZERO_SHARE',
  'SUPPLIER_SHAPE_MISMATCH',
  'SUPPLIER_TOO_LARGE',
  'SUPPLIER_TLS',
  'SUPPLIER_REDIRECT',
  'SUPPLIER_HOST_NOT_ALLOWED',
] as const;
/** Every code starting with this prefix is a stop too (the guards of any phase). */
export const STOP_ERROR_PREFIX = 'GUARD_';
/** Slot closed without a mail to the owner. */
export const NOT_OURS_ERROR_CODES = [
  'SUPPLIER_APP_OFF',
  'SUPPLIER_ON_HOLD',
  'CANCELLED',
  // The app was withdrawn between the runner gate and a guard of the
  // executor (verify note): the same cause as SUPPLIER_APP_OFF, no mail.
  'GUARD_APP_OFF',
] as const;

/** Fetch-side stops of a catalogue read (PHASE4-DESIGN 9). */
export const LIST_STOP_CODES = [
  'SUPPLIER_LIST_EMPTY',
  'SUPPLIER_LIST_SHORT',
  'SUPPLIER_CATALOG_HOLLOW',
] as const;
export type ListStopCode = (typeof LIST_STOP_CODES)[number];
/** A list under this share of the last whole read stops the run. */
export const LIST_STOP_SHARE = 0.5;
/** The list stop is not judged when the last whole list had fewer models. */
export const LIST_STOP_MIN_BASELINE = 20;
/** The hollow-catalogue stop is judged after this many catalogue batches. */
export const HOLLOW_MIN_BATCHES = 4;
/** ... when more than this share of the ids asked came back without a row. */
export const HOLLOW_SHARE = 0.5;

/** The run row the recorder and the mail policy look at, after `finish`. */
export interface FinishedRunView {
  id: string;
  connection_id: string;
  store_id: string;
  kind: string;
  mode: string;
  status: 'SUCCEEDED' | 'FAILED' | 'CANCELLED';
  /** `CODE: text`; only the code is ever used. */
  error: string | null;
  options: unknown;
  stats: unknown;
}

/** What one recorded outcome did to the schedule row. */
export interface OutcomeRecord {
  kind: ScheduleKind;
  /** 'ok': the run succeeded; 'retry': another try in this slot; 'lost': the slot is lost. */
  result: 'ok' | 'retry' | 'lost' | 'closed';
  outcome_class: OutcomeClass | null;
  error_code: string | null;
  fail_streak: number;
  down_since: Date | null;
  /** The streak ended with this success and at least one mail was sent for it. */
  recovered_after_mail: boolean;
}

// =============================================================================
// 4. The schedule row
// =============================================================================

export type ScheduleRow = Prisma.SupplierSyncScheduleGetPayload<object>;

/** SupplierSyncSchedule.state: small facts of the last good run. */
export interface ScheduleState {
  /** STOCK: rows per warehouse (the STOCK_ANSWER_SHORT baseline). */
  rows_by_warehouse?: Record<string, number>;
  /** STOCK: share of active ledger variants matched, 0..1. */
  matched_share?: number;
  /** STOCK: the warehouses and brand of that run (guards are not judged after a change). */
  warehouses?: string[];
  brand?: string;
  /** CATALOG: models listed by the last whole read. */
  listed?: number;
  /** Successful scheduled runs in a row without a rate-limit signal. */
  clean_runs?: number;
}

/** SupplierSyncSchedule.state as stored -> typed. Lenient, never throws. */
export function readScheduleState(raw: unknown): ScheduleState {
  if (!isObject(raw)) return {};
  const out: ScheduleState = {};
  if (isObject(raw.rows_by_warehouse)) {
    const rows: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw.rows_by_warehouse)) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) rows[k] = v;
    }
    out.rows_by_warehouse = rows;
  }
  if (
    typeof raw.matched_share === 'number' &&
    raw.matched_share >= 0 &&
    raw.matched_share <= 1
  ) {
    out.matched_share = raw.matched_share;
  }
  if (Array.isArray(raw.warehouses)) {
    out.warehouses = raw.warehouses.filter(
      (w): w is string => typeof w === 'string',
    );
  }
  if (typeof raw.brand === 'string') out.brand = raw.brand;
  if (typeof raw.listed === 'number' && raw.listed >= 0)
    out.listed = raw.listed;
  if (typeof raw.clean_runs === 'number' && raw.clean_runs >= 0) {
    out.clean_runs = raw.clean_runs;
  }
  return out;
}

// =============================================================================
// 5. Daily call budget (section 11.2)
// =============================================================================

/** A run row as the daily reducer reads it. */
export interface DailyCallsRun {
  created_at: Date;
  /** stats.calls.total of the run (0 when unreadable). */
  calls: number;
}

export interface DailyCallsInput {
  runs: DailyCallsRun[];
  now: Date;
  cap: number;
  /** Planned calls of the scheduled runs due in the next 24 h (0 for a scheduled run). */
  reserved: number;
  /** Calls the run to be queued plans to make. */
  planned: number;
}

export interface DailyCallsResult {
  used: number;
  cap: number;
  reserved: number;
  allowed: boolean;
  /** When enough of the window frees up; null when allowed or never. */
  frees_at: Date | null;
}

/** Planned calls of a scheduled run, for the reserve (section 11.1). */
export const PLANNED_CALLS_CATALOG_PER_LANG = 86;
export const PLANNED_CALLS_STOCK_BASE = 1;

// =============================================================================
// 6. Ports the runner loop calls (bound in the runner module only)
// =============================================================================

export interface PlannerTickResult {
  /** Rows looked at. */
  due: number;
  /** Run rows created. */
  queued: number;
  /** Slots moved for a reason (codes and counts only). */
  skipped: Record<string, number>;
}

/**
 * Queues due scheduled runs (PHASE4-DESIGN 5.3). Called by runLoop before
 * the claim, at most once per PLANNER_TICK_MS; never by the API program.
 */
export abstract class SupplierSchedulePlanner {
  abstract tick(now: Date, signal: AbortSignal): Promise<PlannerTickResult>;
}

/**
 * Writes the outcome of a finished run to its schedule row (section 5.4):
 * every scheduled run, and manual STOCK / CATALOG runs to move `last_ok_at`.
 * Returns null when the run concerns no schedule row.
 */
export abstract class SupplierOutcomeRecorder {
  abstract record(
    run: FinishedRunView,
    now: Date,
  ): Promise<OutcomeRecord | null>;
}

// =============================================================================
// 7. Owner and admin views (section 14)
// =============================================================================

/** One schedule as GET /schedule answers it. No credential, no token, no cost. */
export interface ScheduleView {
  kind: ScheduleKind;
  enabled: boolean;
  settings: ScheduleSettings;
  next_due_at: string | null;
  last_ok_at: string | null;
  last_ok_run_id: string | null;
  last_failed_at: string | null;
  last_error_code: string | null;
  fail_streak: number;
  down_since: string | null;
  throttle_level: number;
  /** Why it cannot be switched on now (a ScheduleRefusalCode), or null. */
  blocked_by: string | null;
}

export interface ScheduleOverviewView {
  schedules: ScheduleView[];
  calls_24h: { used: number; cap: number };
  /** ISO time of the sync process beacon; null when never seen. */
  process_seen_at: string | null;
  hold: { at: string; note: string | null } | null;
}

/** One connection on GET /admin/supplier-sync/connections. */
export interface AdminSyncConnectionView {
  connection_id: string;
  store_id: string;
  store_name: string | null;
  status: string;
  environment: string;
  schedules: Array<
    Pick<
      ScheduleView,
      | 'kind'
      | 'enabled'
      | 'next_due_at'
      | 'last_ok_at'
      | 'fail_streak'
      | 'last_error_code'
      | 'throttle_level'
    >
  >;
  calls_24h: number;
  ledger: { models: number; variants: number };
  /** Peak memory of the last finished run (stats.mem), whole MB. */
  last_run_mem: { rss_max_mb: number; heap_max_mb: number } | null;
  hold: { at: string; note: string | null } | null;
}
