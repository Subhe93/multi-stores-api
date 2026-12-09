import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { QuoteTier } from '@multi-stores/core/quote-bands';
import {
  MAX_WRITE_FAILURE_STREAK,
  WRITE_RETRY_WAIT_MS,
} from '../apply/apply.constants';
import { ApplyRunLostError, type WriteScope } from '../apply/apply.types';
import { SupplierError } from '../connectors/supplier-errors';
import { createPlanDigest } from '../pricing/digest';
import { createMarginCheck } from '../pricing/margin-check';
import { evaluatePriceGuards } from '../pricing/price-guards';
import { priceModel } from '../pricing/price-planner';
import {
  REPRICE_BATCH_MODELS,
  type PriceAction,
  type PriceGuardCode,
  type PriceIssueCode,
  type RepriceStage,
} from '../pricing/pricing.constants';
import {
  PriceLedgerReader,
  PriceWriter,
  RepriceListingIndex,
  RuleSetStore,
  ShopPriceReader,
  type ChooseRulesFn,
  type CreateMarginCheckFn,
  type CreatePlanDigestFn,
  type EvaluatePriceGuardsFn,
  type LedgerPricedModel,
  type MarginVariantInput,
  type ModelPricePlan,
  type ModelRules,
  type ParseRuleSetFn,
  type PredictedChangeFn,
  type PriceGuardResult,
  type PriceModelFn,
  type PricePlanIssue,
  type PriceWriteContext,
  type PriceWriteResult,
  type RepriceCursor,
  type RepriceFilter,
  type RepricePreviewBlock,
  type RepriceProgress,
  type RuleSet,
} from '../pricing/pricing.types';
import {
  chooseRules,
  parseRuleSet,
  predictedChangePct,
} from '../pricing/rule-set';
import {
  RUN_MODE_APPLY,
  SHAPES_UNVERIFIED_MAX_MODELS,
  resolveRepriceOptions,
  storedRepriceQueued,
  type RepriceOptions,
  type RepriceQueuedSettings,
} from '../supplier-sync.constants';
import { ApplyRevalidation } from './apply-effects';
import { recordDuration } from './apply-report';
import { RunLostError, type ExecuteResult } from './dry-run.executor';
import {
  RepricePreviewCollector,
  addChangeCounts,
  buildRepriceBlock,
  buildRepricePreviewBlock,
  buildRepriceReport,
  emptyActionCounts,
  emptyRepriceCounts,
  emptyRepriceState,
  emptySaleStateCounts,
  restoreRepriceCursor,
  restoreRepriceState,
  type RepriceRunState,
  type RepriceRunStats,
} from './reprice-report';
import {
  RepriceRunStore,
  type RepriceIssue,
  type RepriceStoreFacts,
} from './reprice-run.store';
import type { ClaimedRun } from './run-claim.service';
import { restoreRunStats } from './run-state';

export interface RepriceExecuteInput {
  run: ClaimedRun;
  connection: { id: string; store_id: string; connector_key: string };
  /** RunClaimService.owner(): every write checks the run is still ours. */
  owner: string;
  /** Cancel / shutdown (reason 'shutdown' hands the run back). */
  signal: AbortSignal;
  /** The runner's check that the app is in effect for the store: 'ok' or not. */
  storeGate: () => Promise<string>;
}

/** The pure functions of the price side (pricing/, part A of the design). */
export interface RepricePure {
  priceModel: PriceModelFn;
  evaluatePriceGuards: EvaluatePriceGuardsFn;
  createPlanDigest: CreatePlanDigestFn;
  createMarginCheck: CreateMarginCheckFn;
  parseRuleSet: ParseRuleSetFn;
  chooseRules: ChooseRulesFn;
  predictedChangePct: PredictedChangeFn;
}

const REAL_PURE: RepricePure = {
  priceModel,
  evaluatePriceGuards,
  createPlanDigest,
  createMarginCheck,
  parseRuleSet,
  chooseRules,
  predictedChangePct,
};

/** Test hooks of the REPRICE executor (no real waiting, crash simulation). */
export interface RepriceTuning {
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Called after the transaction of a model (before the pause). */
  afterModel?: (supplierCode: string) => void | Promise<void>;
  /** Called after a batch of the `prices` stage is committed. */
  afterBatch?: (batchIndex: number) => void | Promise<void>;
  /** Stand-ins for pure functions (specs of the executor only). */
  pure?: Partial<RepricePure>;
}
export const SUPPLIER_REPRICE_TUNING = Symbol('SUPPLIER_REPRICE_TUNING');

/** Why the run stopped without finishing. */
class RepriceStop extends Error {
  constructor(
    readonly kind: 'shutdown' | 'cancelled' | 'failed',
    /** `CODE: text` of a failed run. */
    readonly error: string | null = null,
  ) {
    super(kind);
    this.name = 'RepriceStop';
  }
}

/** Everything one attempt works with. */
interface Session {
  input: RepriceExecuteInput;
  apply: boolean;
  options: RepriceOptions;
  queued: RepriceQueuedSettings;
  stats: RepriceRunStats;
  state: RepriceRunState;
  /** Issues collected since the last commit. */
  pending: RepriceIssue[];
}

/** The settings and facts of a run, read once per attempt. */
interface Prepared {
  /** Null: the store or its creator could not be read. */
  scope: WriteScope | null;
  filter: RepriceFilter;
  /** Null: the stored rule set cannot be used. */
  rule_set: RuleSet | null;
  /** The currency the run prices in (as queued, upper case). */
  currency: string;
  facts: { app_on: boolean; store_readable: boolean; rule_set_valid: boolean };
  /** What the rule change alone predicts, in percent; null when unknown. */
  predicted_pct: string | null;
  /** The store's quantity bands; null skips the margin check. */
  tiers: QuoteTier[] | null;
  ctx: PriceWriteContext;
}

interface Planned {
  model: LedgerPricedModel;
  plan: ModelPricePlan;
  rules: ModelRules;
}

/** How far back an ended run is still given its missing storefront flush. */
const ENDED_FLUSH_WINDOW_MS = 24 * 60 * 60 * 1000;

/** The guards that need no plan: judged before anything is read or written. */
const PRE_PLAN_GUARDS: readonly PriceGuardCode[] = [
  'GUARD_APP_OFF',
  'GUARD_STORE_UNREADABLE',
  'PRICE_RULE_INVALID',
];

// Fixed texts. An issue or an error of a REPRICE run names a code, a model
// or item code and a state word: never an amount (PHASE3-DESIGN 13).
const GUARD_TEXT: Readonly<Record<PriceGuardCode, string>> = {
  GUARD_APP_OFF: 'the supplier sync app is not in effect for this store',
  GUARD_STORE_UNREADABLE:
    'the store, its creator or its currency could not be read, or the currency changed since the run was queued',
  PRICE_RULE_INVALID:
    'the saved price rules can no longer be used; nothing was changed',
  REPRICE_PLAN_CHANGED:
    'the supplier data or the products changed since the preview; a new preview is needed',
  GUARD_PRICE_LOSS:
    'more than half of the variants that have a price today would lose it',
  GUARD_UNPRICED_SHARE: 'too many variants would be hidden',
  GUARD_MEDIAN_JUMP: 'the typical price change is unusually large',
  GUARD_EXTREME:
    'at least one price would change by more than a factor of three',
  GUARD_BELOW_COST: 'at least one variant would be sold below what it costs',
  GUARD_RULE_NOT_EXPLAINING:
    'the price changes are not explained by the change of the rules alone',
};

const ISSUE_TEXT: Readonly<Partial<Record<PriceIssueCode, string>>> = {
  PRICE_MISSING:
    'The variant has no usable supplier price and is hidden until one arrives.',
  PRICE_MANUAL:
    'The model was edited by hand in the shop; the rules leave it alone until it is released.',
  PRICE_HELD:
    'A large price change at the supplier waits for approval; the variant keeps the price it has.',
  PRICE_ZERO_UNPUBLISHED:
    'A published product without any price was taken back to draft.',
  PRICE_ROWS_MOVED:
    'The product was saved by somebody else while the run was writing it; it was left as it is and the next run handles it.',
  PRICE_VARIANT_UNLINKED:
    'The supplier variant has no shop variant; the next import links it.',
  PRICE_OUT_OF_RANGE:
    'The computed price does not fit the shop; the variant was left as it is.',
  WRITE_LOCK_TIMEOUT:
    'The model could not be written: another change held its rows. Nothing was written for it; the next run writes it.',
};

const STATE_WORD = /^[a-z_]{1,24}$/;
const CLASS_NAME = /[^A-Za-z0-9_]/g;

const realSleep = (ms: number): Promise<void> =>
  ms > 0
    ? new Promise((resolve) => setTimeout(resolve, ms))
    : Promise.resolve();

const codeOf = (error: string | null): string | null =>
  error ? error.split(':')[0] : null;

/** The error of a run whose rule set has no rule for a model. */
const RULE_INVALID_ERROR =
  'PRICE_RULE_INVALID: ' + GUARD_TEXT.PRICE_RULE_INVALID;

const guardError = (guard: PriceGuardResult): string =>
  `${guard.code}: ${GUARD_TEXT[guard.code] ?? 'a guard stopped the run'}`;

function guardIssue(guard: PriceGuardResult): RepriceIssue {
  return {
    code: guard.code,
    ref: null,
    message: `The run stopped before it wrote anything: ${GUARD_TEXT[guard.code] ?? 'a guard stopped it'}.`,
  };
}

/** An issue of a plan as it is stored: the fixed text and the state word. */
function planIssue(issue: PricePlanIssue): RepriceIssue {
  const text = ISSUE_TEXT[issue.code] ?? 'See the code of this entry.';
  const word =
    typeof issue.word === 'string' && STATE_WORD.test(issue.word)
      ? ` (${issue.word})`
      : '';
  return { code: issue.code, ref: issue.ref, message: `${text}${word}` };
}

/**
 * Executes one REPRICE run (PHASE3-DESIGN section 7): sale prices from the
 * ledger, with ZERO supplier calls and no login.
 *
 *   plan      the whole selection, batch by batch: counters, samples, the
 *             digest, then the guards. A dry run ends here with its preview.
 *   prices    apply only: the same batches again; each model is planned
 *             again from the rows as they are now and, when its plan has a
 *             write, executed in one transaction (the PriceWriter port)
 *   finalize  listing index, rule set status
 *   report
 *
 * The storefront cache is flushed once per run, at its end, whatever way it
 * ends, and only when something public was written.
 *
 * It executes from `options.queued` of the run row. Its own statements
 * touch SupplierSyncRun and SupplierSyncIssue (RepriceRunStore); shop rows
 * are written only through PriceWriter, the ledger is read only through
 * PriceLedgerReader. No supplier amount passes through this file's logs,
 * issues, errors or report: it hands the ledger rows to the pure planner
 * and keeps flags, counts and sale prices.
 *
 * Where the run resumes: `plan` always starts over (the digest covers the
 * whole selection); `prices` goes on after the last finished batch, and a
 * batch that was half done plans its written models as unchanged.
 *
 * Provided only by SupplierRunnerModule: the live API never executes a run.
 */
@Injectable()
export class RepriceExecutor {
  private readonly logger = new Logger(RepriceExecutor.name);
  private readonly tuning: RepriceTuning;
  private readonly pure: RepricePure;

  constructor(
    private readonly store: RepriceRunStore,
    private readonly ledger: PriceLedgerReader,
    private readonly shopReader: ShopPriceReader,
    private readonly writer: PriceWriter,
    private readonly ruleSets: RuleSetStore,
    private readonly listing: RepriceListingIndex,
    private readonly revalidation: ApplyRevalidation,
    @Optional() @Inject(SUPPLIER_REPRICE_TUNING) tuning?: RepriceTuning,
  ) {
    this.tuning = tuning ?? {};
    this.pure = { ...REAL_PURE, ...(this.tuning.pure ?? {}) };
  }

  private now(): number {
    return this.tuning.now ? this.tuning.now() : Date.now();
  }

  private sleep(ms: number): Promise<void> {
    return (this.tuning.sleep ?? realSleep)(ms);
  }

  // -- One attempt -------------------------------------------------------------

  async execute(input: RepriceExecuteInput): Promise<ExecuteResult> {
    const { run } = input;
    const stats: RepriceRunStats = restoreRunStats(run.stats);
    const failed = (error: string): ExecuteResult => ({
      status: 'FAILED',
      error,
      stats,
      report: null,
      reportBytes: null,
    });

    const apply = run.mode === RUN_MODE_APPLY;
    const options = resolveRepriceOptions(run.options);
    const queued = storedRepriceQueued(run.options);
    if (
      !queued ||
      (options.rule_set_version !== null &&
        options.rule_set_version !== queued.rule_set_version)
    ) {
      return failed(
        'SUPPLIER_RUN_OPTIONS_INVALID: the run does not record the settings it was queued with',
      );
    }
    // Defence in depth of the API's own refusals (design 7.9). Unconfirmed
    // payload shapes never feed more than the small allowlist, and nothing
    // is written without the digest of a preview somebody saw.
    if (
      apply &&
      queued.shapes_source !== 'probe' &&
      (options.model_codes === null ||
        options.model_codes.length > SHAPES_UNVERIFIED_MAX_MODELS)
    ) {
      return failed(
        `SUPPLIER_SHAPES_UNVERIFIED: the supplier's payload shapes are not confirmed yet; an apply is limited to an allowlist of at most ${SHAPES_UNVERIFIED_MAX_MODELS} models`,
      );
    }
    if (apply && !options.confirm_digest) {
      return failed(
        'PRICE_DRY_RUN_REQUIRED: an apply needs the digest of a preview',
      );
    }

    let state = restoreRepriceState(stats.reprice);
    let cursor: RepriceCursor;
    if (state) {
      // The restored state is a new object: it must be the one the stats
      // carry, or every commit of this attempt would store the counters and
      // marks of the attempt before it.
      stats.reprice = state;
      cursor = restoreRepriceCursor(run.cursor);
    } else {
      state = emptyRepriceState(queued.ledger_run_id, queued.rule_set_version);
      stats.reprice = state;
      cursor = { stage: 'plan', after_code: null, done: 0, total: 0 };
      try {
        await this.store.commit(run, input.owner, {
          stats,
          issues: [],
          cursor,
          progress: { stage: 'plan', done: 0, total: 0 },
        });
      } catch (e) {
        if (e instanceof RunLostError) throw e;
        return failed(
          `INTERNAL_ERROR: ${e instanceof Error ? e.name : 'Error'}`,
        );
      }
    }

    const s: Session = {
      input,
      apply,
      options,
      queued,
      stats,
      state,
      pending: [],
    };
    let prepared: Prepared | null = null;
    let status: ExecuteResult['status'] = 'SUCCEEDED';
    let error: string | null = null;
    try {
      prepared = await this.prepare(s);
      await this.runStages(s, prepared, cursor);
    } catch (e) {
      if (e instanceof RunLostError) throw e;
      if (e instanceof ApplyRunLostError) throw new RunLostError();
      if (e instanceof RepriceStop && e.kind === 'shutdown') {
        // Handed back: the counters and the marks of what was written so
        // far are kept, the resume point is not moved. No index work and no
        // flush here: the run is not over, its end does both once.
        await this.saveQuietly(s);
        throw new SupplierError('SUPPLIER_CANCELLED', 'the run was stopped', {
          shutdown: true,
        });
      }
      if (e instanceof RepriceStop && e.kind === 'cancelled') {
        status = 'CANCELLED';
      } else {
        status = 'FAILED';
        if (e instanceof RepriceStop) error = e.error;
        // Only the error class: a message could carry row data.
        else error = `INTERNAL_ERROR: ${e instanceof Error ? e.name : 'Error'}`;
      }
      await this.saveQuietly(s);
    }

    // The run is over. When it wrote something public the index and the
    // storefront cache follow, once, also after a cancel or a failure.
    await this.settle(s, prepared);
    let report: Record<string, unknown> | null = null;
    let reportBytes: number | null = null;
    try {
      const built = await this.buildReport(s, codeOf(error));
      report = built.report;
      reportBytes = built.bytes;
    } catch (e) {
      if (status === 'SUCCEEDED') {
        status = 'FAILED';
        error = `INTERNAL_ERROR: ${e instanceof Error ? e.name : 'Error'}`;
      }
    }
    return { status, error, stats: s.stats, report, reportBytes };
  }

  // -- Settings of a run -------------------------------------------------------

  /**
   * Reads what the run plans with: the store as it is now, the rule set by
   * its version, the quote bands. Everything else comes from the run row.
   */
  private async prepare(s: Session): Promise<Prepared> {
    const { run, connection, owner } = s.input;
    const { queued, options } = s;
    const currency = queued.store_currency.toUpperCase();

    const store: RepriceStoreFacts | null = await this.store.readStore(
      connection.store_id,
    );
    const appOn = (await s.input.storeGate()) === 'ok';
    // The run was queued for one currency. A store that sells in another
    // one today must not get these numbers.
    const storeReadable = store !== null && store.currency === currency;

    // The set is read by version and must still be the one the run was
    // queued with (a draft is edited in place until a run references it). A
    // set the owner dropped is never applied.
    const row = await this.ruleSets.byVersion(
      connection.id,
      queued.rule_set_version,
    );
    let ruleSet: RuleSet | null = null;
    if (
      row &&
      row.fingerprint === queued.rule_set_fingerprint &&
      row.status !== 'DISCARDED'
    ) {
      const parsed = this.pure.parseRuleSet(row.rules);
      if (parsed && this.pure.chooseRules(parsed, currency, null)) {
        ruleSet = parsed;
      }
    }

    let predicted: string | null = null;
    if (ruleSet && options.trigger === 'rule_change') {
      const appliedRow = await this.ruleSets.applied(connection.id);
      const applied = appliedRow
        ? this.pure.parseRuleSet(appliedRow.rules)
        : null;
      if (applied) {
        predicted = this.pure.predictedChangePct(ruleSet, applied, currency);
      }
    }

    let tiers: QuoteTier[] | null = null;
    try {
      tiers = await this.store.quoteTiers(connection.store_id);
    } catch {
      // The margin check is a report: without the bands it is skipped.
    }

    const scope: WriteScope | null = store
      ? {
          run_id: run.id,
          owner,
          connection_id: connection.id,
          connector_key: connection.connector_key,
          store_id: connection.store_id,
          creator_id: store.creator_id,
          // A price has no language: the locale is carried for the type only.
          primary_locale: store.primary_locale ?? '',
        }
      : null;
    return {
      scope,
      filter: {
        connection_id: connection.id,
        store_id: connection.store_id,
        ledger_run_id: queued.ledger_run_id,
        model_codes: options.model_codes,
        origin: options.origin,
        exclude_outlet: !queued.include_outlet,
      },
      rule_set: ruleSet,
      currency,
      facts: {
        app_on: appOn,
        store_readable: storeReadable,
        rule_set_valid: ruleSet !== null,
      },
      predicted_pct: predicted,
      tiers,
      ctx: { currency, rule_version: queued.rule_set_version },
    };
  }

  // -- Stages ------------------------------------------------------------------

  private async runStages(
    s: Session,
    p: Prepared,
    from: RepriceCursor,
  ): Promise<void> {
    let cursor = from;
    // Judged again on every attempt, before anything is planned or written:
    // the app may have been withdrawn while the run waited.
    const scope = p.scope;
    const ruleSet = p.rule_set;
    const blockedBefore = this.guardsBeforePlan(s, p);
    if (blockedBefore.length || !scope || !ruleSet) {
      this.stopOnGuards(s, blockedBefore, blockedBefore);
    }

    if (cursor.stage === 'plan') {
      const planned = await this.timed(s, 'plan', () =>
        this.planAll(s, p, scope, ruleSet),
      );
      s.state.guards = planned.block.guards;
      s.state.preview = planned.block;
      if (!s.apply) {
        // A dry run ends with its preview; a guard that blocks is in it.
        cursor = {
          stage: 'report',
          after_code: null,
          done: planned.models,
          total: planned.models,
        };
        await this.commit(s, cursor, {
          stage: 'report',
          done: planned.models,
          total: planned.models,
        });
        return;
      }
      const blocked = planned.block.guards.filter((g) => g.blocking);
      if (blocked.length) this.stopOnGuards(s, planned.block.guards, blocked);
      cursor = {
        stage: 'prices',
        after_code: null,
        done: 0,
        total: planned.models,
      };
      await this.commit(s, cursor, {
        stage: 'prices',
        done: 0,
        total: planned.models,
      });
    }
    if (!s.apply) return;

    if (cursor.stage === 'prices') {
      const prices = cursor;
      await this.timed(s, 'prices', () =>
        this.stagePrices(s, p, scope, ruleSet, prices),
      );
      cursor = {
        stage: 'finalize',
        after_code: null,
        done: prices.total,
        total: prices.total,
      };
      await this.commit(s, cursor, {
        stage: 'finalize',
        done: prices.total,
        total: prices.total,
      });
    }

    if (cursor.stage === 'finalize') {
      const total = cursor.total;
      await this.checkStop(s);
      await this.timed(s, 'finalize', () => this.stageFinalize(s, scope));
      cursor = { stage: 'report', after_code: null, done: total, total };
      await this.commit(s, cursor, { stage: 'report', done: total, total });
    }
  }

  /** The three guards that need no plan; only those that block are returned. */
  private guardsBeforePlan(s: Session, p: Prepared): PriceGuardResult[] {
    const policy = p.rule_set?.policy ?? null;
    let judged: PriceGuardResult[] = [];
    if (policy) {
      // No plan yet: empty counts, and a digest that cannot differ.
      const digest = s.options.confirm_digest ?? '';
      judged = this.pure
        .evaluatePriceGuards({
          counts: emptyRepriceCounts(),
          change: {
            up: null,
            down: null,
            median_pct: null,
            max_factor: null,
            histogram: [],
          },
          policy,
          trigger: s.options.trigger,
          predicted_pct: null,
          ...p.facts,
          digest,
          confirm_digest: s.apply ? digest : null,
          accept: s.options.accept,
        })
        .filter((g) => PRE_PLAN_GUARDS.includes(g.code) && g.blocking);
    }
    // The facts decide, whatever the guard function answered: a run without
    // a store, a rule set or the app never plans.
    const facts: [PriceGuardCode, boolean][] = [
      ['GUARD_APP_OFF', !p.facts.app_on],
      ['GUARD_STORE_UNREADABLE', !p.facts.store_readable || !p.scope],
      ['PRICE_RULE_INVALID', !p.facts.rule_set_valid || !p.rule_set],
    ];
    for (const [code, broken] of facts) {
      if (broken && !judged.some((g) => g.code === code)) {
        judged.push({ code, blocking: true, confirmable: false, detail: {} });
      }
    }
    return judged;
  }

  /** Stores the guard issues with the run and stops it before any shop write. */
  private stopOnGuards(
    s: Session,
    guards: PriceGuardResult[],
    blocked: PriceGuardResult[],
  ): never {
    s.state.guards = guards;
    // A dry run that cannot even be planned fails with the same codes; its
    // issue rows say why.
    for (const guard of blocked) s.pending.push(guardIssue(guard));
    throw new RepriceStop(
      'failed',
      blocked.length
        ? guardError(blocked[0])
        : 'INTERNAL_ERROR: the run could not be planned',
    );
  }

  /**
   * Plans every model of the run, batch by batch, keeping only counters,
   * bounded samples and the digest. Nothing is written to a shop table or
   * to the ledger.
   */
  private async planAll(
    s: Session,
    p: Prepared,
    scope: WriteScope,
    ruleSet: RuleSet,
  ): Promise<{ block: RepricePreviewBlock; models: number }> {
    const version = s.queued.rule_set_version;
    const collector = new RepricePreviewCollector();
    const digest = this.pure.createPlanDigest(version);
    const margin = this.pure.createMarginCheck({
      tiers: p.tiers,
      currency: p.currency,
    });
    const total = await this.ledger.countModels(p.filter);
    let after: string | null = null;
    let models = 0;
    for (;;) {
      await this.checkStop(s);
      const batch = await this.nextBatch(p.filter, after);
      if (!batch.length) break;
      for (const entry of await this.planBatch(s, p, scope, ruleSet, batch)) {
        collector.add(entry.plan, entry.model.variants);
        digest.add(entry.plan);
        margin.add(this.marginInputs(entry));
      }
      models += batch.length;
      after = batch[batch.length - 1].supplier_code;
      await this.commit(s, undefined, {
        stage: 'plan',
        done: models,
        total: Math.max(total, models),
      });
      if (batch.length < REPRICE_BATCH_MODELS) break;
    }

    const marginBlock = margin.block();
    // Design 9.3: a band that sells below what the variant costs raises the
    // same guard as a listed value below cost. The guards read one count.
    if (marginBlock.below_cost > collector.counts.below_cost) {
      collector.counts.below_cost = marginBlock.below_cost;
    }
    const change = collector.change();
    const hex = digest.hex();
    const guards = this.pure.evaluatePriceGuards({
      counts: collector.counts,
      change,
      policy: ruleSet.policy,
      trigger: s.options.trigger,
      predicted_pct: p.predicted_pct,
      ...p.facts,
      digest: hex,
      confirm_digest: s.apply ? s.options.confirm_digest : null,
      accept: s.options.accept,
    });
    const block = buildRepricePreviewBlock({
      options: s.options,
      rule_set: {
        version,
        fingerprint: s.queued.rule_set_fingerprint,
        rules: ruleSet,
      },
      currency: p.currency,
      ledger_run_id: s.queued.ledger_run_id,
      collector,
      change,
      margin: marginBlock,
      guards,
      digest: hex,
    });
    return { block, models };
  }

  /**
   * The next models of the selection after `after`. The keyset is the resume
   * point of the run, so an answer that is not strictly ascending is refused
   * instead of followed (it could repeat or skip models for ever).
   */
  private async nextBatch(
    filter: RepriceFilter,
    after: string | null,
  ): Promise<LedgerPricedModel[]> {
    const batch = await this.ledger.nextBatch(
      filter,
      after,
      REPRICE_BATCH_MODELS,
    );
    let last = after;
    for (const model of batch) {
      if (last !== null && !(model.supplier_code > last)) {
        throw new Error('The ledger batch is not in key order');
      }
      last = model.supplier_code;
    }
    if (batch.length > REPRICE_BATCH_MODELS) {
      throw new Error('The ledger batch is larger than asked for');
    }
    return batch;
  }

  /** Shop rows of one batch, then one plan per model. */
  private async planBatch(
    s: Session,
    p: Prepared,
    scope: WriteScope,
    ruleSet: RuleSet,
    models: LedgerPricedModel[],
  ): Promise<Planned[]> {
    const shop = await this.shopReader.read(
      scope,
      models.map((m) => ({
        supplier_code: m.supplier_code,
        product_id: m.product_id,
      })),
    );
    return models.map((model) => {
      const rules = this.pure.chooseRules(ruleSet, p.currency, model.origin);
      if (!rules) {
        throw new RepriceStop('failed', RULE_INVALID_ERROR);
      }
      const plan = this.pure.priceModel({
        supplier_code: model.supplier_code,
        variants: model.variants,
        shop: shop.by_code.get(model.supplier_code) ?? null,
        rules,
        policy: ruleSet.policy,
        rule_version: s.queued.rule_set_version,
        state: model.state,
        applied_status: model.applied_status,
        approve_held: s.options.approve_held,
      });
      return { model, plan, rules };
    });
  }

  /** What the margin check gets of one planned model: listed values and facts. */
  private marginInputs(entry: Planned): MarginVariantInput[] {
    const { model, plan, rules } = entry;
    if (!model.margin.length) return [];
    const facts = new Map(model.margin.map((m) => [m.supplier_sku, m]));
    const out: MarginVariantInput[] = [];
    for (const v of plan.variants) {
      if (v.target === null) continue;
      if (v.state !== 'PRICED' && v.state !== 'HELD') continue;
      const fact = facts.get(v.supplier_sku);
      if (!fact) continue;
      out.push({
        ...fact,
        model_code: model.supplier_code,
        origin: model.origin,
        listed: v.target,
        fx_rate: rules.rule.fx_rate,
      });
    }
    return out;
  }

  private async stagePrices(
    s: Session,
    p: Prepared,
    scope: WriteScope,
    ruleSet: RuleSet,
    cursor: RepriceCursor,
  ): Promise<void> {
    let after = cursor.after_code;
    let done = cursor.done;
    let total = cursor.total;
    for (let i = 0; ; i++) {
      await this.checkStop(s);
      // The app may be withdrawn or switched off while the run writes: it is
      // asked again before every batch after the first (the attempt itself
      // started with that check). Two small reads per 25 models.
      if (i > 0 && (await s.input.storeGate()) !== 'ok') {
        s.pending.push({
          code: 'GUARD_APP_OFF',
          ref: null,
          message:
            'The supplier sync app was switched off for this store while the run was writing; the run stopped.',
        });
        await this.commit(s);
        throw new RepriceStop(
          'failed',
          'SUPPLIER_APP_OFF: the supplier sync app is no longer in effect for this store; the run stopped',
        );
      }
      const models = await this.nextBatch(p.filter, after);
      if (!models.length) break;
      // Planned again from the rows as they are now (design 7.3).
      const planned = await this.planBatch(s, p, scope, ruleSet, models);
      // Stored BEFORE the first write that may change what the storefront
      // shows: a crash inside the batch still ends in one flush.
      if (
        planned.some(
          ({ plan }) =>
            plan.writes &&
            (plan.public_change || plan.index_change || plan.zero_guard),
        )
      ) {
        await this.markPublicPending(s);
      }

      const outcomes: { supplier_code: string; action: PriceAction }[] = [];
      const reindex: string[] = [];
      let stop: RepriceStop | null = null;
      for (const entry of planned) {
        if (!entry.plan.writes) {
          this.countChanges(s, entry.plan);
          s.pending.push(...entry.plan.issues.map(planIssue));
          outcomes.push({
            supplier_code: entry.plan.supplier_code,
            action: entry.plan.action,
          });
          continue;
        }
        // The claim is checked before each model transaction and again
        // inside it (ApplyTx); a cancel or a shutdown ends the batch between
        // two models.
        try {
          await this.checkStop(s);
        } catch (e) {
          if (!(e instanceof RepriceStop)) throw e;
          stop = e;
          break;
        }
        const code = entry.model.supplier_code;
        const written = await this.writeModel(s, p, scope, ruleSet, entry);
        const failure = this.countModel(s, code, written, outcomes, reindex);
        if (failure) {
          stop = new RepriceStop(
            'failed',
            `${failure}: ${MAX_WRITE_FAILURE_STREAK} models in a row could not be written; the run stopped`,
          );
        }
        // The counters of this model are stored before the next one is
        // written: a process that dies inside a batch loses at most the
        // counters of the model it was writing (the rows themselves are
        // never written twice: a written model plans as unchanged).
        await this.commit(s);
        if (stop) break;
        await this.tuning.afterModel?.(code);
        await this.sleep(s.queued.write_pause_ms);
      }

      await this.writer.markOutcomes(scope, outcomes);
      if (reindex.length) await this.reindex(s, scope.store_id, reindex);
      s.state.public_pending = false;
      if (stop) {
        // What the batch did so far is kept; the resume point stays on it.
        await this.commit(s);
        throw stop;
      }
      after = models[models.length - 1].supplier_code;
      // Stored with the new resume point: the next batch counts afresh.
      s.state.counted = [];
      done += models.length;
      // Models that appeared since the plan stage are priced too.
      total = Math.max(total, done);
      await this.commit(
        s,
        { stage: 'prices', after_code: after, done, total },
        { stage: 'prices', done, total },
      );
      this.logger.log(
        `Run ${s.input.run.id} batch ${i + 1}: ${done}/${total} models`,
      );
      await this.tuning.afterBatch?.(i);
      if (models.length < REPRICE_BATCH_MODELS) break;
    }
  }

  /**
   * One model, one transaction. After a lock timeout (2 s later) or a count
   * mismatch the model is read and planned ONCE more from fresh rows and
   * tried again (design 7.4); the writer itself never retries. `result`
   * null: the second look found nothing left to write. `plan` null: the
   * model is gone from the ledger.
   */
  private async writeModel(
    s: Session,
    p: Prepared,
    scope: WriteScope,
    ruleSet: RuleSet,
    entry: Planned,
  ): Promise<{ plan: ModelPricePlan | null; result: PriceWriteResult | null }> {
    const first = await this.writer.execute(scope, entry.plan, p.ctx);
    if (first.outcome !== 'lock_timeout' && first.outcome !== 'rows_moved') {
      return { plan: entry.plan, result: first };
    }
    if (first.outcome === 'lock_timeout') await this.sleep(WRITE_RETRY_WAIT_MS);
    const code = entry.model.supplier_code;
    const fresh = (await this.ledger.readModels(p.filter, [code])).filter(
      (m) => m.supplier_code === code,
    );
    if (!fresh.length) return { plan: null, result: null };
    const [again] = await this.planBatch(s, p, scope, ruleSet, [fresh[0]]);
    if (!again.plan.writes) return { plan: again.plan, result: null };
    const second = await this.writer.execute(scope, again.plan, p.ctx);
    if (second.outcome === 'written') s.state.retries += 1;
    return { plan: again.plan, result: second };
  }

  /**
   * Counts what happened to one model. Returns the code the run fails with
   * when too many models in a row could not be written, else null.
   */
  private countModel(
    s: Session,
    code: string,
    done: { plan: ModelPricePlan | null; result: PriceWriteResult | null },
    outcomes: { supplier_code: string; action: PriceAction }[],
    reindex: string[],
  ): string | null {
    const { state } = s;
    const { plan, result } = done;
    if (!plan) {
      outcomes.push({ supplier_code: code, action: 'SKIP' });
      return null;
    }
    if (result === null) {
      // The second look found nothing left to write: counted as planned.
      this.countChanges(s, plan);
      s.pending.push(...plan.issues.map(planIssue));
      outcomes.push({ supplier_code: code, action: plan.action });
      return null;
    }
    if (result.outcome === 'written') {
      // The writer recorded the model's outcome in its own transaction.
      state.failure_streak = 0;
      recordDuration(state.tx, result.ms);
      this.countChanges(s, plan);
      if (result.zero_guard) state.zero_guard += 1;
      if (result.public_change) {
        state.public_dirty = true;
        state.prices_dirty = true;
      }
      if (result.index_change && plan.product_id) {
        reindex.push(plan.product_id);
      }
      s.pending.push(...plan.issues.map(planIssue));
      return null;
    }
    outcomes.push({ supplier_code: code, action: 'ERROR' });
    if (result.outcome === 'rows_moved') {
      // The owner is working on the product: not a failure of the run.
      state.rows_moved += 1;
      s.pending.push({
        code: 'PRICE_ROWS_MOVED',
        ref: code,
        message: ISSUE_TEXT.PRICE_ROWS_MOVED ?? '',
      });
      return null;
    }
    if (result.outcome === 'lock_timeout') {
      state.lock_timeouts += 1;
      s.pending.push({
        code: 'WRITE_LOCK_TIMEOUT',
        ref: code,
        message: ISSUE_TEXT.WRITE_LOCK_TIMEOUT ?? '',
      });
    } else {
      state.write_failures += 1;
      // The class name of the error only: a message could carry row data.
      const name = result.code.replace(CLASS_NAME, '').slice(0, 80) || 'Error';
      s.pending.push({
        code: 'WRITE_FAILED',
        ref: code,
        message: `The model could not be written (${name}). Nothing was written for it.`,
      });
    }
    state.failure_streak += 1;
    if (state.failure_streak < MAX_WRITE_FAILURE_STREAK) return null;
    return result.outcome === 'lock_timeout'
      ? 'WRITE_LOCK_TIMEOUT'
      : 'WRITE_FAILED';
  }

  /**
   * Adds the variant changes of one model's plan to the run's counters,
   * once per model and run: the apply counts every model it planned,
   * written or not, as its preview did (design T-D2, T-D3). A model of the
   * unfinished batch already counted by an earlier attempt (it was written
   * then and now plans as unchanged) is skipped.
   */
  private countChanges(s: Session, plan: ModelPricePlan): void {
    const { state } = s;
    if (state.counted.includes(plan.supplier_code)) return;
    addChangeCounts(state.changes, plan.counts);
    state.counted.push(plan.supplier_code);
  }

  /** The listing index of the batch. A failure is healed at the end of the run. */
  private async reindex(
    s: Session,
    storeId: string,
    productIds: string[],
  ): Promise<void> {
    try {
      await this.listing.rebuildProducts(storeId, productIds);
      s.state.index.rebuild_calls += 1;
      s.state.ranks_dirty = true;
    } catch (e) {
      s.state.index.errors += 1;
      s.state.index_dirty = true;
      this.logger.warn(
        `Run ${s.input.run.id}: listing index batch failed (${e instanceof Error ? e.name : 'Error'})`,
      );
    }
  }

  /**
   * End of an apply that reached the end: the listing index, then the rule
   * set becomes the applied one (design 4.4: only here). The storefront
   * cache is flushed by `execute`, once, whatever way the run ends.
   */
  private async stageFinalize(s: Session, scope: WriteScope): Promise<void> {
    await this.settleIndex(s, scope);
    await this.ruleSets.markApplied(scope, s.state.rule_set_version);
    s.state.finished = true;
  }

  /**
   * Brings the listing index up to date with what the run wrote (design
   * 7.8), each step at most once per run: the whole store when a batch
   * rebuild failed, a batch was cut short by a crash, or the index was
   * never built; else the price rows when a published product changed, and
   * the name ranks when `rebuildProducts` ran. A run that changed nothing
   * public touches nothing.
   */
  private async settleIndex(s: Session, scope: WriteScope): Promise<void> {
    const { state } = s;
    if (!state.index_dirty && !state.prices_dirty && !state.ranks_dirty) return;
    let whole = state.index_dirty;
    if (!whole) {
      const status = await this.store.listingStatus(scope.store_id);
      whole =
        status !== 'READY' &&
        (await this.store.hasPublishedSynced(
          scope.creator_id,
          scope.connector_key,
        ));
    }
    if (whole) {
      await this.listing.rebuildStore(scope.store_id);
      state.index.store_rebuilds += 1;
      state.index_dirty = false;
      state.prices_dirty = false;
      state.ranks_dirty = false;
      return;
    }
    if (state.prices_dirty) {
      await this.listing.rebuildPrices(scope.store_id);
      state.index.price_rebuilds += 1;
      state.prices_dirty = false;
    }
    if (state.ranks_dirty) {
      await this.listing.refreshRanks(scope.store_id);
      state.index.rank_refreshes += 1;
      state.ranks_dirty = false;
    }
  }

  // -- Run row, stops, cache ---------------------------------------------------

  /** Stops between two steps on a shutdown, a cancel request or a lost claim. */
  private async checkStop(s: Session): Promise<void> {
    const { signal, run, owner } = s.input;
    if (signal.aborted) {
      throw new RepriceStop(
        signal.reason === 'shutdown' ? 'shutdown' : 'cancelled',
      );
    }
    const check = await this.store.checkRun(run.id, owner);
    if (check === 'lost') throw new RunLostError();
    if (check === 'cancelled') throw new RepriceStop('cancelled');
  }

  private async commit(
    s: Session,
    cursor?: RepriceCursor,
    progress?: RepriceProgress,
  ): Promise<void> {
    const issues = s.pending;
    s.pending = [];
    await this.store.commit(s.input.run, s.input.owner, {
      stats: s.stats,
      issues,
      cursor,
      progress,
    });
  }

  /** Counters and pending issues, best effort (the run is ending anyway). */
  private async saveQuietly(s: Session): Promise<void> {
    try {
      await this.commit(s);
    } catch {
      // The run still ends with its status and error text.
    }
  }

  private async markPublicPending(s: Session): Promise<void> {
    if (s.state.public_pending) return;
    s.state.public_pending = true;
    await this.commit(s);
  }

  /**
   * The end of a run that wrote something public (design 7.8): the index
   * steps a finished run already did in `finalize` (here they follow a
   * cancel or a failure, best effort), then ONE storefront flush. Marks on
   * the run row decide, so it is once per run and not once per attempt.
   */
  private async settle(s: Session, p: Prepared | null): Promise<void> {
    const { state } = s;
    if (state.public_pending) {
      // The run stopped inside a batch: assume its writes happened.
      state.public_pending = false;
      state.public_dirty = true;
      state.prices_dirty = true;
      state.index_dirty = true;
    }
    if (!state.public_dirty) return;
    if (p?.scope) {
      try {
        await this.settleIndex(s, p.scope);
      } catch (e) {
        state.index.errors += 1;
        this.logger.warn(
          `Run ${s.input.run.id}: listing index could not be brought up to date (${e instanceof Error ? e.name : 'Error'})`,
        );
      }
    }
    const indexOwed =
      state.index_dirty || state.prices_dirty || state.ranks_dirty;
    try {
      await this.revalidation.storeChanged(s.input.connection.store_id);
      state.revalidations += 1;
      state.revalidated_at = new Date(this.now()).toISOString();
      // Index work that failed keeps the mark: the runner's sweep of ended
      // runs does it later, with one more flush.
      state.public_dirty = indexOwed;
    } catch (e) {
      this.logger.warn(
        `Run ${s.input.run.id}: storefront revalidation failed (${e instanceof Error ? e.name : 'Error'})`,
      );
    }
  }

  /**
   * The index work and the flush of REPRICE runs that ended without them
   * (design 7.8): a run that was handed back after a public write and then
   * cancelled while it waited, or failed after its last attempt, or whose
   * own flush failed. Called by the runner between runs. Returns how many
   * stores were flushed.
   */
  async flushEndedRuns(): Promise<number> {
    const at = new Date(this.now());
    const rows = await this.store.endedWithPublicMark(
      new Date(at.getTime() - ENDED_FLUSH_WINDOW_MS),
    );
    const stores = new Set<string>();
    for (const row of rows) {
      try {
        if (!stores.has(row.store_id)) {
          // What exactly the run left behind is not known here: the whole
          // index of the store is rebuilt.
          await this.listing.rebuildStore(row.store_id);
          await this.revalidation.storeChanged(row.store_id);
          stores.add(row.store_id);
        }
        await this.store.clearPublicMark(row.id, at);
      } catch (e) {
        // Tried again by a later pass, inside the window.
        this.logger.warn(
          `Run ${row.id}: late storefront revalidation failed (${e instanceof Error ? e.name : 'Error'})`,
        );
      }
    }
    return stores.size;
  }

  private async timed<T>(
    s: Session,
    stage: RepriceStage,
    fn: () => Promise<T>,
  ): Promise<T> {
    const started = this.now();
    try {
      return await fn();
    } finally {
      s.state.stage_ms[stage] =
        (s.state.stage_ms[stage] ?? 0) + Math.max(0, this.now() - started);
    }
  }

  private async buildReport(
    s: Session,
    failedCode: string | null,
  ): Promise<{ report: Record<string, unknown>; bytes: number }> {
    const { run, connection } = s.input;
    const meta = {
      mode: run.mode,
      connector: connection.connector_key,
      shapes_source: s.queued.shapes_source,
      failed_code: failedCode,
    };
    if (!s.apply) return buildRepriceReport(meta, s.state.preview, null);
    let counts = {
      models: emptyActionCounts(),
      variants: emptySaleStateCounts(),
    };
    let pending = 0;
    try {
      counts = await this.store.outcomeCounts(connection.id, run.id);
      pending = await this.store.pendingCount(connection.id);
    } catch {
      // A report without the model counts is still a report.
    }
    const block = buildRepriceBlock({
      options: s.options,
      currency: s.queued.store_currency.toUpperCase(),
      state: s.state,
      models: counts.models,
      variants: counts.variants,
      pending,
    });
    return buildRepriceReport(meta, s.state.preview, block);
  }
}
