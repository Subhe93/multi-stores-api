import { Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import {
  setJobTickSink,
  type JobTickRecord,
  type JobTickSink,
} from '../../../common/ops/job-log';
import type { PrismaService } from '../../../prisma/prisma.service';
import { pgSafeJson } from '../connectors/normalize.util';
import { SYNC_JOB_NAME } from '../supplier-sync.constants';

/** Idle ticks are written at most this often (the rule of the ops module). */
export const SYNC_TICK_WRITE_MIN_MS = 30_000;

/**
 * The beacon of the sync process (PHASE2-DESIGN 11): every pass of the loop
 * calls `logJobTick('supplier_sync', ...)`; this sink upserts the platform's
 * OpsJobTick row of the job and instance, which the dashboard's "sync
 * process not running" notice reads.
 *
 * The API registers its own sink in the ops module; the runner does not
 * load that module, so it registers this one, by an explicit call of its
 * entry file in loop mode only (nothing happens at load). It writes ONE row
 * of one existing table (the worker status table made for this), for this
 * job name only, fire and forget: a failing write never affects a run.
 * The payload holds the outcome, a run id and a status: no row data.
 *
 * `buildSyncTickSink` is the sink itself; `registerSyncTickSink` installs it
 * and returns the function that removes it again.
 */
export function buildSyncTickSink(prisma: PrismaService): JobTickSink {
  const logger = new Logger('SupplierSyncTick');
  let last: { at: number; outcome: string } | null = null;

  return (record: JobTickRecord): void => {
    if (record.job !== SYNC_JOB_NAME) return;
    const outcome = record.fields.outcome;
    const at = record.at.getTime();
    const quiet = outcome === 'idle' || outcome === 'skipped';
    if (
      quiet &&
      last &&
      last.outcome === outcome &&
      at - last.at < SYNC_TICK_WRITE_MIN_MS
    ) {
      return;
    }
    last = { at, outcome };
    const payload = pgSafeJson(record.fields) as Prisma.InputJsonValue;
    const ran =
      outcome === 'ran' ? { ran_at: record.at, ran_payload: payload } : {};
    void prisma.opsJobTick
      .upsert({
        where: {
          job_instance: { job: record.job, instance: record.instance },
        },
        create: {
          job: record.job,
          instance: record.instance,
          ticked_at: record.at,
          outcome,
          payload,
          ...ran,
        },
        // The last `ran` tick stays when a quiet one follows.
        update: { ticked_at: record.at, outcome, payload, ...ran },
      })
      .catch((err: unknown) => {
        logger.debug(
          `OpsJobTick write failed (${err instanceof Error ? err.name : 'Error'})`,
        );
      });
  };
}

export function registerSyncTickSink(prisma: PrismaService): () => void {
  setJobTickSink(buildSyncTickSink(prisma));
  return () => setJobTickSink(null);
}
