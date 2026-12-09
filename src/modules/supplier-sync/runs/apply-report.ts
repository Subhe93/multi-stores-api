import {
  APPLY_ISSUE_CODES,
  APPLY_STAGES,
  FIELD_GROUPS,
  LAST_APPLY_ACTIONS,
  MODEL_ACTIONS,
  PREVIEW_SAMPLE_MODELS,
  REPORT_KEY_APPLY,
  REPORT_KEY_APPLY_PREVIEW,
  type ApplyIssueCode,
  type ApplyStage,
  type FieldGroup,
  type LastApplyAction,
  type ModelAction,
} from '../apply/apply.constants';
import type {
  ApplyCursor,
  ApplyPreviewBlock,
  ApplyReportBlock,
  CollectionPlan,
  DurationStats,
  GuardResult,
  ModelPlan,
  PlanCounts,
  PlanIssue,
  PreviewSample,
} from '../apply/apply.types';
import { pgSafeJson } from '../connectors/normalize.util';
import {
  REPORT_MAX_BYTES,
  type ApplyOptions,
} from '../supplier-sync.constants';
import type { RunStats } from './run-state';

// Counters, the stored state and the report blocks of the import writer
// (PHASE2-DESIGN 9.1, 11). Pure: no database, no clock. Nothing here holds
// an amount: counts, codes, durations and ids only (R14).

// -- Counts over plans --------------------------------------------------------

export function emptyPlanCounts(): PlanCounts {
  return {
    models: {
      CREATE: 0,
      UPDATE: 0,
      UNCHANGED: 0,
      SKIP: 0,
      ARCHIVE: 0,
      RESTORE: 0,
    },
    skipped: {},
    variants: { create: 0, activate: 0, deactivate: 0, relink: 0 },
    collections: { create: 0, update: 0 },
    links: { add: 0, remove: 0 },
    locks: {},
    publish: 0,
  };
}

const bump = <K extends string>(
  into: Partial<Record<K, number>>,
  key: K,
  by = 1,
): void => {
  into[key] = (into[key] ?? 0) + by;
};

export function addPlanToCounts(counts: PlanCounts, plan: ModelPlan): void {
  counts.models[plan.action] += 1;
  if (plan.action === 'SKIP' && plan.skip_reason) {
    bump(counts.skipped, plan.skip_reason);
  }
  counts.variants.create += plan.variants.create.length;
  counts.variants.activate += plan.variants.activate.length;
  counts.variants.deactivate += plan.variants.deactivate.length;
  counts.variants.relink += plan.variants.relink.length;
  counts.links.add += plan.links.add.length;
  counts.links.remove += plan.links.remove.length;
  for (const group of plan.locks_new) bump(counts.locks, group);
  if (plan.publish) counts.publish += 1;
}

export function addCollectionsToCounts(
  counts: PlanCounts,
  plan: CollectionPlan,
): void {
  for (const item of plan.items) {
    if (item.action === 'CREATE') counts.collections.create += 1;
    else if (item.action === 'UPDATE') counts.collections.update += 1;
  }
}

// -- Preview of a dry run -----------------------------------------------------

/**
 * Collects the preview of a dry run while the models are planned batch by
 * batch: counters, issue counts by code and a bounded sample. Changed models
 * are sampled first; unchanged ones only fill what is left.
 */
export class PreviewCollector {
  readonly counts = emptyPlanCounts();
  readonly issues: Partial<Record<ApplyIssueCode, number>> = {};
  private readonly changed: PreviewSample[] = [];
  private readonly unchanged: PreviewSample[] = [];

  addIssues(issues: PlanIssue[]): void {
    for (const issue of issues) bump(this.issues, issue.code);
  }

  addPlan(plan: ModelPlan): void {
    addPlanToCounts(this.counts, plan);
    this.addIssues(plan.issues);
    const into = plan.action === 'UNCHANGED' ? this.unchanged : this.changed;
    if (into.length >= PREVIEW_SAMPLE_MODELS) return;
    into.push({
      supplier_code: plan.supplier_code,
      action: plan.action,
      ...(plan.skip_reason ? { skip_reason: plan.skip_reason } : {}),
      before: plan.preview.before,
      after: plan.preview.after,
    });
  }

  addCollections(plan: CollectionPlan): void {
    addCollectionsToCounts(this.counts, plan);
    this.addIssues(plan.issues);
  }

  samples(): PreviewSample[] {
    return [...this.changed, ...this.unchanged].slice(0, PREVIEW_SAMPLE_MODELS);
  }
}

export function buildPreviewBlock(input: {
  options: ApplyOptions;
  text_lang: string;
  text_lang_is_primary: boolean;
  ledger_run_id: string;
  collector: PreviewCollector;
  guards: GuardResult[];
}): ApplyPreviewBlock {
  return {
    v: 1,
    options: input.options,
    text_lang: input.text_lang,
    text_lang_is_primary: input.text_lang_is_primary,
    ledger_run_id: input.ledger_run_id,
    counts: input.collector.counts,
    issues: input.collector.issues,
    guards: input.guards,
    blocking: input.guards.some((g) => g.blocking),
    samples: input.collector.samples(),
  };
}

const bytesOf = (value: unknown): number =>
  Buffer.byteLength(JSON.stringify(value));

/**
 * Adds the preview block to a dry run's report (additive key). When the
 * report would pass its size cap the samples are left out: the counts and
 * the guards, which the API decides on, always stay.
 */
export function attachPreview(
  report: Record<string, unknown>,
  block: ApplyPreviewBlock,
): { report: Record<string, unknown>; bytes: number } {
  // Sample titles and option values are supplier text.
  let merged = pgSafeJson({ ...report, [REPORT_KEY_APPLY_PREVIEW]: block });
  let bytes = bytesOf(merged);
  if (bytes > REPORT_MAX_BYTES) {
    merged = pgSafeJson({
      ...report,
      [REPORT_KEY_APPLY_PREVIEW]: { ...block, samples: [] },
    });
    bytes = bytesOf(merged);
  }
  return { report: merged, bytes };
}

// -- Transaction durations ----------------------------------------------------

/** Upper bounds (ms) of the duration buckets; the last bucket is open. */
export const TX_BUCKET_BOUNDS_MS: readonly number[] = [
  5, 10, 20, 35, 50, 75, 100, 150, 250, 400, 650, 1_000, 1_500, 2_500, 5_000,
  10_000, 20_000,
];

/** Durations as stored in the run's stats: counts per bucket, so a resumed run goes on. */
export interface TxHistogram {
  n: number;
  max: number;
  /** One count per bound of TX_BUCKET_BOUNDS_MS, plus one for anything above. */
  buckets: number[];
}

export const emptyHistogram = (): TxHistogram => ({
  n: 0,
  max: 0,
  buckets: TX_BUCKET_BOUNDS_MS.map(() => 0).concat(0),
});

export function recordDuration(h: TxHistogram, ms: number): void {
  const value = Number.isFinite(ms) && ms > 0 ? Math.round(ms) : 0;
  h.n += 1;
  if (value > h.max) h.max = value;
  let i = TX_BUCKET_BOUNDS_MS.findIndex((bound) => value <= bound);
  if (i === -1) i = TX_BUCKET_BOUNDS_MS.length;
  h.buckets[i] += 1;
}

/** p50 / p95 as the upper bound of their bucket, never above the maximum. */
export function durationStats(h: TxHistogram): DurationStats {
  const at = (q: number): number => {
    if (h.n === 0) return 0;
    const rank = Math.ceil(h.n * q);
    let seen = 0;
    for (let i = 0; i < h.buckets.length; i++) {
      seen += h.buckets[i];
      if (seen >= rank) {
        return Math.min(h.max, TX_BUCKET_BOUNDS_MS[i] ?? h.max);
      }
    }
    return h.max;
  };
  return { n: h.n, p50: at(0.5), p95: at(0.95), max: h.max };
}

// -- State of an apply run, kept in SupplierSyncRun.stats.apply ---------------

/**
 * What an apply run carries from attempt to attempt. It lives in the run's
 * stats under `apply`, next to the counters of the fetch, and is written in
 * the same statement as the cursor.
 */
export interface ApplyRunState {
  v: 1;
  /** The read the run writes from (the run itself for `source: 'fetch'`). */
  ledger_run_id: string;
  /** Guards as judged when the run was planned. */
  guards: GuardResult[];
  variants: PlanCounts['variants'];
  collections: { created: number; updated: number; adopted: number };
  links: { added: number; removed: number };
  locks: Partial<Record<FieldGroup, number>>;
  published: number;
  lock_timeouts: number;
  /** Models written on their second try. */
  retries: number;
  write_failures: number;
  /** Models in a row that could not be written (the run fails at the cap). */
  failure_streak: number;
  tx: TxHistogram;
  index: {
    rebuild_calls: number;
    rank_refreshes: number;
    store_rebuilds: number;
    errors: number;
  };
  /** A listed (published) product was written: ranks are refreshed at the end. */
  listed_written: boolean;
  /** A batch rebuild of the index failed: the end of the run rebuilds the store. */
  index_dirty: boolean;
  /** Something the storefront shows was written and not yet revalidated. */
  public_changed: boolean;
  /**
   * Set (and stored) before writes that may change public data, cleared
   * with the batch: a crash in between leaves it set, and the next attempt
   * then counts the run as having changed public data.
   */
  public_pending: boolean;
  revalidations: number;
  stage_ms: Partial<Record<ApplyStage, number>>;
}

export type ApplyRunStats = RunStats & { apply?: ApplyRunState };

export function emptyApplyState(ledgerRunId: string): ApplyRunState {
  return {
    v: 1,
    ledger_run_id: ledgerRunId,
    guards: [],
    variants: { create: 0, activate: 0, deactivate: 0, relink: 0 },
    collections: { created: 0, updated: 0, adopted: 0 },
    links: { added: 0, removed: 0 },
    locks: {},
    published: 0,
    lock_timeouts: 0,
    retries: 0,
    write_failures: 0,
    failure_streak: 0,
    tx: emptyHistogram(),
    index: {
      rebuild_calls: 0,
      rank_refreshes: 0,
      store_rebuilds: 0,
      errors: 0,
    },
    listed_written: false,
    index_dirty: false,
    public_changed: false,
    public_pending: false,
    revalidations: 0,
    stage_ms: {},
  };
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const count = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;

function countMap<K extends string>(
  raw: unknown,
  keys: readonly K[],
): Partial<Record<K, number>> {
  const out: Partial<Record<K, number>> = {};
  if (!isObject(raw)) return out;
  for (const key of keys) {
    const n = count(raw[key]);
    if (n > 0) out[key] = n;
  }
  return out;
}

/**
 * `stats.apply` of an earlier attempt, or null when stage B never started.
 * Lenient: a counter that cannot be read starts at zero; a state without
 * the read it writes from is no state.
 */
export function restoreApplyState(raw: unknown): ApplyRunState | null {
  if (!isObject(raw) || raw.v !== 1) return null;
  const ledgerRunId =
    typeof raw.ledger_run_id === 'string' ? raw.ledger_run_id : '';
  if (!ledgerRunId) return null;
  const fresh = emptyApplyState(ledgerRunId);
  const variants = isObject(raw.variants) ? raw.variants : {};
  const collections = isObject(raw.collections) ? raw.collections : {};
  const links = isObject(raw.links) ? raw.links : {};
  const index = isObject(raw.index) ? raw.index : {};
  const tx = isObject(raw.tx) ? raw.tx : {};
  const buckets = Array.isArray(tx.buckets) ? tx.buckets : [];
  const pending = raw.public_pending === true;
  return {
    ...fresh,
    guards: Array.isArray(raw.guards) ? (raw.guards as GuardResult[]) : [],
    variants: {
      create: count(variants.create),
      activate: count(variants.activate),
      deactivate: count(variants.deactivate),
      relink: count(variants.relink),
    },
    collections: {
      created: count(collections.created),
      updated: count(collections.updated),
      adopted: count(collections.adopted),
    },
    links: { added: count(links.added), removed: count(links.removed) },
    locks: countMap(raw.locks, FIELD_GROUPS),
    published: count(raw.published),
    lock_timeouts: count(raw.lock_timeouts),
    retries: count(raw.retries),
    write_failures: count(raw.write_failures),
    failure_streak: count(raw.failure_streak),
    tx: {
      n: count(tx.n),
      max: count(tx.max),
      buckets: fresh.tx.buckets.map((_, i) => count(buckets[i])),
    },
    index: {
      rebuild_calls: count(index.rebuild_calls),
      rank_refreshes: count(index.rank_refreshes),
      store_rebuilds: count(index.store_rebuilds),
      errors: count(index.errors),
    },
    listed_written: raw.listed_written === true,
    index_dirty: raw.index_dirty === true,
    // A crash between the mark and the end of its batch: assume the worst.
    public_changed: raw.public_changed === true || pending,
    public_pending: false,
    revalidations: count(raw.revalidations),
    stage_ms: countMap(raw.stage_ms, APPLY_STAGES),
  };
}

/**
 * The stored cursor of stage B. Anything else (nothing stored, or the
 * cursor the fetch stages left behind) starts stage B at its first stage.
 */
export function restoreApplyCursor(raw: unknown): ApplyCursor {
  const o = isObject(raw) ? raw : {};
  const total = count(o.total);
  switch (o.stage) {
    case 'collections':
      return { stage: 'collections' };
    case 'products':
      return { stage: 'products', batch_i: count(o.batch_i), total };
    case 'finalize':
      return { stage: 'finalize', total };
    case 'report':
      return { stage: 'report', total };
    default:
      return { stage: 'plan' };
  }
}

// -- Report of an apply run ---------------------------------------------------

export function emptyOutcomeCounts(): Record<LastApplyAction, number> {
  const out = {} as Record<LastApplyAction, number>;
  for (const action of LAST_APPLY_ACTIONS) out[action] = 0;
  return out;
}

export const isLastApplyAction = (v: unknown): v is LastApplyAction =>
  typeof v === 'string' &&
  (LAST_APPLY_ACTIONS as readonly string[]).includes(v);

export const isModelAction = (v: unknown): v is ModelAction =>
  typeof v === 'string' && (MODEL_ACTIONS as readonly string[]).includes(v);

export const isApplyIssueCode = (v: unknown): v is ApplyIssueCode =>
  typeof v === 'string' && (APPLY_ISSUE_CODES as readonly string[]).includes(v);

export function buildApplyBlock(input: {
  options: ApplyOptions;
  text_lang: string;
  state: ApplyRunState;
  /** Models by SupplierModel.last_apply_action of this run. */
  models: Record<LastApplyAction, number>;
}): ApplyReportBlock {
  const { state } = input;
  return {
    v: 1,
    options: input.options,
    text_lang: input.text_lang,
    ledger_run_id: state.ledger_run_id,
    models: input.models,
    variants: { ...state.variants },
    collections: { ...state.collections },
    links: { ...state.links },
    locks: { ...state.locks },
    published: state.published,
    guards: state.guards,
    tx_ms: durationStats(state.tx),
    lock_timeouts: state.lock_timeouts,
    retries: state.retries,
    index: {
      rebuild_calls: state.index.rebuild_calls,
      rank_refreshes: state.index.rank_refreshes,
      store_rebuilds: state.index.store_rebuilds,
    },
    revalidations: state.revalidations,
    stage_ms: { ...state.stage_ms },
  };
}

export interface ApplyReportMeta {
  connector: string;
  environment: string;
  brand: string;
  shapes_source: string;
  source: ApplyOptions['source'];
  /** Code of the failure, or null. */
  failed_code: string | null;
  /** Counters of the read of this run; null for `source: 'ledger'`. */
  fetch: {
    listed: number;
    detailed: number;
    variants: number;
    not_returned: number;
    missing_sweep: string;
  } | null;
}

/**
 * The whole report of an apply run. It is NOT the dry run's report with a
 * block added: that one holds cost ranges and sample prices, and an apply
 * report holds no amount (R14).
 */
export function buildApplyReport(
  meta: ApplyReportMeta,
  block: ApplyReportBlock,
): { report: Record<string, unknown>; bytes: number } {
  const report = pgSafeJson({
    v: 2,
    mode: 'APPLY',
    connector: meta.connector,
    environment: meta.environment,
    brand: meta.brand,
    shapes_source: meta.shapes_source,
    source: meta.source,
    failed_code: meta.failed_code,
    fetch: meta.fetch,
    [REPORT_KEY_APPLY]: block,
  }) as Record<string, unknown>;
  return { report, bytes: bytesOf(report) };
}
