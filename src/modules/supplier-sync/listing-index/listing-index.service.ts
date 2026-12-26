import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { roundMoney } from '../../../common/money/currency.util';
import {
  SUPPLIER_SYNC_APP_KEY,
  type CardSummary,
  type CardSummaryRequest,
  type ListingIndexAnswer,
  type ListingIndexPort,
  type ListingIndexRequest,
} from '../../../common/ports/listing-index.port';
import { StoreAppsService } from '../../store-apps/store-apps.service';
import { pricingContext } from '../../markets/market-pricing.service';
import { resolveVariantMarketPrice } from '../../markets/pricing.util';
import {
  compareSizes,
  facetKey,
  type FacetCollection,
  type FacetsAnswer,
} from '../../storefront/product-list-facets';
import { listLocale } from '../../storefront/product-list-query';
import { normalizeSupplierSyncSettings } from '../supplier-sync-settings';
import {
  buildCardSummary,
  type CardOptionValueRow,
} from './listing-card-summary';
import {
  LISTING_STATE_READY,
  ListingIndexRebuildService,
} from './listing-index-rebuild.service';
import {
  BASE_MARKET_KEY,
  bindableKeys,
  marketFingerprint,
  searchPattern,
} from './listing-index.rows';
import {
  buildListingStatement,
  type ListingOrder,
  type ListingSqlAnswer,
  type ListingSqlInput,
} from './listing-index.sql';

/** Background price rebuilds of one market start at most this often. */
const REPRICE_COOLDOWN_MS = 30_000;
/** "Index not ready" is logged at most this often per store. */
const NOT_READY_LOG_MS = 60_000;

interface VariantAggregateRow {
  product_id: string;
  n: number;
  any_ok: boolean;
  any_untracked: boolean;
  total: number;
  min_adj: number | null;
  max_adj: number | null;
  /** Market only: lowest / highest variant override, and the adjustment
   *  range of the variants without one. */
  min_override?: number | null;
  max_override?: number | null;
  min_free?: number | null;
  max_free?: number | null;
}

/** Name in `locale`, else English, else the first one (as the storefront). */
function pickName(
  translations: { locale: string; name: string }[],
  locale?: string,
): string {
  return (
    (locale && translations.find((t) => t.locale === locale)?.name) ||
    translations.find((t) => t.locale === 'en')?.name ||
    translations[0]?.name ||
    ''
  );
}

/**
 * Reader of the listing index (binds LISTING_INDEX_PORT). Called by the
 * storefront product list only for a store with the supplier_sync app in
 * effect; it reads the five SupplierListing* tables, the store's public
 * collections and listed categories (labels, live) and, for the trimmed
 * card, aggregates of ProductVariant. It writes nothing itself: a market
 * whose price rows are missing or stale is handed to the rebuild service.
 */
@Injectable()
export class ListingIndexService implements ListingIndexPort {
  private readonly logger = new Logger(ListingIndexService.name);
  /** Single flight of price rebuilds, keyed by store and market. */
  private readonly repricing = new Map<string, Promise<boolean>>();
  private readonly repricedAt = new Map<string, number>();
  /** When the last price rebuild of a store and market failed. */
  private readonly repriceFailedAt = new Map<string, number>();
  private readonly notReadyLoggedAt = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly storeApps: StoreAppsService,
    private readonly rebuild: ListingIndexRebuildService,
  ) {}

  // ── list ──────────────────────────────────────────────────────────────

  async list(req: ListingIndexRequest): Promise<ListingIndexAnswer | null> {
    const { filters } = req.facetQuery;
    const q = req.query;
    const locale = listLocale(req.locale);
    const withFacets = req.facetQuery.facets && q.mode === 'paged';
    const marketKey = req.market?.id ?? BASE_MARKET_KEY;

    // Collection names, tree and rules are live; membership is indexed.
    const collections =
      withFacets || filters.collection.length > 0
        ? await this.publicCollections(req.creatorId, locale)
        : [];
    const linksOf = (c: FacetCollection) =>
      c.match_rule === 'TAGS' ? c.match_tags : [c.id];
    const selectedLinks =
      filters.collection.length > 0
        ? [
            ...new Set(
              collections
                .filter((c) => filters.collection.includes(facetKey(c.slug)))
                .flatMap(linksOf),
            ),
          ]
        : null;
    const tagCollections = withFacets
      ? collections.filter((c) => c.match_rule === 'TAGS')
      : [];

    const base = req.baseCollection;
    // smart_search app: ranked ids instead of the title pattern, and their
    // order when the shopper chose none (also inside a MANUAL collection),
    // as in the storefront's in-memory paths.
    const searchIds = Array.isArray(req.searchIds)
      ? req.searchIds.filter(
          (id): id is string =>
            typeof id === 'string' && !id.includes('\u0000'),
        )
      : null;
    const order: ListingOrder =
      searchIds && !q.sort
        ? { kind: 'relevance', ids: searchIds }
        : q.sort === 'name'
          ? { kind: 'name', locale: locale ?? '', storeId: req.storeId }
          : q.sort === 'price_asc' || q.sort === 'price_desc'
            ? { kind: q.sort }
            : !q.sort && base?.match_rule === 'MANUAL'
              ? { kind: 'manual', collectionId: base.id }
              : { kind: 'created' };

    const input: ListingSqlInput = {
      storeId: req.storeId,
      marketKey,
      baseLinks: base
        ? base.match_rule === 'TAGS'
          ? base.match_tags
          : [base.id]
        : null,
      categoryId:
        typeof req.categoryId === 'string' && req.categoryId
          ? req.categoryId
          : null,
      searchPattern:
        !searchIds && typeof req.search === 'string' && req.search
          ? searchPattern(req.search)
          : null,
      ...(searchIds ? { searchIds } : {}),
      selectedLinks,
      types: bindableKeys(filters.type),
      priceMin: filters.price_min,
      priceMax: filters.price_max,
      colors: bindableKeys(filters.color),
      sizes: bindableKeys(filters.size),
      inStock: filters.in_stock,
      order,
      limit: q.limit,
      offset: q.offset,
      facets: withFacets,
      tagCollections: tagCollections.map((c) => c.match_tags),
      labelLocales: locale
        ? [...new Set(['', locale, locale.split(/[-_]/)[0].toLowerCase()])]
        : [''],
    };

    let answer = await this.run(input);
    if (!answer?.state || answer.state.status !== LISTING_STATE_READY) {
      this.logNotReady(req.storeId, answer?.state?.status);
      return null;
    }
    const built = answer.state.markets?.[marketKey];
    if (!built) {
      // No price rows for this market yet (a market added after the last
      // rebuild): build them once, then answer. An attempt that failed is
      // not repeated on every request: until the cooldown has passed the
      // request goes straight to the caller's own path.
      if (this.repriceFailedRecently(req.storeId, marketKey)) return null;
      if (!(await this.reprice(req.storeId, marketKey))) return null;
      answer = await this.run(input);
      if (!answer?.state?.markets?.[marketKey]) return null;
    } else if (built.fp !== marketFingerprint(req.market)) {
      // Rate or rounding changed since the rows were built: answer from the
      // existing rows and refresh them in the background.
      this.repriceInBackground(req.storeId, marketKey);
    }

    const out: ListingIndexAnswer = {
      ids: answer.ids ?? [],
      total: Number(answer.total ?? 0),
    };
    if (withFacets) {
      out.facets = await this.toFacets(
        answer,
        collections,
        tagCollections,
        locale,
      );
    }
    return out;
  }

  private async run(input: ListingSqlInput): Promise<ListingSqlAnswer | null> {
    const rows = await this.prisma.$queryRaw<{ answer: ListingSqlAnswer }[]>(
      buildListingStatement(input),
    );
    return rows[0]?.answer ?? null;
  }

  private logNotReady(storeId: string, status: string | undefined): void {
    const now = Date.now();
    if (now - (this.notReadyLoggedAt.get(storeId) ?? 0) < NOT_READY_LOG_MS) {
      return;
    }
    this.notReadyLoggedAt.set(storeId, now);
    this.logger.warn(
      `Listing index of store ${storeId} is ${status ?? 'missing'}: the filtered product list falls back to the in-memory path (rebuild the index)`,
    );
  }

  /** Builds the price rows of a market; false when that failed. */
  private reprice(storeId: string, marketKey: string): Promise<boolean> {
    const key = `${storeId}|${marketKey}`;
    const active = this.repricing.get(key);
    if (active) return active;
    const run = this.rebuild
      .rebuildPrices(storeId, marketKey)
      .then((r) => {
        const ok = r.markets.includes(marketKey);
        if (ok) this.repriceFailedAt.delete(key);
        else this.repriceFailedAt.set(key, Date.now());
        return ok;
      })
      .catch((err) => {
        this.repriceFailedAt.set(key, Date.now());
        this.logger.warn(
          `Listing index: price rows of market ${marketKey} (store ${storeId}) could not be built: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        return false;
      })
      .finally(() => {
        this.repricing.delete(key);
        this.repricedAt.set(key, Date.now());
      });
    this.repricing.set(key, run);
    return run;
  }

  private repriceFailedRecently(storeId: string, marketKey: string): boolean {
    const at = this.repriceFailedAt.get(`${storeId}|${marketKey}`);
    return at !== undefined && Date.now() - at < REPRICE_COOLDOWN_MS;
  }

  private repriceInBackground(storeId: string, marketKey: string): void {
    const key = `${storeId}|${marketKey}`;
    if (this.repricing.has(key)) return;
    if (Date.now() - (this.repricedAt.get(key) ?? 0) < REPRICE_COOLDOWN_MS) {
      return;
    }
    void this.reprice(storeId, marketKey);
  }

  /** Active public collections of the creator, labelled in `locale`. */
  private async publicCollections(
    creatorId: string,
    locale?: string,
  ): Promise<FacetCollection[]> {
    const rows = await this.prisma.creatorCategory.findMany({
      where: { creator_id: creatorId, is_active: true, visibility: 'PUBLIC' },
      select: {
        id: true,
        slug: true,
        parent_id: true,
        sort_order: true,
        match_rule: true,
        match_tags: true,
        translations: { select: { locale: true, name: true } },
      },
    });
    return rows.map((r) => ({
      id: r.id,
      slug: r.slug,
      parent_id: r.parent_id,
      sort_order: r.sort_order,
      match_rule: r.match_rule,
      match_tags: r.match_tags,
      label: pickName(r.translations, locale) || r.slug,
    }));
  }

  /** The facet answer, in the shape and order of `runFacets`. */
  private async toFacets(
    a: ListingSqlAnswer,
    collections: FacetCollection[],
    tagCollections: FacetCollection[],
    locale: string | undefined,
  ): Promise<FacetsAnswer> {
    // collection
    const links = a.links ?? {};
    const tags = a.tags ?? [];
    const tagIndex = new Map(tagCollections.map((c, i) => [c.id, i]));
    const countsOf = (c: FacetCollection): [number, number] => {
      const ti = tagIndex.get(c.id);
      if (ti !== undefined) {
        return [Number(tags[ti * 2] ?? 0), Number(tags[ti * 2 + 1] ?? 0)];
      }
      const pair = Object.hasOwn(links, c.id) ? links[c.id] : undefined;
      return pair ? [Number(pair[0]), Number(pair[1])] : [0, 0];
    };
    const slugById = new Map(collections.map((c) => [c.id, facetKey(c.slug)]));
    const collection = collections
      .map((c) => ({ c, counts: countsOf(c) }))
      .filter((x) => x.counts[0] > 0)
      .sort(
        (x, y) =>
          x.c.sort_order - y.c.sort_order || x.c.label.localeCompare(y.c.label),
      )
      .map(({ c, counts }) => ({
        value: facetKey(c.slug),
        label: c.label,
        count: counts[1],
        parent: c.parent_id ? (slugById.get(c.parent_id) ?? null) : null,
      }));

    // type (only when the list spans two or more categories)
    const types = a.types ?? {};
    const categoryIds = Object.keys(types);
    let type: FacetsAnswer['type'] = [];
    if (categoryIds.length >= 2) {
      const cats = await this.prisma.category.findMany({
        where: { id: { in: categoryIds } },
        select: {
          id: true,
          slug: true,
          translations: { select: { locale: true, name: true } },
        },
      });
      type = cats
        .map((c) => ({
          value: facetKey(c.slug),
          label: pickName(c.translations, locale) || c.slug,
          count: Number(types[c.id]?.[1] ?? 0),
        }))
        .sort((x, y) => x.label.localeCompare(y.label));
    }

    // colour and size: labels of the request locale, else its base
    // language, else the value as typed.
    const labelRows = new Map<
      string,
      { label: string; swatch: string | null; swatch2: string | null }
    >();
    for (const [dim, key, loc, label, swatch, swatch2] of a.labels ?? []) {
      labelRows.set(`${dim}\n${loc}\n${key}`, { label, swatch, swatch2 });
    }
    const tryLocales = locale
      ? [...new Set([locale, locale.split(/[-_]/)[0].toLowerCase()])]
      : [];
    const labelOf = (dim: 'color' | 'size', key: string): string => {
      for (const l of tryLocales) {
        const hit = labelRows.get(`${dim}\n${l}\n${key}`);
        if (hit) return hit.label;
      }
      return labelRows.get(`${dim}\n\n${key}`)?.label ?? key;
    };
    const colorCounts = a.colors ?? {};
    const color = (a.color_all ?? [])
      .map((value) => {
        const typed = labelRows.get(`color\n\n${value}`);
        return {
          value,
          label: labelOf('color', value),
          count: Number(
            Object.hasOwn(colorCounts, value) ? colorCounts[value] : 0,
          ),
          ...(typed?.swatch
            ? {
                swatch: typed.swatch,
                ...(typed.swatch2 ? { swatch2: typed.swatch2 } : {}),
              }
            : {}),
        };
      })
      .sort((x, y) => y.count - x.count || x.label.localeCompare(y.label));
    const sizeCounts = a.sizes ?? {};
    const size = (a.size_all ?? [])
      .map((value) => ({
        value,
        label: labelOf('size', value),
        count: Number(Object.hasOwn(sizeCounts, value) ? sizeCounts[value] : 0),
      }))
      .sort((x, y) => compareSizes(x.label, y.label));

    const [min, max] = a.price ?? [null, null];
    return {
      collection,
      type,
      color,
      size,
      price:
        min === null || max === null
          ? null
          : { min: Number(min), max: Number(max) },
      in_stock: { count: Number(a.in_stock ?? 0) },
    };
  }

  // ── card summaries ────────────────────────────────────────────────────

  async cardSummaries(
    req: CardSummaryRequest,
  ): Promise<Map<string, CardSummary>> {
    const out = new Map<string, CardSummary>();
    const ids = req.products.map((p) => p.id);
    if (!ids.length) return out;
    const market = req.market;

    // Both statements aggregate in the database: one row per product, and
    // one row per product / option / value. Variant rows never get here.
    const aggregate = market
      ? Prisma.sql`SELECT v."product_id", count(*)::int AS n,
          bool_or(COALESCE(v."stock_quantity", 999) > 0) AS any_ok,
          bool_or(COALESCE(v."stock_quantity", 999) >= 999) AS any_untracked,
          COALESCE(sum(GREATEST(COALESCE(v."stock_quantity", 0), 0)), 0)::float8 AS total,
          min(v."price_adjustment")::float8 AS min_adj,
          max(v."price_adjustment")::float8 AS max_adj,
          min(mp."price")::float8 AS min_override,
          max(mp."price")::float8 AS max_override,
          (min(v."price_adjustment") FILTER (WHERE mp."price" IS NULL))::float8 AS min_free,
          (max(v."price_adjustment") FILTER (WHERE mp."price" IS NULL))::float8 AS max_free
        FROM "ProductVariant" v
        LEFT JOIN "ProductMarketPrice" mp
          ON mp."variant_id" = v."id" AND mp."market_id" = ${market.id}
        WHERE v."product_id" = ANY(${ids}::text[]) AND v."is_active"
        GROUP BY v."product_id"`
      : Prisma.sql`SELECT v."product_id", count(*)::int AS n,
          bool_or(COALESCE(v."stock_quantity", 999) > 0) AS any_ok,
          bool_or(COALESCE(v."stock_quantity", 999) >= 999) AS any_untracked,
          COALESCE(sum(GREATEST(COALESCE(v."stock_quantity", 0), 0)), 0)::float8 AS total,
          min(v."price_adjustment")::float8 AS min_adj,
          max(v."price_adjustment")::float8 AS max_adj
        FROM "ProductVariant" v
        WHERE v."product_id" = ANY(${ids}::text[]) AND v."is_active"
        GROUP BY v."product_id"`;
    const optionValues = Prisma.sql`SELECT v."product_id", o.key AS name, o.value #>> '{}' AS value,
        bool_or(COALESCE(v."stock_quantity", 999) > 0) AS available,
        min(v."id") AS first_id
      FROM "ProductVariant" v
      CROSS JOIN LATERAL jsonb_each(
        CASE WHEN jsonb_typeof(v."options") = 'object' THEN v."options" ELSE '{}'::jsonb END
      ) o
      WHERE v."product_id" = ANY(${ids}::text[]) AND v."is_active"
        AND jsonb_typeof(o.value) = 'string' AND o.value #>> '{}' <> ''
      GROUP BY 1, 2, 3`;

    const [aggRows, valueRows, overrides] = await Promise.all([
      this.prisma.$queryRaw<VariantAggregateRow[]>(aggregate),
      this.prisma.$queryRaw<(CardOptionValueRow & { product_id: string })[]>(
        optionValues,
      ),
      market
        ? this.prisma.productMarketPrice.findMany({
            where: {
              market_id: market.id,
              product_id: { in: ids },
              variant_id: null,
            },
            select: { product_id: true, price: true },
          })
        : Promise.resolve<{ product_id: string; price: unknown }[]>([]),
    ]);
    const aggOf = new Map(aggRows.map((r) => [r.product_id, r]));
    const valuesOf = new Map<string, CardOptionValueRow[]>();
    for (const r of valueRows) {
      const list = valuesOf.get(r.product_id) ?? [];
      list.push(r);
      valuesOf.set(r.product_id, list);
    }
    const overrideOf = new Map<string, number | null>();
    for (const o of overrides) {
      overrideOf.set(o.product_id, o.price == null ? null : Number(o.price));
    }

    for (const p of req.products) {
      const agg = aggOf.get(p.id);
      let from = p.base_price;
      let to = p.base_price;
      if (agg && agg.n > 0) {
        if (!market) {
          from = p.stored_base_price + Number(agg.min_adj ?? 0);
          to = p.stored_base_price + Number(agg.max_adj ?? 0);
        } else {
          // The variant price is monotone in the adjustment, so the lowest
          // and highest adjustment (of the variants without an override)
          // and the lowest and highest override bound the range.
          const ctx = pricingContext(market);
          const priceOf = (adjustment: number) =>
            resolveVariantMarketPrice({
              basePrice: p.stored_base_price,
              adjustment,
              productOverride: overrideOf.get(p.id),
              variantOverride: null,
              ctx,
            }) ?? p.base_price;
          const candidates: number[] = [];
          if (agg.min_free != null) candidates.push(priceOf(agg.min_free));
          if (agg.max_free != null) candidates.push(priceOf(agg.max_free));
          if (agg.min_override != null) {
            candidates.push(roundMoney(agg.min_override, market.currency));
          }
          if (agg.max_override != null) {
            candidates.push(roundMoney(agg.max_override, market.currency));
          }
          if (candidates.length) {
            from = Math.min(...candidates);
            to = Math.max(...candidates);
          }
        }
      }
      out.set(
        p.id,
        buildCardSummary({
          variant_option_config: p.variant_option_config,
          track_inventory: p.track_inventory,
          stock_quantity: p.stock_quantity,
          aggregate: agg
            ? {
                n: agg.n,
                any_ok: agg.any_ok,
                any_untracked: agg.any_untracked,
                total: Number(agg.total),
              }
            : undefined,
          values: valuesOf.get(p.id) ?? [],
          labels: p.labels,
          price_from: from,
          price_to: to,
        }),
      );
    }
    return out;
  }

  // ── unpaged cap ───────────────────────────────────────────────────────

  async unpagedCap(storeId: string): Promise<number> {
    // The app rows of the store are cached (the request read them already).
    const settings = await this.storeApps.getSettings(
      storeId,
      SUPPLIER_SYNC_APP_KEY,
    );
    return normalizeSupplierSyncSettings(settings).listing_unpaged_cap;
  }
}
