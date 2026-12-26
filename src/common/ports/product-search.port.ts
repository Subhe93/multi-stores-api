/**
 * Product search of the `smart_search` store app (plans/smart-search/PLAN.md,
 * stage 1).
 *
 * "Ids first": the app turns (store, locale, query) into a ranked list of
 * product ids of that ONE store and returns no product data. The listing
 * code keeps applying its own where (status, market, collection, filters) to
 * those ids, so a stale or wrong search row can never show a product the
 * normal list would hide.
 *
 * Call site: `StorefrontService.getProducts`, and only for a store that has
 * the app in effect (`storeApps.peekEnabled(store.id, SMART_SEARCH_APP_KEY)`)
 * and a non-empty `search`. The storefront module imports nothing of the
 * app: `SmartSearchModule` (global) binds `HybridSearchService` (the
 * lexical `SearchMatchService`, plus the optional near results of stage 2) to
 * `PRODUCT_SEARCH_PORT` and `SearchDirtyService` to `SEARCH_DIRTY_PORT`;
 * callers inject them `@Optional()`, so a build or a spec without the module
 * runs exactly as before.
 *
 * Rules for an implementation: read-only on every existing table, every
 * query of the search tables filtered by store_id, and `match` answers null
 * instead of throwing whenever it cannot answer; the caller then runs the
 * title-contains search it ran before.
 *
 * This file holds types and symbols only.
 */

export const PRODUCT_SEARCH_PORT = Symbol('PRODUCT_SEARCH_PORT');
export const SEARCH_DIRTY_PORT = Symbol('SEARCH_DIRTY_PORT');
export const SMART_SEARCH_APP_KEY = 'smart_search' as const;

/** Most ids one answer holds (products and custom products together). */
export const PRODUCT_SEARCH_MAX_IDS = 1000;

export interface ProductSearchRequest {
  storeId: string;
  /** Raw `search` parameter. */
  search: unknown;
  /** Raw `locale` parameter (stop words, preference among translations). */
  locale?: unknown;
  /**
   * Also search the store's custom products (provider resells). False for
   * an INDEPENDENT store, which never lists them.
   */
  includeCustom?: boolean;
  /**
   * Stage 2: the caller can show "near / related" products after the ones
   * that matched the words. Absent = false = the answer of stage 1. Only
   * honoured for a store with the `semantic` setting on, and only when the
   * words found nothing or too little.
   */
  near?: boolean;
  /**
   * With `near`: the request is a later page. Near results are only the
   * ones already worked out for this search (its first page), never a new
   * computation, so a later page cannot gain a tail its first page did not
   * have. Absent = false.
   */
  nearKnown?: boolean;
}

/**
 * How the answer relates to what was typed:
 *   exact      every word matched as typed (accents, case, endings and
 *              compounds aside); nothing to tell the shopper
 *   corrected  every word matched after a typo correction; `corrected` is
 *              the query the results are for ("Showing results for ...")
 *   relaxed    no product matched every word; the results match some of the
 *              words, the ones matching most first
 */
export type ProductSearchMode = 'exact' | 'relaxed' | 'corrected';

/**
 * `search_meta` of the paged list answer, exactly this object (optional
 * keys absent, never null).
 */
export interface ProductSearchMeta {
  mode: ProductSearchMode;
  /**
   * With mode `corrected`: the query the results are for, ready to show.
   * Corrected words in the store's own spelling, the others as typed.
   */
  corrected?: string;
  /**
   * With mode `relaxed`, when some words matched nothing at all: the query
   * reduced to the words that did ("Did you mean ..."), spelled as typed.
   * At most 3 entries.
   */
  suggestions?: string[];
  /** Stage 2: near / related products were added after the lexical ones. */
  semantic?: true;
  /**
   * Only with `semantic`: no product matched the words at all, every id of
   * the answer is a near result (mode is `relaxed`, no suggestions).
   */
  near_only?: true;
}

export interface ProductSearchAnswer {
  /** Product ids (own products), best match first. */
  ids: string[];
  /** CustomProduct ids, best match first; empty unless `includeCustom`. */
  customIds: string[];
  /**
   * Position of every returned id (both kinds in one sequence, 0 = best).
   * An id that is not in the map did not match.
   */
  rank: ReadonlyMap<string, number>;
  meta: ProductSearchMeta;
  /** More than PRODUCT_SEARCH_MAX_IDS products matched; the tail was cut. */
  capped: boolean;
  /**
   * Stage 2: the ids of this answer that are near results (they did not
   * match the words). They are the tail of `ids` / `customIds` and hold the
   * last positions of `rank`. Absent when the answer has none.
   */
  nearIds?: ReadonlySet<string>;
}

export interface ProductSearchPort {
  /**
   * Ranked ids for a search text, or null when the app cannot answer: index
   * not READY, app not in effect, no usable word in the text, no product
   * matched, timeout or any error. Null always means "run the search as
   * before" (title contains). Never throws. An answer always holds at least
   * one id.
   */
  match(request: ProductSearchRequest): Promise<ProductSearchAnswer | null>;
}

export interface SearchDirtyPort {
  /**
   * Queue a rebuild of the store's search index (debounced by the worker;
   * `immediate` skips the debounce). One cheap write, a no-op for a store
   * without the app. Never throws and never rejects: safe to call, without
   * awaiting, from inside a product write.
   */
  markStoreDirty(
    storeId: string,
    options?: { immediate?: boolean },
  ): Promise<void>;
  /** Same, for a store addressed by its slug. */
  markStoreSlugDirty(slug: string): Promise<void>;
  /** Same, for the (1:1) store of a creator. */
  markCreatorDirty(creatorId: string): Promise<void>;
  /**
   * Same, for every store that has the app: a platform-wide text changed
   * (the name of a platform category is a search word of every store's
   * products). Bounded: the implementation queues a limited number of
   * stores and leaves the rest to its nightly reconcile.
   */
  markAllStoresDirty(): Promise<void>;
}
