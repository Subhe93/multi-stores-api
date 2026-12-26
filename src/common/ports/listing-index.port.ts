/**
 * Listing index of the `supplier_sync` store app (plans/namez-business/
 * LISTING-FIX-DESIGN.md).
 *
 * Call site: `StorefrontService.getProducts`, and only for a store that has
 * the app in effect (an INDEPENDENT store whose cached app rows say so). The
 * storefront module imports nothing of the app: `SupplierListingModule`
 * (global) binds `ListingIndexService` to `LISTING_INDEX_PORT` and the
 * storefront service injects it `@Optional()`, so a build or a spec without
 * the module runs the product list exactly as before.
 *
 * Rules for an implementation: read-only on every existing table, no work
 * for a store without the app (it is never called for one), and `list`
 * answers null instead of throwing when the index cannot answer, so the
 * caller falls back to its own in-memory path.
 *
 * This file holds types and a symbol only.
 */
import type { MarketContext } from '../../modules/markets/market-context';
import type {
  FacetQuery,
  FacetsAnswer,
} from '../../modules/storefront/product-list-facets';
import type { WindowQuery } from '../../modules/storefront/product-list-query';
import type { VariantOptionLabels } from '../catalog/variant-option-labels';

export const LISTING_INDEX_PORT = Symbol('LISTING_INDEX_PORT');
export const SUPPLIER_SYNC_APP_KEY = 'supplier_sync' as const;

/** The base collection of a list request (the storefront's CollectionFilter). */
export interface ListingBaseCollection {
  id: string;
  match_rule: 'MANUAL' | 'TAGS';
  match_tags: string[];
}

export interface ListingIndexRequest {
  storeId: string;
  creatorId: string;
  /** Market of the request; null = no market context (base prices). */
  market: MarketContext | null;
  baseCollection: ListingBaseCollection | null;
  /** The legacy `category_id` parameter (platform category). */
  categoryId?: unknown;
  search?: unknown;
  /**
   * smart_search app: the product ids that answered the request's search,
   * best first. When present (an array, even an empty one) it REPLACES
   * `search`: only these ids are listed, and without a `sort` they are
   * listed in this order. Absent or null = `search` as before.
   */
  searchIds?: string[] | null;
  /** Raw `locale` parameter. */
  locale?: unknown;
  /** Window of the answer (`limit` or `paged`; never the full list). */
  query: WindowQuery;
  facetQuery: FacetQuery;
}

export interface ListingIndexAnswer {
  /** Ids of the window's products (own products only), in list order. */
  ids: string[];
  /** Products that match the filters. */
  total: number;
  /** Present with `facets=1` in paged mode. */
  facets?: FacetsAnswer;
}

/** One colour dot of a trimmed card. */
export interface CardSummaryColor {
  value: string;
  css?: string;
  css2?: string;
  image?: string;
  /** The value in the request locale, when it has an option label. */
  label?: string;
}

export interface CardSummarySize {
  value: string;
  available: boolean;
  label?: string;
}

/** `card_summary` of a trimmed card (`card=2`), version 2. */
export interface CardSummary {
  v: 2;
  /** Lowest / highest price of an active variant in the request market. */
  price_from: number;
  price_to: number;
  has_variants: boolean;
  /** null = untracked or unknown; `count` only from 1 to 10. */
  stock: { sold_out: boolean; count: number | null } | null;
  /** null without a colour option; `items` empty when a value cannot be drawn. */
  colors: { total: number; items: CardSummaryColor[] } | null;
  /** null without a size option. */
  sizes: { total: number; items: CardSummarySize[] } | null;
}

/** What the card summary reads of a product row the caller already loaded. */
export interface CardSummaryProduct {
  id: string;
  /** Listed price in the request market (as the payload's `base_price`). */
  base_price: number;
  /** Stored base price, store currency (variant prices are built on it). */
  stored_base_price: number;
  track_inventory: boolean | null;
  stock_quantity: number | null | undefined;
  /** Option display config as the payload would carry it. */
  variant_option_config: unknown;
  /** Option labels of the request locale (M159), when the product has any. */
  labels: VariantOptionLabels | null;
}

export interface CardSummaryRequest {
  storeId: string;
  market: MarketContext | null;
  products: CardSummaryProduct[];
}

export interface ListingIndexPort {
  /**
   * Page ids, total and facets from the index; null = the index cannot
   * answer (not built, not READY, price rows of the market missing): the
   * caller runs its in-memory path.
   *
   * A thrown error (database failure) is NOT turned into that fallback: it
   * propagates and the request fails. Deliberate: the in-memory path loads
   * the whole catalog of the store, which must not become the reaction to a
   * database that is already in trouble. Request values that cannot be
   * bound (a NUL character in a facet value) are not an error: they match
   * nothing.
   */
  list(req: ListingIndexRequest): Promise<ListingIndexAnswer | null>;
  /** Live card summaries of the given products, keyed by product id. */
  cardSummaries(req: CardSummaryRequest): Promise<Map<string, CardSummary>>;
  /** Cap of the unpaged product list of the store. */
  unpagedCap(storeId: string): Promise<number>;
}
