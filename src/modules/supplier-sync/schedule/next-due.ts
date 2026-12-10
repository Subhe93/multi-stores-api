import { createHash } from 'node:crypto';
import { RUN_KIND_CATALOG } from '../supplier-sync.constants';
import {
  CATALOG_LATE_SKIP_MS,
  CATALOG_TRY_DEADLINE,
  STOCK_DOWN_MIN_INTERVAL_H,
  type CatalogScheduleSettings,
  type ScheduleKind,
  type StockScheduleSettings,
} from './schedule.types';

// The next slot of a schedule (plans/namez-business/PHASE4-DESIGN.md, 5.2).
// Pure: no clock, no database. Wall times are converted to instants with
// Intl.DateTimeFormat only (the API has no date library). A wall time that
// does not exist on the night the clocks go forward moves one hour later; a
// wall time that exists twice takes the first instant.

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** Days searched for the next allowed weekday / anchor (bounded loop). */
const SEARCH_DAYS = 15;

/** A calendar date and wall time in a zone. */
export interface WallParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(tz, f);
  }
  return f;
}

/** The wall date and time of an instant in a zone. */
export function wallOf(at: Date | number, tz: string): WallParts & { second: number } {
  const parts = formatter(tz).formatToParts(typeof at === 'number' ? at : at.getTime());
  const get = (type: Intl.DateTimeFormatPartTypes): number => {
    const p = parts.find((x) => x.type === type);
    return p ? Number(p.value) : 0;
  };
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    // Some runtimes print midnight as 24 even with h23.
    hour: get('hour') % 24,
    minute: get('minute'),
    second: get('second'),
  };
}

/** Offset of the zone at an instant, in ms (local = utc + offset). */
function offsetAt(instant: number, tz: string): number {
  const w = wallOf(instant, tz);
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  // Drop the sub-second part of the instant: the wall has whole seconds.
  return asUtc - Math.floor(instant / 1000) * 1000;
}

const sameWall = (a: WallParts, b: WallParts): boolean =>
  a.year === b.year &&
  a.month === b.month &&
  a.day === b.day &&
  a.hour === b.hour &&
  a.minute === b.minute;

/**
 * The instant of a wall time in a zone. Gap (clocks forward): one hour
 * later. Overlap (clocks back): the first instant.
 */
export function zonedInstant(wall: WallParts, tz: string): Date {
  for (let shift = 0; shift <= 2; shift++) {
    const target: WallParts = { ...wall, hour: wall.hour + shift };
    // Normalise an hour past 23 into the next day.
    const norm = new Date(
      Date.UTC(target.year, target.month - 1, target.day, target.hour, target.minute),
    );
    const want: WallParts = {
      year: norm.getUTCFullYear(),
      month: norm.getUTCMonth() + 1,
      day: norm.getUTCDate(),
      hour: norm.getUTCHours(),
      minute: norm.getUTCMinutes(),
    };
    const t = norm.getTime();
    const found = new Set<number>();
    for (const probe of [t - DAY_MS, t, t + DAY_MS]) {
      const first = t - offsetAt(probe, tz);
      for (const c of [first, t - offsetAt(first, tz)]) {
        if (sameWall(wallOf(c, tz), want)) found.add(c);
      }
    }
    if (found.size) return new Date(Math.min(...found));
  }
  // Unreachable for real zones (no gap is longer than two hours).
  return new Date(Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute));
}

/** ISO weekday (1 = Monday ... 7 = Sunday) of a calendar date. */
export function isoWeekday(year: number, month: number, day: number): number {
  const d = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return d === 0 ? 7 : d;
}

/** The calendar date `n` days after a date (no zone involved). */
function addDays(
  date: { year: number; month: number; day: number },
  n: number,
): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(date.year, date.month - 1, date.day + n));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

/** `YYYY-MM-DD` of a calendar date. */
export function dateKey(date: { year: number; month: number; day: number }): string {
  return `${pad(date.year, 4)}-${pad(date.month)}-${pad(date.day)}`;
}

function parseHHMM(v: string): { hour: number; minute: number } {
  const [h, m] = v.split(':').map((x) => Number(x));
  return { hour: Number.isFinite(h) ? h : 0, minute: Number.isFinite(m) ? m : 0 };
}

/**
 * Minutes added to a slot: hash(connection id + kind + local date of the
 * slot) mod (jitter + 1). Deterministic, in [0, jitter], never negative.
 */
export function jitterMinutes(
  connectionId: string,
  kind: ScheduleKind,
  localDate: string,
  jitterMax: number,
): number {
  const max = Math.max(0, Math.floor(jitterMax));
  if (max === 0) return 0;
  const h = createHash('sha256')
    .update(`${connectionId}\u0000${kind}\u0000${localDate}`)
    .digest();
  return h.readUInt32BE(0) % (max + 1);
}

function withJitter(
  slot: Date,
  connectionId: string,
  kind: ScheduleKind,
  tz: string,
  jitterMax: number,
): Date {
  const w = wallOf(slot, tz);
  const minutes = jitterMinutes(connectionId, kind, dateKey(w), jitterMax);
  return new Date(slot.getTime() + minutes * MINUTE_MS);
}

/** The first instant of wall time `time` on an allowed day, strictly after `after`. */
function nextWallSlot(
  after: Date,
  time: string,
  tz: string,
  allowedDays: readonly number[] | null,
): Date {
  const { hour, minute } = parseHHMM(time);
  const start = wallOf(after, tz);
  for (let i = 0; i <= SEARCH_DAYS; i++) {
    const date = addDays(start, i);
    if (
      allowedDays &&
      !allowedDays.includes(isoWeekday(date.year, date.month, date.day))
    ) {
      continue;
    }
    const at = zonedInstant({ ...date, hour, minute }, tz);
    if (at.getTime() > after.getTime()) return at;
  }
  // Only reachable with an empty day list (refused by the settings reader).
  return new Date(after.getTime() + DAY_MS);
}

export interface NextDueInput {
  kind: ScheduleKind;
  settings: CatalogScheduleSettings | StockScheduleSettings;
  connectionId: string;
  /** The next slot is strictly after this instant (usually now). */
  after: Date;
  /**
   * STOCK: the slot before (its due time). Null for the first slot of a
   * schedule: the next anchor time is taken.
   */
  lastSlot?: Date | null;
  /**
   * STOCK: the interval is at least this many hours (the supplier is down,
   * or the throttle level is 2 or more). Default: the setting alone.
   */
  minIntervalH?: number;
}

/** The base slot (without jitter) of a schedule. */
export function nextBaseSlot(input: NextDueInput): Date {
  const { after } = input;
  if (input.kind === RUN_KIND_CATALOG) {
    const s = input.settings as CatalogScheduleSettings;
    return nextWallSlot(after, s.time, s.timezone, s.days);
  }
  const s = input.settings as StockScheduleSettings;
  const interval = Math.max(s.interval_h, input.minIntervalH ?? 0);
  const last = input.lastSlot ?? null;
  if (interval < 24) {
    let base = last ? last.getTime() + interval * HOUR_MS : after.getTime();
    if (base <= after.getTime()) base = after.getTime() + interval * HOUR_MS;
    if (!last) {
      // The first slot of a short interval: the next anchor time when it
      // comes within one interval, else one interval from now.
      const anchor = nextWallSlot(after, s.time, s.timezone, null);
      base = Math.min(anchor.getTime(), after.getTime() + interval * HOUR_MS);
    }
    return new Date(base);
  }
  // 24 h and more: the next anchor wall time at least interval - 2 h after
  // the slot before (the 2 h absorb the jitter and a clock change).
  const earliest = last
    ? Math.max(after.getTime(), last.getTime() + (interval - 2) * HOUR_MS)
    : after.getTime();
  return nextWallSlot(new Date(earliest), s.time, s.timezone, null);
}

/** The next slot of a schedule, its jitter included (PHASE4-DESIGN 5.2). */
export function nextDue(input: NextDueInput): Date {
  const base = nextBaseSlot(input);
  return withJitter(
    base,
    input.connectionId,
    input.kind,
    input.settings.timezone,
    input.settings.jitter_min,
  );
}

/** The stock interval floor while down or throttled (sections 11.3, 12). */
export function stockMinIntervalH(row: {
  down_since: Date | null;
  throttle_level: number;
}): number {
  return row.down_since !== null || row.throttle_level >= 2
    ? STOCK_DOWN_MIN_INTERVAL_H
    : 0;
}

/** A CATALOG slot found more than four hours late is skipped. */
export function isLateCatalogSlot(dueAt: Date, now: Date): boolean {
  return now.getTime() - dueAt.getTime() > CATALOG_LATE_SKIP_MS;
}

/**
 * Whether a CATALOG try may start at `at` (local time before 06:00). Only
 * the second and third try of a slot are held to it: the first try runs at
 * the time the owner chose.
 */
export function catalogTryAllowed(at: Date, tz: string): boolean {
  const w = wallOf(at, tz);
  return `${pad(w.hour)}:${pad(w.minute)}` < CATALOG_TRY_DEADLINE;
}
