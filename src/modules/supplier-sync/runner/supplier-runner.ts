import { Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma, StoreType } from '@prisma/client';
import { CryptoService } from '../../../common/crypto/crypto.service';
import { logJobTick } from '../../../common/ops/job-log';
import { PrismaService } from '../../../prisma/prisma.service';
import { unpackCredentials } from '../connection/credentials.util';
import type { SupplierCredentials } from '../connectors/supplier-connector';
import { SupplierError } from '../connectors/supplier-errors';
import { attachPreview } from '../runs/apply-report';
import { ApplyExecutor, type ApplyExecuteInput } from '../runs/apply.executor';
import {
  DryRunExecutor,
  RunLostError,
  type ExecuteResult,
} from '../runs/dry-run.executor';
import { RepriceExecutor } from '../runs/reprice.executor';
import { RunClaimService, type ClaimedRun } from '../runs/run-claim.service';
import {
  MAIL_SEND_TIMEOUT_MS,
  SyncFailureMailer,
  type SyncMailEvent,
} from '../mail/sync-mail.types';
import {
  MAINTENANCE_INTERVAL_MS,
  SupplierMaintenancePort,
} from '../maintenance/maintenance.types';
import { MediaRunExecutor } from '../media/media-run-executor';
import {
  PLANNER_TICK_MS,
  SupplierOutcomeRecorder,
  SupplierSchedulePlanner,
  isScheduleKind,
  type OutcomeRecord,
} from '../schedule/schedule.types';
import { StockRunExecutor } from '../stock/stock-run-executor';
import {
  RUN_ERROR_ON_HOLD,
  RUN_HEARTBEAT_MS,
  RUN_KIND_CATALOG,
  RUN_KIND_IMPORT,
  RUN_KIND_MEDIA,
  RUN_KIND_REPRICE,
  RUN_KIND_STOCK,
  RUN_MODE_APPLY,
  RUN_MODE_DRY_RUN,
  SUPPLIER_SYNC_APP_KEY,
  SYNC_JOB_NAME,
  SYNC_LOOP_WAIT_MS,
  SYNC_ORPHAN_SWEEP_MS,
  resolveApplyOptions,
  storedRunTrigger,
} from '../supplier-sync.constants';
import { RunMemProbe } from './mem-probe';

/**
 * Whether the app may work for a store right now:
 *  - 'ok'         independent store, app available and enabled;
 *  - 'app_off'    the app is not in effect (withdrawn or switched off);
 *  - 'store_gone' the store was deleted or is no longer independent.
 */
export type StoreGate = 'ok' | 'app_off' | 'store_gone';

export type RunnerOutcome =
  | { outcome: 'idle' }
  | { outcome: 'finished'; runId: string; status: string }
  | { outcome: 'released'; runId: string }
  | { outcome: 'lost'; runId: string };

/** The executor a claimed run goes to (PHASE4-DESIGN 13, PHASE5-DESIGN 10). */
type Dispatch =
  | { to: 'dry_run' }
  | { to: 'apply' }
  | { to: 'reprice' }
  | { to: 'stock' }
  | { to: 'media' };

/** Resolves after `ms` with null, or with the promise's value; never rejects. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Waits `ms`, or until the signal aborts. Never rejects. */
function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted || ms <= 0) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * One pass of the sync runner (design 3.2): requeue stale runs, claim at
 * most one QUEUED run, execute it, write its end state. It lives in the
 * runner process only; nothing here starts by itself (no timer, no
 * onModuleInit).
 *
 * It dispatches on kind and mode (PHASE2-DESIGN 13): IMPORT + DRY_RUN goes
 * to the dry run executor (and gets the import preview added to its
 * report), IMPORT + APPLY to the apply executor, REPRICE in either mode to
 * the reprice executor (PHASE3-DESIGN 7.1: ledger only, no supplier call, so
 * the stored login is never read for it). `runLoop` repeats the pass for
 * the sync process; it is entered only by the runner's entry file, and only
 * when the worker flag is on.
 *
 * Phases 4 and 5 (PHASE4-DESIGN 13, PHASE5-DESIGN 10): CATALOG + APPLY (the
 * nightly import, queued by the scheduler only) goes to the apply executor;
 * STOCK in either mode to the stock executor; MEDIA in either mode to the
 * media executor (no supplier login: the login is never read for it). A
 * connection on an admin hold fails its run before the login is read.
 * After every run that ended here, the outcome recorder writes the schedule
 * row and the failure mail is decided; neither can change the run. Only
 * `runLoop` asks the planner to queue due runs (at most once a minute) and
 * runs the retention pass (on an idle pass, at most once a day); `runOnce`
 * never does either.
 */
@Injectable()
export class SupplierRunner {
  private readonly logger = new Logger(SupplierRunner.name);
  /** Overridden in specs. */
  heartbeatMs = RUN_HEARTBEAT_MS;
  /** When the orphan-login sweep last ran in this process (0: never). */
  private lastOrphanSweep = 0;
  /** When the planner was last asked in this process (0: never). */
  private lastPlan = 0;
  /** When the retention pass last ran in this process (0: never). */
  private lastMaintenance = 0;

  /**
   * The runner's own check of the store, read straight from the database
   * (the API's cached StoreAppsService is not loaded in this process). Two
   * small reads of existing tables, no write. Overridden in specs whose
   * supplier rows have no Store row.
   */
  storeGate = async (storeId: string): Promise<StoreGate> => {
    const store = await this.prisma.store.findUnique({
      where: { id: storeId },
      select: { store_type: true },
    });
    if (!store || store.store_type !== StoreType.INDEPENDENT) {
      return 'store_gone';
    }
    const app = await this.prisma.storeApp.findUnique({
      where: {
        store_id_app_key: { store_id: storeId, app_key: SUPPLIER_SYNC_APP_KEY },
      },
      select: { available: true, enabled: true },
    });
    return app?.available && app.enabled ? 'ok' : 'app_off';
  };

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly claims: RunClaimService,
    private readonly executor: DryRunExecutor,
    // Optional so a caller that only executes dry runs (the phase 1 specs)
    // builds the runner as before: without it an apply run fails as an
    // unsupported kind and a dry run gets no import preview.
    @Optional() private readonly applyExecutor?: ApplyExecutor,
    // Optional for the same reason: without it a REPRICE run fails as an
    // unsupported kind.
    @Optional() private readonly repriceExecutor?: RepriceExecutor,
    // Phases 4 and 5: optional so the earlier specs build the runner as
    // before. Without an executor its kind fails as unsupported; without
    // the planner, recorder, mailer or maintenance that step is skipped.
    @Optional() private readonly stockExecutor?: StockRunExecutor,
    @Optional() private readonly mediaExecutor?: MediaRunExecutor,
    @Optional() private readonly planner?: SupplierSchedulePlanner,
    @Optional() private readonly outcomes?: SupplierOutcomeRecorder,
    @Optional() private readonly mailer?: SyncFailureMailer,
    @Optional() private readonly maintenance?: SupplierMaintenancePort,
    @Optional() private readonly mem?: RunMemProbe,
  ) {}

  /**
   * The loop of the sync process: one pass, a wait, the next pass; one run
   * at a time. Ends when the signal aborts (the run in hand is handed back
   * by the pass itself). Every pass leaves one beacon tick.
   */
  async runLoop(opts: {
    signal: AbortSignal;
    waitMs?: number;
    /** Overridden in specs. */
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
    now?: () => number;
  }): Promise<{ passes: number }> {
    const { signal } = opts;
    const waitMs = opts.waitMs ?? SYNC_LOOP_WAIT_MS;
    const sleep = opts.sleep ?? abortableSleep;
    const now = opts.now ?? Date.now;
    let passes = 0;
    while (!signal.aborted) {
      passes += 1;
      // The orphan sweep reads shared tables: every few minutes, not every
      // pass (PHASE2-DESIGN section 21, R10).
      const sweep =
        this.lastOrphanSweep === 0 ||
        now() - this.lastOrphanSweep >= SYNC_ORPHAN_SWEEP_MS;
      if (sweep) this.lastOrphanSweep = now();
      // Scheduled runs are queued here, before the claim (PHASE4-DESIGN
      // 5.3, 13): at most once a minute. A failing tick never stops the loop.
      if (
        this.planner &&
        (this.lastPlan === 0 || now() - this.lastPlan >= PLANNER_TICK_MS)
      ) {
        this.lastPlan = now();
        try {
          await this.planner.tick(new Date(now()), signal);
        } catch (e) {
          this.logger.warn(
            `Schedule planner failed (${e instanceof Error ? e.name : 'Error'})`,
          );
        }
      }
      if (signal.aborted) break;
      try {
        const result = await this.runOnce({ signal, orphanSweep: sweep });
        if (result.outcome === 'idle') {
          logJobTick(SYNC_JOB_NAME, { outcome: 'idle' });
          await this.maintainIfDue(signal, now);
        } else {
          logJobTick(SYNC_JOB_NAME, {
            outcome: 'ran',
            run: result.runId,
            result: result.outcome,
            ...(result.outcome === 'finished' ? { status: result.status } : {}),
          });
        }
      } catch (e) {
        // Only the error class: nothing of a row or a request can leak.
        logJobTick(SYNC_JOB_NAME, {
          outcome: 'error',
          error: e instanceof Error ? e.name : 'Error',
        });
      }
      if (signal.aborted) break;
      await sleep(waitMs, signal);
    }
    return { passes };
  }

  /**
   * The retention pass on an idle pass of the loop, at most once per
   * MAINTENANCE_INTERVAL_MS in this process (PHASE4-DESIGN 8.1). Its counts
   * go to the beacon; a failure is logged by class name only.
   */
  private async maintainIfDue(
    signal: AbortSignal,
    now: () => number,
  ): Promise<void> {
    if (!this.maintenance || signal.aborted) return;
    if (
      this.lastMaintenance !== 0 &&
      now() - this.lastMaintenance < MAINTENANCE_INTERVAL_MS
    ) {
      return;
    }
    this.lastMaintenance = now();
    try {
      const counts = await this.maintenance.run(new Date(now()), signal);
      logJobTick(SYNC_JOB_NAME, { outcome: 'ran', maintenance: counts });
    } catch (e) {
      this.logger.warn(
        `Maintenance pass failed (${e instanceof Error ? e.name : 'Error'})`,
      );
    }
  }

  /** Which executor takes a claimed run; null: none in this process. */
  private dispatchOf(run: ClaimedRun): Dispatch | null {
    const apply = run.mode === RUN_MODE_APPLY;
    if (!apply && run.mode !== RUN_MODE_DRY_RUN) return null;
    switch (run.kind) {
      case RUN_KIND_IMPORT:
        if (!apply) return { to: 'dry_run' };
        return this.applyExecutor ? { to: 'apply' } : null;
      case RUN_KIND_REPRICE:
        return this.repriceExecutor ? { to: 'reprice' } : null;
      case RUN_KIND_CATALOG:
        // The nightly import is an apply with fixed options; never a dry run.
        return apply && this.applyExecutor ? { to: 'apply' } : null;
      case RUN_KIND_STOCK:
        return this.stockExecutor ? { to: 'stock' } : null;
      case RUN_KIND_MEDIA:
        return this.mediaExecutor ? { to: 'media' } : null;
      default:
        return null;
    }
  }

  /**
   * Writes the outcome of a run that ended here to its schedule row, then
   * sends the mail a lost slot or a recovery calls for (PHASE4-DESIGN 5.4,
   * 7.1, 13). Never throws and never changes the run: a failure is logged
   * by class name only.
   */
  private async afterRun(
    run: ClaimedRun,
    end: {
      status: 'SUCCEEDED' | 'FAILED' | 'CANCELLED';
      error: string | null;
      stats: unknown;
    },
  ): Promise<void> {
    if (!this.outcomes || !isScheduleKind(run.kind)) return;
    let recorded: OutcomeRecord | null = null;
    try {
      recorded = await this.outcomes.record(
        {
          id: run.id,
          connection_id: run.connection_id,
          store_id: run.store_id,
          kind: run.kind,
          mode: run.mode,
          status: end.status,
          error: end.error,
          options: run.options,
          stats: end.stats,
        },
        new Date(),
      );
    } catch (e) {
      this.logger.warn(
        `Run ${run.id}: outcome not recorded (${e instanceof Error ? e.name : 'Error'})`,
      );
      return;
    }
    if (!recorded || !this.mailer) return;
    const event: SyncMailEvent | null =
      recorded.result === 'lost'
        ? 'slot_lost'
        : recorded.recovered_after_mail
          ? 'recovered'
          : null;
    if (!event) return;
    try {
      await within(
        this.mailer.afterOutcome({
          connection_id: run.connection_id,
          store_id: run.store_id,
          kind: recorded.kind,
          run_id: run.id,
          event,
          error_code: recorded.error_code,
          scheduled: storedRunTrigger(run.options) === 'schedule',
          now: new Date(),
        }),
        MAIL_SEND_TIMEOUT_MS,
      );
    } catch (e) {
      this.logger.warn(
        `Run ${run.id}: failure mail not sent (${e instanceof Error ? e.name : 'Error'})`,
      );
    }
  }

  async runOnce(
    opts: {
      runId?: string;
      signal?: AbortSignal;
      /** False: skip the orphan-login sweep of this pass (loop mode). */
      orphanSweep?: boolean;
    } = {},
  ): Promise<RunnerOutcome> {
    const signal = opts.signal ?? new AbortController().signal;
    if (opts.orphanSweep !== false) {
      await this.clearOrphanLogins().catch(() => undefined);
      // A run that ended without its storefront flush (cancelled while it
      // waited, or failed after its last attempt) gets it here, on the same
      // slow beat (PHASE2-DESIGN 10).
      await this.applyExecutor?.flushEndedRuns().catch(() => undefined);
      // The same for a price run that ended without its index work and
      // flush (PHASE3-DESIGN 7.8).
      await this.repriceExecutor?.flushEndedRuns().catch(() => undefined);
    }
    const stale = await this.claims.requeueStale();
    if (stale.requeued || stale.failed) {
      this.logger.log(
        `Stale runs: ${stale.requeued} requeued, ${stale.failed} failed`,
      );
    }
    const run = await this.claims.claimNext(opts.runId);
    if (!run) return { outcome: 'idle' };
    this.logger.log(`Run ${run.id} claimed (attempt ${run.attempt})`);

    const fail = async (error: string): Promise<RunnerOutcome> => {
      const ours = await this.claims.finish(run.id, {
        status: 'FAILED',
        error,
      });
      this.logger.warn(`Run ${run.id} FAILED: ${error.split(':')[0]}`);
      if (ours !== false) {
        await this.afterRun(run, {
          status: 'FAILED',
          error,
          stats: run.stats,
        });
      }
      return { outcome: 'finished', runId: run.id, status: 'FAILED' };
    };
    const dispatch = this.dispatchOf(run);
    if (!dispatch) {
      return fail(
        'RUN_KIND_UNSUPPORTED: this runner does not execute this kind of run',
      );
    }
    // A price run, a media run and an apply that writes from the ledger make
    // no supplier call: the stored login is neither needed nor read. The
    // nightly CATALOG apply and every stock run read the supplier.
    const needsLogin =
      dispatch.to === 'dry_run' ||
      dispatch.to === 'stock' ||
      (dispatch.to === 'apply' &&
        (run.kind === RUN_KIND_CATALOG ||
          resolveApplyOptions(run.options).source === 'fetch'));
    const connection = await this.prisma.supplierConnection.findUnique({
      where: { id: run.connection_id },
      select: {
        id: true,
        store_id: true,
        connector_key: true,
        config: true,
        credentials_set_at: true,
        hold_at: true,
      },
    });
    if (!connection) {
      return fail('SUPPLIER_NO_CREDENTIALS: no supplier login is saved');
    }
    // The run was queued while the app was on; it may have been withdrawn
    // since (the rollback path), or the store deleted or changed. Checked
    // BEFORE the login is decrypted and before any supplier call.
    const gate = await this.storeGate(connection.store_id);
    if (gate !== 'ok') {
      if (gate === 'store_gone') await this.clearLogin(connection.id);
      return fail(
        'SUPPLIER_APP_OFF: the supplier sync app is not in effect for this store',
      );
    }
    // An admin hold (PHASE4-DESIGN 14.3): no supplier call, the login is not
    // read. Checked next to the store gate.
    if (connection.hold_at) {
      return fail(
        `${RUN_ERROR_ON_HOLD}: the platform has put this connection on hold`,
      );
    }
    let creds: SupplierCredentials | null = null;
    if (needsLogin) {
      // The second (and last) code path that reads the encrypted column.
      const secret = await this.prisma.supplierConnection.findUnique({
        where: { id: connection.id },
        select: { credentials_enc: true },
      });
      creds = unpackCredentials(this.crypto, secret?.credentials_enc);
      if (!creds) {
        return fail('SUPPLIER_NO_CREDENTIALS: no supplier login is saved');
      }
    }

    const beat = setInterval(() => {
      void this.claims.heartbeat(run.id).catch(() => undefined);
    }, this.heartbeatMs);
    // The memory record of the run (PHASE4-DESIGN 10.2): sampled while it
    // executes, cleared in `finally` next to the heartbeat.
    this.mem?.start();
    try {
      const input: ApplyExecuteInput = {
        run,
        connection: {
          id: connection.id,
          store_id: connection.store_id,
          connector_key: connection.connector_key,
          config: connection.config,
        },
        creds,
        owner: this.claims.owner(),
        signal,
        storeGate: () => this.storeGate(connection.store_id),
      };
      const result = await this.execute(dispatch, input);
      if (this.mem?.active) {
        result.stats = { ...result.stats, mem: this.mem.stop() };
      }
      const ours = await this.claims.finish(run.id, {
        status: result.status,
        error: result.error,
        stats: result.stats,
        report: result.report,
        reportBytes: result.reportBytes,
      });
      if (!ours) return { outcome: 'lost', runId: run.id };
      if (result.error?.startsWith('SUPPLIER_AUTH_REJECTED')) {
        // The saved login no longer works: the owner has to reconnect.
        // Only when it is still the login this run used (not one saved
        // meanwhile).
        await this.prisma.supplierConnection.updateMany({
          where: {
            id: connection.id,
            credentials_set_at: connection.credentials_set_at,
          },
          data: {
            status: 'NEEDS_RECONNECT',
            last_error_code: 'SUPPLIER_AUTH_REJECTED',
            last_check_at: new Date(),
          },
        });
      }
      this.logger.log(`Run ${run.id} ${result.status}`);
      await this.afterRun(run, {
        status: result.status,
        error: result.error,
        stats: result.stats,
      });
      return { outcome: 'finished', runId: run.id, status: result.status };
    } catch (e) {
      if (e instanceof SupplierError && e.shutdown) {
        // Graceful stop: hand the run back, the cursor is kept.
        await this.claims.release(run.id);
        this.logger.log(`Run ${run.id} handed back (shutdown)`);
        return { outcome: 'released', runId: run.id };
      }
      if (e instanceof RunLostError) {
        this.logger.warn(`Run ${run.id} is no longer owned by this runner`);
        return { outcome: 'lost', runId: run.id };
      }
      // Only the error class: a message could carry row data.
      const name = e instanceof Error ? e.name : 'Error';
      return fail(`INTERNAL_ERROR: ${name}`);
    } finally {
      clearInterval(beat);
      if (this.mem?.active) this.mem.stop();
    }
  }

  /** Runs the claimed run on the executor `dispatchOf` chose. */
  private execute(
    dispatch: Dispatch,
    input: ApplyExecuteInput,
  ): Promise<ExecuteResult> {
    switch (dispatch.to) {
      case 'reprice':
        return this.repriceExecutor!.execute(input);
      case 'apply':
        return this.applyExecutor!.execute(input);
      case 'stock':
        return this.stockExecutor!.execute(input);
      case 'media':
        return this.mediaExecutor!.execute(input);
      default:
        return this.executeDryRun(input);
    }
  }

  /**
   * A dry run, then the import preview of its ledger added to the report
   * (PHASE2-DESIGN 9.1): the same planner an apply uses, no writer called.
   * A preview that cannot be built leaves the dry run as it is; the API
   * then refuses an apply for lack of one.
   */
  private async executeDryRun(
    input: ApplyExecuteInput,
  ): Promise<ExecuteResult> {
    if (!input.creds) {
      throw new Error('A dry run needs the supplier login');
    }
    const result = await this.executor.execute({
      run: input.run,
      connection: input.connection,
      creds: input.creds,
      owner: input.owner,
      signal: input.signal,
    });
    if (
      result.status !== 'SUCCEEDED' ||
      !result.report ||
      !this.applyExecutor
    ) {
      return result;
    }
    try {
      const block = await this.applyExecutor.preview(input, result.stats);
      if (!block) return result;
      const merged = attachPreview(result.report, block);
      return { ...result, report: merged.report, reportBytes: merged.bytes };
    } catch (e) {
      if (e instanceof RunLostError) throw e;
      if (e instanceof SupplierError && e.code === 'SUPPLIER_CANCELLED') {
        // A shutdown hands the run back (the pass decides); a cancel
        // request of the owner ends the run as cancelled.
        if (e.shutdown) throw e;
        return {
          status: 'CANCELLED',
          error: null,
          stats: result.stats,
          report: null,
          reportBytes: null,
        };
      }
      this.logger.warn(
        `Run ${input.run.id}: the import preview could not be built (${e instanceof Error ? e.name : 'Error'})`,
      );
      return result;
    }
  }

  /** Removes a stored login and ends its waiting runs. The ledger stays. */
  private async clearLogin(connectionId: string): Promise<void> {
    const now = new Date();
    await this.prisma.supplierSyncRun.updateMany({
      where: { connection_id: connectionId, status: 'QUEUED' },
      data: { status: 'CANCELLED', cancel_requested_at: now, finished_at: now },
    });
    await this.prisma.supplierConnection.updateMany({
      where: { id: connectionId },
      data: {
        credentials_enc: null,
        credentials_hint: null,
        credentials_set_at: null,
        status: 'DISABLED',
        last_verified_at: null,
        verify_info: Prisma.DbNull,
      },
    });
  }

  /**
   * A stored supplier login must not outlive its store: SupplierConnection
   * has no relation to Store (new tables only), so nothing cascades. Every
   * pass removes the login of connections whose store was deleted or is no
   * longer independent. Returns how many logins were removed.
   */
  async clearOrphanLogins(): Promise<number> {
    const rows = await this.prisma.supplierConnection.findMany({
      where: { credentials_set_at: { not: null } },
      select: { id: true, store_id: true },
      take: 500,
    });
    let cleared = 0;
    const gates = new Map<string, StoreGate>();
    for (const row of rows) {
      let gate = gates.get(row.store_id);
      if (!gate) {
        gate = await this.storeGate(row.store_id);
        gates.set(row.store_id, gate);
      }
      if (gate !== 'store_gone') continue;
      await this.clearLogin(row.id);
      cleared += 1;
    }
    if (cleared > 0) {
      this.logger.warn(
        `Removed the stored supplier login of ${cleared} connection(s) whose store is gone or no longer independent`,
      );
    }
    return cleared;
  }
}
