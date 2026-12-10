import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  APPLY_BATCH_MODELS,
  APPLY_ISSUE_LEVEL,
  MAX_WRITE_FAILURE_STREAK,
  WRITE_RETRY_WAIT_MS,
  languageOf,
  type ApplyStage,
} from '../apply/apply.constants';
import {
  ApplyCollectionRules,
  ApplyCollectionWriter,
  ApplyLockTimeoutError,
  ApplyPlanner,
  ApplyProductWriter,
  ApplyRunLostError,
  ApplyShopReader,
  NO_MODEL_PRICE,
  PriceResolver,
  type ApplyCursor,
  type ApplyPreviewBlock,
  type ApplySettings,
  type CollectionIndex,
  type GuardInput,
  type GuardResult,
  type LedgerModelView,
  type ModelPlan,
  type ModelWriteResult,
  type PlanCounts,
  type PlanIssue,
  type ShopProduct,
  type TextOverlayStatus,
  type WriteScope,
} from '../apply/apply.types';
import { overlayText } from '../apply/text-overlay';
import { ConnectorRegistry } from '../connectors/connector-registry';
import type {
  ConnectorCapabilities,
  SupplierCredentials,
} from '../connectors/supplier-connector';
import { SupplierError } from '../connectors/supplier-errors';
import {
  IMAGE_PILOT_MAX_MODELS,
  SHAPES_UNVERIFIED_MAX_MODELS,
  resolveApplyOptions,
  storedQueuedSettings,
  type ApplyOptions,
  type QueuedSettings,
  type TextQueuedSettings,
} from '../supplier-sync.constants';
import { REPORT_KEY_TEXT } from '../translate/translate.constants';
import { buildTermMap } from '../translate/resolver';
import {
  termOverridesFor,
  type TermOverrides,
} from '../translate/term-overrides';
import {
  emptyTextTermMap,
  SupplierTermSource,
  type TextTermMap,
} from '../translate/translate.types';
import {
  ApplyListingIndex,
  ApplyRevalidation,
  SUPPLIER_APPLY_TUNING,
  type ApplyTuning,
} from './apply-effects';
import {
  archiveAllowed,
  blockingGuards,
  evaluateGuards,
  guardError,
  guardIssue,
  readQualifies,
  type GuardPhase,
  type ReadFacts,
} from './apply-guards';
import {
  PreviewCollector,
  addPlanToCounts,
  buildApplyBlock,
  buildApplyReport,
  buildPreviewBlock,
  emptyApplyState,
  emptyOutcomeCounts,
  emptyPlanCounts,
  recordDuration,
  restoreApplyCursor,
  restoreApplyState,
  type ApplyRunState,
  type ApplyRunStats,
} from './apply-report';
import {
  ApplyRunStore,
  hasModelLimit,
  type LedgerFilter,
  type StoreFacts,
} from './apply-run.store';
import {
  DryRunExecutor,
  RunLostError,
  type ExecuteInput,
  type ExecuteResult,
} from './dry-run.executor';
import type { ClaimedRun } from './run-claim.service';
import { restoreRunStats, type RunStats } from './run-state';

export interface ApplyExecuteInput {
  run: ClaimedRun;
  connection: ExecuteInput['connection'];
  /** The supplier login; null for a run that makes no supplier call. */
  creds: SupplierCredentials | null;
  /** RunClaimService.owner(): every write checks the run is still ours. */
  owner: string;
  /** Cancel / shutdown (reason 'shutdown' hands the run back). */
  signal: AbortSignal;
  /** The runner's check that the app is in effect for the store: 'ok' or not. */
  storeGate: () => Promise<string>;
}

/** Why stage B stopped without finishing. */
class ApplyStop extends Error {
  constructor(
    readonly kind: 'shutdown' | 'cancelled' | 'failed',
    /** `CODE: text` of a failed run. */
    readonly error: string | null = null,
  ) {
    super(kind);
    this.name = 'ApplyStop';
  }
}

/** Everything one attempt of stage B works with. */
interface Session {
  input: ApplyExecuteInput;
  options: ApplyOptions;
  queued: QueuedSettings;
  caps: ConnectorCapabilities;
  stats: ApplyRunStats;
  state: ApplyRunState;
  /** Issues collected since the last commit. */
  pending: PlanIssue[];
  /** Issues raised once per run and code, not once per model (by key). */
  once: Set<string>;
  /** Phase 8 (a): text statuses of the models written by this attempt. */
  text_counts?: Record<TextOverlayStatus, number>;
}

/**
 * Phase 8, branch (a) (PHASE8-DESIGN 7.1, 7.2): the supplier's own
 * target-language text of a run that carries `translation`, with the
 * connection-wide colour and size names read once per attempt.
 */
interface TextContext {
  queued: TextQueuedSettings;
  terms: TextTermMap;
  /** Curated names of the connector and target language; null when none. */
  overrides: TermOverrides | null;
}

/** The settings and facts of a run, read once per attempt. */
interface Prepared {
  scope: WriteScope | null;
  settings: ApplySettings | null;
  filter: LedgerFilter;
  store: StoreFacts | null;
  text_lang: string;
  text_lang_is_primary: boolean;
  /** Phase 8 (a): null when the run carries no usable `translation`. */
  text: TextContext | null;
  /** Everything of GuardInput that needs no plan. */
  facts: Omit<
    GuardInput,
    'counts' | 'imported_models' | 'imported_active_variants' | 'ledger_models'
  >;
}

interface Planned {
  /** The ledger view as read (before any text overlay). */
  model: LedgerModelView;
  plan: ModelPlan;
  shop: ShopProduct | null;
  /** Phase 8 (a): the overlay's status of the model; absent without one. */
  text_status?: TextOverlayStatus;
}

/** How far back an ended run is still given its missing storefront flush. */
const ENDED_FLUSH_WINDOW_MS = 24 * 60 * 60 * 1000;

const realSleep = (ms: number): Promise<void> =>
  ms > 0
    ? new Promise((resolve) => setTimeout(resolve, ms))
    : Promise.resolve();

const codeOf = (error: string | null): string | null =>
  error ? error.split(':')[0] : null;

/**
 * Executes one apply run (PHASE2-DESIGN 9.4): stage A reads the supplier
 * into the ledger (the dry run executor, unchanged; left out for
 * `source: 'ledger'`), stage B plans and writes shop products FROM THE
 * LEDGER ONLY, with no supplier call:
 *
 *   plan         guards over the whole plan, counters only
 *   collections  rule collections and supplier categories
 *   products     batches of 25 models, one transaction per model
 *   finalize     listing index ranks, storefront cache (once per run)
 *   report
 *
 * The same planner builds the preview of a dry run (`preview`), where no
 * writer is called.
 *
 * It executes from `options.queued` of the run row, never from the live
 * connection row (R3). Its own statements touch SupplierSyncRun and
 * SupplierSyncIssue; shop rows are written only through the ports
 * (ApplyProductWriter, ApplyCollectionWriter).
 *
 * Where the resume point lives: while the fetch stages run, the run row
 * holds THEIR cursor. Stage B starts by storing `stats.apply` together with
 * its own first cursor, so a later attempt knows by `stats.apply` which of
 * the two cursors it reads.
 *
 * Provided only by SupplierRunnerModule: the live API never executes a run.
 */
@Injectable()
export class ApplyExecutor {
  private readonly logger = new Logger(ApplyExecutor.name);
  private readonly tuning: ApplyTuning;

  constructor(
    private readonly store: ApplyRunStore,
    private readonly dryRun: DryRunExecutor,
    private readonly connectors: ConnectorRegistry,
    private readonly planner: ApplyPlanner,
    private readonly rules: ApplyCollectionRules,
    private readonly shopReader: ApplyShopReader,
    private readonly productWriter: ApplyProductWriter,
    private readonly collectionWriter: ApplyCollectionWriter,
    private readonly prices: PriceResolver,
    private readonly listing: ApplyListingIndex,
    private readonly revalidation: ApplyRevalidation,
    @Optional() @Inject(SUPPLIER_APPLY_TUNING) tuning?: ApplyTuning,
    // Phase 8 (a): bound by the runner module only. Without it the overlay
    // names colours and sizes from each model's own variants.
    @Optional() private readonly termSource?: SupplierTermSource,
  ) {
    this.tuning = tuning ?? {};
  }

  private now(): number {
    return this.tuning.now ? this.tuning.now() : Date.now();
  }

  private sleep(ms: number): Promise<void> {
    return (this.tuning.sleep ?? realSleep)(ms);
  }

  // -- Apply -------------------------------------------------------------------

  async execute(input: ApplyExecuteInput): Promise<ExecuteResult> {
    const { run, connection } = input;
    let stats: ApplyRunStats = restoreRunStats(run.stats);
    const failed = (error: string): ExecuteResult => ({
      status: 'FAILED',
      error,
      stats,
      report: null,
      reportBytes: null,
    });

    const options = resolveApplyOptions(run.options);
    const queued = storedQueuedSettings(run.options);
    if (!queued) {
      return failed(
        'SUPPLIER_RUN_OPTIONS_INVALID: the run does not record the settings it was queued with',
      );
    }
    const connector = this.connectors.find(connection.connector_key);
    if (!connector) {
      return failed(
        'SUPPLIER_CONNECTOR_UNKNOWN: the connector of this connection is not registered',
      );
    }
    // Defence in depth of the API's own refusal (design 9.2): unconfirmed
    // payload shapes never feed more than the small allowlist.
    if (
      queued.shapes_source !== 'probe' &&
      (options.model_codes === null ||
        options.model_codes.length > SHAPES_UNVERIFIED_MAX_MODELS)
    ) {
      return failed(
        `SUPPLIER_SHAPES_UNVERIFIED: the supplier's payload shapes are not confirmed yet; an import is limited to an allowlist of at most ${SHAPES_UNVERIFIED_MAX_MODELS} models`,
      );
    }

    let state = restoreApplyState(stats.apply);
    let cursor: ApplyCursor;
    if (state) {
      // The restored state is a new object: it must be the one the stats
      // carry, or every commit of this attempt would store the counters and
      // marks of the attempt before it and the next resume would lose them.
      stats.apply = state;
      cursor = restoreApplyCursor(run.cursor);
    } else {
      // Stage A, or the start of a run that writes from the ledger.
      let ledgerRunId: string;
      let fetchMs = 0;
      if (options.source === 'fetch') {
        if (!input.creds) {
          return failed('SUPPLIER_NO_CREDENTIALS: no supplier login is saved');
        }
        const started = this.now();
        // Throws RunLostError and the shutdown error: the runner decides.
        const fetched = await this.dryRun.execute({
          run,
          connection,
          creds: input.creds,
          owner: input.owner,
          signal: input.signal,
        });
        if (fetched.status !== 'SUCCEEDED') {
          // The dry run's report holds supplier amounts; an apply report
          // holds none (R14).
          return { ...fetched, report: null, reportBytes: null };
        }
        stats = fetched.stats;
        ledgerRunId = run.id;
        fetchMs = this.now() - started;
      } else {
        if (!queued.ledger_run_id) {
          return failed(
            'SUPPLIER_LEDGER_STALE: the run names no finished read of the supplier to write from',
          );
        }
        ledgerRunId = queued.ledger_run_id;
      }
      state = emptyApplyState(ledgerRunId);
      if (fetchMs > 0) state.stage_ms.fetch = fetchMs;
      stats.apply = state;
      cursor = { stage: 'plan' };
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
      options,
      queued,
      caps: connector.capabilities(),
      stats,
      state,
      pending: [],
      once: new Set<string>(),
    };
    let prepared: Prepared | null = null;
    let status: ExecuteResult['status'] = 'SUCCEEDED';
    let error: string | null = null;
    try {
      prepared = await this.prepare(s, 'apply');
      await this.runStageB(s, prepared, cursor);
    } catch (e) {
      if (e instanceof RunLostError) throw e;
      if (e instanceof ApplyRunLostError) throw new RunLostError();
      if (e instanceof ApplyStop && e.kind === 'shutdown') {
        // Handed back: the counters of the models written so far are kept,
        // the cursor is not moved (the batch is planned again, what was
        // written plans as unchanged). No revalidation: the run is not
        // over, its end sends the one flush (R6).
        await this.saveQuietly(s);
        throw new SupplierError('SUPPLIER_CANCELLED', 'the run was stopped', {
          shutdown: true,
        });
      }
      if (e instanceof ApplyStop && e.kind === 'cancelled') {
        status = 'CANCELLED';
      } else {
        status = 'FAILED';
        if (e instanceof ApplyStop) error = e.error;
        else if (e instanceof ApplyLockTimeoutError) {
          error =
            'WRITE_LOCK_TIMEOUT: the collections could not be written, another change held their rows';
        } else {
          // Only the error class: a message could carry row data.
          error = `INTERNAL_ERROR: ${e instanceof Error ? e.name : 'Error'}`;
        }
      }
      await this.saveQuietly(s);
    }

    // The run is over: one flush when it wrote something public, also when
    // it was cancelled or failed after such a write (design 10).
    await this.revalidate(s);
    let report: Record<string, unknown> | null = null;
    let reportBytes: number | null = null;
    try {
      const built = await this.buildReport(s, prepared, codeOf(error));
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

  // -- Preview of a dry run ----------------------------------------------------

  /**
   * The block `apply_preview` of a dry run that just finished its fetch:
   * the same planner on the same ledger rows, no writer called. Null when
   * the run does not record the settings an apply executes from (a run
   * queued before the import writer existed).
   *
   * Throws RunLostError, and the shutdown / cancel errors of a dry run.
   */
  async preview(
    input: ApplyExecuteInput,
    fetchStats: RunStats,
  ): Promise<ApplyPreviewBlock | null> {
    const queued = storedQueuedSettings(input.run.options);
    const connector = this.connectors.find(input.connection.connector_key);
    if (!queued || !connector) return null;
    const s: Session = {
      input,
      options: resolveApplyOptions(input.run.options),
      queued,
      caps: connector.capabilities(),
      stats: fetchStats,
      state: emptyApplyState(input.run.id),
      pending: [],
      once: new Set<string>(),
    };
    try {
      const p = await this.prepare(s, 'preview');
      const collector = new PreviewCollector();
      let phase: GuardPhase = 'before_plan';
      let totals = { seen: 0, imported: 0, activeVariants: 0 };
      // A preview is planned whenever the store can be read: a blocked
      // preview still shows what the import would do.
      if (p.scope && p.settings) {
        totals = await this.planAll(s, p, p.settings, collector);
        phase = 'after_plan';
      }
      const guards = evaluateGuards(
        this.guardInput(p, collector.counts, totals),
        phase,
      );
      return buildPreviewBlock({
        options: s.options,
        text_lang: p.text_lang,
        text_lang_is_primary: p.text_lang_is_primary,
        ledger_run_id: s.state.ledger_run_id,
        collector,
        guards,
      });
    } catch (e) {
      if (e instanceof RunLostError) throw e;
      if (e instanceof ApplyRunLostError) throw new RunLostError();
      if (e instanceof ApplyStop && e.kind !== 'failed') {
        throw new SupplierError('SUPPLIER_CANCELLED', 'the run was stopped', {
          shutdown: e.kind === 'shutdown',
        });
      }
      throw e;
    }
  }

  // -- Settings of a run -------------------------------------------------------

  /**
   * Reads what the run plans with: the store, the read the ledger was
   * filled by and the one before it. Everything comes from the run row
   * (`options.queued`) and from reads under the run's store.
   */
  private async prepare(
    s: Session,
    mode: 'apply' | 'preview',
  ): Promise<Prepared> {
    const { run, connection } = s.input;
    const { queued, options, caps, state } = s;
    const ledgerRunId = state.ledger_run_id;

    // The read: this run's own fetch, or the stored run a ledger apply names.
    const read: ReadFacts | null =
      ledgerRunId === run.id
        ? {
            succeeded: true,
            whole: !hasModelLimit(run.options),
            sweep: s.stats.missing_sweep,
            listed: s.stats.listed,
            environment: s.stats.read?.environment ?? queued.environment,
          }
        : await this.store.readFacts(connection.id, ledgerRunId);
    const previous = await this.store.previousWholeRead(
      connection.id,
      ledgerRunId,
    );
    // A ledger apply writes from one named read. Any fetch after it moved
    // rows to another run id: they would count as missing (R2), so such a
    // ledger does not qualify.
    const stale =
      ledgerRunId !== run.id &&
      (await this.store.fetchedAfter(connection.id, ledgerRunId, run.id));
    // Neither the read nor the settings the run was queued with may be a
    // test system (R1, R2).
    const environments = [read?.environment ?? null, queued.environment];
    const environment =
      environments.find(
        (e): e is string => !!e && !caps.writeEnvironments.includes(e),
      ) ??
      read?.environment ??
      queued.environment;

    const store = await this.store.readStore(connection.store_id);
    const categoryId = queued.platform_category_id;
    const categoryOk = categoryId
      ? await this.store.categoryActive(categoryId)
      : false;
    const appOn = (await s.input.storeGate()) === 'ok';

    // Text language: the source language that is the store's own, else the
    // first one the connection reads.
    const primary = store?.primary_locale ?? null;
    const own = primary
      ? queued.source_langs.find((l) => languageOf(l) === languageOf(primary))
      : undefined;
    // Phase 8 (a): a run queued with `translation` writes the supplier's
    // target-language text where it is complete and falls back to the
    // source language elsewhere. Only when the target is the store's own
    // language and both languages were read by the run; otherwise the
    // phase 2 choice above stands.
    const translation = queued.translation ?? null;
    const textOn =
      translation !== null &&
      primary !== null &&
      languageOf(translation.target_lang) === languageOf(primary) &&
      queued.source_langs.includes(translation.target_lang) &&
      queued.source_langs.includes(translation.source_lang);
    const textLang = textOn
      ? translation.target_lang
      : (own ?? queued.source_langs[0]);
    const textLangIsPrimary =
      primary !== null && languageOf(textLang) === languageOf(primary);
    const overrides = textOn
      ? termOverridesFor(connection.connector_key, translation.target_lang)
      : null;
    const text: TextContext | null = textOn
      ? {
          queued: translation,
          terms: this.termSource
            ? buildTermMap(
                await this.termSource.termCounts(
                  connection.id,
                  translation.target_lang,
                  translation.source_lang,
                ),
                overrides,
              )
            : overrides
              ? buildTermMap([], overrides)
              : emptyTextTermMap(),
          overrides,
        }
      : null;

    const facts: Prepared['facts'] = {
      environment,
      write_environments: [...caps.writeEnvironments],
      listed: read ? read.listed : null,
      listed_before: previous ? previous.listed : null,
      store_readable: store !== null && primary !== null && categoryOk,
      app_on: appOn,
      ledger_qualified: readQualifies(read) && !stale,
    };
    const filter: LedgerFilter = {
      connection_id: connection.id,
      store_id: connection.store_id,
      ledger_run_id: ledgerRunId,
      model_codes: options.model_codes,
      origin: options.origin,
    };
    const base = {
      filter,
      store,
      facts,
      text_lang: textLang,
      text_lang_is_primary: textLangIsPrimary,
      text,
    };
    // A preview is planned without a platform category too (the guard above
    // still blocks an apply on it); an apply never is.
    if (
      !store ||
      primary === null ||
      (mode === 'apply' && (!categoryOk || !categoryId))
    ) {
      return { ...base, scope: null, settings: null };
    }
    const scope: WriteScope = {
      run_id: run.id,
      owner: s.input.owner,
      connection_id: connection.id,
      connector_key: connection.connector_key,
      store_id: connection.store_id,
      creator_id: store.creator_id,
      primary_locale: primary,
    };
    const settings: ApplySettings = {
      scope,
      options,
      text_lang: textLang,
      text_lang_is_primary: textLangIsPrimary,
      platform_category_id: categoryId ?? '',
      exclude_outlet: !queued.include_outlet,
      ledger_run_id: ledgerRunId,
      archive_allowed: archiveAllowed({
        read: stale ? null : read,
        previous,
        writeEnvironments: caps.writeEnvironments,
      }),
      // Only a read that finished its MISSING sweep is comparable with the
      // read before it: after a change of brand, outlet choice or
      // environment the first read marks nothing missing, and stage B
      // switches no variant off for a row that read did not see (R1).
      absence_trusted: !stale && read !== null && read.sweep === 'done',
      // The bound of design section 7, enforced here whatever the API
      // accepted (R12): a small allowlist, and never a public store.
      images_allowed:
        options.image_mode === 'supplier_url' &&
        options.model_codes !== null &&
        options.model_codes.length <= IMAGE_PILOT_MAX_MODELS &&
        !store.live,
      media_host_suffixes: [...caps.mediaHostSuffixes],
      // Phase 8 (a): only with an active text context, so a run without
      // one plans exactly as in phase 2.
      ...(text
        ? {
            text_lang_fallback: text.queued.source_lang,
            untranslated: text.queued.untranslated,
            ...(text.overrides
              ? { category_names: text.overrides.categories }
              : {}),
          }
        : {}),
    };
    return { ...base, scope, settings };
  }

  private guardInput(
    p: Prepared,
    counts: PlanCounts,
    totals: { seen: number; imported: number; activeVariants: number },
  ): GuardInput {
    return {
      ...p.facts,
      counts,
      imported_models: totals.imported,
      imported_active_variants: totals.activeVariants,
      ledger_models: totals.seen,
    };
  }

  // -- Stage B -----------------------------------------------------------------

  private async runStageB(
    s: Session,
    p: Prepared,
    from: ApplyCursor,
  ): Promise<void> {
    let cursor = from;
    // Judged again on every attempt, before anything is planned or written:
    // the app may have been withdrawn while the run waited.
    const before = evaluateGuards(
      this.guardInput(p, emptyPlanCounts(), {
        seen: 0,
        imported: 0,
        activeVariants: 0,
      }),
      'before_plan',
    );
    if (blockingGuards(before).length || !p.scope || !p.settings) {
      const blocked = blockingGuards(before);
      const guards: GuardResult[] = blocked.length
        ? before
        : [
            ...before.filter((g) => g.code !== 'GUARD_STORE_UNREADABLE'),
            {
              code: 'GUARD_STORE_UNREADABLE',
              blocking: true,
              detail: { store_readable: false },
            },
          ];
      this.stopOnGuards(s, guards);
    }
    const scope = p.scope;
    const settings = p.settings;

    if (cursor.stage === 'fetch' || cursor.stage === 'plan') {
      await this.timed(s, 'plan', async () => {
        const collector = new PreviewCollector();
        const totals = await this.planAll(s, p, settings, collector);
        const guards = evaluateGuards(
          this.guardInput(p, collector.counts, totals),
          'after_plan',
        );
        s.state.guards = guards;
        if (blockingGuards(guards).length) this.stopOnGuards(s, guards);
      });
      cursor = { stage: 'collections' };
      await this.commit(s, cursor, { stage: 'collections', done: 0, total: 0 });
    }

    if (cursor.stage === 'collections' || cursor.stage === 'products') {
      // The collections stage runs again on every attempt that still has
      // products to write: it gives the collection ids and writes nothing
      // when nothing changed.
      const first = cursor.stage === 'collections';
      const index = await this.timed(s, 'collections', () =>
        this.stageCollections(s, scope, settings, first),
      );
      if (cursor.stage === 'collections') {
        const { total } = await this.store.countModels(p.filter);
        cursor = { stage: 'products', batch_i: 0, total };
        await this.commit(s, cursor, { stage: 'products', done: 0, total });
      }
      const products = cursor;
      await this.timed(s, 'products', () =>
        this.stageProducts(s, p, scope, settings, index, products),
      );
      cursor = { stage: 'finalize', total: products.total };
      await this.commit(s, cursor, {
        stage: 'finalize',
        done: products.total,
        total: products.total,
      });
    }

    if (cursor.stage === 'finalize') {
      const total = cursor.total;
      await this.checkStop(s);
      await this.timed(s, 'finalize', () => this.stageFinalize(s, scope));
      cursor = { stage: 'report', total };
      await this.commit(s, cursor, { stage: 'report', done: total, total });
    }
  }

  /** Stores the guard issues with the run and stops it before any shop write. */
  private stopOnGuards(s: Session, guards: GuardResult[]): never {
    s.state.guards = guards;
    const blocked = blockingGuards(guards);
    for (const guard of blocked) s.pending.push(guardIssue(guard));
    throw new ApplyStop('failed', guardError(blocked[0]));
  }

  /**
   * Plans every model of the run, batch by batch, keeping only counters.
   * Collections are planned from the stored state and given stand-in ids:
   * nothing is written.
   */
  private async planAll(
    s: Session,
    p: Prepared,
    settings: ApplySettings,
    collector: PreviewCollector,
  ): Promise<{ seen: number; imported: number; activeVariants: number }> {
    const scope = settings.scope;
    const collections = this.rules.planCollections(
      await this.collectionWriter.readState(scope),
      settings,
    );
    collector.addCollections(collections);
    const index = this.rules.previewIndex(collections);
    for (let skip = 0; ; skip += APPLY_BATCH_MODELS) {
      await this.checkStop(s);
      const models = await this.store.modelBatch(
        p.filter,
        skip,
        APPLY_BATCH_MODELS,
      );
      if (!models.length) break;
      for (const { plan } of await this.planBatch(
        settings,
        models,
        index,
        p.text,
      )) {
        collector.addPlan(plan);
      }
      if (models.length < APPLY_BATCH_MODELS) break;
    }
    const counts = await this.store.countModels(p.filter);
    const activeVariants = await this.store.importedActiveVariants(
      scope.creator_id,
      scope.connector_key,
    );
    return { seen: counts.seen, imported: counts.imported, activeVariants };
  }

  /** Ledger rows, shop rows and prices of one batch, then one plan per model. */
  private async planBatch(
    settings: ApplySettings,
    ledgerModels: LedgerModelView[],
    index: CollectionIndex,
    text: TextContext | null,
  ): Promise<Planned[]> {
    const scope = settings.scope;
    const ledgerVariants = await this.store.variantsOf(
      scope.connection_id,
      ledgerModels.map((m) => m.supplier_code),
    );
    // Phase 8 (a): the supplier's target-language text laid over the views
    // (pure, no statement). Without a text context the views stay as read.
    const overlay = text
      ? overlayText({
          models: ledgerModels,
          variants: ledgerVariants,
          terms: text.terms,
          queued: text.queued,
          overrides: text.overrides,
        })
      : null;
    const models = overlay ? overlay.models : ledgerModels;
    const variants = overlay ? overlay.variants : ledgerVariants;
    const shop = await this.shopReader.read(
      scope,
      models.map((m) => ({
        supplier_code: m.supplier_code,
        product_id: m.product_id,
      })),
      { images: settings.images_allowed },
    );
    const prices = await this.prices.resolve(
      scope,
      models.map((m) => ({
        supplier_code: m.supplier_code,
        supplier_skus: (variants.get(m.supplier_code) ?? []).map(
          (v) => v.supplier_sku,
        ),
      })),
    );
    return models.map((model, i) => {
      const product = shop.by_code.get(model.supplier_code) ?? null;
      return {
        model: ledgerModels[i],
        shop: product,
        ...(model.text_status ? { text_status: model.text_status } : {}),
        plan: this.planner.plan({
          model,
          variants: variants.get(model.supplier_code) ?? [],
          shop: product,
          price: prices.get(model.supplier_code) ?? NO_MODEL_PRICE,
          collections: index,
          settings,
        }),
      };
    });
  }

  /**
   * Rule collections and supplier categories. One retry after a lock
   * timeout, from a fresh read (a part may have been written).
   */
  private async stageCollections(
    s: Session,
    scope: WriteScope,
    settings: ApplySettings,
    first: boolean,
  ): Promise<CollectionIndex> {
    for (let attempt = 0; ; attempt++) {
      await this.checkStop(s);
      const state = await this.collectionWriter.readState(scope);
      const plan = this.rules.planCollections(state, settings);
      if (
        plan.items.some((i) => i.action === 'CREATE' || i.action === 'UPDATE')
      ) {
        await this.markPublicPending(s);
      }
      try {
        const res = await this.collectionWriter.apply(scope, state, plan);
        s.state.collections.created += res.created;
        s.state.collections.updated += res.updated;
        s.state.collections.adopted += res.adopted;
        if (res.public_changed) s.state.public_changed = true;
        s.state.public_pending = false;
        // The plan's own findings once per run, not once per attempt.
        if (first && attempt === 0) s.pending.push(...plan.issues);
        s.pending.push(...res.issues);
        return res.index;
      } catch (e) {
        if (e instanceof ApplyLockTimeoutError && attempt === 0) {
          s.state.lock_timeouts += 1;
          await this.sleep(WRITE_RETRY_WAIT_MS);
          continue;
        }
        throw e;
      }
    }
  }

  private async stageProducts(
    s: Session,
    p: Prepared,
    scope: WriteScope,
    settings: ApplySettings,
    index: CollectionIndex,
    cursor: Extract<ApplyCursor, { stage: 'products' }>,
  ): Promise<void> {
    const { total } = cursor;
    const batches = Math.ceil(total / APPLY_BATCH_MODELS);
    for (let i = cursor.batch_i; i < batches; i++) {
      await this.checkStop(s);
      // The app may be withdrawn or switched off while the run writes: it is
      // asked again before every batch after the first (the attempt itself
      // started with that check). Two small reads per 25 models.
      if (i > cursor.batch_i && (await s.input.storeGate()) !== 'ok') {
        s.pending.push({
          level: APPLY_ISSUE_LEVEL.GUARD_APP_OFF,
          code: 'GUARD_APP_OFF',
          ref: null,
          message:
            'The supplier sync app was switched off for this store while the run was writing; the run stopped',
        });
        await this.commit(s);
        throw new ApplyStop(
          'failed',
          'SUPPLIER_APP_OFF: the supplier sync app is no longer in effect for this store; the run stopped',
        );
      }
      const models = await this.store.modelBatch(
        p.filter,
        i * APPLY_BATCH_MODELS,
        APPLY_BATCH_MODELS,
      );
      if (!models.length) break;
      const planned = await this.planBatch(settings, models, index, p.text);
      if (p.text) {
        const counts = (s.text_counts ??= {
          complete: 0,
          held: 0,
          untranslated: 0,
        });
        for (const entry of planned) {
          if (entry.text_status) counts[entry.text_status] += 1;
        }
      }
      // Stored BEFORE the first write that may change what the storefront
      // shows: a crash inside the batch still ends in one revalidation.
      if (
        planned.some(
          ({ plan, shop }) =>
            plan.write &&
            (shop?.status === 'PUBLISHED' ||
              plan.publish === true ||
              // A restore may put back the published status of a product.
              plan.product?.set?.status === 'PUBLISHED'),
        )
      ) {
        await this.markPublicPending(s);
      }

      const outcomes: Parameters<ApplyProductWriter['markOutcomes']>[1] = [];
      const listed: string[] = [];
      let stop: ApplyStop | null = null;
      for (const entry of planned) {
        s.pending.push(...this.oncePerRun(s, entry.plan.issues));
        if (!entry.plan.write) {
          outcomes.push({
            supplier_code: entry.plan.supplier_code,
            action: entry.plan.action,
          });
          continue;
        }
        // The claim is checked before each model transaction and again
        // inside it (ApplyTxRunner); a cancel or a shutdown ends the batch
        // between two models.
        try {
          await this.checkStop(s);
        } catch (e) {
          if (!(e instanceof ApplyStop)) throw e;
          stop = e;
          break;
        }
        const done = await this.writeModel(
          s,
          scope,
          settings,
          index,
          entry,
          p.text,
        );
        if (done.result === null) {
          // The second look found nothing left to write.
          outcomes.push({
            supplier_code: done.plan.supplier_code,
            action: done.plan.action,
          });
        } else if (done.result.ok) {
          this.countWritten(s, done.plan, done.result, listed);
        } else {
          outcomes.push({
            supplier_code: done.plan.supplier_code,
            action: 'ERROR',
          });
          if (this.countFailed(s, done.plan, done.result)) {
            stop = new ApplyStop(
              'failed',
              `${done.result.code}: ${MAX_WRITE_FAILURE_STREAK} models in a row could not be written; the run stopped`,
            );
            break;
          }
        }
        // The counters of this model are stored before the next one is
        // written: a process that dies inside a batch loses at most the
        // counters of the model it was writing (the rows themselves are
        // never written twice: a written model plans as unchanged).
        await this.commit(s);
        await this.tuning.afterModel?.(entry.plan.supplier_code);
        await this.sleep(s.queued.write_pause_ms);
      }

      await this.productWriter.markOutcomes(scope, outcomes);
      if (listed.length) await this.reindex(s, scope.store_id, listed);
      s.state.public_pending = false;
      if (stop) {
        // What the batch did so far is kept; the resume point stays on it.
        await this.commit(s);
        throw stop;
      }
      const done = Math.min(total, (i + 1) * APPLY_BATCH_MODELS);
      await this.commit(
        s,
        { stage: 'products', batch_i: i + 1, total },
        { stage: 'products', done, total },
      );
      this.logger.log(
        `Run ${s.input.run.id} batch ${i + 1}/${batches}: ${done}/${total} models`,
      );
      await this.tuning.afterBatch?.(i);
    }
  }

  /**
   * GENDER_UNMAPPED is a finding about a supplier code, not about a model
   * (design 3.6: once per code): the first model of each code carries it,
   * the rest would only fill the issue table.
   */
  private oncePerRun(s: Session, issues: PlanIssue[]): PlanIssue[] {
    return issues.filter((i) => {
      if (i.code !== 'GENDER_UNMAPPED') return true;
      const key = `${i.code}:${i.field ?? ''}`;
      if (s.once.has(key)) return false;
      s.once.add(key);
      return true;
    });
  }

  /**
   * One model, one transaction. After a lock timeout the model is read and
   * planned again and tried once more (design section 6); the writer itself
   * never retries. `result` null: the second plan had nothing to write.
   */
  private async writeModel(
    s: Session,
    scope: WriteScope,
    settings: ApplySettings,
    index: CollectionIndex,
    entry: Planned,
    text: TextContext | null,
  ): Promise<{ plan: ModelPlan; result: ModelWriteResult | null }> {
    const first = await this.productWriter.execute(
      scope,
      entry.plan,
      entry.shop,
    );
    if (first.ok || first.code !== 'WRITE_LOCK_TIMEOUT') {
      return { plan: entry.plan, result: first };
    }
    await this.sleep(WRITE_RETRY_WAIT_MS);
    const [again] = await this.planBatch(settings, [entry.model], index, text);
    if (!again.plan.write) return { plan: again.plan, result: null };
    const second = await this.productWriter.execute(
      scope,
      again.plan,
      again.shop,
    );
    if (second.ok) s.state.retries += 1;
    return { plan: again.plan, result: second };
  }

  private countWritten(
    s: Session,
    plan: ModelPlan,
    result: Extract<ModelWriteResult, { ok: true }>,
    listed: string[],
  ): void {
    const { state } = s;
    state.failure_streak = 0;
    recordDuration(state.tx, result.ms);
    const counts = emptyPlanCounts();
    addPlanToCounts(counts, plan);
    state.variants.create += counts.variants.create;
    state.variants.activate += counts.variants.activate;
    state.variants.deactivate += counts.variants.deactivate;
    state.variants.relink += counts.variants.relink;
    state.links.added += counts.links.add;
    state.links.removed += counts.links.remove;
    for (const group of plan.locks_new) {
      state.locks[group] = (state.locks[group] ?? 0) + 1;
    }
    if (result.is_listed && !result.was_listed && plan.publish) {
      state.published += 1;
    }
    if (result.public_changed) state.public_changed = true;
    if ((result.was_listed || result.is_listed) && result.product_id) {
      state.listed_written = true;
      listed.push(result.product_id);
    }
    s.pending.push(...result.issues);
  }

  /** Records a model that was not written. True: the streak cap is reached. */
  private countFailed(
    s: Session,
    plan: ModelPlan,
    result: Extract<ModelWriteResult, { ok: false }>,
  ): boolean {
    const { state } = s;
    const lock = result.code === 'WRITE_LOCK_TIMEOUT';
    if (lock) state.lock_timeouts += 1;
    else state.write_failures += 1;
    state.failure_streak += 1;
    s.pending.push({
      level: lock ? 'WARN' : 'ERROR',
      code: result.code,
      ref: plan.supplier_code,
      // The class name of the error only: a message could carry row data.
      message: lock
        ? 'The model could not be written: another change held its rows. Nothing was written for it; the next run writes it.'
        : `The model could not be written (${result.error_name.slice(0, 80)}). Nothing was written for it.`,
    });
    return state.failure_streak >= MAX_WRITE_FAILURE_STREAK;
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
    } catch (e) {
      s.state.index.errors += 1;
      s.state.index_dirty = true;
      this.logger.warn(
        `Run ${s.input.run.id}: listing index batch failed (${e instanceof Error ? e.name : 'Error'})`,
      );
    }
  }

  /**
   * End of the run: the listing index (ranks, or the whole store when it
   * was never built or a batch failed). The storefront cache is flushed by
   * `execute`, once, whatever way the run ends.
   */
  private async stageFinalize(s: Session, scope: WriteScope): Promise<void> {
    const { state } = s;
    const status = await this.store.listingStatus(scope.store_id);
    const unbuilt =
      status !== 'READY' &&
      (await this.store.hasPublishedSynced(
        scope.creator_id,
        scope.connector_key,
      ));
    if (state.index_dirty || unbuilt) {
      await this.listing.rebuildStore(scope.store_id);
      state.index.store_rebuilds += 1;
      state.index_dirty = false;
    } else if (state.listed_written) {
      await this.listing.refreshRanks(scope.store_id);
      state.index.rank_refreshes += 1;
    }
  }

  // -- Run row, stops, cache ---------------------------------------------------

  /** Stops between two steps on a shutdown, a cancel request or a lost claim. */
  private async checkStop(s: Session): Promise<void> {
    const { signal, run, owner } = s.input;
    if (signal.aborted) {
      throw new ApplyStop(
        signal.reason === 'shutdown' ? 'shutdown' : 'cancelled',
      );
    }
    const check = await this.store.checkRun(run.id, owner);
    if (check === 'lost') throw new RunLostError();
    if (check === 'cancelled') throw new ApplyStop('cancelled');
  }

  private async commit(
    s: Session,
    cursor?: ApplyCursor,
    progress?: { stage: ApplyStage; done: number; total: number },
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

  /** One storefront flush per run, only after a public write (R6). */
  private async revalidate(s: Session): Promise<void> {
    const { state } = s;
    if (!state.public_changed && !state.public_pending) return;
    try {
      await this.revalidation.storeChanged(s.input.connection.store_id);
      state.revalidations += 1;
      state.public_changed = false;
      state.public_pending = false;
    } catch (e) {
      this.logger.warn(
        `Run ${s.input.run.id}: storefront revalidation failed (${e instanceof Error ? e.name : 'Error'})`,
      );
    }
  }

  /**
   * The flush of runs that ended without one (design 10): a run that was
   * handed back after a public write and then cancelled while it waited, or
   * failed after its last attempt, or whose own flush failed. Called by the
   * runner between runs. Returns how many stores were flushed.
   */
  async flushEndedRuns(): Promise<number> {
    const rows = await this.store.endedWithPublicMark(
      new Date(this.now() - ENDED_FLUSH_WINDOW_MS),
    );
    const stores = new Set<string>();
    for (const row of rows) {
      try {
        if (!stores.has(row.store_id)) {
          await this.revalidation.storeChanged(row.store_id);
          stores.add(row.store_id);
        }
        await this.store.clearPublicMark(row.id);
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
    stage: ApplyStage,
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
    p: Prepared | null,
    failedCode: string | null,
  ): Promise<{ report: Record<string, unknown>; bytes: number }> {
    const { run, connection } = s.input;
    let models = emptyOutcomeCounts();
    try {
      models = await this.store.outcomeCounts(connection.id, run.id);
    } catch {
      // A report without the model counts is still a report.
    }
    const block = buildApplyBlock({
      options: s.options,
      text_lang: p?.text_lang ?? s.queued.source_langs[0],
      state: s.state,
      models,
    });
    const own = s.state.ledger_run_id === run.id;
    const built = buildApplyReport(
      {
        connector: connection.connector_key,
        environment: s.queued.environment,
        brand: s.queued.brand,
        shapes_source: s.queued.shapes_source,
        source: s.options.source,
        failed_code: failedCode,
        fetch: own
          ? {
              listed: s.stats.listed,
              detailed: s.stats.detailed,
              variants: s.stats.variants,
              not_returned: s.stats.not_returned,
              missing_sweep: s.stats.missing_sweep,
            }
          : null,
      },
      block,
    );
    if (!p?.text) return built;
    // Phase 8 (a): counts and language codes only, never supplier text.
    // The model counts are those of the attempt that ended the run.
    const report = {
      ...built.report,
      [REPORT_KEY_TEXT]: {
        source_lang: p.text.queued.source_lang,
        target_lang: p.text.queued.target_lang,
        models: s.text_counts ?? { complete: 0, held: 0, untranslated: 0 },
        names_vary: {
          colors: p.text.terms.varies.colors.length,
          sizes: p.text.terms.varies.sizes.length,
        },
      },
    };
    return { report, bytes: Buffer.byteLength(JSON.stringify(report)) };
  }
}
