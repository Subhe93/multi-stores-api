import { emptyCallStats, type CallStats } from '../connectors/supplier-budget';
import type {
  ConnectorIssue,
  ShapeFactTopic,
  ShapeGroup,
  ShapeObservation,
} from '../connectors/supplier-connector';
import type { ShapeMismatch } from '../connectors/supplier-errors';
import { hasOwn, pgSafeText, setOwn } from '../connectors/normalize.util';
import { ISSUE_MESSAGE_MAX, type IssueLevel } from '../supplier-sync.constants';
import type { MediaRunStats } from '../media/media.types';
import type { StockRunStats } from '../stock/stock.types';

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

/** Counters of the price list. No amount is ever kept here. */
export interface PriceStats {
  /** The price list as read (replaced when a resumed run reads it again). */
  list: { rows: number; currencies: Record<string, number> };
  /** Variants written by this run, by what their price row said. */
  joined: {
    with_row: number;
    without_row: number;
    fixed: number;
    range: number;
    currency_unexpected: number;
    pvp_mismatch: number;
    /** The account's price equals the confidential one (no discount). */
    customer_equals_conf: number;
  };
  /** Price rows no variant of the run used; null when the run was resumed. */
  rows_without_variant: number | null;
}

export interface WarehouseStats {
  rows: number;
  with_onhand: number;
  with_incoming: number;
  /** Rows whose item code is a variant of this run. */
  matched: number;
  unmatched: number;
}

export interface StockStats {
  checked: boolean;
  /** Variants of the run the stock rows were compared with. */
  variants: number;
  /** Variants found in at least one chosen warehouse. */
  variants_matched: number;
  warehouses: Record<string, WarehouseStats>;
}

export const emptyPriceStats = (): PriceStats => ({
  list: { rows: 0, currencies: {} },
  joined: {
    with_row: 0,
    without_row: 0,
    fixed: 0,
    range: 0,
    currency_unexpected: 0,
    pvp_mismatch: 0,
    customer_equals_conf: 0,
  },
  rows_without_variant: null,
});

export const emptyStockStats = (): StockStats => ({
  checked: false,
  variants: 0,
  variants_matched: 0,
  warehouses: {},
});

/** topic -> key -> value -> times seen. */
export type ShapeFacts = Partial<
  Record<ShapeFactTopic, Record<string, Record<string, number>>>
>;

export interface RunStats {
  calls: CallStats;
  /** Distinct model ids of the list. */
  listed: number;
  list_duplicates: number;
  /** Models written to the ledger. */
  detailed: number;
  variants: number;
  not_returned: number;
  language_fallback_models: number;
  images_dropped: number;
  /** Outlet rows left out because the run excludes outlet items. */
  outlet_skipped: number;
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
    /** What the documentation leaves open, as measured. */
    facts: ShapeFacts;
  };
  price: PriceStats;
  stock: StockStats;
  /**
   * The MISSING sweep of the run: 'pending' until the last stage, 'done',
   * or the reason it was skipped (runs/missing-sweep.ts).
   */
  missing_sweep: string;
  /**
   * What the run read, set at its last stage: the next whole read compares
   * itself with it before it marks anything MISSING.
   */
  read: { environment: string; brand: string; outlet: string } | null;
  // -- Phases 4 and 5: optional blocks. Absent on runs of earlier phases and
  // left out of emptyRunStats(), so stored stats read exactly as before.
  /** The runner's own memory record of the run (PHASE4-DESIGN 10.2). */
  mem?: MemStats;
  /** Counters of a STOCK run (PHASE4-DESIGN 3; stock/stock.types.ts). */
  stock_run?: StockRunStats;
  /** Counters of a MEDIA run (PHASE5-DESIGN 18; media/media.types.ts). */
  media?: MediaRunStats;
}

/** Peak memory per run and per stage, whole megabytes only. */
export interface MemStageStats {
  rss_max_mb: number;
  heap_max_mb: number;
}
export interface MemStats {
  rss_max_mb: number;
  heap_max_mb: number;
  external_max_mb: number;
  by_stage: Record<string, MemStageStats>;
}
export const emptyMemStats = (): MemStats => ({
  rss_max_mb: 0,
  heap_max_mb: 0,
  external_max_mb: 0,
  by_stage: {},
});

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
    outlet_skipped: 0,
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
        prices: 0,
        stock: 0,
      },
      fields: {},
      levels: {},
      mismatches: [],
      facts: {},
    },
    price: emptyPriceStats(),
    stock: emptyStockStats(),
    missing_sweep: 'pending',
    read: null,
  };
}

/** The stored stats of an earlier attempt, or fresh ones. */
export function restoreRunStats(raw: unknown): RunStats {
  const fresh = emptyRunStats();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fresh;
  const o = raw as Partial<RunStats>;
  if (!o.calls || !o.ledger || !o.issues || !o.shape) return fresh;
  // A deep copy: the stored JSON is never mutated in place. Counters a run
  // stored by an older version does not have start at zero.
  const stored = JSON.parse(JSON.stringify(o)) as RunStats;
  return {
    ...fresh,
    ...stored,
    shape: {
      ...fresh.shape,
      ...stored.shape,
      row_mismatches: {
        ...fresh.shape.row_mismatches,
        ...stored.shape.row_mismatches,
      },
    },
    price: {
      ...fresh.price,
      ...stored.price,
      joined: { ...fresh.price.joined, ...stored.price?.joined },
    },
  };
}

/**
 * Supplier calls a run still makes once its model list is known, before
 * retries: one price list call, the catalogue (batches x languages, or one
 * call per language when the whole brand is streamed) and one stock call
 * per warehouse.
 */
export function plannedCalls(input: {
  models: number;
  batch: number;
  langs: number;
  /** Warehouses whose stock is read (0 when the run skips stock). */
  warehouses: number;
  /** The catalogue is read as one stream per language. */
  stream?: boolean;
}): { batches: number; langs: number; calls: number } {
  const batches = input.stream
    ? 1
    : Math.ceil(input.models / Math.max(1, input.batch));
  const langs = Math.max(1, input.langs);
  return {
    batches,
    langs,
    calls: 1 + batches * langs + Math.max(0, input.warehouses),
  };
}

/**
 * Resume point. `codes` are the model ids of the list, in its order. The
 * price list is not stored: a run resumed in `prices` or `details` reads
 * it again (one call) before it goes on.
 */
export type RunCursor =
  | { stage: 'categories' }
  | { stage: 'list' }
  | { stage: 'prices'; codes: string[] }
  | {
      stage: 'details';
      batch_i: number;
      codes: string[];
      /** The whole-brand stream was started (it cannot be resumed). */
      stream_started?: boolean;
    }
  | { stage: 'stock'; total: number }
  | { stage: 'finalize'; total: number }
  | { stage: 'report'; total: number };

export function restoreCursor(raw: unknown): RunCursor {
  const o = raw as {
    stage?: unknown;
    batch_i?: unknown;
    codes?: unknown;
    total?: unknown;
    stream_started?: unknown;
  } | null;
  const total = typeof o?.total === 'number' ? o.total : 0;
  const codes =
    Array.isArray(o?.codes) && o.codes.every((c) => typeof c === 'string')
      ? o.codes
      : null;
  switch (o?.stage) {
    case 'list':
      return { stage: 'list' };
    case 'prices':
      return codes ? { stage: 'prices', codes } : { stage: 'list' };
    case 'details':
      if (typeof o.batch_i === 'number' && codes) {
        return {
          stage: 'details',
          batch_i: o.batch_i,
          codes,
          ...(o.stream_started === true ? { stream_started: true } : {}),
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
const MAX_FACT_KEYS = 80;
const MAX_FACT_VALUES = 12;
const FACT_TEXT_MAX = 80;

/**
 * Collects what the connector reports during one batch. Issues are held
 * until the batch is written (and de-duplicated per code + reference, so the
 * same finding of two languages counts once);
 * observations go straight into the stats.
 */
export class RunSink {
  private pending: PendingIssue[] = [];
  private seen = new Set<string>();

  constructor(readonly stats: RunStats) {}

  issue = (i: ConnectorIssue): void => {
    // The ref and the text may quote a supplier value: nothing PostgreSQL
    // refuses may reach the issue row.
    const ref = i.ref ? pgSafeText(String(i.ref)).slice(0, 128) : null;
    if (ref !== null) {
      const key = `${i.code}\u0000${ref}`;
      if (this.seen.has(key)) return;
      this.seen.add(key);
    }
    this.pending.push({
      level: i.level,
      code: i.code,
      supplier_ref: ref,
      message: pgSafeText(i.message).slice(0, ISSUE_MESSAGE_MAX),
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
    if (o.kind === 'fact') {
      const topic = (shape.facts[o.topic] ??= {});
      const key = o.key.slice(0, FACT_TEXT_MAX);
      const value = o.value.slice(0, FACT_TEXT_MAX);
      let values = hasOwn(topic, key) ? topic[key] : undefined;
      if (!values) {
        if (Object.keys(topic).length >= MAX_FACT_KEYS) return;
        values = {};
        setOwn(topic, key, values);
      }
      const seen = hasOwn(values, value) ? values[value] : undefined;
      if (seen === undefined && Object.keys(values).length >= MAX_FACT_VALUES) {
        return;
      }
      setOwn(values, value, (seen ?? 0) + (o.count ?? 1));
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
