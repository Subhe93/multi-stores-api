import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  TX_LOCK_TIMEOUT,
  TX_MAX_WAIT_MS,
  TX_STATEMENT_TIMEOUT,
  TX_TIMEOUT_MS,
} from './apply.constants';
import {
  ApplyLockTimeoutError,
  ApplyOwnershipError,
  ApplyRunLostError,
  ApplyTxRunner,
  type WriteScope,
} from './apply.types';

/*
 * The one writing transaction of the import (plans/namez-business/
 * PHASE2-DESIGN.md, sections 5.5 and 6):
 *
 *   1. local timeouts: a statement of this transaction waits at most
 *      TX_LOCK_TIMEOUT for a lock and runs at most TX_STATEMENT_TIMEOUT, so
 *      it can never queue behind (or in front of) a live store for long;
 *   2. the claim check: the run row is RUNNING and claimed by this runner,
 *      by one conditional update whose count must be 1. The update also
 *      locks the run row until the commit, so a second runner that requeued
 *      and claimed the run cannot commit next to this one;
 *   3. the caller's writes.
 *
 * Never retries: the executor owns the retry rule.
 */

/** Statements the runner itself sends before the caller's (timeouts, claim). */
export const TX_PREAMBLE_STATEMENTS = 2;

// PostgreSQL error codes that mean "gave up waiting, nothing was written":
// lock_not_available, query_canceled (statement timeout),
// serialization_failure, deadlock_detected.
const PG_WAIT_CODES = ['55P03', '57014', '40001', '40P01'];
// Prisma codes of the same family: write conflict / deadlock, the
// interactive transaction ran out of time (or could not start in maxWait),
// no pooled connection in time.
const PRISMA_WAIT_CODES = ['P2034', 'P2028', 'P2024'];
const PG_WAIT_TEXT =
  /\b(?:55P03|57014|40001|40P01)\b|lock timeout|statement timeout|deadlock detected|could not serialize access/i;

/**
 * True for a lock timeout, a statement timeout, a serialisation failure or a
 * deadlock, however the client reports it (a known request error with a
 * code, a raw-query error carrying the database code, or an unknown request
 * error with the database message).
 */
export function isLockWaitError(err: unknown): boolean {
  if (err instanceof ApplyLockTimeoutError) return true;
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { code?: unknown; meta?: unknown; message?: unknown };
  if (typeof e.code === 'string') {
    if (PRISMA_WAIT_CODES.includes(e.code)) return true;
    if (PG_WAIT_CODES.includes(e.code)) return true;
  }
  const meta =
    typeof e.meta === 'object' && e.meta !== null
      ? (e.meta as { code?: unknown })
      : null;
  if (meta && typeof meta.code === 'string') {
    if (PG_WAIT_CODES.includes(meta.code)) return true;
  }
  const isPrisma =
    err instanceof Prisma.PrismaClientKnownRequestError ||
    err instanceof Prisma.PrismaClientUnknownRequestError;
  return (
    isPrisma && typeof e.message === 'string' && PG_WAIT_TEXT.test(e.message)
  );
}

/**
 * Refuses an id that was not read under the run's store. `owned` holds the
 * ids of one kind read under the scope's creator in this batch; every id a
 * write names must be one of them.
 */
export function assertOwned(
  kind: string,
  owned: ReadonlySet<string> | readonly string[],
  ids: Iterable<string | null | undefined>,
): void {
  const set: ReadonlySet<string> =
    owned instanceof Set ? owned : new Set(owned as readonly string[]);
  for (const id of ids) {
    if (typeof id !== 'string' || id === '' || !set.has(id)) {
      throw new ApplyOwnershipError(kind);
    }
  }
}

@Injectable()
export class ApplyTx extends ApplyTxRunner {
  constructor(private readonly prisma: PrismaService) {
    super();
  }

  async run<T>(
    scope: WriteScope,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          // Same effect as two `SET LOCAL` statements, in one round trip:
          // the third argument makes the setting local to the transaction.
          await tx.$queryRaw`SELECT set_config('lock_timeout', ${TX_LOCK_TIMEOUT}, true) AS lock_timeout, set_config('statement_timeout', ${TX_STATEMENT_TIMEOUT}, true) AS statement_timeout`;
          const claim = await tx.supplierSyncRun.updateMany({
            where: {
              id: scope.run_id,
              status: 'RUNNING',
              claimed_by: scope.owner,
            },
            data: { heartbeat_at: new Date() },
          });
          if (claim.count !== 1) throw new ApplyRunLostError();
          return fn(tx);
        },
        { timeout: TX_TIMEOUT_MS, maxWait: TX_MAX_WAIT_MS },
      );
    } catch (err) {
      if (err instanceof ApplyRunLostError) throw err;
      if (isLockWaitError(err)) throw new ApplyLockTimeoutError();
      throw err;
    }
  }
}
