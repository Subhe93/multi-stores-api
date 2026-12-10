import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  TX_LOCK_TIMEOUT,
  TX_MAX_WAIT_MS,
  TX_STATEMENT_TIMEOUT,
  TX_TIMEOUT_MS,
} from '../apply/apply.constants';
import {
  MAINTENANCE_DELETE_BATCH,
  MAINTENANCE_MAX_MS,
  MAINTENANCE_MAX_ROWS,
  MAINTENANCE_PAUSE_MS,
  MAINTENANCE_REPORT_BATCH,
  RETENTION,
  SupplierMaintenancePort,
  emptyMaintenanceCounts,
  type MaintenanceCounts,
} from './maintenance.types';
import {
  isOrphanConnection,
  issueCutoffs,
  issueRunsToScan,
  keptRuns,
  missingVariantDeletable,
  reportsToPrune,
  runsToDelete,
  type RetentionRun,
} from './retention.rules';

/** Run rows of one connection the rules look at (newest first). */
const RUNS_READ_MAX = 10_000;

/** The pass ends early (counts are kept). */
class StopPass extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'StopPass';
  }
}

const realSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

const chunks = <T>(list: readonly T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
};

/**
 * The retention pass of the runner (PHASE4-DESIGN 8). Called by the loop on
 * an idle pass at most once in 24 h, and by `--maintain`. Never by the API.
 *
 * Bounds (section 8.3): ids are selected by an indexed condition, at most
 * 500 per delete (100 per report prune); every statement runs in its own
 * short transaction with lock_timeout 3 s and statement_timeout 15 s; a
 * 200 ms pause between statements; at most 20,000 rows or 60 s per pass.
 * The pass stops at once on the stop signal, and after any statement when
 * a QUEUED run exists (runs go first).
 *
 * Deletes only from the app's own tables (MAINTENANCE_DELETE_DELEGATES);
 * `store` and `productVariant` are read, never written.
 */
@Injectable()
export class SupplierMaintenance extends SupplierMaintenancePort {
  private readonly logger = new Logger(SupplierMaintenance.name);
  /** Overridden in specs. */
  sleep: (ms: number) => Promise<void> = realSleep;
  clock: () => number = Date.now;

  constructor(private readonly prisma: PrismaService) {
    super();
  }

  async run(now: Date, signal: AbortSignal): Promise<MaintenanceCounts> {
    const counts = emptyMaintenanceCounts();
    const started = this.clock();
    const pass = { counts, started, signal, rows: 0 };
    try {
      await this.checkStop(pass);
      const connections = await this.prisma.supplierConnection.findMany({
        select: { id: true, store_id: true, updated_at: true },
        orderBy: { id: 'asc' },
      });
      const storeIds = [...new Set(connections.map((c) => c.store_id))];
      const existing = new Set<string>();
      for (const part of chunks(storeIds, MAINTENANCE_DELETE_BATCH)) {
        const rows = await this.prisma.store.findMany({
          where: { id: { in: part } },
          select: { id: true },
        });
        rows.forEach((r) => existing.add(r.id));
      }
      for (const c of connections) {
        await this.checkStop(pass);
        try {
          if (
            isOrphanConnection(
              { store_exists: existing.has(c.store_id), updated_at: c.updated_at },
              now,
            )
          ) {
            await this.removeOrphan(pass, c.id);
            continue;
          }
          await this.connectionPass(pass, c.id, now);
        } catch (e) {
          if (e instanceof StopPass) throw e;
          // One connection's lock wait or error does not stop the others.
          this.logger.warn(
            `Maintenance of connection ${c.id} stopped (${e instanceof Error ? e.name : 'Error'})`,
          );
        }
      }
    } catch (e) {
      if (!(e instanceof StopPass)) throw e;
      counts.stopped = e.reason;
    }
    counts.ms = Math.max(0, this.clock() - started);
    return counts;
  }

  // -- One connection ---------------------------------------------------------

  private async connectionPass(
    pass: Pass,
    connectionId: string,
    now: Date,
  ): Promise<void> {
    const raw = await this.prisma.supplierSyncRun.findMany({
      where: { connection_id: connectionId },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      take: RUNS_READ_MAX,
      select: {
        id: true,
        kind: true,
        mode: true,
        status: true,
        created_at: true,
        report_bytes: true,
        report_pruned_at: true,
        options: true,
      },
    });
    const runs: RetentionRun[] = raw.map((r) => ({
      id: r.id,
      kind: r.kind,
      mode: r.mode,
      status: r.status,
      created_at: r.created_at,
      has_report: r.report_bytes !== null && r.report_pruned_at === null,
      options: r.options,
    }));
    const schedules = await this.prisma.supplierSyncSchedule.findMany({
      where: { connection_id: connectionId },
      select: { last_run_id: true, last_ok_run_id: true },
    });
    const kept = keptRuns(
      runs,
      schedules.flatMap((s) => [s.last_run_id, s.last_ok_run_id]),
    );

    // 1. Reports.
    for (const ids of chunks(reportsToPrune(runs, kept, now), MAINTENANCE_REPORT_BATCH)) {
      const n = await this.bounded((tx) =>
        tx.supplierSyncRun.updateMany({
          where: { id: { in: ids }, connection_id: connectionId, report_pruned_at: null },
          data: { report: Prisma.DbNull, report_bytes: null, report_pruned_at: now },
        }),
      );
      pass.counts.reports_pruned += n.count;
      await this.after(pass, n.count);
    }

    // 2. Issues of old runs outside the kept set.
    const cut = issueCutoffs(now);
    for (const runIds of chunks(issueRunsToScan(runs, kept, now), MAINTENANCE_DELETE_BATCH)) {
      for (;;) {
        const ids = (
          await this.prisma.supplierSyncIssue.findMany({
            where: {
              run_id: { in: runIds },
              OR: [
                { level: 'INFO', created_at: { lt: cut.info } },
                { level: { in: ['WARN', 'ERROR'] }, created_at: { lt: cut.other } },
              ],
            },
            select: { id: true },
            take: MAINTENANCE_DELETE_BATCH,
          })
        ).map((r) => r.id);
        if (!ids.length) break;
        const n = await this.bounded((tx) =>
          tx.supplierSyncIssue.deleteMany({ where: { id: { in: ids } } }),
        );
        pass.counts.issues_deleted += n.count;
        await this.after(pass, n.count);
        if (ids.length < MAINTENANCE_DELETE_BATCH) break;
      }
    }

    // 3. Run rows (their remaining issues first, so the cascade stays small).
    for (const ids of chunks(runsToDelete(runs, kept, now), MAINTENANCE_DELETE_BATCH)) {
      await this.deleteIssuesOfRuns(pass, ids, (n) => {
        pass.counts.issues_deleted += n;
      });
      const n = await this.bounded((tx) =>
        tx.supplierSyncRun.deleteMany({
          where: {
            id: { in: ids },
            connection_id: connectionId,
            status: { notIn: ['QUEUED', 'RUNNING'] },
          },
        }),
      );
      pass.counts.runs_deleted += n.count;
      await this.after(pass, n.count);
    }

    // 4. MISSING ledger variants whose shop variant is gone or inactive.
    const seenBefore = new Date(now.getTime() - RETENTION.missing_variant_ms);
    for (let after: string | undefined; ; ) {
      const rows = await this.prisma.supplierVariant.findMany({
        where: {
          connection_id: connectionId,
          state: 'MISSING',
          last_seen_at: { lt: seenBefore },
        },
        orderBy: { id: 'asc' },
        take: MAINTENANCE_DELETE_BATCH,
        ...(after ? { cursor: { id: after }, skip: 1 } : {}),
        select: { id: true, state: true, last_seen_at: true, variant_id: true },
      });
      if (!rows.length) break;
      after = rows[rows.length - 1].id;
      const shopIds = rows
        .map((r) => r.variant_id)
        .filter((v): v is string => typeof v === 'string' && v.length > 0);
      const shop = new Map<string, { is_active: boolean }>();
      if (shopIds.length) {
        const found = await this.prisma.productVariant.findMany({
          where: { id: { in: shopIds } },
          select: { id: true, is_active: true },
        });
        found.forEach((v) => shop.set(v.id, { is_active: v.is_active }));
      }
      const doomed = rows
        .filter((r) =>
          missingVariantDeletable(
            r,
            r.variant_id ? (shop.get(r.variant_id) ?? null) : null,
            now,
          ),
        )
        .map((r) => r.id);
      if (doomed.length) {
        const n = await this.bounded((tx) =>
          tx.supplierVariant.deleteMany({
            where: { id: { in: doomed }, connection_id: connectionId, state: 'MISSING' },
          }),
        );
        pass.counts.missing_variants_deleted += n.count;
        await this.after(pass, n.count);
      } else {
        await this.checkStop(pass);
      }
      if (rows.length < MAINTENANCE_DELETE_BATCH) break;
    }
  }

  private async deleteIssuesOfRuns(
    pass: Pass,
    runIds: string[],
    onCount: (n: number) => void,
  ): Promise<void> {
    for (;;) {
      const ids = (
        await this.prisma.supplierSyncIssue.findMany({
          where: { run_id: { in: runIds } },
          select: { id: true },
          take: MAINTENANCE_DELETE_BATCH,
        })
      ).map((r) => r.id);
      if (!ids.length) return;
      const n = await this.bounded((tx) =>
        tx.supplierSyncIssue.deleteMany({ where: { id: { in: ids } } }),
      );
      onCount(n.count);
      await this.after(pass, n.count);
      if (ids.length < MAINTENANCE_DELETE_BATCH) return;
    }
  }

  // -- A connection whose store is gone -----------------------------------------

  private async removeOrphan(pass: Pass, connectionId: string): Promise<void> {
    const active = await this.prisma.supplierSyncRun.findFirst({
      where: { connection_id: connectionId, status: { in: ['QUEUED', 'RUNNING'] } },
      select: { id: true },
    });
    if (active) return;
    const count = (n: number) => {
      pass.counts.orphan_rows_deleted += n;
    };
    // Runs, their issues first.
    for (;;) {
      const runIds = (
        await this.prisma.supplierSyncRun.findMany({
          where: { connection_id: connectionId },
          select: { id: true },
          take: MAINTENANCE_DELETE_BATCH,
        })
      ).map((r) => r.id);
      if (!runIds.length) break;
      await this.deleteIssuesOfRuns(pass, runIds, count);
      const n = await this.bounded((tx) =>
        tx.supplierSyncRun.deleteMany({
          where: { id: { in: runIds }, connection_id: connectionId },
        }),
      );
      count(n.count);
      await this.after(pass, n.count);
    }
    // The ledger and the maps, each in batches of the app's own delegates.
    const steps: Array<{
      find: () => Promise<Array<{ id: string }>>;
      del: (tx: Prisma.TransactionClient, ids: string[]) => Promise<{ count: number }>;
    }> = [
      {
        find: () =>
          this.prisma.supplierVariant.findMany({
            where: { connection_id: connectionId },
            select: { id: true },
            take: MAINTENANCE_DELETE_BATCH,
          }),
        del: (tx, ids) =>
          tx.supplierVariant.deleteMany({
            where: { id: { in: ids }, connection_id: connectionId },
          }),
      },
      {
        find: () =>
          this.prisma.supplierModel.findMany({
            where: { connection_id: connectionId },
            select: { id: true },
            take: MAINTENANCE_DELETE_BATCH,
          }),
        del: (tx, ids) =>
          tx.supplierModel.deleteMany({
            where: { id: { in: ids }, connection_id: connectionId },
          }),
      },
      {
        find: () =>
          this.prisma.supplierCategoryMap.findMany({
            where: { connection_id: connectionId },
            select: { id: true },
            take: MAINTENANCE_DELETE_BATCH,
          }),
        del: (tx, ids) =>
          tx.supplierCategoryMap.deleteMany({
            where: { id: { in: ids }, connection_id: connectionId },
          }),
      },
      {
        find: () =>
          this.prisma.supplierAutoCollection.findMany({
            where: { connection_id: connectionId },
            select: { id: true },
            take: MAINTENANCE_DELETE_BATCH,
          }),
        del: (tx, ids) =>
          tx.supplierAutoCollection.deleteMany({
            where: { id: { in: ids }, connection_id: connectionId },
          }),
      },
      {
        find: () =>
          this.prisma.supplierSyncSchedule.findMany({
            where: { connection_id: connectionId },
            select: { id: true },
            take: MAINTENANCE_DELETE_BATCH,
          }),
        del: (tx, ids) =>
          tx.supplierSyncSchedule.deleteMany({
            where: { id: { in: ids }, connection_id: connectionId },
          }),
      },
    ];
    for (const step of steps) {
      for (;;) {
        const ids = (await step.find()).map((r) => r.id);
        if (!ids.length) break;
        const n = await this.bounded((tx) => step.del(tx, ids));
        count(n.count);
        await this.after(pass, n.count);
        if (ids.length < MAINTENANCE_DELETE_BATCH) break;
      }
    }
    // The connection last: its remaining small child rows (price rule sets,
    // pending prices, media sources) go by the existing cascade.
    const n = await this.bounded((tx) =>
      tx.supplierConnection.deleteMany({ where: { id: connectionId } }),
    );
    count(n.count);
    await this.after(pass, n.count);
  }

  // -- Bounds -----------------------------------------------------------------

  /** One statement in its own short transaction with local timeouts. */
  private bounded<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT set_config('lock_timeout', ${TX_LOCK_TIMEOUT}, true) AS lock_timeout, set_config('statement_timeout', ${TX_STATEMENT_TIMEOUT}, true) AS statement_timeout`;
        return fn(tx);
      },
      { timeout: TX_TIMEOUT_MS, maxWait: TX_MAX_WAIT_MS },
    );
  }

  /** After a write: count, pause, and stop when a bound is reached. */
  private async after(pass: Pass, rows: number): Promise<void> {
    pass.rows += rows;
    await this.checkStop(pass);
    await this.sleep(MAINTENANCE_PAUSE_MS);
    await this.checkStop(pass);
  }

  private async checkStop(pass: Pass): Promise<void> {
    if (pass.signal.aborted) throw new StopPass('signal');
    if (pass.rows >= MAINTENANCE_MAX_ROWS) throw new StopPass('max_rows');
    if (this.clock() - pass.started >= MAINTENANCE_MAX_MS) {
      throw new StopPass('max_time');
    }
    const queued = await this.prisma.supplierSyncRun.findFirst({
      where: { status: 'QUEUED' },
      select: { id: true },
    });
    if (queued) throw new StopPass('run_queued');
  }
}

interface Pass {
  counts: MaintenanceCounts;
  started: number;
  signal: AbortSignal;
  rows: number;
}
