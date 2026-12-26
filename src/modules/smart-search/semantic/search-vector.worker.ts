import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { logJobTick } from '../../../common/ops/job-log';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  SMART_SEARCH_APP_KEY,
  normalizeSmartSearchSettings,
} from '../smart-search-settings';
import {
  MODEL_KEY,
  inVectorWindow,
  lastWindowStart,
  semanticSwitchOn,
  vectorWindow,
  type VectorWindow,
} from './embed-model';
import { EmbedderClientService } from './embedder/embedder-client.service';
import {
  SearchVectorService,
  VECTOR_LEASE_MS,
  VECTOR_SMALL_DELTA,
  VECTOR_TOO_MANY,
} from './search-vector.service';

/** How often the worker looks for a store to sync. */
const TICK_MS = 60 * 1000;
/** `pick` answer when another instance holds the advisory lock. */
const LOCK_HELD = Symbol('lock-held');
/** Advisory lock name of the selection. */
const SEARCH_VECTOR_LOCK_NAME = 'smart_search_vectors';
/** A store whose last pass failed is not retried sooner than this. */
export const VECTOR_ERROR_BACKOFF_MS = 10 * 60 * 1000;
/** Same, when the failure says the embedder cannot run on this server. */
export const VECTOR_UNAVAILABLE_BACKOFF_MS = 30 * 60 * 1000;
/** A store that waits for the window is scanned again at most this often. */
export const VECTOR_WAITING_RESCAN_MS = 30 * 60 * 1000;
/** A store with more products than the cap is looked at again this often. */
export const VECTOR_OVERSIZE_BACKOFF_MS = 24 * 60 * 60 * 1000;
/**
 * Vectors of a store that no longer wants them (setting or app switched
 * off) are removed once its state row was last written this long ago. The
 * delay keeps an off / on change of mind from costing a whole rebuild.
 */
export const VECTOR_OFF_KEEP_MS = 3 * 24 * 60 * 60 * 1000;
const CLAIM_TIMEOUT_MS = 15_000;

const UNAVAILABLE_ERRORS = new Set([
  'EMBEDDER_UNAVAILABLE',
  'EMBEDDER_DISABLED',
  'EMBEDDER_RUNTIME_MISSING',
  'EMBEDDER_MODEL_MISSING',
  'MODEL_MISSING',
  'RUNTIME_MISSING',
]);

export interface VectorStateRow {
  store_id: string;
  status: string;
  model_key: string;
  pending_count: number;
  synced_doc_version: number;
  built_at: Date | null;
  build_started_at: Date | null;
  last_error: string | null;
  updated_at: Date;
}

/**
 * Whether a store with the `semantic` setting on needs a vector pass now:
 * its lexical index is READY and the vectors are missing, of another model,
 * behind the lexical doc_version, or not reconciled since the last nightly
 * slot. Not while a pass runs, not right after a failure, and a store that
 * waits for the window is not scanned again every minute.
 */
export function needsVectorPass(
  lexical: { status: string; doc_version: number } | undefined,
  state: VectorStateRow | undefined,
  now: Date,
  window: VectorWindow | null,
): boolean {
  if (lexical?.status !== 'READY') return false;
  if (!state) return true;
  const age = (date: Date) => now.getTime() - date.getTime();
  if (state.build_started_at && age(state.build_started_at) < VECTOR_LEASE_MS) {
    return false;
  }
  if (state.last_error) {
    const backoff =
      state.last_error === VECTOR_TOO_MANY
        ? VECTOR_OVERSIZE_BACKOFF_MS
        : UNAVAILABLE_ERRORS.has(state.last_error)
          ? VECTOR_UNAVAILABLE_BACKOFF_MS
          : VECTOR_ERROR_BACKOFF_MS;
    if (age(state.updated_at) < backoff) return false;
  }
  const behind =
    state.status !== 'READY' ||
    state.model_key !== MODEL_KEY ||
    state.synced_doc_version !== lexical.doc_version;
  if (behind) {
    const waiting =
      state.pending_count > VECTOR_SMALL_DELTA && !inVectorWindow(now, window);
    return !(waiting && age(state.updated_at) < VECTOR_WAITING_RESCAN_MS);
  }
  // In sync: one reconcile per night.
  return (
    !state.built_at ||
    state.built_at.getTime() < lastWindowStart(now, window).getTime()
  );
}

/**
 * Worker of the search vectors (plans/smart-search/PLAN.md, stage 2), in
 * the pattern of SearchIndexWorker: a `setInterval().unref()`, an in-memory
 * `ticking` guard and the selection under `pg_try_advisory_xact_lock`.
 * Armed with the lexical worker's flag (SEARCH_INDEX_WORKER / WORKERS=search)
 * unless SEARCH_SEMANTIC=off.
 *
 * It needs no queue of its own: a product edit already ends in a lexical
 * rebuild that raises doc_version, and a store whose vectors are behind
 * that version is picked here. One store per pass, never at boot: the
 * first tick comes a minute after the start, and a bulk build waits for the
 * nightly window inside SearchVectorService.
 */
@Injectable()
export class SearchVectorWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SearchVectorWorker.name);
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly vectors: SearchVectorService,
    private readonly embedder: EmbedderClientService,
  ) {}

  onModuleInit() {
    const flag = (process.env.SEARCH_INDEX_WORKER ?? '').trim().toLowerCase();
    if (['off', 'false', '0', 'disabled', 'none'].includes(flag)) return;
    if (!semanticSwitchOn()) {
      this.logger.log('Search vector worker disabled (SEARCH_SEMANTIC=off)');
      return;
    }
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    // Never keep the event loop alive just for the worker.
    this.timer.unref();
    this.logger.log(`Search vector worker armed (every ${TICK_MS / 1000}s)`);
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
      const availability = this.embedder.availability();
      if (!availability.available) {
        logJobTick('search-vectors', {
          outcome: 'skipped',
          reason: availability.reason ?? 'disabled',
        });
        return;
      }
      const picked = await this.pick(now);
      if (picked === LOCK_HELD) {
        logJobTick('search-vectors', {
          outcome: 'skipped',
          reason: 'lock-held',
        });
        return;
      }
      if (!picked) {
        logJobTick('search-vectors', { outcome: 'idle' });
        return;
      }
      if (picked.drop) {
        const removed = await this.vectors.dropStore(picked.storeId);
        logJobTick('search-vectors', {
          outcome: 'ran',
          store: picked.storeId,
          result: { outcome: 'dropped', removed },
        });
        return;
      }
      const storeId = picked.storeId;
      const result = await this.vectors.syncStore(storeId, now);
      logJobTick('search-vectors', {
        outcome: result.outcome === 'error' ? 'error' : 'ran',
        store: storeId,
        result,
      });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.logger.error(`Search vector tick failed: ${error}`);
      logJobTick('search-vectors', { outcome: 'error', error });
    } finally {
      this.ticking = false;
    }
  }

  /**
   * The store to sync in this pass, chosen under the advisory lock so two
   * instances do not scan the same one (the pass itself runs outside the
   * transaction, under the store's lease). The store that waited longest
   * goes first. With nothing to sync: a store whose vectors are no longer
   * wanted (`drop`), one per pass.
   */
  private async pick(
    now: Date,
  ): Promise<{ storeId: string; drop?: true } | null | typeof LOCK_HELD> {
    return this.prisma.$transaction(
      async (tx) => {
        const rows = await tx.$queryRaw<{ locked: boolean }[]>`
          SELECT pg_try_advisory_xact_lock(hashtext(${SEARCH_VECTOR_LOCK_NAME})) AS locked`;
        if (!rows[0]?.locked) return LOCK_HELD;

        const apps = await tx.storeApp.findMany({
          where: {
            app_key: SMART_SEARCH_APP_KEY,
            available: true,
            enabled: true,
          },
          select: { store_id: true, settings: true },
        });
        const wanted = apps
          .filter((a) => normalizeSmartSearchSettings(a.settings).semantic)
          .map((a) => a.store_id);
        const leftover = async () => {
          const keep = new Set(wanted);
          const old = await tx.storeSearchVectorState.findMany({
            where: {
              updated_at: { lt: new Date(now.getTime() - VECTOR_OFF_KEEP_MS) },
            },
            select: { store_id: true },
            orderBy: { updated_at: 'asc' },
            take: 200,
          });
          const gone = old.find((row) => !keep.has(row.store_id));
          return gone ? { storeId: gone.store_id, drop: true as const } : null;
        };
        if (!wanted.length) return leftover();

        const lexical = new Map(
          (
            await tx.storeSearchState.findMany({
              where: { store_id: { in: wanted } },
              select: { store_id: true, status: true, doc_version: true },
            })
          ).map((row) => [row.store_id, row]),
        );
        const states = new Map<string, VectorStateRow>(
          (
            await tx.storeSearchVectorState.findMany({
              where: { store_id: { in: wanted } },
              select: {
                store_id: true,
                status: true,
                model_key: true,
                pending_count: true,
                synced_doc_version: true,
                built_at: true,
                build_started_at: true,
                last_error: true,
                updated_at: true,
              },
            })
          ).map((row) => [row.store_id, row]),
        );
        const window = vectorWindow();
        const due = wanted
          .filter((id) =>
            needsVectorPass(lexical.get(id), states.get(id), now, window),
          )
          .sort((a, b) => {
            const at = states.get(a)?.updated_at.getTime() ?? 0;
            const bt = states.get(b)?.updated_at.getTime() ?? 0;
            return at - bt || (a < b ? -1 : 1);
          });
        return due[0] ? { storeId: due[0] } : leftover();
      },
      { maxWait: 5_000, timeout: CLAIM_TIMEOUT_MS },
    );
  }
}
