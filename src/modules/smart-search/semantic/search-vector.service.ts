import { Injectable, Logger } from '@nestjs/common';
import {
  CreatorCategoryVisibility,
  ProductStatus,
  StoreType,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { StoreAppsService } from '../../store-apps/store-apps.service';
import {
  SMART_SEARCH_APP_KEY,
  normalizeSmartSearchSettings,
} from '../smart-search-settings';
import {
  MODEL_KEY,
  VECTOR_DIM,
  inVectorWindow,
  vectorWindow,
} from './embed-model';
import {
  EmbedderClientService,
  EmbedderError,
  type EmbedderUnavailableReason,
} from './embedder/embedder-client.service';
import {
  SEMANTIC_MAX_VECTORS,
  buildStoreVectors,
  type StoreVectors,
} from './semantic-rules';
import {
  collectionPathOf,
  pathStartOf,
  pickTranslation,
  vectorText,
  vectorTextHash,
  type VectorCollection,
  type VectorTranslation,
} from './vector-text';

/** Products read per round trip of the scan. */
export const VECTOR_SCAN_BATCH = 100;
/** Texts per embed call (one model run). */
export const VECTOR_EMBED_BATCH = 8;
/** Pause between two embed calls, so the box is never saturated. */
export const VECTOR_BATCH_PAUSE_MS = 200;
/** A pass stops after this long; the next one continues. */
export const VECTOR_PASS_MAX_MS = 4 * 60 * 1000;
/** Up to this many pending products are embedded at any hour. */
export const VECTOR_SMALL_DELTA = 50;
/** A lease older than this belongs to a dead pass and is taken over. */
export const VECTOR_LEASE_MS = 10 * 60 * 1000;
/** Texts of pending products held in memory by one pass. */
export const VECTOR_PENDING_KEEP = 4000;
/**
 * last_error of a store with more published products than
 * SEMANTIC_MAX_VECTORS: nothing is embedded for it (the query path could
 * not hold its vectors), and the worker looks again a day later.
 */
export const VECTOR_TOO_MANY = 'TOO_MANY_PRODUCTS';
const WRITE_CHUNK = 500;
const LAST_ERROR_MAX = 200;

export type VectorIndexStatus = 'EMPTY' | 'BUILDING' | 'READY';

export type VectorSyncOutcome =
  | { outcome: 'synced'; embedded: number; removed: number; vectors: number }
  /** Time box reached; the next pass continues. */
  | { outcome: 'partial'; embedded: number; pending: number }
  /** A bulk build outside the nightly window. */
  | { outcome: 'waiting'; pending: number }
  | { outcome: 'busy' }
  /** The lexical index of the store is not READY yet. */
  | { outcome: 'not-ready' }
  | { outcome: 'no-store' }
  | { outcome: 'error'; error: string; embedded: number };

/** The `semantic` block of the owner status routes (see the contract). */
export interface SemanticStatusView {
  enabled: boolean;
  available: boolean;
  unavailable_reason?: EmbedderUnavailableReason;
  status: 'OFF' | VectorIndexStatus;
  building: boolean;
  waiting_window: boolean;
  window_utc: { start_hour: number; end_hour: number } | null;
  vector_count: number;
  pending_count: number;
  built_at: string | null;
  has_error: boolean;
  model: string;
}

/** What the query path reads of a store's vector state. */
export interface VectorReadState {
  status: string;
  model_key: string;
  vec_version: number;
  vec_count: number;
}

interface PendingText {
  kind: 'p' | 'cp';
  id: string;
  locale: string;
  text: string;
  hash: string;
}

const rowKey = (kind: string, id: string) => `${kind}\u001f${id}`;

function chunks<T>(list: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/** The signed bytes of a vector as the Bytes column takes them (a copy). */
function bytesOf(vector: Int8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(vector.length);
  out.set(new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength));
  return out;
}

const statusOf = (value: string | undefined): VectorIndexStatus =>
  value === 'READY' || value === 'BUILDING' ? value : 'EMPTY';

/**
 * Vectors of the smart_search app, stage 2 (plans/smart-search/PLAN.md):
 * one embedding per PUBLISHED product of ONE store, kept in
 * StoreSearchVector, and the reads of the query path.
 *
 * `syncStore` is one pass: it walks the store's products, builds the text
 * of each (vector-text.ts), embeds only the ones whose text hash changed and
 * removes the rows of products that are gone. It is incremental, time-boxed
 * and resumable: every batch is written as it arrives, so a pass that stops
 * (time box, embedder gone) loses nothing. More than VECTOR_SMALL_DELTA
 * pending products wait for the nightly window; a small change is embedded
 * at any hour.
 *
 * Reads existing tables, writes StoreSearchVector / StoreSearchVectorState
 * only, and every statement on those is filtered by store_id. The daemon is
 * never started when nothing is pending.
 */
@Injectable()
export class SearchVectorService {
  private readonly logger = new Logger(SearchVectorService.name);
  /** Replaced in specs. */
  private clock: () => number = () => Date.now();
  private sleep: (ms: number) => Promise<void> = (ms) =>
    new Promise((resolve) => {
      setTimeout(resolve, ms).unref();
    });
  private env: NodeJS.ProcessEnv = process.env;

  constructor(
    private readonly prisma: PrismaService,
    private readonly embedder: EmbedderClientService,
    private readonly storeApps: StoreAppsService,
  ) {}

  /** Swaps the clock, the pause and the environment (specs only). */
  useRuntime(runtime: {
    clock?: () => number;
    sleep?: (ms: number) => Promise<void>;
    env?: NodeJS.ProcessEnv;
  }): void {
    if (runtime.clock) this.clock = runtime.clock;
    if (runtime.sleep) this.sleep = runtime.sleep;
    if (runtime.env) this.env = runtime.env;
  }

  // ── Query path reads ──────────────────────────────────────────────────────

  /** The state row of ONE store, or null without a row. */
  async readState(storeId: string): Promise<VectorReadState | null> {
    return this.prisma.storeSearchVectorState.findUnique({
      where: { store_id: storeId },
      select: {
        status: true,
        model_key: true,
        vec_version: true,
        vec_count: true,
      },
    });
  }

  /**
   * Every vector of ONE store for the model of the running code, as one
   * matrix. Null for a store with more than SEMANTIC_MAX_VECTORS rows.
   */
  async loadVectors(storeId: string): Promise<StoreVectors | null> {
    const rows = await this.prisma.storeSearchVector.findMany({
      where: { store_id: storeId, model_key: MODEL_KEY },
      select: { kind: true, ref_id: true, embedding: true },
      orderBy: { ref_id: 'asc' },
      take: SEMANTIC_MAX_VECTORS + 1,
    });
    if (rows.length > SEMANTIC_MAX_VECTORS) return null;
    return buildStoreVectors(rows, VECTOR_DIM);
  }

  // ── Owner status ──────────────────────────────────────────────────────────

  /** The `semantic` block of the owner card for my store. */
  async statusOf(
    storeId: string,
    now: Date = new Date(),
  ): Promise<SemanticStatusView> {
    const settings = normalizeSmartSearchSettings(
      await this.storeApps.getSettings(storeId, SMART_SEARCH_APP_KEY),
    );
    const availability = this.embedder.availability();
    const window = vectorWindow(this.env);
    const row = await this.prisma.storeSearchVectorState.findUnique({
      where: { store_id: storeId },
    });
    const sameModel = row?.model_key === MODEL_KEY;
    const building =
      row?.build_started_at != null &&
      now.getTime() - row.build_started_at.getTime() < VECTOR_LEASE_MS;
    const pending = row?.pending_count ?? 0;
    const status: VectorIndexStatus = !row
      ? 'EMPTY'
      : sameModel || row.model_key === ''
        ? statusOf(row.status)
        : 'BUILDING';
    return {
      enabled: settings.semantic,
      available: availability.available,
      ...(availability.available
        ? {}
        : { unavailable_reason: availability.reason ?? 'disabled' }),
      status: settings.semantic ? status : 'OFF',
      building: settings.semantic && building,
      waiting_window:
        settings.semantic &&
        availability.available &&
        !building &&
        pending > VECTOR_SMALL_DELTA &&
        !inVectorWindow(now, window),
      window_utc: window
        ? { start_hour: window.start_hour, end_hour: window.end_hour }
        : null,
      vector_count: sameModel ? (row?.vec_count ?? 0) : 0,
      pending_count: pending,
      built_at: row?.built_at ? row.built_at.toISOString() : null,
      has_error: Boolean(row?.last_error),
      model: row?.model_key || MODEL_KEY,
    };
  }

  /**
   * Removes the vectors and the build state of ONE store (its owner
   * switched the setting or the app off). Returns the vectors removed.
   */
  async dropStore(storeId: string): Promise<number> {
    const { count } = await this.prisma.storeSearchVector.deleteMany({
      where: { store_id: storeId },
    });
    await this.prisma.storeSearchVectorState.deleteMany({
      where: { store_id: storeId },
    });
    this.logger.log(
      `Search vectors of store ${storeId} removed (${count}): near results are off for it`,
    );
    return count;
  }

  /** Forgets the last failure, so the worker does not wait out its back-off. */
  async clearError(storeId: string): Promise<void> {
    await this.prisma.storeSearchVectorState.updateMany({
      where: { store_id: storeId, last_error: { not: null } },
      data: { last_error: null },
    });
  }

  // ── Build ─────────────────────────────────────────────────────────────────

  /**
   * One pass over one store. Never throws: the outcome says what happened
   * and a failure is also kept in StoreSearchVectorState.last_error (a
   * short code). A READY store keeps answering from its current rows while
   * a pass runs.
   */
  async syncStore(
    storeId: string,
    now: Date = new Date(),
  ): Promise<VectorSyncOutcome> {
    let leased = false;
    let embedded = 0;
    try {
      const store = await this.prisma.store.findUnique({
        where: { id: storeId },
        select: { id: true, creator_id: true, store_type: true },
      });
      if (!store) {
        await this.prisma.storeSearchVector.deleteMany({
          where: { store_id: storeId },
        });
        await this.prisma.storeSearchVectorState.deleteMany({
          where: { store_id: storeId },
        });
        return { outcome: 'no-store' };
      }
      const lexical = await this.prisma.storeSearchState.findUnique({
        where: { store_id: storeId },
        select: { status: true, doc_version: true },
      });
      if (lexical?.status !== 'READY') return { outcome: 'not-ready' };

      // Lease: one pass per store at a time, also across instances.
      await this.prisma.storeSearchVectorState.upsert({
        where: { store_id: storeId },
        create: { store_id: storeId },
        update: {},
      });
      const lease = await this.prisma.storeSearchVectorState.updateMany({
        where: {
          store_id: storeId,
          OR: [
            { build_started_at: null },
            {
              build_started_at: {
                lt: new Date(now.getTime() - VECTOR_LEASE_MS),
              },
            },
          ],
        },
        data: { build_started_at: now },
      });
      if (lease.count === 0) return { outcome: 'busy' };
      leased = true;

      const state = await this.prisma.storeSearchVectorState.findUnique({
        where: { store_id: storeId },
        select: { status: true, model_key: true },
      });
      const wasReady =
        state?.status === 'READY' && state.model_key === MODEL_KEY;
      if (!wasReady && state?.status !== 'BUILDING') {
        // First build, or vectors of another model: queries stop using
        // the store's rows until this model's pass completed.
        await this.prisma.storeSearchVectorState.updateMany({
          where: { store_id: storeId },
          data: { status: 'BUILDING' },
        });
      }

      const existing = new Map<string, string>();
      for (const row of await this.prisma.storeSearchVector.findMany({
        where: { store_id: storeId },
        select: { kind: true, ref_id: true, text_hash: true, model_key: true },
      })) {
        // A row of another model never equals a hash of this one.
        existing.set(
          rowKey(row.kind, row.ref_id),
          row.model_key === MODEL_KEY ? row.text_hash : '',
        );
      }

      const scan = await this.scan(store, existing);
      if (scan.tooMany) {
        // Embedding them would take nights and the result is never used.
        await this.release(storeId, VECTOR_TOO_MANY, false);
        return { outcome: 'error', error: VECTOR_TOO_MANY, embedded: 0 };
      }
      const total = scan.pendingTotal;
      await this.prisma.storeSearchVectorState.updateMany({
        where: { store_id: storeId },
        data: { pending_count: total },
      });

      // Off-peak rule: a bulk build waits for the nightly window.
      if (
        total > VECTOR_SMALL_DELTA &&
        !inVectorWindow(now, vectorWindow(this.env))
      ) {
        await this.release(storeId, null, false);
        return { outcome: 'waiting', pending: total };
      }

      const startedMs = this.clock();
      let timedOut = false;
      for (let i = 0; i < scan.pending.length; i += VECTOR_EMBED_BATCH) {
        if (this.clock() - startedMs >= VECTOR_PASS_MAX_MS) {
          timedOut = true;
          break;
        }
        const batch = scan.pending.slice(i, i + VECTOR_EMBED_BATCH);
        const vectors = await this.embedder.embedPassages(
          batch.map((b) => b.text),
        );
        for (let j = 0; j < batch.length; j++) {
          const item = batch[j];
          const vector = vectors[j];
          const data = {
            model_key: MODEL_KEY,
            locale: item.locale,
            text_hash: item.hash,
            dims: VECTOR_DIM,
            embedding: bytesOf(vector),
          };
          await this.prisma.storeSearchVector.upsert({
            where: {
              store_id_kind_ref_id: {
                store_id: storeId,
                kind: item.kind,
                ref_id: item.id,
              },
            },
            create: {
              store_id: storeId,
              kind: item.kind,
              ref_id: item.id,
              ...data,
            },
            update: data,
          });
        }
        embedded += batch.length;
        // Heartbeat: the lease stays ours while batches arrive.
        await this.prisma.storeSearchVectorState.updateMany({
          where: { store_id: storeId },
          data: {
            build_started_at: new Date(this.clock()),
            pending_count: total - embedded,
          },
        });
        if (i + VECTOR_EMBED_BATCH < scan.pending.length) {
          await this.sleep(VECTOR_BATCH_PAUSE_MS);
        }
      }

      if (timedOut || embedded < total) {
        await this.release(storeId, null, embedded > 0);
        return { outcome: 'partial', embedded, pending: total - embedded };
      }

      // Rows of products that are gone, unpublished or lost their title.
      const stale = [...existing.keys()].filter((key) => !scan.seen.has(key));
      for (const kind of ['p', 'cp']) {
        const ids = stale
          .filter((key) => key.startsWith(`${kind}\u001f`))
          .map((key) => key.slice(kind.length + 1));
        for (const part of chunks(ids, WRITE_CHUNK)) {
          await this.prisma.storeSearchVector.deleteMany({
            where: { store_id: storeId, kind, ref_id: { in: part } },
          });
        }
      }
      const changed = embedded > 0 || stale.length > 0 || !wasReady;
      await this.prisma.storeSearchVectorState.updateMany({
        where: { store_id: storeId },
        data: {
          status: 'READY',
          model_key: MODEL_KEY,
          vec_count: scan.seen.size,
          pending_count: 0,
          synced_doc_version: lexical.doc_version,
          built_at: new Date(this.clock()),
          build_started_at: null,
          last_error: null,
          // Unchanged content keeps the version, and with it the caches.
          ...(changed ? { vec_version: { increment: 1 } } : {}),
        },
      });
      if (changed) {
        this.logger.log(
          `Search vectors of store ${storeId} synced (${embedded} embedded, ${stale.length} removed, ${scan.seen.size} in all)`,
        );
      }
      return {
        outcome: 'synced',
        embedded,
        removed: stale.length,
        vectors: scan.seen.size,
      };
    } catch (err) {
      const error =
        err instanceof EmbedderError
          ? err.code
          : (err instanceof Error ? err.message : String(err)).slice(
              0,
              LAST_ERROR_MAX,
            );
      this.logger.warn(
        `Search vector pass of store ${storeId} stopped after ${embedded} products: ${error}`,
      );
      if (leased) await this.release(storeId, error, embedded > 0);
      return { outcome: 'error', error, embedded };
    }
  }

  /**
   * Gives the lease back; `error` (or null) becomes last_error. `changed`:
   * the pass wrote rows, so matrices held in memory are out of date.
   */
  private async release(
    storeId: string,
    error: string | null,
    changed: boolean,
  ): Promise<void> {
    try {
      await this.prisma.storeSearchVectorState.updateMany({
        where: { store_id: storeId },
        data: {
          build_started_at: null,
          last_error: error,
          ...(changed ? { vec_version: { increment: 1 } } : {}),
        },
      });
    } catch {
      // The lease then simply expires after VECTOR_LEASE_MS.
    }
  }

  /**
   * Walks the store's PUBLISHED products and says which ones need a vector:
   * `seen` holds every product that has a text, `pending` the ones whose
   * text hash is not the stored one (at most VECTOR_PENDING_KEEP texts are
   * kept; `pendingTotal` counts them all).
   */
  private async scan(
    store: { id: string; creator_id: string; store_type: StoreType },
    existing: ReadonlyMap<string, string>,
  ): Promise<{
    seen: Set<string>;
    pending: PendingText[];
    pendingTotal: number;
    /** More products than SEMANTIC_MAX_VECTORS: the walk stopped there. */
    tooMany: boolean;
  }> {
    const config = await this.prisma.storeLanguageConfig.findUnique({
      where: { store_id: store.id },
      select: { primary_locale: true },
    });
    const primaryLocale = config?.primary_locale ?? null;
    const collections = new Map<string, VectorCollection>();
    for (const row of await this.prisma.creatorCategory.findMany({
      where: { creator_id: store.creator_id },
      select: {
        id: true,
        parent_id: true,
        is_active: true,
        visibility: true,
        translations: { select: { locale: true, name: true } },
      },
    })) {
      const names: Record<string, string> = {};
      for (const tr of row.translations) names[tr.locale] = tr.name;
      collections.set(row.id, {
        parent_id: row.parent_id,
        // An INTERNAL row is a private label: its name never enters a text.
        public:
          row.is_active && row.visibility === CreatorCategoryVisibility.PUBLIC,
        names,
      });
    }

    const seen = new Set<string>();
    const pending: PendingText[] = [];
    let pendingTotal = 0;
    const take = (
      kind: 'p' | 'cp',
      row: {
        id: string;
        primary_creator_category_id: string | null;
        translations: VectorTranslation[];
        creator_categories: { creator_category_id: string }[];
      },
    ) => {
      const translation = pickTranslation(row.translations, primaryLocale);
      if (!translation) return;
      const text = vectorText({
        title: translation.title,
        collectionPath: collectionPathOf(
          pathStartOf(
            row.primary_creator_category_id,
            row.creator_categories.map((l) => l.creator_category_id),
            collections,
          ),
          collections,
          translation.locale,
        ),
        short_description: translation.short_description,
        description: translation.description,
      });
      if (!text) return;
      const key = rowKey(kind, row.id);
      if (seen.has(key)) return;
      seen.add(key);
      const hash = vectorTextHash(MODEL_KEY, text);
      if (existing.get(key) === hash) return;
      pendingTotal++;
      if (pending.length < VECTOR_PENDING_KEEP) {
        pending.push({
          kind,
          id: row.id,
          locale: translation.locale,
          text,
          hash,
        });
      }
    };

    let cursor: string | undefined;
    for (;;) {
      const batch = await this.prisma.product.findMany({
        where: {
          creator_id: store.creator_id,
          status: ProductStatus.PUBLISHED,
        },
        orderBy: { id: 'asc' },
        take: VECTOR_SCAN_BATCH,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        select: {
          id: true,
          primary_creator_category_id: true,
          translations: {
            select: {
              locale: true,
              title: true,
              description: true,
              short_description: true,
            },
          },
          creator_categories: { select: { creator_category_id: true } },
        },
      });
      for (const row of batch) take('p', row);
      if (seen.size > SEMANTIC_MAX_VECTORS) {
        return { seen, pending, pendingTotal, tooMany: true };
      }
      if (batch.length < VECTOR_SCAN_BATCH) break;
      cursor = batch[batch.length - 1].id;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    // Custom products (provider resells): never listed by an INDEPENDENT store.
    if (store.store_type !== StoreType.INDEPENDENT) {
      let customCursor: string | undefined;
      for (;;) {
        const batch = await this.prisma.customProduct.findMany({
          where: {
            creator_id: store.creator_id,
            status: ProductStatus.PUBLISHED,
          },
          orderBy: { id: 'asc' },
          take: VECTOR_SCAN_BATCH,
          ...(customCursor ? { cursor: { id: customCursor }, skip: 1 } : {}),
          select: {
            id: true,
            primary_creator_category_id: true,
            translations: {
              select: { locale: true, title: true, description: true },
            },
            creator_categories: { select: { creator_category_id: true } },
          },
        });
        for (const row of batch) take('cp', row);
        if (seen.size > SEMANTIC_MAX_VECTORS) {
          return { seen, pending, pendingTotal, tooMany: true };
        }
        if (batch.length < VECTOR_SCAN_BATCH) break;
        customCursor = batch[batch.length - 1].id;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    return { seen, pending, pendingTotal, tooMany: false };
  }
}
