import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { logJobTick } from '../../common/ops/job-log';
import { PrismaService } from '../../prisma/prisma.service';
import {
  IMMEDIATE_QUEUED_AT,
  SearchDirtyService,
} from './search-dirty.service';
import { BUILD_LEASE_MS, SearchIndexService } from './search-index.service';
import { SMART_SEARCH_APP_KEY } from './smart-search-settings';

/** How often the worker looks at the queue. */
const TICK_MS = 30 * 1000;
/** Advisory lock name: `SELECT pg_try_advisory_xact_lock(hashtext('smart_search_index'))`. */
export const SEARCH_INDEX_LOCK_NAME = 'smart_search_index';
/** A queued store waits this long, so a burst of edits is one rebuild. */
export const DIRTY_DEBOUNCE_MS = 2 * 60 * 1000;
/** Stores rebuilt per pass (one after the other). */
export const MAX_STORES_PER_TICK = 2;
/** A store whose last build failed is not retried sooner than this. */
export const ERROR_BACKOFF_MS = 10 * 60 * 1000;
/** Hour (UTC) after which every index is reconciled once a day. */
export const DEFAULT_NIGHTLY_HOUR_UTC = 2;
/** Upper bound of the claim transaction (the builds run outside it). */
const CLAIM_TIMEOUT_MS = 15_000;

/** The latest daily reconcile slot that has passed. */
export function lastNightlySlot(now: Date, hourUtc: number): Date {
  const slot = new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      hourUtc,
    ),
  );
  if (slot.getTime() > now.getTime()) slot.setUTCDate(slot.getUTCDate() - 1);
  return slot;
}

export function nightlyHourUtc(env: NodeJS.ProcessEnv = process.env): number {
  const hour = Number.parseInt(env.SEARCH_INDEX_NIGHTLY_HOUR ?? '', 10);
  return Number.isInteger(hour) && hour >= 0 && hour <= 23
    ? hour
    : DEFAULT_NIGHTLY_HOUR_UTC;
}

interface StateRow {
  store_id: string;
  status: string;
  built_at: Date | null;
  build_started_at: Date | null;
  last_error: string | null;
  updated_at: Date;
}

/**
 * Whether a store with the app needs a build that nobody queued: never
 * built, enabled (again) after its last build, or not reconciled since the
 * last nightly slot. Not while a build runs, and not right after a failure.
 */
export function needsBuild(
  app: { enabled_at: Date | null },
  state: StateRow | undefined,
  now: Date,
  nightlySlot: Date,
): boolean {
  if (!state) return true;
  if (
    state.build_started_at &&
    now.getTime() - state.build_started_at.getTime() < BUILD_LEASE_MS
  ) {
    return false;
  }
  if (
    state.last_error &&
    now.getTime() - state.updated_at.getTime() < ERROR_BACKOFF_MS
  ) {
    return false;
  }
  if (state.status !== 'READY' || !state.built_at) return true;
  if (app.enabled_at && app.enabled_at.getTime() > state.built_at.getTime()) {
    return true;
  }
  return state.built_at.getTime() < nightlySlot.getTime();
}

/**
 * Worker of the search index (plans/smart-search/PLAN.md, stage 1a), in the
 * pattern of BackupSchedulerService: a `setInterval().unref()` without
 * `@nestjs/schedule`, an in-memory `ticking` guard, and the work claimed
 * under `pg_try_advisory_xact_lock` so two instances never take the same
 * stores. `SEARCH_INDEX_WORKER=off` disables it (`WORKERS` without `search`
 * sets that, see common/ops/workers-env.ts).
 *
 * One pass:
 *   1. sweep: every store with the app in effect that needs a build nobody
 *      queued (first build after enabling, nightly reconcile) is queued;
 *   2. claim: the oldest queued stores whose debounce is over are taken off
 *      the queue (rows of stores without the app are just dropped);
 *   3. build: each claimed store is rebuilt, outside the transaction. An
 *      edit that arrives during the build queues the store again.
 */
@Injectable()
export class SearchIndexWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SearchIndexWorker.name);
  private timer: NodeJS.Timeout | null = null;
  /** In-memory guard so overlapping ticks never start two passes. */
  private ticking = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly index: SearchIndexService,
    private readonly dirty: SearchDirtyService,
  ) {}

  onModuleInit() {
    const flag = (process.env.SEARCH_INDEX_WORKER ?? '').trim().toLowerCase();
    if (['off', 'false', '0', 'disabled', 'none'].includes(flag)) {
      this.logger.log('Search index worker disabled (SEARCH_INDEX_WORKER=off)');
      return;
    }
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    // Never keep the event loop alive just for the worker.
    this.timer.unref();
    this.logger.log(`Search index worker armed (every ${TICK_MS / 1000}s)`);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One worker pass; public so it can be driven from tests. */
  async tick(now: Date = new Date()): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const claim = await this.claim(now);
      if (claim === 'lock-held') {
        logJobTick('search-index', { outcome: 'skipped', reason: 'lock-held' });
        return;
      }
      if (!claim.length) {
        logJobTick('search-index', { outcome: 'idle' });
        return;
      }
      const results: Record<string, string> = {};
      for (const storeId of claim) {
        const result = await this.index.rebuildStore(storeId);
        results[storeId] = result.outcome;
        if (result.outcome === 'busy' || result.outcome === 'error') {
          // Back on the queue; an error is retried after ERROR_BACKOFF_MS
          // (the sweep and the claim both skip a freshly failed store).
          await this.dirty.queue(storeId).catch(() => undefined);
        }
      }
      const failed = Object.values(results).includes('error');
      logJobTick('search-index', {
        outcome: failed ? 'error' : 'ran',
        stores: results,
      });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.logger.error(`Search index tick failed: ${error}`);
      logJobTick('search-index', { outcome: 'error', error });
    } finally {
      this.ticking = false;
    }
  }

  /**
   * Sweep and claim under the advisory lock. The transaction holds the lock
   * and a few small reads / writes on StoreSearchDirty; the builds run after
   * it committed.
   */
  private async claim(now: Date): Promise<string[] | 'lock-held'> {
    return this.prisma.$transaction(
      async (tx) => {
        const rows = await tx.$queryRaw<{ locked: boolean }[]>`
          SELECT pg_try_advisory_xact_lock(hashtext(${SEARCH_INDEX_LOCK_NAME})) AS locked`;
        if (!rows[0]?.locked) return 'lock-held';

        const apps = await tx.storeApp.findMany({
          where: {
            app_key: SMART_SEARCH_APP_KEY,
            available: true,
            enabled: true,
          },
          select: { store_id: true, enabled_at: true },
        });
        const enabled = new Map(apps.map((a) => [a.store_id, a]));
        const states = new Map<string, StateRow>();
        if (apps.length) {
          for (const state of await tx.storeSearchState.findMany({
            where: { store_id: { in: [...enabled.keys()] } },
            select: {
              store_id: true,
              status: true,
              built_at: true,
              build_started_at: true,
              last_error: true,
              updated_at: true,
            },
          })) {
            states.set(state.store_id, state);
          }
        }

        // 1. Sweep.
        const slot = lastNightlySlot(now, nightlyHourUtc());
        for (const app of apps) {
          if (!needsBuild(app, states.get(app.store_id), now, slot)) continue;
          await queueNow(tx, app.store_id);
        }

        // 2. Claim.
        const due = await tx.storeSearchDirty.findMany({
          where: {
            queued_at: { lte: new Date(now.getTime() - DIRTY_DEBOUNCE_MS) },
          },
          orderBy: { queued_at: 'asc' },
          take: MAX_STORES_PER_TICK * 5,
          select: { store_id: true },
        });
        const claimed: string[] = [];
        const dropped: string[] = [];
        for (const { store_id } of due) {
          if (!enabled.has(store_id)) {
            dropped.push(store_id);
            continue;
          }
          const state = states.get(store_id);
          const building =
            state?.build_started_at &&
            now.getTime() - state.build_started_at.getTime() < BUILD_LEASE_MS;
          const coolingDown =
            state?.last_error &&
            now.getTime() - state.updated_at.getTime() < ERROR_BACKOFF_MS;
          // Stays queued for a later pass.
          if (building || coolingDown) continue;
          if (claimed.length < MAX_STORES_PER_TICK) claimed.push(store_id);
        }
        const remove = [...claimed, ...dropped];
        if (remove.length) {
          await tx.storeSearchDirty.deleteMany({
            where: { store_id: { in: remove } },
          });
        }
        return claimed;
      },
      { maxWait: 5_000, timeout: CLAIM_TIMEOUT_MS },
    );
  }
}

async function queueNow(
  tx: Prisma.TransactionClient,
  storeId: string,
): Promise<void> {
  await tx.storeSearchDirty.upsert({
    where: { store_id: storeId },
    create: { store_id: storeId, queued_at: IMMEDIATE_QUEUED_AT },
    update: { queued_at: IMMEDIATE_QUEUED_AT },
  });
}
