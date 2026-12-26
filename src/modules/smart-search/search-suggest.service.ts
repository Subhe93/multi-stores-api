import { Injectable, Logger } from '@nestjs/common';
import type { ProductSearchMeta } from '../../common/ports/product-search.port';
import type { StorefrontViewer } from '../storefront/storefront-gate.service';
import { StorefrontService } from '../storefront/storefront.service';
import { SearchMatchService } from './search-match.service';
import {
  buildCompletions,
  matchCollections,
  SUGGEST_MAX_COLLECTIONS,
  SUGGEST_MAX_COMPLETIONS,
  SUGGEST_MAX_PRODUCTS,
  SUGGEST_MIN_CHARS,
  type CollectionHit,
  type SuggestCollection,
} from './search-suggest';
import { planQuery, QUERY_MAX_CHARS, tokenise } from './search-text';

/** Answer of GET /storefront/:slug/search/suggest. */
export interface SearchSuggestAnswer {
  /** The query the answer is for (trimmed, capped). */
  query: string;
  /** Products the full search lists for the query. */
  total: number;
  /** First products of that list, in the item shape of the paged list. */
  products: unknown[];
  collections: CollectionHit[];
  completions: string[];
  /** Stage 2: `near_ids` marks the products that are near results. */
  search_meta?: ProductSearchMeta & { near_ids?: string[] };
}

export interface SearchSuggestRequest {
  slug: string;
  storeId: string;
  q: unknown;
  locale?: unknown;
  market?: string;
  preview?: boolean;
  card?: unknown;
  viewer?: StorefrontViewer | null;
}

/** The public collections of a store are re-read at most this often. */
export const SUGGEST_COLLECTIONS_TTL_MS = 60_000;
/** Stores whose collections are kept in memory. */
export const SUGGEST_COLLECTIONS_STORES = 20;
/** Collections of one store that take part in the name match. */
export const SUGGEST_COLLECTIONS_CAP = 2000;

type CollectionNode = {
  path?: string[] | null;
  published_product_count?: number;
  translations?: { locale?: unknown; name?: unknown }[] | null;
  children?: CollectionNode[] | null;
};

/** The query of a request: trimmed and capped, '' when it is not a text. */
export function suggestQueryOf(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().slice(0, QUERY_MAX_CHARS).trim();
}

const emptyAnswer = (query: string): SearchSuggestAnswer => ({
  query,
  total: 0,
  products: [],
  collections: [],
  completions: [],
});

/**
 * Instant suggestions of the smart_search app (plans/smart-search/PLAN.md,
 * stage 1c). Read-only, and it owns no product logic:
 *
 *   products     the first page of StorefrontService.getProducts for the
 *                query, so status, market, price and gate rules are the
 *                listing's own and a product the list hides is never here;
 *   collections  the public tree of StorefrontService.getCreatorCategories
 *                (active, PUBLIC, reachable; INTERNAL labels are not in it),
 *                matched by name in the request locale;
 *   completions  words of the store vocabulary SearchMatchService already
 *                holds in memory.
 *
 * Bounded work per request: one listing page of SUGGEST_MAX_PRODUCTS, one
 * pass over the vocabulary, one pass over at most SUGGEST_COLLECTIONS_CAP
 * collections (read once a minute per store). Collections and completions
 * are extras: when either fails the answer carries an empty list.
 */
@Injectable()
export class SearchSuggestService {
  private readonly logger = new Logger(SearchSuggestService.name);
  private readonly collections = new Map<
    string,
    { expiresAt: number; rows: Promise<SuggestCollection[]> }
  >();

  constructor(
    private readonly storefront: StorefrontService,
    private readonly matcher: SearchMatchService,
  ) {}

  async suggest(request: SearchSuggestRequest): Promise<SearchSuggestAnswer> {
    const query = suggestQueryOf(request.q);
    // Too short: nothing is read at all.
    if (query.length < SUGGEST_MIN_CHARS) return emptyAnswer(query);
    const locale =
      typeof request.locale === 'string' ? request.locale.trim() : '';

    const [page, collections, vocab] = await Promise.all([
      this.storefront.getProducts(
        request.slug,
        {
          page: '1',
          limit: String(SUGGEST_MAX_PRODUCTS),
          search: query,
          ...(locale ? { locale } : {}),
          // Same opt-in card data as the list the storefront renders.
          ...(request.card === '1' || request.card === '2'
            ? { card: request.card }
            : {}),
        },
        request.market,
        request.preview === true,
        request.viewer ?? null,
      ),
      this.collectionsOf(request.slug, request.viewer ?? null).catch((err) => {
        this.logger.warn(
          `Suggest: collections of store ${request.storeId} not read: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        return [] as SuggestCollection[];
      }),
      this.matcher.vocabulary(request.storeId),
    ]);

    // `page: '1'` always answers the paged object.
    const paged = page as {
      items?: unknown[];
      total?: number;
      search_meta?: ProductSearchMeta & { near_ids?: string[] };
    };
    const products = Array.isArray(paged.items)
      ? paged.items.slice(0, SUGGEST_MAX_PRODUCTS)
      : [];
    const meta = paged.search_meta;
    const nearIds = new Set<string>(
      Array.isArray(meta?.near_ids) ? meta.near_ids : [],
    );

    const typed = planQuery(query, locale)?.tokens ?? [];
    const corrected =
      meta?.mode === 'corrected' && meta.corrected
        ? (planQuery(meta.corrected, locale)?.tokens ?? [])
        : [];
    let completions: string[] = [];
    let hits: CollectionHit[] = [];
    try {
      hits = matchCollections(
        collections,
        [typed, corrected],
        locale,
        SUGGEST_MAX_COLLECTIONS,
      );
      completions = buildCompletions({
        query,
        vocab,
        corrected: meta?.mode === 'corrected' ? meta.corrected : undefined,
        suggestions: meta?.suggestions,
        // Near results did not match the words: their titles complete nothing.
        titles: products
          .filter((p) => !nearIds.has(idOf(p)))
          .map((p) => titleOf(p, locale)),
        max: SUGGEST_MAX_COMPLETIONS,
      });
    } catch (err) {
      this.logger.warn(
        `Suggest: extras of store ${request.storeId} failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    return {
      query,
      total: typeof paged.total === 'number' ? paged.total : products.length,
      products,
      collections: hits,
      completions,
      ...(meta ? { search_meta: meta } : {}),
    };
  }

  /**
   * The store's public collections, flattened. Kept for a minute per store
   * for anonymous requests; a request with a viewer (owner preview of a
   * closed store) is read each time and never stored.
   */
  private collectionsOf(
    slug: string,
    viewer: StorefrontViewer | null,
  ): Promise<SuggestCollection[]> {
    if (viewer) return this.readCollections(slug, viewer);
    const now = Date.now();
    const cached = this.collections.get(slug);
    if (
      cached &&
      cached.expiresAt > now &&
      cached.expiresAt - now <= SUGGEST_COLLECTIONS_TTL_MS
    ) {
      return cached.rows;
    }
    const rows = this.readCollections(slug, null);
    this.collections.delete(slug);
    this.collections.set(slug, {
      expiresAt: now + SUGGEST_COLLECTIONS_TTL_MS,
      rows,
    });
    // A failed read must not stay cached.
    rows.catch(() => {
      if (this.collections.get(slug)?.rows === rows) {
        this.collections.delete(slug);
      }
    });
    while (this.collections.size > SUGGEST_COLLECTIONS_STORES) {
      const oldest = this.collections.keys().next().value as string;
      this.collections.delete(oldest);
    }
    return rows;
  }

  private async readCollections(
    slug: string,
    viewer: StorefrontViewer | null,
  ): Promise<SuggestCollection[]> {
    const tree = (await this.storefront.getCreatorCategories(
      slug,
      viewer,
    )) as CollectionNode[];
    const out: SuggestCollection[] = [];
    const walk = (nodes: CollectionNode[] | null | undefined) => {
      for (const node of nodes ?? []) {
        if (out.length >= SUGGEST_COLLECTIONS_CAP) return;
        const path = Array.isArray(node.path) ? node.path : [];
        const names: SuggestCollection['names'] = [];
        for (const tr of node.translations ?? []) {
          if (typeof tr.locale !== 'string' || typeof tr.name !== 'string') {
            continue;
          }
          const name = tr.name.trim();
          if (name)
            names.push({ locale: tr.locale, name, tokens: tokenise(name) });
        }
        if (path.length && names.length) {
          out.push({
            path,
            names,
            ...(typeof node.published_product_count === 'number'
              ? { count: node.published_product_count }
              : {}),
          });
        }
        walk(node.children);
      }
    };
    walk(tree);
    return out;
  }
}

const idOf = (item: unknown): string => {
  const id = (item as { id?: unknown } | null)?.id;
  return typeof id === 'string' ? id : '';
};

/** Title of a list item in `locale` (first translation otherwise), or ''. */
function titleOf(item: unknown, locale: string): string {
  const translations = (item as { translations?: unknown } | null)
    ?.translations;
  if (!Array.isArray(translations)) return '';
  const rows = translations as { locale?: unknown; title?: unknown }[];
  const row = rows.find((t) => t?.locale === locale) ?? rows[0];
  return typeof row?.title === 'string' ? row.title : '';
}
