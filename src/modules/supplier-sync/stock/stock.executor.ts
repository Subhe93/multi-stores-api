import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  MAX_WRITE_FAILURE_STREAK,
  WRITE_RETRY_WAIT_MS,
} from '../apply/apply.constants';
import {
  ApplyLockTimeoutError,
  ApplyRunLostError,
  type ApplyCursor,
  type ApplyProgress,
  type PlanIssue,
} from '../apply/apply.types';
import { redactSupplierSecrets } from '../connection/credentials.util';
import {
  ConnectorRegistry,
  defaultSupplierHttpFactory,
  SUPPLIER_HTTP_FACTORY,
  type SupplierHttpFactory,
} from '../connectors/connector-registry';
import { SupplierBudget } from '../connectors/supplier-budget';
import type {
  ConnectorCapabilities,
  NormalizedStock,
  SupplierConnector,
} from '../connectors/supplier-connector';
import { SupplierError } from '../connectors/supplier-errors';
import { resolveStockSchedule } from '../schedule/schedule.types';
import { RUN_MODE_APPLY, RUN_MODE_DRY_RUN } from '../supplier-sync.constants';
import { resolveConfig } from '../supplier-sync.views';
import { ApplyListingIndex, ApplyRevalidation } from '../runs/apply-effects';
import { ApplyRunStore, type StoreFacts } from '../runs/apply-run.store';
import type { ApplyExecuteInput } from '../runs/apply.executor';
import { RunLostError, type ExecuteResult } from '../runs/dry-run.executor';
import { restoreRunStats, RunSink, type RunStats } from '../runs/run-state';
import {
  diffStockPage,
  emptyDiffCounters,
  type StockDiffCounters,
} from './stock-diff';
import {
  evaluateStockGuards,
  preGuards,
  stockGuardError,
  stockGuardText,
  type StockGuardFacts,
} from './stock-guards';
import { StockRunStore, type StockScheduleView } from './stock-ledger';
import { localDate, mergeStock } from './stock-merge';
import {
  buildStockReport,
  mergeIssues,
  reportBytes,
  stockIssue,
  type StockIssue,
} from './stock-report';
import {
  emptyStockRunStats,
  resolveStockOptions,
  STOCK_LEDGER_CHUNK,
  STOCK_LEDGER_PAGE,
  STOCK_SHOP_BATCH_MODELS,
  StockLedgerStore,
  StockShopWriter,
  storedStockQueued,
  type StockCursor,
  type StockGuardCode,
  type StockGuardInput,
  type StockLedgerChange,
  type StockQueuedSettings,
  type StockRunOptions,
  type StockRunStats,
  type StockShopTarget,
  type StockStage,
  type StockWriteScope,
} from './stock.types';
import { StockRunExecutor } from './stock-run-executor';

/*
 * Executes one STOCK run (plans/namez-business/PHASE4-DESIGN.md, section
 * 3.1), from `options.queued` of the run row, never from the live
 * connection row (R3):
 *
 *   token       login (0 or 1 call)
 *   warehouses  one fetchStock call per chosen warehouse, in stored order
 *   diff        ledger pages of STOCK_LEDGER_PAGE compared with the merge
 *   guards      section 3.5; a blocking guard ends the run FAILED here
 *   ledger      changed rows in chunks of STOCK_LEDGER_CHUNK (own table)
 *   shop        batches of STOCK_SHOP_BATCH_MODELS models: stock_quantity
 *   finalize    listing index of a failed batch, the freshness stamp
 *   report      counts only
 *
 * A DRY_RUN ends after `guards` and writes nothing but the run row and its
 * issues. A run resumed after a crash starts again at `warehouses` (at most
 * four calls): the diff compares with the stored rows, so nothing is written
 * twice and no item table is needed.
 *
 * It never changes state, missing_count, source_hash or last_seen_run_id of
 * a ledger row, so a stock run cannot contribute to an archive.
 *
 * Provided only by the runner module: the live API never executes a run.
 */

/** Test hooks (no real waiting, a fixed clock, crash simulation). */
export interface StockTuning {
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Call cap of the run (default: the budget's). */
  maxCalls?: number;
  /** Called after a ledger chunk is written. */
  afterChunk?: (chunkIndex: number) => void | Promise<void>;
  /** Called after a shop batch is committed. */
  afterBatch?: (batchIndex: number) => void | Promise<void>;
}
export const SUPPLIER_STOCK_TUNING = Symbol('SUPPLIER_STOCK_TUNING');

/** Why the run stopped before its end. */
class StockStop extends Error {
  constructor(
    readonly kind: 'shutdown' | 'cancelled' | 'failed',
    /** `CODE: text` of a failed run. */
    readonly error: string | null = null,
  ) {
    super(kind);
    this.name = 'StockStop';
  }
}

interface Session {
  input: ApplyExecuteInput;
  apply: boolean;
  options: StockRunOptions;
  queued: StockQueuedSettings;
  connector: SupplierConnector;
  caps: ConnectorCapabilities;
  stats: RunStats;
  stock: StockRunStats;
  /** Issues collected since the last commit. */
  pending: StockIssue[];
  sink: RunSink | null;
  /** STOCK_TRACKING_OFF is raised once per model. */
  trackingOff: Set<string>;
  /** A published product was written in this run (also by an earlier attempt). */
  wrotePublic: boolean;
  indexDirty: boolean;
  lockStreak: number;
  stage: StockStage;
  schedule: StockScheduleView | null;
  store: StoreFacts | null;
}

const realSleep = (ms: number): Promise<void> =>
  ms > 0
    ? new Promise((resolve) => setTimeout(resolve, ms))
    : Promise.resolve();

const codeOf = (error: string | null): string | null =>
  error ? error.split(':')[0] : null;

const errorName = (e: unknown): string =>
  e instanceof Error ? e.name : 'Error';

/**
 * The stats of this attempt: what an earlier attempt wrote to the shop (and
 * whether it still owes a storefront flush) is kept; the read, the diff and
 * the guards are judged again and replace the earlier counts.
 */
function attemptStats(prior: StockRunStats | undefined): StockRunStats {
  const fresh = emptyStockRunStats();
  if (!prior) return fresh;
  return {
    ...fresh,
    shop: { ...fresh.shop, ...prior.shop },
    index_products: prior.index_products ?? 0,
    revalidated: prior.revalidated === true,
    public_pending: prior.public_pending === true,
  };
}

@Injectable()
export class StockExecutor extends StockRunExecutor {
  private readonly logger = new Logger(StockExecutor.name);
  private readonly httpFactory: SupplierHttpFactory;
  private readonly tuning: StockTuning;

  constructor(
    private readonly runs: ApplyRunStore,
    private readonly store: StockRunStore,
    private readonly ledger: StockLedgerStore,
    private readonly shop: StockShopWriter,
    private readonly connectors: ConnectorRegistry,
    private readonly listing: ApplyListingIndex,
    private readonly revalidation: ApplyRevalidation,
    @Optional()
    @Inject(SUPPLIER_HTTP_FACTORY)
    httpFactory?: SupplierHttpFactory,
    @Optional() @Inject(SUPPLIER_STOCK_TUNING) tuning?: StockTuning,
  ) {
    super();
    this.httpFactory = httpFactory ?? defaultSupplierHttpFactory;
    this.tuning = tuning ?? {};
  }

  private now(): Date {
    return new Date(this.tuning.now ? this.tuning.now() : Date.now());
  }

  private sleep(ms: number): Promise<void> {
    return (this.tuning.sleep ?? realSleep)(ms);
  }

  async execute(input: ApplyExecuteInput): Promise<ExecuteResult> {
    const { run, connection } = input;
    const stats = restoreRunStats(run.stats);
    const stock = attemptStats(stats.stock_run);
    stats.stock_run = stock;
    const failed = (error: string): ExecuteResult => ({
      status: 'FAILED',
      error,
      stats,
      report: null,
      reportBytes: null,
    });

    if (run.mode !== RUN_MODE_APPLY && run.mode !== RUN_MODE_DRY_RUN) {
      return failed(
        'RUN_KIND_UNSUPPORTED: this runner does not execute this kind of run',
      );
    }
    const queued = storedStockQueued(run.options);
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

    const s: Session = {
      input,
      apply: run.mode === RUN_MODE_APPLY,
      options: resolveStockOptions(run.options),
      queued,
      connector,
      caps: connector.capabilities(),
      stats,
      stock,
      pending: [],
      sink: null,
      trackingOff: new Set(),
      wrotePublic: stock.public_pending,
      indexDirty: false,
      lockStreak: 0,
      stage: 'token',
      schedule: null,
      store: null,
    };
    const secrets = input.creds
      ? [input.creds.username, input.creds.password]
      : [];

    let status: ExecuteResult['status'] = 'SUCCEEDED';
    let error: string | null = null;
    try {
      await this.runStages(s);
    } catch (e) {
      if (e instanceof RunLostError) throw e;
      if (e instanceof ApplyRunLostError) throw new RunLostError();
      if (
        (e instanceof StockStop && e.kind === 'shutdown') ||
        (e instanceof SupplierError &&
          e.code === 'SUPPLIER_CANCELLED' &&
          e.shutdown)
      ) {
        // Handed back: a published write already made gets its flush now
        // (design 13); the resumed attempt starts again at `warehouses`.
        await this.revalidate(s);
        await this.saveQuietly(s);
        throw new SupplierError('SUPPLIER_CANCELLED', 'the run was stopped', {
          shutdown: true,
        });
      }
      if (
        (e instanceof StockStop && e.kind === 'cancelled') ||
        (e instanceof SupplierError && e.code === 'SUPPLIER_CANCELLED')
      ) {
        status = 'CANCELLED';
      } else {
        status = 'FAILED';
        if (e instanceof StockStop) error = e.error;
        else if (e instanceof SupplierError) {
          error = redactSupplierSecrets(`${e.code}: ${e.safeMessage}`, secrets);
        } else if (e instanceof ApplyLockTimeoutError) {
          error =
            'WRITE_LOCK_TIMEOUT: the stock ledger could not be written, another change held its rows';
        } else {
          // Only the error class: a message could carry row data.
          error = `INTERNAL_ERROR: ${errorName(e)}`;
        }
      }
      await this.saveQuietly(s);
    }

    // One flush when the run wrote a published product, also when it was
    // cancelled or failed after such a write (R6).
    await this.revalidate(s);
    let report: Record<string, unknown> | null = null;
    let bytes: number | null = null;
    try {
      report = buildStockReport(
        {
          connector: connector.key,
          mode: run.mode,
          environment: queued.environment,
          brand: queued.brand,
          warehouses: queued.warehouses,
          stock_absent_means: queued.stock_absent_means,
          stale_after_h: queued.stale_after_h,
          trigger: s.options.trigger,
          accept_guard: s.options.accept_guard,
          failed_code: codeOf(error),
          stage: s.stage,
        },
        s.stock,
      );
      bytes = reportBytes(report);
    } catch (e) {
      if (status === 'SUCCEEDED') {
        status = 'FAILED';
        error = `INTERNAL_ERROR: ${errorName(e)}`;
      }
    }
    return { status, error, stats: s.stats, report, reportBytes: bytes };
  }

  // -- Stages --------------------------------------------------------------------

  private async runStages(s: Session): Promise<void> {
    const { input, queued } = s;
    const { connection } = input;

    // Judged on every attempt, before the login is used: the app may have
    // been withdrawn, or the store changed, while the run waited.
    s.store = await this.runs.readStore(connection.store_id);
    const blocked = preGuards({
      app_on: (await input.storeGate()) === 'ok',
      store_readable: !s.apply || s.store !== null,
      env_refused:
        s.apply && !s.caps.writeEnvironments.includes(queued.environment),
    });
    if (blocked.length) this.stopOnGuards(s, blocked, null);
    if (!input.creds) {
      throw new StockStop(
        'failed',
        'SUPPLIER_NO_CREDENTIALS: no supplier login is saved',
      );
    }
    s.schedule = await this.store.readSchedule(connection.id);

    // -- token, warehouses
    const config = resolveConfig(connection.config, s.caps);
    const budget = new SupplierBudget({
      pauseMs: config.pause_ms,
      maxCalls: this.tuning.maxCalls,
      stats: s.stats.calls,
      signal: input.signal,
      sleep: this.tuning.sleep,
    });
    // Bound to the one host of the environment the run was queued with.
    const http = this.httpFactory(s.connector, queued.environment);
    const sink = new RunSink(s.stats);
    s.sink = sink;
    const ctx = {
      http,
      budget,
      token: s.connector.createTokenSource(
        input.creds,
        http,
        budget,
        queued.environment,
        input.signal,
      ),
      environment: queued.environment,
      brand: queued.brand,
      signal: input.signal,
      issue: sink.issue,
      observe: sink.observe,
    };
    await this.enter(s, 'token', 0, 0);
    await ctx.token.get();

    await this.enter(s, 'warehouses', 0, queued.warehouses.length);
    const answers = new Map<string, NormalizedStock[]>();
    for (const [i, warehouse] of queued.warehouses.entries()) {
      await this.checkStop(s);
      await this.progress(s, 'warehouses', i, queued.warehouses.length);
      const rows: NormalizedStock[] = [];
      // The connector hands rows over only after a whole, successful
      // answer: a failed attempt delivers nothing.
      await s.connector.fetchStock(ctx, warehouse, (row) => {
        rows.push(row);
      });
      answers.set(warehouse, rows);
    }

    // -- diff
    const now = this.now();
    const tz = resolveStockSchedule(s.schedule?.settings ?? null).timezone;
    const merged = mergeStock(answers, queued.warehouses, localDate(now, tz));
    s.stock.merge = { ...merged.counters };
    s.pending.push(...mergeIssues(merged.counters));
    await this.enter(s, 'diff', 0, 0);
    const counters = emptyDiffCounters();
    const changes: StockLedgerChange[] = [];
    const targetsByModel = new Map<string, StockShopTarget[]>();
    const changedModels = new Set<string>();
    const ledgerSkus = new Set<string>();
    const matchedSkus = new Set<string>();
    for (let after: string | null = null; ; ) {
      const rows = await this.ledger.readPage(
        connection.id,
        after,
        STOCK_LEDGER_PAGE,
      );
      const page = diffStockPage(
        rows,
        {
          by_sku: merged.by_sku,
          absent_means: queued.stock_absent_means,
          stale_after_h: queued.stale_after_h,
          now,
        },
        counters,
      );
      for (const r of rows) ledgerSkus.add(r.supplier_sku);
      for (const sku of page.matched_skus) matchedSkus.add(sku);
      for (const c of page.changes) {
        changes.push(c);
        changedModels.add(c.model_code);
      }
      for (const t of page.targets) {
        const list = targetsByModel.get(t.model_code) ?? [];
        list.push(t);
        targetsByModel.set(t.model_code, list);
      }
      if (rows.length < STOCK_LEDGER_PAGE) break;
      after = rows[rows.length - 1].id;
    }
    this.countDiff(s, counters, merged.rows_by_warehouse, answers, ledgerSkus);
    s.stock.unmatched = Math.max(0, merged.by_sku.size - matchedSkus.size);
    answers.clear();

    // -- guards
    await this.enter(s, 'guards', 0, 0);
    const guardInput = this.guardInput(s, counters, merged.rows_by_warehouse);
    const guards = evaluateStockGuards(guardInput);
    s.stock.guards = {
      blocking: [...guards.blocking],
      accepted: [...guards.accepted],
    };
    const facts: StockGuardFacts = {
      rows_by_warehouse: { ...merged.rows_by_warehouse },
      previous_rows_by_warehouse:
        guardInput.previous?.rows_by_warehouse ?? null,
      active_variants: counters.active_variants,
      matched_variants: counters.matched_variants,
      had_stock: counters.had_stock,
      lose_stock: counters.lose_stock,
    };
    for (const code of guards.accepted) {
      s.pending.push({
        ...stockIssue(code, ''),
        level: 'WARN',
        message: `Accepted for this run by the owner: ${stockGuardText(code, facts)}`,
      });
    }
    if (guards.blocking.length) {
      this.stopOnGuards(s, guards.blocking, facts);
    }
    if (!s.apply) {
      // A dry run: what would change, nothing written.
      await this.enter(s, 'report', 0, 0);
      return;
    }

    const store = s.store!;
    const scope: StockWriteScope = {
      run_id: input.run.id,
      owner: input.owner,
      connection_id: connection.id,
      store_id: connection.store_id,
      creator_id: store.creator_id,
    };

    // -- ledger
    const chunks = Math.ceil(changes.length / STOCK_LEDGER_CHUNK);
    await this.enter(s, 'ledger', 0, chunks);
    for (let i = 0; i < chunks; i++) {
      await this.checkStop(s);
      const chunk = changes.slice(
        i * STOCK_LEDGER_CHUNK,
        (i + 1) * STOCK_LEDGER_CHUNK,
      );
      await this.writeChunk(scope, chunk);
      await this.commit(s, { stage: 'ledger', batch_i: i + 1 }, i + 1, chunks);
      await this.tuning.afterChunk?.(i);
    }
    changes.length = 0;

    // -- shop
    const models = (await this.store.shopModels(connection.id)).filter((m) =>
      targetsByModel.has(m.supplier_code),
    );
    const batches = Math.ceil(models.length / STOCK_SHOP_BATCH_MODELS);
    await this.enter(s, 'shop', 0, batches);
    for (let i = 0; i < batches; i++) {
      await this.checkStop(s);
      // The app may be withdrawn while the run writes: asked again before
      // every batch after the first.
      if (i > 0 && (await input.storeGate()) !== 'ok') {
        s.pending.push(
          stockIssue(
            'GUARD_APP_OFF',
            'The supplier sync app was switched off for this store while the run was writing; the run stopped',
          ),
        );
        throw new StockStop(
          'failed',
          'SUPPLIER_APP_OFF: the supplier sync app is no longer in effect for this store; the run stopped',
        );
      }
      const batch = models.slice(
        i * STOCK_SHOP_BATCH_MODELS,
        (i + 1) * STOCK_SHOP_BATCH_MODELS,
      );
      const targets = batch.flatMap(
        (m) => targetsByModel.get(m.supplier_code) ?? [],
      );
      // Stored BEFORE a batch that may change a public number: a crash
      // inside it still ends in one revalidation (R6). Steady-state batches
      // (no ledger change) do not pay for the mark.
      if (
        !s.stock.public_pending &&
        batch.some((m) => changedModels.has(m.supplier_code))
      ) {
        s.stock.public_pending = true;
        await this.commit(s);
      }
      const res = await this.shop.writeBatch(scope, targets, {
        pauseMs: s.queued.write_pause_ms,
        signal: input.signal,
      });
      this.countBatch(s, res);
      if (res.published_product_ids.length) {
        // Also when the batch was not marked before (the ledger change came
        // from an earlier attempt, or the owner edited a number).
        s.wrotePublic = true;
        s.stock.public_pending = true;
        await this.reindex(s, scope.store_id, res.published_product_ids);
      }
      if (!s.wrotePublic) s.stock.public_pending = false;
      await this.commit(s, { stage: 'shop', batch_i: i + 1 }, i + 1, batches);
      await this.tuning.afterBatch?.(i);
      if (s.lockStreak >= MAX_WRITE_FAILURE_STREAK) {
        throw new StockStop(
          'failed',
          `WRITE_LOCK_TIMEOUT: ${MAX_WRITE_FAILURE_STREAK} models in a row could not be written; the run stopped`,
        );
      }
    }

    // -- finalize
    await this.enter(s, 'finalize', 0, 0);
    await this.checkStop(s);
    if (s.indexDirty) {
      try {
        await this.listing.rebuildStore(scope.store_id);
        s.indexDirty = false;
      } catch (e) {
        this.logger.warn(
          `Run ${input.run.id}: listing index rebuild failed (${errorName(e)})`,
        );
      }
    }
    // The freshness stamp moves only here, at the end of a good APPLY.
    await this.store.stamp(scope, this.now(), {
      rows_by_warehouse: { ...merged.rows_by_warehouse },
      matched_share:
        counters.active_variants > 0
          ? counters.matched_variants / counters.active_variants
          : 0,
      warehouses: [...queued.warehouses],
      brand: queued.brand,
    });
    await this.enter(s, 'report', 0, 0);
  }

  private guardInput(
    s: Session,
    counters: StockDiffCounters,
    rowsByWarehouse: Record<string, number>,
  ): StockGuardInput {
    const state = s.schedule?.state;
    const previous =
      state?.rows_by_warehouse && state.warehouses && state.brand
        ? {
            rows_by_warehouse: { ...state.rows_by_warehouse },
            matched_share: state.matched_share ?? 0,
            warehouses: [...state.warehouses],
            brand: state.brand,
          }
        : null;
    return {
      rows_by_warehouse: { ...rowsByWarehouse },
      previous,
      warehouses: [...s.queued.warehouses],
      brand: s.queued.brand,
      active_variants: counters.active_variants,
      matched_variants: counters.matched_variants,
      had_stock: counters.had_stock,
      lose_stock: counters.lose_stock,
      accept_guard: s.options.accept_guard,
    };
  }

  private countDiff(
    s: Session,
    c: StockDiffCounters,
    rowsByWarehouse: Record<string, number>,
    answers: ReadonlyMap<string, readonly NormalizedStock[]>,
    ledgerSkus: ReadonlySet<string>,
  ): void {
    const st = s.stock;
    st.warehouses = {};
    for (const w of s.queued.warehouses) {
      const rows = answers.get(w) ?? [];
      let matched = 0;
      for (const r of rows) {
        if (typeof r.sku === 'string' && ledgerSkus.has(r.sku.trim())) {
          matched += 1;
        }
      }
      st.warehouses[w] = { rows: rowsByWarehouse[w] ?? 0, matched };
    }
    st.ledger_variants = c.ledger_variants;
    st.matched_variants = c.matched_variants;
    st.changes = {
      ledger_rows: c.ledger_rows,
      to_known: c.to_known,
      to_unknown: c.to_unknown,
      to_zero: c.to_zero,
      absent_marked: c.absent_marked,
      absent_cleared: c.absent_cleared,
    };
  }

  private countBatch(
    s: Session,
    res: Awaited<ReturnType<StockShopWriter['writeBatch']>>,
  ): void {
    const shop = s.stock.shop;
    shop.models_read += res.models_read;
    shop.models_written += res.models_written;
    shop.variants_written += res.variants_written;
    shop.skipped_gone += res.skipped_gone;
    shop.lock_timeouts += res.lock_timeouts.length;
    for (const code of res.skipped_tracking_off) {
      if (s.trackingOff.has(code)) continue;
      s.trackingOff.add(code);
      shop.skipped_tracking_off += 1;
      s.pending.push(
        stockIssue(
          'STOCK_TRACKING_OFF',
          'Stock tracking is switched off for this product; its stock was not written',
          code,
        ),
      );
    }
    for (const code of res.lock_timeouts) {
      s.pending.push(
        stockIssue(
          'WRITE_LOCK_TIMEOUT',
          'The stock of this model could not be written: another change held its rows. The next run writes it.',
          code,
        ),
      );
    }
    // Lock timeouts in a row: a batch that wrote something ends the streak
    // before its own timeouts (the writer reports them without their order).
    s.lockStreak =
      res.models_written > 0
        ? res.lock_timeouts.length
        : s.lockStreak + res.lock_timeouts.length;
  }

  /** One ledger chunk; one retry after a lock timeout. */
  private async writeChunk(
    scope: StockWriteScope,
    chunk: StockLedgerChange[],
  ): Promise<void> {
    try {
      await this.ledger.writeChunk(scope, chunk);
    } catch (e) {
      if (!(e instanceof ApplyLockTimeoutError)) throw e;
      await this.sleep(WRITE_RETRY_WAIT_MS);
      await this.ledger.writeChunk(scope, chunk);
    }
  }

  /** The listing index of a batch. A failure is healed at the end of the run. */
  private async reindex(
    s: Session,
    storeId: string,
    productIds: string[],
  ): Promise<void> {
    try {
      await this.listing.rebuildProducts(storeId, productIds);
      s.stock.index_products += productIds.length;
    } catch (e) {
      s.indexDirty = true;
      this.logger.warn(
        `Run ${s.input.run.id}: listing index batch failed (${errorName(e)})`,
      );
    }
  }

  /** Stores the guard issues and stops the run before any write. */
  private stopOnGuards(
    s: Session,
    codes: StockGuardCode[],
    facts: StockGuardFacts | null,
  ): never {
    s.stock.guards = { ...s.stock.guards, blocking: [...codes] };
    for (const code of codes) {
      s.pending.push(stockIssue(code, stockGuardText(code, facts)));
    }
    throw new StockStop('failed', stockGuardError(codes[0], facts));
  }

  // -- Run row, stops, cache ---------------------------------------------------------

  private async checkStop(s: Session): Promise<void> {
    const { signal, run, owner } = s.input;
    if (signal.aborted) {
      throw new StockStop(
        signal.reason === 'shutdown' ? 'shutdown' : 'cancelled',
      );
    }
    const check = await this.runs.checkRun(run.id, owner);
    if (check === 'lost') throw new RunLostError();
    if (check === 'cancelled') throw new StockStop('cancelled');
  }

  /** A new stage: progress, cursor and pending issues in one commit. */
  private async enter(
    s: Session,
    stage: StockStage,
    done: number,
    total: number,
  ): Promise<void> {
    s.stage = stage;
    await this.commit(s, { stage, batch_i: 0 }, done, total);
  }

  private async progress(
    s: Session,
    stage: StockStage,
    done: number,
    total: number,
  ): Promise<void> {
    await this.commit(s, undefined, done, total, stage);
  }

  private async commit(
    s: Session,
    cursor?: StockCursor,
    done?: number,
    total?: number,
    stage: StockStage = s.stage,
  ): Promise<void> {
    const issues: PlanIssue[] = [
      ...(s.sink
        ? s.sink.take().map((i) => ({
            level: i.level,
            code: i.code as PlanIssue['code'],
            ref: i.supplier_ref,
            message: i.message,
          }))
        : []),
      ...(s.pending as unknown as PlanIssue[]),
    ];
    s.pending = [];
    await this.runs.commit(s.input.run, s.input.owner, {
      stats: s.stats,
      issues,
      // The STOCK cursor is its own shape in the same JSON column.
      cursor: cursor as unknown as ApplyCursor | undefined,
      progress:
        done === undefined
          ? undefined
          : ({ stage, done, total: total ?? 0 } as unknown as ApplyProgress),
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

  /**
   * One storefront flush per run, only after a public write (R6). The mark
   * is cleared after every batch that wrote nothing public, so a mark still
   * set here means a published product was written, or a batch was cut off
   * in the middle (then one flush too many is the safe side).
   */
  private async revalidate(s: Session): Promise<void> {
    if (!s.stock.public_pending) return;
    try {
      await this.revalidation.storeChanged(s.input.connection.store_id);
      s.stock.revalidated = true;
      s.stock.public_pending = false;
    } catch (e) {
      this.logger.warn(
        `Run ${s.input.run.id}: storefront revalidation failed (${errorName(e)})`,
      );
    }
  }
}
