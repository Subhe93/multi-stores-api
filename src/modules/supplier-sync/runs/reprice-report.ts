import { pgSafeJson } from '../connectors/normalize.util';
import {
  CHANGE_BUCKET_BOUNDS_PCT,
  MODEL_PRICE_ACTIONS,
  PREVIEW_SAMPLES_ALT,
  PREVIEW_SAMPLES_DOWN,
  PREVIEW_SAMPLES_EVEN,
  PREVIEW_SAMPLES_UP,
  PRICE_ACTIONS,
  PRICE_ISSUE_CODES,
  REPORT_KEY_REPRICE,
  REPORT_KEY_REPRICE_PREVIEW,
  REPRICE_STAGES,
  SALE_STATES,
  type ModelPriceAction,
  type PriceAction,
  type PriceGuardCode,
  type PriceIssueCode,
  type RepriceStage,
  type SaleState,
} from '../pricing/pricing.constants';
import {
  VARIANT_CHANGES,
  type AltCurrencyBlock,
  type ChangeStats,
  type DirectionStats,
  type MarginBlock,
  type ModelPricePlan,
  type PriceGuardResult,
  type PriceSample,
  type PricedVariantInput,
  type RepriceCounts,
  type RepriceCursor,
  type RepricePreviewBlock,
  type RepriceReportBlock,
  type RuleSet,
  type VariantChangeCounts,
} from '../pricing/pricing.types';
import {
  REPORT_MAX_BYTES,
  type RepriceOptions,
} from '../supplier-sync.constants';
import {
  durationStats,
  emptyHistogram,
  type TxHistogram,
} from './apply-report';
import type { RunStats } from './run-state';

// Counters, the stored state and the two report blocks of a REPRICE run
// (PHASE3-DESIGN 7.5 to 7.7). Pure: no database, no clock.
//
// What this file may hold: counts, codes, percentages, durations, ids and
// SALE prices (public once applied). It never sees a supplier amount: the
// plans it reads carry flags and sale prices only.
//
// Arithmetic: a percentage is handled as a whole number of hundredths of a
// percent, an amount as a whole number of cents (BigInt). No float touches
// either.

// -- Exact helpers ------------------------------------------------------------

const PCT_TEXT = /^(-?)(\d{1,15})(?:\.(\d{1,2}))?$/;
const MONEY_TEXT = /^(\d{1,12})(?:\.(\d{1,2}))?$/;

/** "12.34" -> 1234, "-5" -> -500. Null: not a percentage with two places. */
export function pctToHundredths(
  text: string | null | undefined,
): number | null {
  if (typeof text !== 'string') return null;
  const m = PCT_TEXT.exec(text);
  if (!m) return null;
  const value = Number(m[2]) * 100 + Number((m[3] ?? '').padEnd(2, '0'));
  if (!Number.isSafeInteger(value)) return null;
  return m[1] && value !== 0 ? -value : value;
}

/** 1234 -> "12.34", -500 -> "-5.00". */
export function hundredthsToPct(value: number): string {
  const abs = Math.abs(value);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, '0');
  return `${value < 0 ? '-' : ''}${whole}.${frac}`;
}

/** "76.00" -> 7600n. Null: not a non-negative amount with two places. */
export function moneyToCents(text: string | null | undefined): bigint | null {
  if (typeof text !== 'string') return null;
  const m = MONEY_TEXT.exec(text);
  if (!m) return null;
  return BigInt(m[1]) * 100n + BigInt((m[2] ?? '').padEnd(2, '0'));
}

/** The element of rank ceil(n x q) of an ascending list (nearest rank). */
function rankOf(sorted: number[], q: number): number {
  const rank = Math.max(1, Math.ceil(sorted.length * q));
  return sorted[Math.min(sorted.length, rank) - 1];
}

function directionStats(sorted: number[]): DirectionStats | null {
  if (!sorted.length) return null;
  return {
    n: sorted.length,
    min_pct: hundredthsToPct(sorted[0]),
    median_pct: hundredthsToPct(rankOf(sorted, 0.5)),
    p95_pct: hundredthsToPct(rankOf(sorted, 0.95)),
    max_pct: hundredthsToPct(sorted[sorted.length - 1]),
  };
}

/** Index of the histogram bucket of a change (a bound falls in the lower one). */
export function changeBucket(hundredths: number): number {
  const abs = Math.abs(hundredths);
  const i = CHANGE_BUCKET_BOUNDS_PCT.findIndex((bound) => abs <= bound * 100);
  return i === -1 ? CHANGE_BUCKET_BOUNDS_PCT.length : i;
}

// -- Counters -----------------------------------------------------------------

export function emptyChangeCounts(): VariantChangeCounts {
  const out = {} as VariantChangeCounts;
  for (const change of VARIANT_CHANGES) out[change] = 0;
  return out;
}

export function addChangeCounts(
  into: VariantChangeCounts,
  from: Partial<VariantChangeCounts>,
): void {
  for (const change of VARIANT_CHANGES) {
    const n = from[change];
    if (typeof n === 'number' && Number.isFinite(n) && n > 0) {
      into[change] += Math.floor(n);
    }
  }
}

export function emptyRepriceCounts(): RepriceCounts {
  const models = {} as Record<ModelPriceAction, number>;
  for (const action of MODEL_PRICE_ACTIONS) models[action] = 0;
  return {
    models,
    variants: emptyChangeCounts(),
    priced_before: 0,
    priced_after: 0,
    price_lost: 0,
    below_cost: 0,
    zero_guard: 0,
  };
}

export function emptyActionCounts(): Record<PriceAction, number> {
  const out = {} as Record<PriceAction, number>;
  for (const action of PRICE_ACTIONS) out[action] = 0;
  return out;
}

export function emptySaleStateCounts(): Record<SaleState, number> {
  const out = {} as Record<SaleState, number>;
  for (const state of SALE_STATES) out[state] = 0;
  return out;
}

export const isPriceAction = (v: unknown): v is PriceAction =>
  typeof v === 'string' && (PRICE_ACTIONS as readonly string[]).includes(v);

export const isSaleState = (v: unknown): v is SaleState =>
  typeof v === 'string' && (SALE_STATES as readonly string[]).includes(v);

const isPricedState = (state: SaleState | null): boolean =>
  state === 'PRICED' || state === 'HELD';

// -- Samples ------------------------------------------------------------------

/**
 * Keeps at most `keep` items spread evenly over a stream of unknown length,
 * in bounded memory and without chance: every `stride`-th item is kept, and
 * when twice `keep` items are held every second one is dropped and the
 * stride doubles. The same stream always gives the same sample.
 */
export class EvenSampler<T> {
  private items: T[] = [];
  private stride = 1;
  private seen = 0;

  constructor(private readonly keep: number) {}

  add(item: T): void {
    if (this.keep <= 0) return;
    if (this.seen % this.stride === 0) {
      this.items.push(item);
      if (this.items.length >= this.keep * 2) {
        this.items = this.items.filter((_, i) => i % 2 === 0);
        this.stride *= 2;
      }
    }
    this.seen += 1;
  }

  result(): T[] {
    const n = this.items.length;
    if (n <= this.keep) return [...this.items];
    const out: T[] = [];
    for (let i = 0; i < this.keep; i++) {
      out.push(this.items[Math.floor((i * n) / this.keep)]);
    }
    return out;
  }
}

interface RankedSample {
  rank: number;
  sample: PriceSample;
}

/** The `keep` largest ranks; among equal ranks the first seen stays. */
function keepTop(list: RankedSample[], entry: RankedSample, keep: number) {
  if (keep <= 0) return;
  let at = list.length;
  while (at > 0 && list[at - 1].rank < entry.rank) at -= 1;
  if (at >= keep) return;
  list.splice(at, 0, entry);
  if (list.length > keep) list.length = keep;
}

// -- Collector of the plan stage ----------------------------------------------

/**
 * Feeds on the plans of a run in key order and keeps what the preview
 * needs: counters, one number per changed price (for the median and the
 * 95th percentile), and bounded samples. No plan is kept.
 */
export class RepricePreviewCollector {
  readonly counts: RepriceCounts = emptyRepriceCounts();
  readonly issues: Partial<Record<PriceIssueCode, number>> = {};
  /** Signed change of every priced variant that had a price, in hundredths. */
  private readonly changes: number[] = [];
  /** Largest ratio between an old and a new price, as a fraction. */
  private factor: { hi: bigint; lo: bigint } | null = null;
  private readonly up: RankedSample[] = [];
  private readonly down: RankedSample[] = [];
  private readonly even = new EvenSampler<PriceSample>(PREVIEW_SAMPLES_EVEN);
  private readonly alt = new Map<
    string,
    {
      priced: number;
      sampler: EvenSampler<AltCurrencyBlock['samples'][number]>;
    }
  >();

  /**
   * `_variants` are the ledger rows the plan was made from. They are no
   * longer read: "priced before" is judged from the shop values the plan
   * carries (a ledger sale state misses prices the import or the owner set).
   */
  add(plan: ModelPricePlan, _variants?: readonly PricedVariantInput[]): void {
    const { counts } = this;
    counts.models[plan.action] = (counts.models[plan.action] ?? 0) + 1;
    addChangeCounts(counts.variants, plan.counts);
    if (plan.zero_guard) counts.zero_guard += 1;
    // Counted from the shop side: a variant a visitor can buy at a price
    // today, whoever set that price (the import, the owner or REPRICE). It is
    // lost when the plan hides it; a manual model hides nothing.
    for (const v of plan.variants) {
      if (v.active_before !== true) continue;
      const before = moneyToCents(v.old_amount);
      if (before === null || before <= 0n) continue;
      counts.priced_before += 1;
      if (v.set_active === false) counts.price_lost += 1;
    }
    for (const issue of plan.issues) {
      if (!(PRICE_ISSUE_CODES as readonly string[]).includes(issue.code)) {
        continue;
      }
      this.issues[issue.code] = (this.issues[issue.code] ?? 0) + 1;
    }
    for (const v of plan.variants) {
      if (isPricedState(v.state)) counts.priced_after += 1;
      if (v.below_cost) counts.below_cost += 1;
      for (const [currency, amount] of Object.entries(v.alt ?? {})) {
        let entry = this.alt.get(currency);
        if (!entry) {
          entry = {
            priced: 0,
            sampler: new EvenSampler(PREVIEW_SAMPLES_ALT),
          };
          this.alt.set(currency, entry);
        }
        entry.priced += 1;
        entry.sampler.add({
          model_code: plan.supplier_code,
          supplier_sku: v.supplier_sku,
          amount,
        });
      }
      // The distribution and the samples are about prices the rule writes:
      // a held variant keeps its price, a manual or unpriced one has none.
      if (v.state !== 'PRICED' || v.target === null) continue;
      const pct = pctToHundredths(v.change_pct);
      if (pct !== null) {
        this.changes.push(pct);
        this.addFactor(v.old_amount, v.target);
      }
      if (v.change === 'same') continue;
      const sample: PriceSample = {
        model_code: plan.supplier_code,
        supplier_sku: v.supplier_sku,
        old_amount: v.change === 'first_price' ? null : v.old_amount,
        new_amount: v.target,
        change_pct: v.change === 'first_price' ? null : v.change_pct,
      };
      this.even.add(sample);
      if (pct !== null && pct > 0) {
        keepTop(this.up, { rank: pct, sample }, PREVIEW_SAMPLES_UP);
      } else if (pct !== null && pct < 0) {
        keepTop(this.down, { rank: -pct, sample }, PREVIEW_SAMPLES_DOWN);
      }
    }
  }

  private addFactor(oldAmount: string | null, newAmount: string): void {
    const a = moneyToCents(oldAmount);
    const b = moneyToCents(newAmount);
    if (a === null || b === null || a <= 0n || b <= 0n) return;
    const hi = a > b ? a : b;
    const lo = a > b ? b : a;
    const best = this.factor;
    if (!best || hi * best.lo > best.hi * lo) this.factor = { hi, lo };
  }

  /**
   * The distribution of the changes. Each direction is given as magnitudes
   * (a decrease of 12 % is "12.00" under `down`); the overall median is
   * signed. Quantiles are nearest rank: no value is invented between two
   * prices. `max_factor` is rounded UP to two places, so a factor a hair
   * above a limit never prints as the limit itself.
   */
  change(): ChangeStats {
    const all = [...this.changes].sort((a, b) => a - b);
    const up = all.filter((v) => v > 0);
    const down = all
      .filter((v) => v < 0)
      .map((v) => -v)
      .sort((a, b) => a - b);
    const histogram = CHANGE_BUCKET_BOUNDS_PCT.map(() => 0).concat(0);
    for (const v of all) histogram[changeBucket(v)] += 1;
    let maxFactor: string | null = null;
    if (this.factor) {
      const { hi, lo } = this.factor;
      const hundredths = (hi * 100n + lo - 1n) / lo;
      const text = hundredths.toString().padStart(3, '0');
      maxFactor = `${text.slice(0, -2)}.${text.slice(-2)}`;
    }
    return {
      up: directionStats(up),
      down: directionStats(down),
      median_pct: all.length ? hundredthsToPct(rankOf(all, 0.5)) : null,
      max_factor: maxFactor,
      histogram,
    };
  }

  samples(): RepricePreviewBlock['samples'] {
    return {
      up: this.up.map((e) => e.sample),
      down: this.down.map((e) => e.sample),
      even: this.even.result(),
    };
  }

  altBlocks(): AltCurrencyBlock[] {
    return [...this.alt.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([currency, entry]) => ({
        currency,
        priced: entry.priced,
        samples: entry.sampler.result(),
      }));
  }
}

// -- Preview block ------------------------------------------------------------

/** Hard guards that block, and the confirmable ones still waiting for an accept. */
export function splitGuards(guards: readonly PriceGuardResult[]): {
  hard: PriceGuardResult[];
  needs_accept: PriceGuardCode[];
} {
  return {
    hard: guards.filter((g) => g.blocking && !g.confirmable),
    needs_accept: guards
      .filter((g) => g.blocking && g.confirmable)
      .map((g) => g.code),
  };
}

export function buildRepricePreviewBlock(input: {
  options: RepriceOptions;
  rule_set: { version: number; fingerprint: string; rules: RuleSet };
  currency: string;
  ledger_run_id: string;
  collector: RepricePreviewCollector;
  change: ChangeStats;
  margin: MarginBlock;
  guards: PriceGuardResult[];
  digest: string;
}): RepricePreviewBlock {
  const split = splitGuards(input.guards);
  return {
    v: 1,
    options: input.options,
    rule_set: input.rule_set,
    currency: input.currency,
    ledger_run_id: input.ledger_run_id,
    counts: input.collector.counts,
    change: input.change,
    samples: input.collector.samples(),
    alt: input.collector.altBlocks(),
    margin: input.margin,
    issues: { ...input.collector.issues },
    guards: input.guards,
    blocking: split.hard.length > 0,
    needs_accept: split.needs_accept,
    digest: input.digest,
  };
}

// -- State of a REPRICE run, kept in SupplierSyncRun.stats.reprice ------------

/**
 * What a REPRICE run carries from attempt to attempt. It lives in the run's
 * stats under `reprice` and is written in the same statement as the cursor.
 */
export interface RepriceRunState {
  v: 1;
  /** The read the run prices from. */
  ledger_run_id: string;
  rule_set_version: number;
  /** Guards as judged by the plan stage. */
  guards: PriceGuardResult[];
  /**
   * The preview of the plan stage. An apply keeps it here, so its report
   * holds it also when a later attempt resumes after that stage.
   */
  preview: RepricePreviewBlock | null;
  /**
   * Summed over the plans of the `prices` stage of every attempt: a written
   * model and a model with nothing to write alike (design T-D3: what the
   * preview counted is what the apply did), each model once per run. A
   * model whose write failed is not counted.
   */
  changes: VariantChangeCounts;
  /**
   * Model codes of the unfinished batch whose plan is already in `changes`.
   * Stored with the counters, cleared when the batch is finished: a resumed
   * batch plans its written models again (as unchanged) and must not count
   * them twice.
   */
  counted: string[];
  zero_guard: number;
  lock_timeouts: number;
  /** Models written on their second try. */
  retries: number;
  /** Models left out because their rows moved twice between read and write. */
  rows_moved: number;
  write_failures: number;
  /** Models in a row that could not be written (the run fails at the cap). */
  failure_streak: number;
  tx: TxHistogram;
  index: {
    rebuild_calls: number;
    price_rebuilds: number;
    rank_refreshes: number;
    store_rebuilds: number;
    errors: number;
  };
  /** `rebuildProducts` ran: the name ranks are refreshed once at the end. */
  ranks_dirty: boolean;
  /** A published product was written: the price rows are rebuilt once at the end. */
  prices_dirty: boolean;
  /** A batch rebuild failed or a batch was cut short: the end rebuilds the store. */
  index_dirty: boolean;
  /** Something the storefront shows was written and not yet revalidated. */
  public_dirty: boolean;
  /**
   * Set (and stored) before the writes of a batch that change public data,
   * cleared with the batch: a crash in between leaves it set, and the next
   * attempt then counts the run as having changed public data.
   */
  public_pending: boolean;
  revalidations: number;
  /** ISO time of the storefront flush of this run; null = none yet. */
  revalidated_at: string | null;
  stage_ms: Partial<Record<RepriceStage, number>>;
  /** The run reached the end and the rule set was marked APPLIED. */
  finished: boolean;
}

export type RepriceRunStats = RunStats & { reprice?: RepriceRunState };

export function emptyRepriceState(
  ledgerRunId: string,
  ruleSetVersion: number,
): RepriceRunState {
  return {
    v: 1,
    ledger_run_id: ledgerRunId,
    rule_set_version: ruleSetVersion,
    guards: [],
    preview: null,
    changes: emptyChangeCounts(),
    counted: [],
    zero_guard: 0,
    lock_timeouts: 0,
    retries: 0,
    rows_moved: 0,
    write_failures: 0,
    failure_streak: 0,
    tx: emptyHistogram(),
    index: {
      rebuild_calls: 0,
      price_rebuilds: 0,
      rank_refreshes: 0,
      store_rebuilds: 0,
      errors: 0,
    },
    ranks_dirty: false,
    prices_dirty: false,
    index_dirty: false,
    public_dirty: false,
    public_pending: false,
    revalidations: 0,
    revalidated_at: null,
    stage_ms: {},
    finished: false,
  };
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
/** Bound of `RepriceRunState.counted` as restored (a batch is far smaller). */
const COUNTED_MAX = 1_000;
const count = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;

/**
 * `stats.reprice` of an earlier attempt, or null when the run never started.
 * Lenient: a counter that cannot be read starts at zero; a state without the
 * read and the rule set it prices with is no state.
 */
export function restoreRepriceState(raw: unknown): RepriceRunState | null {
  if (!isObject(raw) || raw.v !== 1) return null;
  const ledgerRunId =
    typeof raw.ledger_run_id === 'string' ? raw.ledger_run_id : '';
  const version = count(raw.rule_set_version);
  if (!ledgerRunId || version <= 0) return null;
  const fresh = emptyRepriceState(ledgerRunId, version);
  const index = isObject(raw.index) ? raw.index : {};
  const tx = isObject(raw.tx) ? raw.tx : {};
  const buckets = Array.isArray(tx.buckets) ? tx.buckets : [];
  const stageMs: Partial<Record<RepriceStage, number>> = {};
  if (isObject(raw.stage_ms)) {
    for (const stage of REPRICE_STAGES) {
      const ms = count(raw.stage_ms[stage]);
      if (ms > 0) stageMs[stage] = ms;
    }
  }
  const changes = emptyChangeCounts();
  if (isObject(raw.changes)) addChangeCounts(changes, raw.changes);
  // At most one batch of codes; anything else is dropped (counted again).
  const counted = Array.isArray(raw.counted)
    ? [
        ...new Set(
          raw.counted.filter(
            (c): c is string =>
              typeof c === 'string' && c !== '' && c.length <= 64,
          ),
        ),
      ].slice(0, COUNTED_MAX)
    : [];
  const preview =
    isObject(raw.preview) &&
    raw.preview.v === 1 &&
    typeof raw.preview.digest === 'string'
      ? (raw.preview as unknown as RepricePreviewBlock)
      : null;
  // A crash between the mark and the end of its batch: assume the worst.
  // The products of that batch may have changed without their index rows,
  // so the end of the run rebuilds the index of the store.
  const pending = raw.public_pending === true;
  return {
    ...fresh,
    guards: Array.isArray(raw.guards) ? (raw.guards as PriceGuardResult[]) : [],
    preview,
    changes,
    counted,
    zero_guard: count(raw.zero_guard),
    lock_timeouts: count(raw.lock_timeouts),
    retries: count(raw.retries),
    rows_moved: count(raw.rows_moved),
    write_failures: count(raw.write_failures),
    failure_streak: count(raw.failure_streak),
    tx: {
      n: count(tx.n),
      max: count(tx.max),
      buckets: fresh.tx.buckets.map((_, i) => count(buckets[i])),
    },
    index: {
      rebuild_calls: count(index.rebuild_calls),
      price_rebuilds: count(index.price_rebuilds),
      rank_refreshes: count(index.rank_refreshes),
      store_rebuilds: count(index.store_rebuilds),
      errors: count(index.errors),
    },
    ranks_dirty: raw.ranks_dirty === true,
    prices_dirty: raw.prices_dirty === true || pending,
    index_dirty: raw.index_dirty === true || pending,
    public_dirty: raw.public_dirty === true || pending,
    public_pending: false,
    revalidations: count(raw.revalidations),
    revalidated_at:
      typeof raw.revalidated_at === 'string' && raw.revalidated_at
        ? raw.revalidated_at
        : null,
    stage_ms: stageMs,
    finished: raw.finished === true,
  };
}

/**
 * The stored cursor of a REPRICE run. Anything unreadable starts the run at
 * its first stage. `plan` never resumes in the middle: the digest is
 * computed over the whole selection.
 */
export function restoreRepriceCursor(raw: unknown): RepriceCursor {
  const o = isObject(raw) ? raw : {};
  const total = count(o.total);
  const done = Math.min(count(o.done), total);
  const after =
    typeof o.after_code === 'string' && o.after_code ? o.after_code : null;
  switch (o.stage) {
    case 'prices':
      return { stage: 'prices', after_code: after, done, total };
    case 'finalize':
      return { stage: 'finalize', after_code: null, done: total, total };
    case 'report':
      return { stage: 'report', after_code: null, done: total, total };
    default:
      return { stage: 'plan', after_code: null, done: 0, total: 0 };
  }
}

// -- Report -------------------------------------------------------------------

export function buildRepriceBlock(input: {
  options: RepriceOptions;
  currency: string;
  state: RepriceRunState;
  /** Models by SupplierModel.price_action of this run. */
  models: Record<PriceAction, number>;
  /** Variants of those models by SupplierVariant.sale_state. */
  variants: Record<SaleState, number>;
  /** Rows on the pending list, status PENDING. */
  pending: number;
}): RepriceReportBlock {
  const { state } = input;
  return {
    v: 1,
    options: input.options,
    rule_set_version: state.rule_set_version,
    currency: input.currency,
    ledger_run_id: state.ledger_run_id,
    models: input.models,
    variants: input.variants,
    changes: { ...state.changes },
    zero_guard: state.zero_guard,
    pending: input.pending,
    guards: state.guards,
    tx_ms: durationStats(state.tx),
    lock_timeouts: state.lock_timeouts,
    retries: state.retries,
    rows_moved: state.rows_moved,
    index: {
      rebuild_calls: state.index.rebuild_calls,
      price_rebuilds: state.index.price_rebuilds,
      rank_refreshes: state.index.rank_refreshes,
      store_rebuilds: state.index.store_rebuilds,
    },
    revalidations: state.revalidations,
    stage_ms: { ...state.stage_ms },
    finished: state.finished,
  };
}

export interface RepriceReportMeta {
  mode: string;
  connector: string;
  shapes_source: string;
  /** Code of the failure, or null. */
  failed_code: string | null;
}

const bytesOf = (value: unknown): number =>
  Buffer.byteLength(JSON.stringify(value), 'utf8');

/**
 * The whole report of a REPRICE run: the preview of its plan stage and, for
 * an apply, what was executed. When it would pass the size cap the samples
 * go first, then the model codes of the margin block: the counts, the
 * guards and the digest, which the API decides on, always stay.
 */
export function buildRepriceReport(
  meta: RepriceReportMeta,
  preview: RepricePreviewBlock | null,
  block: RepriceReportBlock | null,
): { report: Record<string, unknown>; bytes: number } {
  const assemble = (p: RepricePreviewBlock | null) =>
    pgSafeJson({
      v: 1,
      kind: 'REPRICE',
      mode: meta.mode,
      connector: meta.connector,
      shapes_source: meta.shapes_source,
      failed_code: meta.failed_code,
      ...(p ? { [REPORT_KEY_REPRICE_PREVIEW]: p } : {}),
      ...(block ? { [REPORT_KEY_REPRICE]: block } : {}),
    }) as Record<string, unknown>;
  let report = assemble(preview);
  let bytes = bytesOf(report);
  if (preview && bytes > REPORT_MAX_BYTES) {
    const slim: RepricePreviewBlock = {
      ...preview,
      samples: { up: [], down: [], even: [] },
      alt: preview.alt.map((a) => ({ ...a, samples: [] })),
    };
    report = assemble(slim);
    bytes = bytesOf(report);
    if (bytes > REPORT_MAX_BYTES) {
      report = assemble({
        ...slim,
        margin: { ...slim.margin, model_codes: [] },
      });
      bytes = bytesOf(report);
    }
  }
  return { report, bytes };
}
