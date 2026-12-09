import { randomBytes } from 'crypto';
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { instanceId } from '../../../common/ops/job-log';
import { PrismaService } from '../../../prisma/prisma.service';
import { pgSafeJson, pgSafeText } from '../connectors/normalize.util';
import {
  RUN_ERROR_MAX,
  RUN_MAX_ATTEMPTS,
  RUN_STALE_MS,
} from '../supplier-sync.constants';

/**
 * Per-process part of the owner id. OPS_INSTANCE_ID alone can be the same
 * for two runner processes; with it, one runner can never pass another's
 * ownership checks after a stale requeue.
 */
const PROCESS_NONCE = `${process.pid}.${randomBytes(4).toString('hex')}`;

/** Columns the runner needs of a claimed run. */
export const CLAIMED_RUN_SELECT = {
  id: true,
  connection_id: true,
  store_id: true,
  kind: true,
  mode: true,
  options: true,
  cursor: true,
  stats: true,
  attempt: true,
} as const;

export interface ClaimedRun {
  id: string;
  connection_id: string;
  store_id: string;
  kind: string;
  mode: string;
  options: unknown;
  cursor: unknown;
  stats: unknown;
  attempt: number;
}

export interface FinishInput {
  status: 'SUCCEEDED' | 'FAILED' | 'CANCELLED';
  /** Code + short message; never a payload or a secret. */
  error?: string | null;
  stats?: unknown;
  report?: unknown;
  reportBytes?: number | null;
}

/**
 * Claiming of supplier runs in the database (plan 3.4): a run is claimed by
 * one conditional update (count must be 1), kept alive by a heartbeat, put
 * back when its runner died, and failed after three attempts. Used only by
 * the runner process in phase 1; phase 2 turns the same service into the
 * `api-sync` worker.
 */
@Injectable()
export class RunClaimService {
  constructor(private readonly prisma: PrismaService) {}

  /** Set by specs that need two runners in one process. */
  ownerId: string | null = null;

  /** Identity of this runner process. */
  owner(): string {
    if (this.ownerId) return this.ownerId.slice(0, 128);
    return `${instanceId().slice(0, 96)}#${PROCESS_NONCE}`;
  }

  /**
   * RUNNING runs whose heartbeat is older than 90 s: back to QUEUED while
   * attempts remain, else FAILED. Returns how many were requeued / failed.
   */
  async requeueStale(
    now: Date = new Date(),
  ): Promise<{ requeued: number; failed: number }> {
    const cutoff = new Date(now.getTime() - RUN_STALE_MS);
    const stale = {
      status: 'RUNNING',
      OR: [{ heartbeat_at: null }, { heartbeat_at: { lt: cutoff } }],
    };
    const failed = await this.prisma.supplierSyncRun.updateMany({
      where: { ...stale, attempt: { gte: RUN_MAX_ATTEMPTS } },
      data: {
        status: 'FAILED',
        claimed_by: null,
        finished_at: now,
        error: `RUN_ATTEMPTS_EXHAUSTED: the runner stopped ${RUN_MAX_ATTEMPTS} times while executing this run`,
      },
    });
    const requeued = await this.prisma.supplierSyncRun.updateMany({
      where: { ...stale, attempt: { lt: RUN_MAX_ATTEMPTS } },
      data: { status: 'QUEUED', claimed_by: null },
    });
    return { requeued: requeued.count, failed: failed.count };
  }

  /** Claims the oldest QUEUED run (or the named one). Null: nothing to do. */
  async claimNext(runId?: string): Promise<ClaimedRun | null> {
    for (let tries = 0; tries < 5; tries++) {
      const next = await this.prisma.supplierSyncRun.findFirst({
        where: { status: 'QUEUED', ...(runId ? { id: runId } : {}) },
        orderBy: { created_at: 'asc' },
        select: { id: true, started_at: true },
      });
      if (!next) return null;
      const now = new Date();
      const claimed = await this.prisma.supplierSyncRun.updateMany({
        where: { id: next.id, status: 'QUEUED' },
        data: {
          status: 'RUNNING',
          claimed_by: this.owner(),
          heartbeat_at: now,
          attempt: { increment: 1 },
          started_at: next.started_at ?? now,
        },
      });
      // Count 0: another runner took it between the two statements.
      if (claimed.count === 1) {
        return this.prisma.supplierSyncRun.findUnique({
          where: { id: next.id },
          select: CLAIMED_RUN_SELECT,
        });
      }
      if (runId) return null;
    }
    return null;
  }

  /** False when this process no longer owns the run. */
  async heartbeat(runId: string): Promise<boolean> {
    const res = await this.prisma.supplierSyncRun.updateMany({
      where: { id: runId, status: 'RUNNING', claimed_by: this.owner() },
      data: { heartbeat_at: new Date() },
    });
    return res.count === 1;
  }

  async isCancelRequested(runId: string): Promise<boolean> {
    const run = await this.prisma.supplierSyncRun.findUnique({
      where: { id: runId },
      select: { cancel_requested_at: true },
    });
    return !run || run.cancel_requested_at !== null;
  }

  /**
   * Hands a run back on a graceful stop (SIGTERM): QUEUED again, cursor
   * kept. The attempt is given back too, so only crashes count toward the
   * limit of three.
   */
  async release(runId: string): Promise<void> {
    await this.prisma.supplierSyncRun.updateMany({
      where: { id: runId, status: 'RUNNING', claimed_by: this.owner() },
      data: {
        status: 'QUEUED',
        claimed_by: null,
        attempt: { decrement: 1 },
      },
    });
  }

  /** Ends a run this process owns. False when it was no longer ours. */
  async finish(runId: string, input: FinishInput): Promise<boolean> {
    const data: Prisma.SupplierSyncRunUpdateManyMutationInput = {
      status: input.status,
      claimed_by: null,
      finished_at: new Date(),
      error: input.error
        ? pgSafeText(input.error).slice(0, RUN_ERROR_MAX)
        : null,
    };
    if (input.stats !== undefined) {
      data.stats = pgSafeJson(input.stats) as Prisma.InputJsonValue;
    }
    if (input.report !== undefined && input.report !== null) {
      data.report = pgSafeJson(input.report) as Prisma.InputJsonValue;
      data.report_bytes = input.reportBytes ?? null;
    }
    const res = await this.prisma.supplierSyncRun.updateMany({
      where: { id: runId, status: 'RUNNING', claimed_by: this.owner() },
      data,
    });
    return res.count === 1;
  }
}
