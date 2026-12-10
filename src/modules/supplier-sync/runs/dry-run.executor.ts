import { Inject, Injectable, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { redactSupplierSecrets } from '../connection/credentials.util';
import {
  ConnectorRegistry,
  defaultSupplierHttpFactory,
  SUPPLIER_HTTP_FACTORY,
  type SupplierHttpFactory,
} from '../connectors/connector-registry';
import {
  pgSafeJson,
  sameAmount,
  sourceHash,
} from '../connectors/normalize.util';
import {
  pickPrice,
  priceDetail,
  type PricePick,
} from '../connectors/price-pick';
import { SupplierBudget, throttledPause } from '../connectors/supplier-budget';
import type {
  ConnectorCapabilities,
  ConnectorContext,
  ConnectorIssue,
  ModelText,
  NormalizedModel,
  NormalizedVariant,
  SupplierConnector,
  SupplierCredentials,
  VariantText,
} from '../connectors/supplier-connector';
import {
  SupplierError,
  SupplierShapeError,
} from '../connectors/supplier-errors';
import {
  CALL_RETRY_RESERVE,
  CURSOR_MAX_BYTES,
  MAX_CALLS_PER_RUN,
  MAX_ISSUES_PER_RUN,
  RUN_KIND_CATALOG,
  RUN_KIND_IMPORT,
  RUN_MODE_APPLY,
  resolveApplyOptions,
  resolveFetchGuardOptions,
  storedRunTrigger,
  type ConnectionConfig,
  type FetchMode,
  type IssueLevel,
  type RunOptions,
} from '../supplier-sync.constants';
import { resolveConfig, resolveRunOptions } from '../supplier-sync.views';
import {
  LedgerWriter,
  type LedgerCategory,
  type LedgerModel,
  type LedgerScope,
  type LedgerVariant,
} from './ledger-writer';
import type { ClaimedRun } from './run-claim.service';
import {
  decideMissingSweep,
  storedRunSettings,
  type SweepSkipReason,
} from './missing-sweep';
import { RunMemProbe } from '../runner/mem-probe';
import {
  ListStopError,
  decideListStop,
  isHollowCatalog,
  listStopMessage,
} from './list-stop';
import { ReportBuilder, type ReportMeta } from './run-report';
import {
  emptyStockStats,
  plannedCalls,
  restoreCursor,
  restoreRunStats,
  RunSink,
  type DiffCounts,
  type PendingIssue,
  type RunCursor,
  type RunStats,
  type WarehouseStats,
} from './run-state';

/** Test hooks of the executor (pause without waiting, fixed sampling). */
export interface RunTuning {
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /** Call cap of the run (default: MAX_CALLS_PER_RUN). */
  maxCalls?: number;
  /** Called after a catalogue batch is committed (crash simulation). */
  afterBatch?: (batchIndex: number) => void | Promise<void>;
}
export const SUPPLIER_RUN_TUNING = Symbol('SUPPLIER_RUN_TUNING');

export interface ExecuteInput {
  run: ClaimedRun;
  connection: {
    id: string;
    store_id: string;
    connector_key: string;
    config: unknown;
  };
  creds: SupplierCredentials;
  /** RunClaimService.owner(): every write checks the run is still ours. */
  owner: string;
  /** Cancel / shutdown (reason 'shutdown' hands the run back). */
  signal: AbortSignal;
}

export interface ExecuteResult {
  status: 'SUCCEEDED' | 'FAILED' | 'CANCELLED';
  error: string | null;
  stats: RunStats;
  report: Record<string, unknown> | null;
  reportBytes: number | null;
}

/** The run row is no longer RUNNING under this runner: stop writing. */
export class RunLostError extends Error {
  constructor() {
    super('The run is no longer owned by this runner');
    this.name = 'RunLostError';
  }
}

interface MergedModel {
  first: NormalizedModel;
  text: Record<string, ModelText>;
}

interface MergedVariant {
  first: NormalizedVariant;
  text: Record<string, VariantText>;
}

/**
 * What the price list says about one item code, held in the memory of the
 * run only. Private data: nothing of it goes into an issue or a log line.
 */
interface PriceEntry extends PricePick {
  currency: string | null;
  kind: 'fixed' | 'range';
  pvp_checked: boolean | null;
  /** The account's price equals the confidential one at the chosen tier. */
  equal: boolean;
  detail: Record<string, unknown>;
  used: boolean;
}

interface Session {
  input: ExecuteInput;
  connector: SupplierConnector;
  caps: ConnectorCapabilities;
  config: ConnectionConfig;
  options: RunOptions;
  /** How the catalogue is read in this run (the setting, when it applies). */
  fetchMode: FetchMode;
  scope: LedgerScope;
  stats: RunStats;
  sink: RunSink;
  ctx: ConnectorContext;
  /** Item code -> price, read once per attempt before the catalogue. */
  prices: Map<string, PriceEntry>;
  /** Every variant of the run met the price map in this attempt. */
  pricesTracked: boolean;
}

interface BatchRows {
  models: LedgerModel[];
  variants: LedgerVariant[];
}

const SWEEP_SKIP_TEXT: Record<SweepSkipReason, string> = {
  model_limit: 'The run read a part of the model list only.',
  empty_list:
    'The model id list was empty: no row was marked missing on that answer.',
  not_returned:
    'Too many listed models came back without a catalogue row: no row was marked missing.',
  settings_changed:
    'The environment, the brand or the outlet choice differ from the last whole read: this run only records the new state, the next one marks what is missing.',
  short_list:
    'The model id list is much shorter than at the last whole read: no row was marked missing; a second run with the same result confirms it.',
};

const LEVEL_RANK: Record<IssueLevel, number> = { ERROR: 0, WARN: 1, INFO: 2 };
const PAGE = 1000;

function addDiff(into: DiffCounts, d: DiffCounts): void {
  into.new += d.new;
  into.changed += d.changed;
  into.unchanged += d.unchanged;
  into.missing += d.missing;
}

/**
 * Executes one dry run (PHASE1-DESIGN section 4, WSCLIENTS-CONNECTOR-DESIGN
 * section 2.1): login, category trees, model id list, price list (kept in
 * memory), catalogue in batches joined with the prices, the stock of the
 * chosen warehouses (counted, not stored), MISSING marks, report.
 *
 * It writes ONLY the supplier ledger (SupplierModel, SupplierVariant,
 * SupplierCategoryMap), the run row and its issues. "Dry" means: no shop
 * table is written. No product is created or changed.
 *
 * Provided only by SupplierRunnerModule: the live API never executes a run.
 */
@Injectable()
export class DryRunExecutor {
  private readonly httpFactory: SupplierHttpFactory;
  private readonly tuning: RunTuning;

  constructor(
    private readonly prisma: PrismaService,
    private readonly connectors: ConnectorRegistry,
    private readonly ledger: LedgerWriter,
    @Optional()
    @Inject(SUPPLIER_HTTP_FACTORY)
    httpFactory?: SupplierHttpFactory,
    @Optional() @Inject(SUPPLIER_RUN_TUNING) tuning?: RunTuning,
    // The runner's memory record (PHASE4-DESIGN 10.2): stage changes are
    // sampled when the runner module provides it.
    @Optional() private readonly mem?: RunMemProbe,
  ) {
    this.httpFactory = httpFactory ?? defaultSupplierHttpFactory;
    this.tuning = tuning ?? {};
  }

  async execute(input: ExecuteInput): Promise<ExecuteResult> {
    const { run, connection, creds, signal } = input;
    const stats = restoreRunStats(run.stats);
    const connector = this.connectors.find(connection.connector_key);
    if (!connector) {
      return {
        status: 'FAILED',
        error:
          'SUPPLIER_CONNECTOR_UNKNOWN: the connector of this connection is not registered',
        stats,
        report: null,
        reportBytes: null,
      };
    }
    const caps = connector.capabilities();
    const config = resolveConfig(connection.config, caps);
    const options = resolveRunOptions(run.options, config);
    // The run records the settings it was queued with. A settings save is
    // refused while a run is active, so a difference here means the row was
    // changed by another path: the run stops before any supplier call.
    const queued = storedRunSettings(run.options);
    if (
      queued &&
      (queued.environment !== config.environment ||
        queued.brand !== config.brand)
    ) {
      return {
        status: 'FAILED',
        error:
          'SUPPLIER_NOT_VERIFIED: the connection settings changed after this run was queued',
        stats,
        report: null,
        reportBytes: null,
      };
    }
    // A scheduled run of a throttled connection pauses longer between calls
    // (PHASE4-DESIGN 11.3); a manual run keeps the setting.
    const budget = new SupplierBudget({
      pauseMs: throttledPause(config.pause_ms, scheduledThrottle(run.options)),
      maxCalls: this.tuning.maxCalls,
      stats: stats.calls,
      signal,
      sleep: this.tuning.sleep,
    });
    // Bound to the one host of the connection's environment.
    const http = this.httpFactory(connector, config.environment);
    const sink = new RunSink(stats);
    const session: Session = {
      input,
      connector,
      caps,
      config,
      options,
      // One stream cannot carry two languages or stop at a model limit:
      // such a run reads in batches whatever the setting says.
      fetchMode:
        config.fetch_mode === 'brand_stream' &&
        options.model_limit === null &&
        options.langs.length === 1
          ? 'brand_stream'
          : 'batched',
      scope: {
        connectionId: connection.id,
        storeId: connection.store_id,
        runId: run.id,
      },
      stats,
      sink,
      ctx: {
        http,
        budget,
        token: connector.createTokenSource(
          creds,
          http,
          budget,
          config.environment,
          signal,
        ),
        environment: config.environment,
        brand: config.brand,
        signal,
        issue: sink.issue,
        observe: sink.observe,
      },
      prices: new Map(),
      pricesTracked: false,
    };
    const secrets = [creds.username, creds.password];
    const meta = (complete: boolean, failed?: string): ReportMeta => ({
      connector: connector.key,
      environment: config.environment,
      brand: config.brand,
      catalog_version: caps.catalogVersion,
      fetch_mode: session.fetchMode,
      langs: options.langs,
      outlet_mode: options.outlet,
      warehouses: options.stock_check ? config.warehouses : [],
      price_base: config.price_base,
      price_tier: config.price_tier,
      complete,
      model_limit: options.model_limit,
      shapes_source: caps.shapesSource,
      currency: caps.priceCurrency,
      failed_code: failed ?? null,
    });

    try {
      const complete = await this.runStages(session);
      noteLimitHeaders(session);
      const built = await this.buildReport(session, meta(complete));
      return {
        status: 'SUCCEEDED',
        error: null,
        stats,
        report: built.report,
        reportBytes: built.bytes,
      };
    } catch (e) {
      if (e instanceof RunLostError) throw e;
      if (e instanceof SupplierError && e.code === 'SUPPLIER_CANCELLED') {
        // A shutdown hands the run back; the runner decides.
        if (e.shutdown) throw e;
        return {
          status: 'CANCELLED',
          error: null,
          stats,
          report: null,
          reportBytes: null,
        };
      }
      let code = 'INTERNAL_ERROR';
      let text: string;
      if (e instanceof SupplierError) {
        code = e.code;
        text = e.safeMessage;
        if (e instanceof SupplierShapeError) stats.shape.fatal = e.detail;
      } else if (e instanceof ListStopError) {
        // A fetch-side stop (PHASE4-DESIGN 9): counts only.
        code = e.code;
        text = e.safeMessage;
      } else {
        // Only the error class: a message could carry row data.
        text = e instanceof Error ? e.name : 'Error';
      }
      const error = redactSupplierSecrets(`${code}: ${text}`, secrets);
      noteLimitHeaders(session);
      // The issues collected up to the failure explain it (e.g. the rows
      // that did not fit): stored best effort, in their own transaction.
      try {
        await this.prisma.$transaction(async (tx) => {
          await this.storeIssues(tx, session, sink.take());
          const res = await tx.supplierSyncRun.updateMany({
            where: {
              id: run.id,
              status: 'RUNNING',
              claimed_by: input.owner,
            },
            data: { issue_count: stats.issues.total },
          });
          if (res.count !== 1) throw new RunLostError();
        });
      } catch {
        // The run still ends FAILED with its error text.
      }
      // The ledger keeps what earlier batches wrote; the report says where
      // the run stopped.
      let report: Record<string, unknown> | null = null;
      let reportBytes: number | null = null;
      try {
        const built = await this.buildReport(session, meta(false, code));
        report = built.report;
        reportBytes = built.bytes;
      } catch {
        // A failed run without a report is still a failed run.
      }
      return { status: 'FAILED', error, stats, report, reportBytes };
    }
  }

  // -- Stages ----------------------------------------------------------------

  /** Runs from the stored resume point. Returns whether the run was complete. */
  private async runStages(s: Session): Promise<boolean> {
    let cursor: RunCursor = restoreCursor(s.input.run.cursor);

    if (cursor.stage === 'categories') {
      await this.progress(s, { stage: 'token', done: 0, total: 0 });
      await this.checkStop(s);
      await s.ctx.token.get();
      await this.progress(s, { stage: 'categories', done: 0, total: 0 });
      cursor = await this.stageCategories(s);
    }
    if (cursor.stage === 'list') cursor = await this.stageList(s);
    if (cursor.stage === 'prices' || cursor.stage === 'details') {
      cursor = await this.stagePrices(s, cursor);
    }
    if (cursor.stage === 'details') {
      cursor =
        s.fetchMode === 'brand_stream'
          ? await this.stageStream(s, cursor)
          : await this.stageDetails(s, cursor);
    }
    if (cursor.stage === 'stock') cursor = await this.stageStock(s, cursor);
    // Rows the run did not see become MISSING only when it read every model.
    // Outlet items are identified per row now, so leaving them out is a
    // choice of the run, not a gap of the read.
    const complete = s.options.model_limit === null;
    if (cursor.stage === 'finalize') {
      const total = cursor.total;
      await this.checkStop(s);
      // A whole read is not enough: a short or odd answer, or a read under
      // other settings than the last one, must not mark rows MISSING.
      const current = {
        environment: s.config.environment,
        brand: s.config.brand,
        outlet: s.options.outlet,
      };
      const decision = decideMissingSweep({
        modelLimit: s.options.model_limit,
        listed: s.stats.listed,
        notReturned: s.stats.not_returned,
        current,
        previous: complete ? await this.previousWholeRead(s) : null,
      });
      s.stats.read = current;
      s.stats.missing_sweep = decision.sweep ? 'done' : decision.reason;
      if (complete && !decision.sweep) {
        s.sink.issue({
          level: 'WARN',
          code: 'MISSING_SWEEP_SKIPPED',
          ref: decision.reason,
          message: SWEEP_SKIP_TEXT[decision.reason],
        });
      }
      await this.prisma.$transaction(async (tx) => {
        if (decision.sweep) {
          const missing = await this.ledger.markMissing(tx, s.scope);
          s.stats.ledger.models.missing += missing.models;
          s.stats.ledger.variants.missing += missing.variants;
          s.stats.ledger.categories.missing += missing.categories;
        }
        await this.commit(tx, s, {
          cursor: { stage: 'report', total },
          progress: { stage: 'finalize', done: total, total },
        });
      });
    }
    return complete;
  }

  /**
   * The last SUCCEEDED dry run of the connection that read the whole list,
   * with the settings it recorded; null when there is none.
   */
  private async previousWholeRead(s: Session): Promise<{
    environment: string | null;
    brand: string | null;
    outlet: string | null;
    listed: number;
  } | null> {
    const rows = await this.prisma.supplierSyncRun.findMany({
      where: {
        connection_id: s.scope.connectionId,
        status: 'SUCCEEDED',
        id: { not: s.scope.runId },
        // Only runs that read the catalogue: a price, stock or media run
        // has no list count and must never stand in for the read before.
        kind: { in: [RUN_KIND_IMPORT, RUN_KIND_CATALOG] },
      },
      orderBy: { created_at: 'desc' },
      take: 20,
      select: { mode: true, options: true, stats: true },
    });
    for (const row of rows) {
      const o = (row.options ?? {}) as Record<string, unknown>;
      if (typeof o.model_limit === 'number' && o.model_limit > 0) continue;
      // An import that wrote from the stored ledger made no read: its list
      // count is zero and must never stand in for "the read before" (the
      // short-list rule of the sweep would compare with nothing, R1).
      if (row.mode === RUN_MODE_APPLY && o.source === 'ledger') continue;
      const queued = storedRunSettings(row.options);
      const stats = (row.stats ?? {}) as { listed?: unknown; read?: unknown };
      // What the run itself recorded at its end comes first; a run stored
      // before that has the settings of its options, or nothing.
      const read = (
        stats.read && typeof stats.read === 'object' ? stats.read : {}
      ) as Record<string, unknown>;
      const text = (v: unknown) => (typeof v === 'string' ? v : null);
      return {
        environment: text(read.environment) ?? queued?.environment ?? null,
        brand: text(read.brand) ?? queued?.brand ?? null,
        outlet: text(read.outlet) ?? text(o.outlet),
        listed:
          typeof stats.listed === 'number' && stats.listed > 0
            ? stats.listed
            : 0,
      };
    }
    return null;
  }

  private async stageCategories(s: Session): Promise<RunCursor> {
    const merged = new Map<
      string,
      {
        parent: string | null;
        brand: string | null;
        order: number | null;
        names: Record<string, string | null>;
      }
    >();
    for (const lang of s.options.langs) {
      await this.checkStop(s);
      for (const c of await s.connector.fetchCategories(s.ctx, lang)) {
        const entry = merged.get(c.id) ?? {
          parent: c.parent_id,
          brand: c.brand,
          order: c.sort_order,
          names: {},
        };
        entry.names[lang] = c.name_src;
        merged.set(c.id, entry);
      }
    }
    const rows: LedgerCategory[] = [...merged].map(([id, c]) => ({
      supplier_cat_id: id,
      parent_cat_id: c.parent,
      name_src: c.names,
      brand: c.brand,
      sort_order: c.order,
      source_hash: sourceHash({
        id,
        parent: c.parent,
        names: c.names,
        brand: c.brand,
        order: c.order,
      }),
    }));
    const cursor: RunCursor = { stage: 'list' };
    await this.prisma.$transaction(async (tx) => {
      addDiff(
        s.stats.ledger.categories,
        await this.ledger.writeCategories(tx, s.scope, rows),
      );
      await this.commit(tx, s, { cursor });
    });
    return cursor;
  }

  private async stageList(s: Session): Promise<RunCursor> {
    await this.progress(s, { stage: 'list', done: 0, total: 0 });
    await this.checkStop(s);
    const stubs = await s.connector.listModels(s.ctx);
    const seen = new Set<string>();
    const codes: string[] = [];
    for (const stub of stubs) {
      if (seen.has(stub.id)) {
        s.stats.list_duplicates += 1;
        s.sink.issue({
          level: 'WARN',
          code: 'DUPLICATE_MODEL',
          ref: stub.id,
          message: 'The model id appears more than once in the model id list.',
        });
        continue;
      }
      seen.add(stub.id);
      codes.push(stub.id);
    }
    s.stats.listed = codes.length;
    await this.listStop(s, codes.length);
    const picked =
      s.options.model_limit !== null
        ? codes.slice(0, s.options.model_limit)
        : codes;
    // Checked before the price list and the first catalogue call: a run that
    // cannot fit the call cap fails now, not after hundreds of supplier calls.
    const plan = plannedCalls({
      models: picked.length,
      batch: s.config.detail_batch,
      langs: s.options.langs.length,
      warehouses: s.options.stock_check ? s.config.warehouses.length : 0,
      stream: s.fetchMode === 'brand_stream',
    });
    const cap = this.tuning.maxCalls ?? MAX_CALLS_PER_RUN;
    const room = cap - CALL_RETRY_RESERVE - s.stats.calls.total;
    if (plan.calls > room) {
      throw new SupplierError(
        'SUPPLIER_BUDGET_EXCEEDED',
        `the run would need about ${plan.calls} more supplier calls (${plan.batches} catalogue batch(es) x ${plan.langs} language(s), the price list and the stock of the chosen warehouses); the cap is ${cap} per run. Use a model limit or one language.`,
      );
    }
    const cursor: RunCursor = { stage: 'prices', codes: picked };
    if (Buffer.byteLength(JSON.stringify(cursor)) > CURSOR_MAX_BYTES) {
      throw new SupplierError(
        'SUPPLIER_TOO_LARGE',
        `the model id list holds ${picked.length} ids: too many for one run`,
      );
    }
    await this.prisma.$transaction((tx) =>
      this.commit(tx, s, {
        cursor,
        progress: { stage: 'prices', done: 0, total: picked.length },
      }),
    );
    return cursor;
  }

  /**
   * The fetch-side list stop (PHASE4-DESIGN 9), right after the list call:
   * an empty list, or one under half of the last whole read, ends the run
   * before the price list and the first catalogue call. Nothing of the list
   * is written; one ERROR issue holds the two counts.
   */
  private async listStop(s: Session, listed: number): Promise<void> {
    const apply = resolveApplyOptions(s.input.run.options);
    const guard = resolveFetchGuardOptions(s.input.run.options);
    const partial =
      s.options.model_limit !== null || apply.model_codes !== null;
    const decision = decideListStop({
      listed,
      model_limit: s.options.model_limit,
      allowlist: apply.model_codes !== null,
      accept_short_list: guard.accept_short_list,
      current: {
        environment: s.config.environment,
        brand: s.config.brand,
        outlet: s.options.outlet,
      },
      previous: partial || listed <= 0 ? null : await this.previousWholeRead(s),
    });
    if (!decision.stop) {
      if (decision.reason === 'accepted') {
        s.sink.issue(
          listStopIssue(
            'WARN',
            'SUPPLIER_LIST_SHORT',
            'The owner confirmed a shorter model list for this run; it becomes the new baseline.',
          ),
        );
      }
      return;
    }
    const message = listStopMessage(decision);
    s.sink.issue(
      listStopIssue('ERROR', decision.code, `The run stopped: ${message}.`),
    );
    throw new ListStopError(decision.code, message);
  }

  /**
   * Reads the price list into memory (one call). It is not stored: a run
   * resumed inside the catalogue stage reads it again before it goes on, so
   * every variant row is still written once, with its price.
   */
  private async stagePrices(
    s: Session,
    cursor: Extract<RunCursor, { stage: 'prices' | 'details' }>,
  ): Promise<RunCursor> {
    if (cursor.stage === 'prices') {
      await this.progress(s, {
        stage: 'prices',
        done: 0,
        total: cursor.codes.length,
      });
    }
    await this.checkStop(s);
    const list: RunStats['price']['list'] = { rows: 0, currencies: {} };
    const pickOptions = {
      tier: s.config.price_tier,
      expectedCurrency: s.caps.priceCurrency,
    };
    s.prices.clear();
    await s.connector.fetchPrices(
      s.ctx,
      { includeOutlet: s.options.outlet === 'include' },
      (row) => {
        list.rows += 1;
        const currency = row.currency ?? '(none)';
        list.currencies[currency] = (list.currencies[currency] ?? 0) + 1;
        // The first row of an item code wins.
        if (s.prices.has(row.sku)) return;
        const pick = pickPrice(row, {
          ...pickOptions,
          base: s.config.price_base,
        });
        const conf = pickPrice(row, { ...pickOptions, base: 'confidential' });
        s.prices.set(row.sku, {
          ...pick,
          currency: row.currency,
          kind: row.kind,
          pvp_checked: row.pvp_checked,
          equal:
            pick.cost !== null &&
            conf.base !== null &&
            sameAmount(pick.cost, conf.base),
          detail: priceDetail(row),
          used: false,
        });
      },
    );
    // A snapshot of this read: a resumed run replaces it, never adds to it.
    s.stats.price.list = list;
    // Only a catalogue stage that starts at its first batch in this attempt
    // meets every variant: only then "price rows without a variant" is known.
    s.pricesTracked =
      cursor.stage === 'prices' ||
      (cursor.batch_i === 0 && !cursor.stream_started);
    if (cursor.stage === 'details') return cursor;
    const next: RunCursor = {
      stage: 'details',
      batch_i: 0,
      codes: cursor.codes,
    };
    await this.prisma.$transaction((tx) =>
      this.commit(tx, s, {
        cursor: next,
        progress: { stage: 'details', done: 0, total: cursor.codes.length },
      }),
    );
    return next;
  }

  /** Category ids of the tree this run read (works after a resume too). */
  private async treeIds(s: Session): Promise<Set<string>> {
    return new Set(
      (
        await this.prisma.supplierCategoryMap.findMany({
          where: {
            connection_id: s.scope.connectionId,
            last_seen_run_id: s.scope.runId,
          },
          select: { supplier_cat_id: true },
        })
      ).map((c) => c.supplier_cat_id),
    );
  }

  /**
   * Ledger rows, issues, counters and the resume point commit together: a
   * crash repeats at most this batch and counts nothing twice.
   */
  private async writeBatch(
    s: Session,
    rows: BatchRows,
    data: {
      cursor: RunCursor;
      progress: { stage: string; done: number; total: number };
    },
  ): Promise<void> {
    await this.prisma.$transaction(
      async (tx) => {
        addDiff(
          s.stats.ledger.models,
          await this.ledger.writeModels(tx, s.scope, rows.models),
        );
        const written = await this.ledger.writeVariants(
          tx,
          s.scope,
          rows.variants,
        );
        addDiff(s.stats.ledger.variants, written.diff);
        for (const sku of written.duplicates) {
          s.sink.issue({
            level: 'WARN',
            code: 'DUPLICATE_SKU',
            ref: sku,
            message:
              'The item code appears under more than one model; the first one is kept.',
          });
        }
        s.stats.detailed += rows.models.length;
        s.stats.variants += rows.variants.length - written.duplicates.length;
        await this.commit(tx, s, data);
      },
      { timeout: 60_000, maxWait: 15_000 },
    );
  }

  /** After the catalogue: how many price rows no variant of the run used. */
  private closePrices(s: Session): void {
    if (!s.pricesTracked) return;
    let unused = 0;
    for (const entry of s.prices.values()) if (!entry.used) unused += 1;
    s.stats.price.rows_without_variant = unused;
  }

  private notReturned(s: Session, id: string): void {
    s.stats.not_returned += 1;
    s.sink.issue({
      level: 'WARN',
      code: 'MODEL_NOT_RETURNED',
      ref: id,
      message:
        'The model id is in the id list but the catalogue call returned no row for it.',
    });
  }

  private async stageDetails(
    s: Session,
    cursor: Extract<RunCursor, { stage: 'details' }>,
  ): Promise<RunCursor> {
    const { codes } = cursor;
    const size = Math.max(1, s.config.detail_batch);
    const batches = Math.ceil(codes.length / size);
    const tree = await this.treeIds(s);
    for (let i = cursor.batch_i; i < batches; i++) {
      const part = codes.slice(i * size, (i + 1) * size);
      const rows = await this.readBatch(s, part, tree);
      const done = Math.min(codes.length, (i + 1) * size);
      if (i + 1 === batches) this.closePrices(s);
      await this.writeBatch(s, rows, {
        cursor:
          i + 1 < batches
            ? { stage: 'details', batch_i: i + 1, codes }
            : { stage: 'stock', total: codes.length },
        progress: { stage: 'details', done, total: codes.length },
      });
      await this.tuning.afterBatch?.(i);
      // The list is plausible but the catalogue call answers nothing: stop
      // (PHASE4-DESIGN 9). The rows already written are real rows; the
      // missing sweep does not run on a failed read.
      if (
        i + 1 < batches &&
        isHollowCatalog({
          batches_done: i + 1,
          asked: done,
          not_returned: s.stats.not_returned,
        })
      ) {
        const text = `${s.stats.not_returned} of the ${done} models asked so far came back without a catalogue row`;
        s.sink.issue(
          listStopIssue(
            'ERROR',
            'SUPPLIER_CATALOG_HOLLOW',
            `The run stopped: ${text}.`,
          ),
        );
        throw new ListStopError('SUPPLIER_CATALOG_HOLLOW', text);
      }
    }
    return { stage: 'stock', total: codes.length };
  }

  /**
   * The whole brand in one streamed call (fetch mode `brand_stream`): models
   * are written in groups of the batch size as their rows arrive. The call
   * cannot be resumed: an attempt that finds it started fails the run.
   */
  private async stageStream(
    s: Session,
    cursor: Extract<RunCursor, { stage: 'details' }>,
  ): Promise<RunCursor> {
    const { codes } = cursor;
    if (cursor.stream_started) {
      throw new SupplierError(
        'SUPPLIER_UNAVAILABLE',
        'the whole-brand catalogue read was interrupted and cannot be resumed; start a new run (fetch mode "batched" resumes per batch)',
      );
    }
    const started: RunCursor = { ...cursor, stream_started: true };
    await this.prisma.$transaction((tx) =>
      this.commit(tx, s, { cursor: started }),
    );
    const tree = await this.treeIds(s);
    const lang = s.options.langs[0];
    const size = Math.max(1, s.config.detail_batch);
    const seenIds = new Set<string>();
    let models = new Map<string, MergedModel>();
    let variants = new Map<string, MergedVariant>();
    let done = 0;
    let group = 0;
    const flush = async () => {
      if (models.size === 0) return;
      await this.checkStop(s);
      const rows = this.ledgerRows(s, models, variants, tree);
      done += models.size;
      models = new Map();
      variants = new Map();
      await this.writeBatch(s, rows, {
        cursor: started,
        progress: {
          stage: 'details',
          done: Math.min(done, codes.length),
          total: codes.length,
        },
      });
      await this.tuning.afterBatch?.(group++);
    };
    await s.connector.streamModels(s.ctx, lang, async (streamed) => {
      if (streamed.model.model_id) seenIds.add(streamed.model.model_id);
      this.merge(
        s,
        models,
        variants,
        { models: [streamed.model], variants: streamed.variants },
        lang,
      );
      if (models.size >= size) await flush();
    });
    await flush();
    for (const id of codes) if (!seenIds.has(id)) this.notReturned(s, id);
    this.closePrices(s);
    const next: RunCursor = { stage: 'stock', total: codes.length };
    await this.prisma.$transaction((tx) =>
      this.commit(tx, s, {
        cursor: next,
        progress: {
          stage: 'details',
          done: codes.length,
          total: codes.length,
        },
      }),
    );
    return next;
  }

  /** Adds one answer in one language to the models and variants of a batch. */
  private merge(
    s: Session,
    models: Map<string, MergedModel>,
    variants: Map<string, MergedVariant>,
    batch: { models: NormalizedModel[]; variants: NormalizedVariant[] },
    lang: string,
  ): void {
    const first = lang === s.options.langs[0];
    const kept = new Set<string>();
    for (const v of batch.variants) {
      // Outlet rows are marked by the supplier: a run that excludes outlet
      // items leaves them out here. A row whose mark could not be read stays.
      if (s.options.outlet === 'exclude' && v.outlet === true) {
        if (first) s.stats.outlet_skipped += 1;
        continue;
      }
      kept.add(v.model_code);
      const entry = variants.get(v.sku) ?? { first: v, text: {} };
      entry.text[lang] ??= v.text;
      variants.set(v.sku, entry);
    }
    for (const m of batch.models) {
      // A model whose every row was left out is left out with them.
      if (!kept.has(m.code) && !models.has(m.code)) continue;
      const entry = models.get(m.code) ?? { first: m, text: {} };
      entry.text[lang] ??= m.text;
      models.set(m.code, entry);
    }
  }

  /** Reads one batch in every language and turns it into ledger rows. */
  private async readBatch(
    s: Session,
    ids: string[],
    tree: Set<string>,
  ): Promise<BatchRows> {
    const langs = s.options.langs;
    const models = new Map<string, MergedModel>();
    const variants = new Map<string, MergedVariant>();
    for (const lang of langs) {
      await this.checkStop(s);
      const batch = await s.connector.fetchModels(s.ctx, ids, lang);
      this.merge(s, models, variants, batch, lang);
      if (lang === langs[0]) {
        for (const id of batch.notReturned) this.notReturned(s, id);
      }
    }
    return this.ledgerRows(s, models, variants, tree);
  }

  /** Ledger rows of merged models and variants, joined with their prices. */
  private ledgerRows(
    s: Session,
    models: Map<string, MergedModel>,
    variants: Map<string, MergedVariant>,
    tree: Set<string>,
  ): BatchRows {
    const langs = s.options.langs;
    const expected = s.caps.priceCurrency;
    const joined = s.stats.price.joined;
    const perModel = new Map<string, number>();
    const variantRows: LedgerVariant[] = [];
    for (const [sku, entry] of variants) {
      const v = entry.first;
      perModel.set(v.model_code, (perModel.get(v.model_code) ?? 0) + 1);
      const price = s.prices.get(sku) ?? null;
      const state = price ? price.state : 'empty';
      if (price) {
        price.used = true;
        joined.with_row += 1;
        joined[price.kind] += 1;
        if (price.equal) joined.customer_equals_conf += 1;
        if (price.pvp_checked === false) {
          joined.pvp_mismatch += 1;
          s.sink.issue({
            level: 'INFO',
            code: 'PVP_MISMATCH',
            ref: sku,
            message:
              "The supplier's retail price of the variant is not twice its confidential price.",
          });
        }
      } else joined.without_row += 1;
      // No amount is ever written into an issue: the item code and the
      // finding only.
      if (state === 'currency') {
        joined.currency_unexpected += 1;
        s.sink.issue({
          level: 'ERROR',
          code: 'CURRENCY_UNEXPECTED',
          ref: sku,
          message: `The price row of the variant is in ${price?.currency ?? 'another currency'}, not in ${expected}; the variant gets no price.`,
        });
      } else if (state === 'zero') {
        s.sink.issue({
          level: 'INFO',
          code: 'ZERO_PRICE',
          ref: sku,
          message: 'The supplier price of the variant is zero.',
        });
      } else if (state !== 'ok') {
        s.sink.issue({
          level: 'WARN',
          code: 'PRICE_UNPARSED',
          ref: sku,
          message:
            state === 'empty'
              ? 'The variant has no supplier price.'
              : 'The supplier price of the variant could not be read as a number.',
        });
      }
      if (v.image_dropped) {
        s.stats.images_dropped += 1;
        s.sink.issue({
          level: 'WARN',
          code: 'IMAGE_HOST_UNKNOWN',
          ref: sku,
          message:
            'The variant image is not an https address on a supplier media host; it is left out.',
        });
      }
      const text: Record<string, unknown> = {};
      for (const lang of langs) {
        const t = entry.text[lang];
        if (t) {
          text[lang] = {
            title_src: t.title_src,
            color_src: t.color_src,
            size: t.size,
          };
        }
      }
      const priced = price !== null && state !== 'currency';
      const cost = priced ? price.cost : null;
      const base = priced ? price.base : null;
      const detail = priced ? price.detail : null;
      const currency = price?.currency ?? expected;
      // What the supplier says about the variant, without the unknown
      // `extra` fields. The prices are part of the hash: a price change is
      // a variant change.
      const facts = {
        color_hex: v.color_hex,
        color_hex2: v.color_hex2,
        color_hexes: v.color_hexes,
        color_swatch_url: v.color_swatch_url,
        image: v.image,
        ean_pack: v.ean_pack,
        ean_box: v.ean_box,
        moq: v.moq,
        step_qty: v.step_qty,
        pack_units: v.pack_units,
        box_units: v.box_units,
        weight: v.weight,
        weight_unit: v.weight_unit,
        // Only when the row carries a separate piece weight (probe shape):
        // the hash of a row in the documented shape does not move.
        ...(v.box_weight !== null ? { box_weight: v.box_weight } : {}),
        box_size: v.box_size,
        volume: v.volume,
        width: v.width,
        height: v.height,
        length: v.length,
        pack_incr: v.pack_incr,
        units_incr: v.units_incr,
        gender_code: v.gender_code,
        is_for_children: v.is_for_children,
        outlet: v.outlet,
        uncatalog: v.uncatalog,
      };
      variantRows.push({
        model_code: v.model_code,
        supplier_sku: sku,
        color_code: v.color_code,
        size_code: v.size_code,
        ean: v.ean,
        cost_amount: cost,
        cost_currency: currency,
        price_base_amount: base,
        price_detail: detail,
        source_hash: sourceHash({
          sku,
          model: v.model_code,
          color_code: v.color_code,
          size_code: v.size_code,
          ean: v.ean,
          text,
          ...facts,
          cost,
          base,
          currency,
          price_detail: detail === null ? null : sourceHash(detail),
        }),
        raw: {
          text: entry.text,
          ...facts,
          price_state: state,
          extra: v.extra,
        },
      });
    }

    const modelRows: LedgerModel[] = [];
    for (const [code, entry] of models) {
      const m = entry.first;
      const base = entry.text[langs[0]];
      if (!base?.title_src) {
        s.sink.issue({
          level: 'WARN',
          code: 'EMPTY_TITLE',
          ref: code,
          message: 'The model has no title in the first source language.',
        });
      }
      if (m.images.length === 0) {
        s.sink.issue({
          level: 'INFO',
          code: 'MISSING_IMAGE',
          ref: code,
          message: 'The model has no image.',
        });
      }
      if (m.images_dropped > 0) {
        s.stats.images_dropped += m.images_dropped;
        s.sink.issue({
          level: 'WARN',
          code: 'IMAGE_HOST_UNKNOWN',
          ref: code,
          message: `${m.images_dropped} image address(es) of the model are not https on a supplier media host; they are left out.`,
        });
      }
      // A second language identical to the first: the API fell back.
      for (const lang of langs.slice(1)) {
        const other = entry.text[lang];
        if (
          base &&
          other &&
          (base.title_src !== null || base.description !== null) &&
          base.title_src === other.title_src &&
          base.description === other.description
        ) {
          s.stats.language_fallback_models += 1;
          s.sink.issue({
            level: 'INFO',
            code: 'LANG_FALLBACK',
            ref: code,
            message: `The text in ${lang} equals the text in ${langs[0]}: the supplier seems to have no translation.`,
          });
          break;
        }
      }
      const categoryIds = [...m.category_ids].sort();
      for (const id of categoryIds) {
        if (tree.has(id)) continue;
        s.sink.issue({
          level: 'WARN',
          code: 'CATEGORY_UNKNOWN',
          ref: `${code}:${id}`,
          message:
            'The model is linked to a category the category tree does not hold.',
        });
      }
      const text: Record<string, unknown> = {};
      for (const lang of langs) {
        const t = entry.text[lang];
        if (t) {
          text[lang] = {
            title_src: t.title_src,
            description: t.description,
            composition: t.composition,
            observations: t.observations,
            family: t.family,
            gender: t.gender,
          };
        }
      }
      const facts = {
        brand: m.brand,
        images: m.images,
        images_by_kind: m.images_by_kind,
        measure_images: m.measure_images,
        measures: m.measures,
        category_ids: categoryIds,
        collections: m.collections,
        is_for_children: m.is_for_children,
        children_mixed: m.children_mixed,
        is_novelty: m.is_novelty,
        outlet: m.outlet,
        uncatalog: m.uncatalog,
        taric: m.taric,
        made_in: m.made_in,
      };
      modelRows.push({
        supplier_code: code,
        model_id: m.model_id,
        origin: m.origin,
        gender: m.gender,
        family: m.family,
        sibling_key: m.sibling_key,
        // The supplier's API has no change stamp: the hash is the change
        // detection.
        source_modified: null,
        // A model's hash does not include its variants.
        source_hash: sourceHash({
          code,
          model_id: m.model_id,
          origin: m.origin,
          gender: m.gender,
          family: m.family,
          text,
          ...facts,
        }),
        raw: { text: entry.text, ...facts },
        variant_count: perModel.get(code) ?? 0,
      });
    }
    return { models: modelRows, variants: variantRows };
  }

  /**
   * The stock of every chosen warehouse (one call each): counted and checked
   * against the variants of the run, nothing is stored. Storing stock is a
   * later phase.
   */
  private async stageStock(
    s: Session,
    cursor: Extract<RunCursor, { stage: 'stock' }>,
  ): Promise<RunCursor> {
    const next: RunCursor = { stage: 'finalize', total: cursor.total };
    // A snapshot of this attempt: a resumed stage starts it again.
    const stock = emptyStockStats();
    if (s.options.stock_check) {
      const where = {
        connection_id: s.scope.connectionId,
        last_seen_run_id: s.scope.runId,
      };
      const known = new Set<string>();
      for (let after: string | undefined; ; ) {
        const rows = await this.prisma.supplierVariant.findMany({
          where,
          orderBy: { id: 'asc' },
          take: PAGE * 5,
          ...(after ? { cursor: { id: after }, skip: 1 } : {}),
          select: { id: true, supplier_sku: true },
        });
        for (const r of rows) known.add(r.supplier_sku);
        if (rows.length < PAGE * 5) break;
        after = rows[rows.length - 1].id;
      }
      const matched = new Set<string>();
      for (const warehouse of s.config.warehouses) {
        await this.progress(s, {
          stage: 'stock',
          done: cursor.total,
          total: cursor.total,
        });
        await this.checkStop(s);
        const w: WarehouseStats = {
          rows: 0,
          with_onhand: 0,
          with_incoming: 0,
          matched: 0,
          unmatched: 0,
        };
        await s.connector.fetchStock(s.ctx, warehouse, (row) => {
          w.rows += 1;
          if ((row.onhand ?? 0) > 0) w.with_onhand += 1;
          if (row.incoming !== null) w.with_incoming += 1;
          if (known.has(row.sku)) {
            w.matched += 1;
            matched.add(row.sku);
          } else w.unmatched += 1;
        });
        stock.warehouses[warehouse] = w;
      }
      stock.checked = true;
      stock.variants = known.size;
      stock.variants_matched = matched.size;
      if (matched.size < known.size) {
        s.sink.issue({
          level: 'WARN',
          code: 'STOCK_NOT_RETURNED',
          message: `The stock of the chosen warehouse(s) holds ${matched.size} of the ${known.size} variants of this run; a variant without a stock row counts as unknown, not as zero.`,
        });
      }
    }
    s.stats.stock = stock;
    await this.prisma.$transaction((tx) =>
      this.commit(tx, s, { cursor: next }),
    );
    return next;
  }

  // -- Run row ---------------------------------------------------------------

  /** Stops between supplier calls on a cancel request or a shutdown. */
  private async checkStop(s: Session): Promise<void> {
    const { signal, run } = s.input;
    if (signal.aborted) {
      throw new SupplierError('SUPPLIER_CANCELLED', 'the run was stopped', {
        shutdown: signal.reason === 'shutdown',
      });
    }
    const row = await this.prisma.supplierSyncRun.findUnique({
      where: { id: run.id },
      select: { cancel_requested_at: true, status: true, claimed_by: true },
    });
    if (!row || row.status !== 'RUNNING' || row.claimed_by !== s.input.owner) {
      throw new RunLostError();
    }
    if (row.cancel_requested_at !== null) {
      throw new SupplierError('SUPPLIER_CANCELLED', 'cancelled by the owner');
    }
  }

  private async progress(
    s: Session,
    progress: { stage: string; done: number; total: number },
  ): Promise<void> {
    this.mem?.enter(progress.stage);
    const res = await this.prisma.supplierSyncRun.updateMany({
      where: {
        id: s.input.run.id,
        status: 'RUNNING',
        claimed_by: s.input.owner,
      },
      data: { progress, heartbeat_at: new Date() },
    });
    if (res.count !== 1) throw new RunLostError();
  }

  /**
   * Writes the pending issues, the counters and the resume point inside the
   * caller's transaction. Throws (and so rolls back) when the run is no
   * longer RUNNING under this runner.
   */
  private async commit(
    tx: Prisma.TransactionClient,
    s: Session,
    data: {
      cursor: RunCursor;
      progress?: { stage: string; done: number; total: number };
    },
  ): Promise<void> {
    if (data.progress) this.mem?.enter(data.progress.stage);
    noteLimitHeaders(s);
    await this.storeIssues(tx, s, s.sink.take());
    const res = await tx.supplierSyncRun.updateMany({
      where: {
        id: s.input.run.id,
        status: 'RUNNING',
        claimed_by: s.input.owner,
      },
      data: {
        cursor: data.cursor as unknown as Prisma.InputJsonValue,
        // Field names and facts in the stats are the supplier's words.
        stats: pgSafeJson(s.stats) as unknown as Prisma.InputJsonValue,
        issue_count: s.stats.issues.total,
        heartbeat_at: new Date(),
        ...(data.progress ? { progress: data.progress } : {}),
      },
    });
    if (res.count !== 1) throw new RunLostError();
  }

  /**
   * At most 500 issue rows per run, ERROR before WARN before INFO: when the
   * table is full, a more serious issue replaces a less serious row.
   * Everything is still counted.
   */
  private async storeIssues(
    tx: Prisma.TransactionClient,
    s: Session,
    issues: PendingIssue[],
  ): Promise<void> {
    if (!issues.length) return;
    const totals = s.stats.issues;
    for (const i of issues) {
      totals.total += 1;
      totals.by_level[i.level] = (totals.by_level[i.level] ?? 0) + 1;
      totals.by_code[i.code] = (totals.by_code[i.code] ?? 0) + 1;
    }
    const sorted = [...issues].sort(
      (a, b) => LEVEL_RANK[a.level] - LEVEL_RANK[b.level],
    );
    const toStore: PendingIssue[] = [];
    let free = Math.max(0, MAX_ISSUES_PER_RUN - totals.stored);
    for (const issue of sorted) {
      if (free > 0) {
        free -= 1;
        toStore.push(issue);
        continue;
      }
      // Full: make room by dropping one row of a lower level, if any.
      const lower = (['INFO', 'WARN'] as IssueLevel[]).filter(
        (l) => LEVEL_RANK[l] > LEVEL_RANK[issue.level],
      );
      let evicted = false;
      for (const level of lower) {
        const victim = await tx.supplierSyncIssue.findFirst({
          where: { run_id: s.scope.runId, level },
          select: { id: true },
        });
        if (!victim) continue;
        await tx.supplierSyncIssue.delete({ where: { id: victim.id } });
        totals.stored -= 1;
        evicted = true;
        break;
      }
      // Nothing less serious is stored: the same holds for the rest.
      if (!evicted) break;
      // Written at once so the next eviction sees a consistent table.
      await tx.supplierSyncIssue.create({
        data: {
          run_id: s.scope.runId,
          store_id: s.scope.storeId,
          ...issue,
        },
      });
      totals.stored += 1;
    }
    if (toStore.length) {
      await tx.supplierSyncIssue.createMany({
        data: toStore.map((issue) => ({
          run_id: s.scope.runId,
          store_id: s.scope.storeId,
          ...issue,
        })),
      });
      totals.stored += toStore.length;
    }
  }

  // -- Report ----------------------------------------------------------------

  /** Builds the report from the ledger rows this run wrote, page by page. */
  private async buildReport(
    s: Session,
    meta: ReportMeta,
  ): Promise<{ report: Record<string, unknown>; bytes: number }> {
    const builder = new ReportBuilder(meta, this.tuning.random);
    const where = {
      connection_id: s.scope.connectionId,
      last_seen_run_id: s.scope.runId,
    };
    // Variants first: the per-model figures need them.
    for (let after: string | undefined; ; ) {
      const rows = await this.prisma.supplierVariant.findMany({
        where,
        orderBy: { id: 'asc' },
        take: PAGE,
        ...(after ? { cursor: { id: after }, skip: 1 } : {}),
        select: {
          id: true,
          supplier_sku: true,
          model_code: true,
          ean: true,
          cost_amount: true,
          price_base_amount: true,
          raw: true,
        },
      });
      for (const r of rows) {
        builder.addVariant({
          supplier_sku: r.supplier_sku,
          model_code: r.model_code,
          ean: r.ean,
          cost_amount: r.cost_amount === null ? null : r.cost_amount.toString(),
          price_base_amount:
            r.price_base_amount === null
              ? null
              : r.price_base_amount.toString(),
          raw: r.raw,
        });
      }
      if (rows.length < PAGE) break;
      after = rows[rows.length - 1].id;
    }
    for (let after: string | undefined; ; ) {
      const rows = await this.prisma.supplierModel.findMany({
        where,
        orderBy: { id: 'asc' },
        take: PAGE,
        ...(after ? { cursor: { id: after }, skip: 1 } : {}),
        select: {
          id: true,
          supplier_code: true,
          model_id: true,
          origin: true,
          gender: true,
          family: true,
          variant_count: true,
          raw: true,
        },
      });
      for (const r of rows) builder.addModel(r);
      if (rows.length < PAGE) break;
      after = rows[rows.length - 1].id;
    }
    const categories = await this.prisma.supplierCategoryMap.findMany({
      where,
      select: { supplier_cat_id: true, parent_cat_id: true },
    });
    for (const c of categories) builder.addCategory(c);
    return builder.build(pgSafeJson(s.stats));
  }
}

/** `options.throttle_level` of a scheduled run; 0 for a manual run. */
function scheduledThrottle(rawOptions: unknown): number {
  if (storedRunTrigger(rawOptions) !== 'schedule') return 0;
  const v = (rawOptions as Record<string, unknown>).throttle_level;
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/** Limit-like answer headers of the run's client, as report facts (11.3). */
function noteLimitHeaders(s: Session): void {
  const seen = (s.ctx.http as { limitHeaders?: Record<string, number> })
    .limitHeaders;
  if (seen && Object.keys(seen).length) {
    s.stats.calls.limit_headers = { ...seen };
  }
}

/** The issue of a fetch-side stop (its codes are in ISSUE_CODES too). */
function listStopIssue(
  level: ConnectorIssue['level'],
  code:
    | 'SUPPLIER_LIST_SHORT'
    | 'SUPPLIER_LIST_EMPTY'
    | 'SUPPLIER_CATALOG_HOLLOW',
  message: string,
): ConnectorIssue {
  return { level, code, message };
}
