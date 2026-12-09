import { emptyCallStats, type CallStats } from '../connectors/supplier-budget';
import type {
  ConnectorIssue,
  ShapeGroup,
  ShapeObservation,
} from '../connectors/supplier-connector';
import type { ShapeMismatch } from '../connectors/supplier-errors';
import { hasOwn, setOwn } from '../connectors/normalize.util';
import { ISSUE_MESSAGE_MAX, type IssueLevel } from '../supplier-sync.constants';

// Running state of one dry run: counters kept in SupplierSyncRun.stats (so a
// resumed run goes on counting) and the resume point kept in `cursor`. Both
// are written in the same transaction as the ledger rows of a batch.

export interface DiffCounts {
  new: number;
  changed: number;
  unchanged: number;
  missing: number;
}

export const emptyDiff = (): DiffCounts => ({
  new: 0,
  changed: 0,
  unchanged: 0,
  missing: 0,
});

export interface FieldStat {
  known: boolean;
  count: number;
  types: string[];
}

export interface RunStats {
  calls: CallStats;
  /** Distinct model codes of the list. */
  listed: number;
  list_duplicates: number;
  /** Models written to the ledger. */
  detailed: number;
  variants: number;
  not_returned: number;
  language_fallback_models: number;
  images_dropped: number;
  ledger: { models: DiffCounts; variants: DiffCounts; categories: DiffCounts };
  issues: {
    total: number;
    stored: number;
    by_level: Record<string, number>;
    by_code: Record<string, number>;
  };
  shape: {
    fatal: (ShapeMismatch & { keys_found?: string[] }) | null;
    row_mismatches: Record<ShapeGroup, number>;
    fields: Record<string, Record<string, FieldStat>>;
    levels: Record<string, { rows: number; expected: string[] }>;
    /** Sample of mismatches (paths and types, never a value). */
    mismatches: ShapeMismatch[];
  };
  stock_sample: { asked: number; returned: number };
}

export function emptyRunStats(): RunStats {
  return {
    calls: emptyCallStats(),
    listed: 0,
    list_duplicates: 0,
    detailed: 0,
    variants: 0,
    not_returned: 0,
    language_fallback_models: 0,
    images_dropped: 0,
    ledger: {
      models: emptyDiff(),
      variants: emptyDiff(),
      categories: emptyDiff(),
    },
    issues: { total: 0, stored: 0, by_level: {}, by_code: {} },
    shape: {
      fatal: null,
      row_mismatches: {
        list: 0,
        models: 0,
        variants: 0,
        categories: 0,
        stock: 0,
      },
      fields: {},
      levels: {},
      mismatches: [],
    },
    stock_sample: { asked: 0, returned: 0 },
  };
}

/** The stored stats of an earlier attempt, or fresh ones. */
export function restoreRunStats(raw: unknown): RunStats {
  const fresh = emptyRunStats();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fresh;
  const o = raw as Partial<RunStats>;
  if (!o.calls || !o.ledger || !o.issues || !o.shape) return fresh;
  // A deep copy: the stored JSON is never mutated in place.
  return {
    ...fresh,
    ...(JSON.parse(JSON.stringify(o)) as RunStats),
  };
}

/**
 * Supplier calls the details and stock stages of a run will make, before
 * retries: batches x outlet passes x languages, plus the stock sample.
 */
export function plannedCalls(input: {
  models: number;
  batch: number;
  outlet: 'exclude' | 'include' | 'compare';
  langs: number;
  stockSample: boolean;
}): { batches: number; passes: number; langs: number; calls: number } {
  const batches = Math.ceil(input.models / Math.max(1, input.batch));
  const passes = input.outlet === 'compare' ? 2 : 1;
  const langs = Math.max(1, input.langs);
  return {
    batches,
    passes,
    langs,
    calls: batches * passes * langs + (input.stockSample ? 1 : 0),
  };
}

export type RunCursor =
  | { stage: 'categories' }
  | { stage: 'list' }
  | { stage: 'details'; batch_i: number; codes: string[] }
  | { stage: 'stock'; total: number }
  | { stage: 'finalize'; total: number }
  | { stage: 'report'; total: number };

export function restoreCursor(raw: unknown): RunCursor {
  const o = raw as {
    stage?: unknown;
    batch_i?: unknown;
    codes?: unknown;
    total?: unknown;
  } | null;
  const total = typeof o?.total === 'number' ? o.total : 0;
  switch (o?.stage) {
    case 'list':
      return { stage: 'list' };
    case 'details':
      if (
        typeof o.batch_i === 'number' &&
        Array.isArray(o.codes) &&
        o.codes.every((c) => typeof c === 'string')
      ) {
        return {
          stage: 'details',
          batch_i: o.batch_i,
          codes: o.codes,
        };
      }
      return { stage: 'list' };
    case 'stock':
      return { stage: 'stock', total };
    case 'finalize':
      return { stage: 'finalize', total };
    case 'report':
      return { stage: 'report', total };
    default:
      return { stage: 'categories' };
  }
}

export interface PendingIssue {
  level: IssueLevel;
  code: string;
  supplier_ref: string | null;
  message: string;
}

const MAX_FIELDS_PER_LEVEL = 300;
const MAX_MISMATCH_SAMPLES = 20;

/**
 * Collects what the connector reports during one batch. Issues are held
 * until the batch is written (and de-duplicated per code + reference, so the
 * same finding of two languages or two outlet passes counts once);
 * observations go straight into the stats.
 */
export class RunSink {
  private pending: PendingIssue[] = [];
  private seen = new Set<string>();

  constructor(readonly stats: RunStats) {}

  issue = (i: ConnectorIssue): void => {
    const ref = i.ref ? String(i.ref).slice(0, 128) : null;
    if (ref !== null) {
      const key = `${i.code}\u0000${ref}`;
      if (this.seen.has(key)) return;
      this.seen.add(key);
    }
    this.pending.push({
      level: i.level,
      code: i.code,
      supplier_ref: ref,
      message: i.message.slice(0, ISSUE_MESSAGE_MAX),
    });
  };

  observe = (o: ShapeObservation): void => {
    const shape = this.stats.shape;
    if (o.kind === 'row_mismatch') {
      if (o.skipped) shape.row_mismatches[o.group] += 1;
      if (shape.mismatches.length < MAX_MISMATCH_SAMPLES) {
        shape.mismatches.push(o.mismatch);
      }
      return;
    }
    if (o.kind === 'level') {
      const lvl = (shape.levels[o.level] ??= { rows: 0, expected: [] });
      lvl.rows += o.rows;
      lvl.expected = o.expected;
      return;
    }
    const fields = (shape.fields[o.level] ??= {});
    // Field names are the supplier's: own keys only (a field may be called
    // `constructor` or `__proto__`).
    const name = o.field.slice(0, 80);
    const stat = hasOwn(fields, name) ? fields[name] : undefined;
    if (stat) {
      stat.count += o.count;
      stat.types = [...new Set([...stat.types, ...o.types])].sort();
    } else if (Object.keys(fields).length < MAX_FIELDS_PER_LEVEL) {
      setOwn(fields, name, {
        known: o.known,
        count: o.count,
        types: o.types,
      });
    }
  };

  /** The issues of the batch; the sink starts a new batch. */
  take(): PendingIssue[] {
    const out = this.pending;
    this.pending = [];
    this.seen = new Set();
    return out;
  }

  /** Drops what a failed (rolled back) batch collected. */
  discard(): void {
    this.take();
  }
}
