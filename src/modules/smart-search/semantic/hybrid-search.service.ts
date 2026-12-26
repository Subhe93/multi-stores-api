import { Injectable, Logger } from '@nestjs/common';
import type {
  ProductSearchAnswer,
  ProductSearchPort,
  ProductSearchRequest,
} from '../../../common/ports/product-search.port';
import { StoreAppsService } from '../../store-apps/store-apps.service';
import { SearchMatchService } from '../search-match.service';
import {
  SMART_SEARCH_APP_KEY,
  normalizeSmartSearchSettings,
} from '../smart-search-settings';
import { MODEL_KEY, semanticSwitchOn } from './embed-model';
import { EmbedderClientService } from './embedder/embedder-client.service';
import { SearchVectorService } from './search-vector.service';
import {
  SEMANTIC_MAX_NEAR,
  SEMANTIC_MAX_VECTORS,
  SEMANTIC_QUERY_BUDGET_MS,
  mergeNear,
  selectNear,
  shouldAddNear,
  type StoreVectors,
} from './semantic-rules';

/** The vector state of a store is re-read at most this often. */
const STATE_TTL_MS = 5000;
const STATE_CACHE_ENTRIES = 500;
/** Stores whose vectors are held in memory, and the bytes they may take. */
export const VECTOR_CACHE_STORES = 4;
export const VECTOR_CACHE_MAX_BYTES = 16 * 1024 * 1024;
/** Query vectors kept in memory (384 bytes each). */
export const QUERY_VECTOR_CACHE_ENTRIES = 500;
/** Near lists kept in memory (at most SEMANTIC_MAX_NEAR ids each). */
export const NEAR_CACHE_ENTRIES = 2000;
/** Longest query text that is embedded. */
const QUERY_TEXT_MAX_CHARS = 200;

interface VectorState {
  usable: boolean;
  version: number;
  expiresAt: number;
}

type NearList = { id: string; custom: boolean }[];

const TIMED_OUT = Symbol('TIMED_OUT');

function withBudget<T>(
  work: Promise<T>,
  ms: number,
): Promise<T | typeof TIMED_OUT> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
    timer.unref();
  });
  // A late failure of `work` is handled here, not left unhandled.
  work.catch(() => undefined);
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** Most recently used last; the oldest entry leaves past `max`. */
function remember<V>(map: Map<string, V>, key: string, value: V, max: number) {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    map.delete(map.keys().next().value as string);
  }
}

function recall<V>(map: Map<string, V>, key: string): V | undefined {
  const value = map.get(key);
  if (value !== undefined) {
    map.delete(key);
    map.set(key, value);
  }
  return value;
}

/**
 * PRODUCT_SEARCH_PORT of the smart_search app from stage 2 on (plans/
 * smart-search/PLAN.md): the lexical match first, always, and after it the
 * optional "near / related" products of the local embedding layer.
 *
 * Stage 1 stays exactly what it was: unless the caller asks for near
 * results (`near: true`), the store switched `semantic` on, the server can
 * run the layer and the words found nothing or too little, `match` returns
 * the very object the lexical match returned and touches nothing else.
 *
 * Near results never change a lexical position: they are appended, marked
 * in `nearIds`, and the storefront labels them. The whole semantic step has
 * SEMANTIC_QUERY_BUDGET_MS; a cold, slow, missing or failing embedder means
 * the lexical answer goes out as it is. The ids are candidates only: the
 * listing still applies status, market and price rules to every one.
 *
 * Tenant isolation: the vector state, the matrix, the query vectors and the
 * near lists are all keyed by store id, and the vectors are read with the
 * store id in the where (SearchVectorService).
 */
@Injectable()
export class HybridSearchService implements ProductSearchPort {
  private readonly logger = new Logger(HybridSearchService.name);
  private readonly states = new Map<string, VectorState>();
  private readonly matrices = new Map<
    string,
    { version: number; bytes: number; vectors: Promise<StoreVectors | null> }
  >();
  private readonly queryVectors = new Map<string, Int8Array>();
  private readonly nearLists = new Map<string, NearList>();
  private readonly oversize = new Set<string>();
  private env: NodeJS.ProcessEnv = process.env;

  constructor(
    private readonly lexical: SearchMatchService,
    private readonly storeApps: StoreAppsService,
    private readonly vectors: SearchVectorService,
    private readonly embedder: EmbedderClientService,
  ) {}

  /** Swaps the environment (specs only). */
  useEnv(env: NodeJS.ProcessEnv): void {
    this.env = env;
  }

  async match(
    request: ProductSearchRequest,
  ): Promise<ProductSearchAnswer | null> {
    const detail = await this.lexical.matchDetailed(request);
    if (request.near !== true) return detail.answer;
    try {
      if (!semanticSwitchOn(this.env) || detail.reason === 'unavailable') {
        return detail.answer;
      }
      const text = typeof request.search === 'string' ? request.search : '';
      if (!shouldAddNear(detail, text)) return detail.answer;
      // Cached app rows (the lexical match has just read them): no query.
      const settings = normalizeSmartSearchSettings(
        await this.storeApps.getSettings(request.storeId, SMART_SEARCH_APP_KEY),
      );
      if (!settings.semantic) return detail.answer;

      const near = await withBudget(
        this.nearFor(request, detail.answer, detail.version, text),
        SEMANTIC_QUERY_BUDGET_MS,
      );
      if (near === TIMED_OUT || !near?.length) return detail.answer;
      const merged = mergeNear(detail.answer, near);
      return merged.nearIds?.size ? merged : detail.answer;
    } catch (err) {
      this.logger.warn(
        `Near results of store ${request.storeId} failed; the lexical answer is used: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return detail.answer;
    }
  }

  /** The near list for one query of ONE store, or null when there is none. */
  private async nearFor(
    request: ProductSearchRequest,
    lexical: ProductSearchAnswer | null,
    docVersion: number,
    rawText: string,
  ): Promise<NearList | null> {
    const { storeId } = request;
    const state = await this.stateOf(storeId);
    if (!state.usable) return null;

    const text = rawText
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, QUERY_TEXT_MAX_CHARS);
    const includeCustom = request.includeCustom === true;
    // Every key starts with the store id: nothing is shared between stores.
    const nearKey = JSON.stringify([
      storeId,
      docVersion,
      state.version,
      includeCustom ? 1 : 0,
      text,
    ]);
    const cached = recall(this.nearLists, nearKey);
    if (cached) return cached;
    // A later page: only the list its first page was given.
    if (request.nearKnown === true) return null;

    const vectorKey = JSON.stringify([storeId, MODEL_KEY, text]);
    // Both run side by side; either may be in memory already.
    const [matrix, query] = await Promise.all([
      this.matrixOf(storeId, state.version),
      recall(this.queryVectors, vectorKey) ??
        this.embedder.embedQuery(text, SEMANTIC_QUERY_BUDGET_MS, (vector) =>
          remember(
            this.queryVectors,
            vectorKey,
            vector,
            QUERY_VECTOR_CACHE_ENTRIES,
          ),
        ),
    ]);
    if (!matrix || !query) return null;

    const exclude = new Set<string>(
      lexical ? [...lexical.ids, ...lexical.customIds] : [],
    );
    const near: NearList = selectNear(matrix, query, {
      exclude,
      includeCustom,
      max: SEMANTIC_MAX_NEAR,
    }).map((hit) => ({ id: hit.id, custom: hit.custom }));
    // Only a list that was really computed is kept: page 2 is page 1's.
    remember(this.nearLists, nearKey, near, NEAR_CACHE_ENTRIES);
    return near;
  }

  private async stateOf(storeId: string): Promise<VectorState> {
    const now = Date.now();
    const cached = this.states.get(storeId);
    if (
      cached &&
      cached.expiresAt > now &&
      cached.expiresAt - now <= STATE_TTL_MS
    ) {
      return cached;
    }
    const row = await this.vectors.readState(storeId);
    const state: VectorState = {
      usable:
        row?.status === 'READY' &&
        row.model_key === MODEL_KEY &&
        row.vec_count > 0 &&
        row.vec_count <= SEMANTIC_MAX_VECTORS,
      version: row?.vec_version ?? 0,
      expiresAt: now + STATE_TTL_MS,
    };
    if (this.states.size >= STATE_CACHE_ENTRIES) this.states.clear();
    this.states.set(storeId, state);
    return state;
  }

  /** Matrix of one store at one vec_version (loaded once, shared). */
  private matrixOf(
    storeId: string,
    version: number,
  ): Promise<StoreVectors | null> {
    const cached = this.matrices.get(storeId);
    if (cached && cached.version === version) {
      recall(this.matrices, storeId);
      return cached.vectors;
    }
    const entry = {
      version,
      bytes: 0,
      vectors: this.vectors.loadVectors(storeId).then((vectors) => {
        if (!vectors) {
          if (!this.oversize.has(storeId)) {
            if (this.oversize.size >= STATE_CACHE_ENTRIES)
              this.oversize.clear();
            this.oversize.add(storeId);
            this.logger.warn(
              `Store ${storeId} has too many search vectors to hold in memory; near results are off for it`,
            );
          }
          return null;
        }
        entry.bytes = vectors.data.byteLength;
        this.trimMatrices(storeId);
        return vectors;
      }),
    };
    this.matrices.delete(storeId);
    this.matrices.set(storeId, entry);
    // A failed load must not stay cached.
    entry.vectors.catch(() => {
      if (this.matrices.get(storeId) === entry) this.matrices.delete(storeId);
    });
    this.trimMatrices(storeId);
    return entry.vectors;
  }

  /** Drops the least recently used stores past the store and byte caps. */
  private trimMatrices(keep: string): void {
    const total = () =>
      [...this.matrices.values()].reduce((sum, e) => sum + e.bytes, 0);
    while (
      this.matrices.size > VECTOR_CACHE_STORES ||
      total() > VECTOR_CACHE_MAX_BYTES
    ) {
      const oldest = [...this.matrices.keys()].find((id) => id !== keep);
      if (oldest === undefined) break;
      this.matrices.delete(oldest);
    }
  }
}
