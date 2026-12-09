import { Injectable, Logger } from '@nestjs/common';
import { Prisma, StoreType } from '@prisma/client';
import { CryptoService } from '../../../common/crypto/crypto.service';
import { PrismaService } from '../../../prisma/prisma.service';
import { unpackCredentials } from '../connection/credentials.util';
import { SupplierError } from '../connectors/supplier-errors';
import { DryRunExecutor, RunLostError } from '../runs/dry-run.executor';
import { RunClaimService } from '../runs/run-claim.service';
import {
  RUN_HEARTBEAT_MS,
  RUN_KIND_IMPORT,
  RUN_MODE_DRY_RUN,
  SUPPLIER_SYNC_APP_KEY,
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

/**
 * One pass of the sync runner (design 3.2): requeue stale runs, claim at
 * most one QUEUED run, execute it, write its end state. It lives in the
 * runner process only; nothing here starts by itself (no timer, no
 * onModuleInit).
 */
@Injectable()
export class SupplierRunner {
  private readonly logger = new Logger(SupplierRunner.name);
  /** Overridden in specs. */
  heartbeatMs = RUN_HEARTBEAT_MS;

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
  ) {}

  async runOnce(
    opts: { runId?: string; signal?: AbortSignal } = {},
  ): Promise<RunnerOutcome> {
    const signal = opts.signal ?? new AbortController().signal;
    await this.clearOrphanLogins().catch(() => undefined);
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
    if (run.kind !== RUN_KIND_IMPORT || run.mode !== RUN_MODE_DRY_RUN) {
      return fail('RUN_KIND_UNSUPPORTED: this version executes dry runs only');
    }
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
    // The second (and last) code path that reads the encrypted column.
    const secret = await this.prisma.supplierConnection.findUnique({
      where: { id: connection.id },
      select: { credentials_enc: true },
    });
    const creds = unpackCredentials(this.crypto, secret?.credentials_enc);
    if (!creds) {
      return fail('SUPPLIER_NO_CREDENTIALS: no supplier login is saved');
    }

    const beat = setInterval(() => {
      void this.claims.heartbeat(run.id).catch(() => undefined);
    }, this.heartbeatMs);
    try {
      const result = await this.executor.execute({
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
      });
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
