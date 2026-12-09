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
import { RunClaimService } from '../runs/run-claim.service';
import {
  RUN_HEARTBEAT_MS,
  RUN_KIND_IMPORT,
  RUN_KIND_REPRICE,
  RUN_MODE_APPLY,
  RUN_MODE_DRY_RUN,
  SUPPLIER_SYNC_APP_KEY,
  SYNC_JOB_NAME,
  SYNC_LOOP_WAIT_MS,
  SYNC_ORPHAN_SWEEP_MS,
  resolveApplyOptions,
} from '../supplier-sync.constants';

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
 */
@Injectable()
export class SupplierRunner {
  private readonly logger = new Logger(SupplierRunner.name);
  /** Overridden in specs. */
  heartbeatMs = RUN_HEARTBEAT_MS;
  /** When the orphan-login sweep last ran in this process (0: never). */
  private lastOrphanSweep = 0;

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
      try {
        const result = await this.runOnce({ signal, orphanSweep: sweep });
        if (result.outcome === 'idle') {
          logJobTick(SYNC_JOB_NAME, { outcome: 'idle' });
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
      await this.claims.finish(run.id, { status: 'FAILED', error });
      this.logger.warn(`Run ${run.id} FAILED: ${error.split(':')[0]}`);
      return { outcome: 'finished', runId: run.id, status: 'FAILED' };
    };
    const apply = run.mode === RUN_MODE_APPLY;
    const knownMode = apply || run.mode === RUN_MODE_DRY_RUN;
    const reprice = run.kind === RUN_KIND_REPRICE ? this.repriceExecutor : null;
    const supported =
      knownMode &&
      (run.kind === RUN_KIND_IMPORT
        ? !apply || !!this.applyExecutor
        : run.kind === RUN_KIND_REPRICE && !!reprice);
    if (!supported) {
      return fail(
        'RUN_KIND_UNSUPPORTED: this runner does not execute this kind of run',
      );
    }
    // A price run and an apply that writes from the ledger make no supplier
    // call: the stored login is neither needed nor read.
    const needsLogin =
      !reprice &&
      (!apply || resolveApplyOptions(run.options).source === 'fetch');
    const connection = await this.prisma.supplierConnection.findUnique({
      where: { id: run.connection_id },
      select: {
        id: true,
        store_id: true,
        connector_key: true,
        config: true,
        credentials_set_at: true,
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
      const result = reprice
        ? await reprice.execute(input)
        : apply && this.applyExecutor
          ? await this.applyExecutor.execute(input)
          : await this.executeDryRun(input);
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
