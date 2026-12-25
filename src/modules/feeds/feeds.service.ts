import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { encodeSlugForUrl } from '@multi-stores/core/slug';
import { productLinkSlug } from '../../common/slug/product-link-slug';
import {
  labelsForLocale,
  optionValueLabel,
  type VariantOptionLabels,
} from '../../common/catalog/variant-option-labels';
import { ConfigService } from '@nestjs/config';
import { Prisma, TaxPricingMode } from '@prisma/client';
import { createHash, timingSafeEqual } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { StoreAppsService } from '../store-apps/store-apps.service';
import { MarketsContextService } from '../markets/markets-context.service';
import { MarketPricingService } from '../markets/market-pricing.service';
import type { MarketContext } from '../markets/market-context';
import { loadPublicHost } from '../stores/storefront-hosts';
import {
  TaxService,
  effectiveRateBp,
  resolveRatesForLine,
  taxStoreSelect,
  type TaxContext,
  type TaxData,
} from '../taxes/tax.service';
import {
  resolveStoreCurrency,
  roundMoney,
} from '../../common/money/currency.util';
import {
  FACEBOOK_HEADER,
  GOOGLE_TAIL,
  facebookRow,
  googleHead,
  googleItem,
  type FeedCondition,
  type FeedItem,
  type FeedShipping,
  MAX_SHIPPING_ROWS,
  absoluteFeedUrl,
} from './feed-builder';
import {
  ShippingService,
  type ProductDeliveryRates,
} from '../shipping/shipping.service';
import {
  lineRequiresShipping,
  PRODUCT_SHIPPING_SELECT,
} from '../../common/shipping/requires-shipping';
import {
  parseMerchantPolicies,
  publicMerchantPolicies,
} from '../stores/merchant-policies';
import {
  FEEDS_LIMITS,
  FeedsSettings,
  generateFeedToken,
  normalizeFeedsSettings,
} from './feeds-settings';
import { multiPackVariantIds } from './single-unit-filter';

/**
 * Feeds app (M5.6): Google Merchant RSS and Meta catalog CSV built from the
 * creator's published own products, one feed per market. The public routes
 * carry a secret token in the path; a wrong token, a store without the app
 * or an unknown slug all answer the same 404 so the URL space cannot be
 * probed. Bodies are cached 10 minutes per store + market + format.
 */

export type FeedFormat = 'google' | 'facebook';

/** How long a built feed is served from memory. */
export const FEED_CACHE_TTL_MS = 10 * 60 * 1000;
/** Bound on cached bodies (one per store x market x format x variants). */
const CACHE_MAX_ENTRIES = 500;

const FEED_NOT_FOUND = { code: 'FEED_NOT_FOUND', message: 'Feed not found' };

export interface BuiltFeed {
  body: string;
  etag: string;
  contentType: string;
  /** True when served from the cache (X-Feed-Cache header). */
  cached: boolean;
  items: number;
}

export interface FeedUrls {
  market_key: string | null;
  market_name: string | null;
  currency: string;
  google: string;
  facebook: string;
}

export interface MyFeedsView {
  store_slug: string;
  settings: FeedsSettings;
  urls: FeedUrls[];
  /**
   * Variant option names in use on the store's feed products, most used
   * first (choices of settings.single_unit_options). Only on the settings
   * read; absent after a token rotation.
   */
  option_names?: string[];
}

export interface FeedValidationReport {
  market_key: string | null;
  currency: string;
  /** Published own products considered (after exclusions). */
  products: number;
  /** Feed items emitted (variants or products). */
  items: number;
  skipped: { excluded: number; hidden_in_market: number };
  missing_gtin: { id: string; title: string }[];
  missing_brand: { id: string; title: string }[];
  /**
   * Feed items with neither gtin nor mpn (sent as identifier_exists=no).
   * Counted per item: a variant item with its own mpn is not missing.
   */
  missing_identifier: number;
  /**
   * Feed items that need shipping but lack a shipping price for at least
   * one country of the feed (Google then falls back to the Merchant Center
   * account settings, or disapproves the item when there are none).
   */
  missing_shipping_price: number;
  /**
   * Feed items that need shipping but lack a full delivery time (handling
   * AND transit days) for at least one country of the feed.
   */
  missing_delivery_time: number;
  /** Feed items of products that need no shipping (no g:shipping at all). */
  no_shipping_needed: number;
  /**
   * Variants left out as multi-packs (settings.single_unit_options): they
   * are not among `items`.
   */
  multi_pack_variants: number;
  excluded: { id: string; title: string }[];
}

/** Rows a feed is built from (one query). */
const feedProductSelect = {
  id: true,
  product_type: true,
  base_price: true,
  compare_at_price: true,
  track_inventory: true,
  stock_quantity: true,
  tax_class_id: true,
  tax_exempt: true,
  gtin: true,
  mpn: true,
  brand: true,
  // Shipping profile resolution (g:shipping cost / delivery days).
  ...PRODUCT_SHIPPING_SELECT,
  shipping_profile_id: true,
  provider_id: true,
  creator_id: true,
  google_product_category: true,
  condition: true,
  translations: {
    select: {
      locale: true,
      title: true,
      description: true,
      slug: true,
      // M159: colour / size of variant items in the feed language.
      variant_option_labels: true,
    },
  },
  images: {
    select: {
      url: true,
      variant_id: true,
      is_featured: true,
      sort_order: true,
    },
    orderBy: [{ sort_order: 'asc' as const }, { id: 'asc' as const }],
  },
  variants: {
    where: { is_active: true },
    select: {
      id: true,
      mpn: true,
      price_adjustment: true,
      compare_at_price: true,
      stock_quantity: true,
      options: true,
      images: {
        select: { url: true },
        orderBy: { sort_order: 'asc' as const },
      },
    },
    orderBy: { id: 'asc' as const },
  },
  primary_creator_category_id: true,
  creator_categories: {
    select: { creator_category_id: true },
    orderBy: [
      { sort_order: 'asc' as const },
      { creator_category_id: 'asc' as const },
    ],
  },
} satisfies Prisma.ProductSelect;

type FeedProductRow = Prisma.ProductGetPayload<{
  select: typeof feedProductSelect;
}>;

const feedStoreSelect = {
  ...taxStoreSelect,
  slug: true,
  name: true,
  custom_domain: true,
  currency: true,
  is_active: true,
  creator_id: true,
  // Handling time of g:shipping (same source as the product page).
  merchant_policies: true,
  language_config: { select: { primary_locale: true } },
} as const;

type FeedStore = Prisma.StoreGetPayload<{ select: typeof feedStoreSelect }>;

interface CacheEntry {
  feed: BuiltFeed;
  expiresAt: number;
}

export interface CollectionNode {
  id: string;
  parent_id: string | null;
  names: Map<string, string>;
}

interface TaxSetup {
  ctx: TaxContext;
  data: TaxData;
  country: string | null;
}

/** Option names offered as pack-quantity choices in the settings panel. */
const OPTION_NAMES_MAX = 50;

/** Option names read as colour / size (case-insensitive, a few languages). */
const COLOR_OPTION_NAMES = [
  'color',
  'colour',
  'farbe',
  'färg',
  'couleur',
  'renk',
  'اللون',
  'لون',
];
const SIZE_OPTION_NAMES = [
  'size',
  'größe',
  'groesse',
  'storlek',
  'taille',
  'beden',
  'المقاس',
  'مقاس',
];

@Injectable()
export class FeedsService {
  private readonly logger = new Logger(FeedsService.name);
  private readonly cache = new Map<string, CacheEntry>();
  /** Builds in progress per cache key (de-duplicates concurrent misses). */
  private readonly inFlight = new Map<string, Promise<BuiltFeed>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly storeApps: StoreAppsService,
    private readonly markets: MarketsContextService,
    private readonly marketPricing: MarketPricingService,
    private readonly taxService: TaxService,
    private readonly shippingService: ShippingService,
  ) {}

  // ── Public feeds ──────────────────────────────────────────────────────────

  /**
   * The feed body for a public URL. 404 (one code) when the slug is
   * unknown, the store is inactive, the app is off, the format is switched
   * off in the settings, the market is unknown or the token does not match.
   */
  async publicFeed(
    storeSlug: string,
    token: string,
    format: FeedFormat,
    marketKey?: string,
  ): Promise<BuiltFeed> {
    const store = await this.prisma.store.findUnique({
      where: { slug: storeSlug },
      select: feedStoreSelect,
    });
    if (!store || !store.is_active) {
      throw new NotFoundException(FEED_NOT_FOUND);
    }
    const raw = await this.storeApps.getSettings(store.id, 'feeds');
    if (!raw) throw new NotFoundException(FEED_NOT_FOUND);
    const settings = normalizeFeedsSettings(raw);
    if (!settings.token || !tokenMatches(settings.token, token)) {
      throw new NotFoundException(FEED_NOT_FOUND);
    }
    if (format === 'google' ? !settings.google : !settings.facebook) {
      throw new NotFoundException(FEED_NOT_FOUND);
    }
    let market: MarketContext | null;
    try {
      market = await this.markets.resolve(store.id, marketKey);
    } catch (err) {
      // Unknown / draft market: the same opaque 404 as a wrong token.
      if (err instanceof NotFoundException) {
        throw new NotFoundException(FEED_NOT_FOUND);
      }
      throw err;
    }
    const cacheParts = [
      store.id,
      market?.key ?? '-',
      format,
      settings.include_variants ? 'v' : 'p',
    ];
    // A change of the pack-quantity options must not be served from a body
    // built with the old ones. No part when unset: the key stays as before.
    if (settings.include_variants && settings.single_unit_options.length > 0) {
      cacheParts.push(
        createHash('sha1')
          .update(JSON.stringify(settings.single_unit_options))
          .digest('hex')
          .slice(0, 12),
      );
    }
    const cacheKey = cacheParts.join(':');
    const now = Date.now();
    const hit = this.cache.get(cacheKey);
    if (hit && hit.expiresAt > now) return { ...hit.feed, cached: true };

    // Cache miss: concurrent requests for the same feed share one build
    // instead of each loading the whole catalogue.
    const running = this.inFlight.get(cacheKey);
    if (running) return { ...(await running), cached: true };
    const build = this.build(store, settings, market, format, cacheKey, now);
    this.inFlight.set(cacheKey, build);
    try {
      return await build;
    } finally {
      this.inFlight.delete(cacheKey);
    }
  }

  private async build(
    store: Parameters<FeedsService['collect']>[0],
    settings: Parameters<FeedsService['collect']>[1],
    market: Parameters<FeedsService['collect']>[2],
    format: FeedFormat,
    cacheKey: string,
    now: number,
  ): Promise<BuiltFeed> {
    const { items } = await this.collect(store, settings, market);
    const body =
      format === 'google'
        ? googleHead({
            title: store.name,
            link: await this.storeLink(store, market),
            description: `${store.name} product feed`,
          }) +
          items.map((i) => googleItem(i) + '\n').join('') +
          GOOGLE_TAIL
        : FACEBOOK_HEADER + items.map(facebookRow).join('');
    const feed: BuiltFeed = {
      body,
      etag: `"${createHash('sha1').update(body).digest('hex')}"`,
      contentType:
        format === 'google'
          ? 'application/rss+xml; charset=utf-8'
          : 'text/csv; charset=utf-8',
      cached: false,
      items: items.length,
    };
    this.remember(cacheKey, feed, now);
    return feed;
  }

  /** Drops every cached body of a store (token rotation). */
  invalidate(storeId: string): void {
    for (const key of this.cache.keys()) {
      if (key.startsWith(`${storeId}:`)) this.cache.delete(key);
    }
  }

  private remember(key: string, feed: BuiltFeed, now: number): void {
    if (this.cache.size >= CACHE_MAX_ENTRIES) {
      for (const [k, entry] of this.cache) {
        if (entry.expiresAt <= now) this.cache.delete(k);
      }
      if (this.cache.size >= CACHE_MAX_ENTRIES) {
        const oldest = this.cache.keys().next().value;
        if (oldest) this.cache.delete(oldest);
      }
    }
    this.cache.set(key, { feed, expiresAt: now + FEED_CACHE_TTL_MS });
  }

  // ── Creator routes ────────────────────────────────────────────────────────

  /**
   * Settings + the public URLs of every live market (one entry with
   * market_key null when the markets app is off). A store that has no token
   * yet gets one generated and stored here, so the URLs always exist.
   */
  async mySettings(userId: string): Promise<MyFeedsView> {
    const store = await this.storeOf(userId);
    const settings = await this.ensureToken(store.id);
    return {
      store_slug: store.slug,
      settings,
      urls: await this.urlsOf(store, settings),
      option_names: await this.optionNamesOf(store),
    };
  }

  /**
   * Variant option names of the store's feed products (published, not
   * excluded, active variants), most used first. One aggregate query; a
   * failure only empties the list (the panel then takes typed names).
   */
  private async optionNamesOf(store: FeedStore): Promise<string[]> {
    if (!store.creator_id) return [];
    try {
      const rows = await this.prisma.$queryRaw<{ name: string }[]>`
        SELECT k.name AS name
        FROM "ProductVariant" v
        JOIN "Product" p ON p.id = v.product_id
        CROSS JOIN LATERAL jsonb_object_keys(
          CASE WHEN jsonb_typeof(v.options) = 'object'
               THEN v.options ELSE '{}'::jsonb END
        ) AS k(name)
        WHERE p.creator_id = ${store.creator_id}
          AND p.status = 'PUBLISHED'
          AND p.feed_excluded = false
          AND v.is_active = true
        GROUP BY k.name
        ORDER BY COUNT(DISTINCT v.product_id) DESC, k.name ASC
        LIMIT ${OPTION_NAMES_MAX}`;
      return rows
        .map((r) => (typeof r.name === 'string' ? r.name.trim() : ''))
        .filter(
          (name) =>
            name !== '' &&
            name.length <= FEEDS_LIMITS.single_unit_option_length,
        );
    } catch (err) {
      this.logger.warn(`feed option names failed: ${String(err)}`);
      return [];
    }
  }

  /** Replaces the token; every old URL answers 404 from now on. */
  async rotateToken(userId: string): Promise<MyFeedsView> {
    const store = await this.storeOf(userId);
    const current = normalizeFeedsSettings(
      (await this.rawSettings(store.id)) ?? {},
    );
    const settings = { ...current, token: generateFeedToken() };
    await this.storeApps.updateSettings(store.id, 'feeds', settings);
    await this.storeApps.settingsChanged(store.id);
    this.invalidate(store.id);
    return {
      store_slug: store.slug,
      settings,
      urls: await this.urlsOf(store, settings),
    };
  }

  /**
   * Builds the feed items in-process (same code path as the public route)
   * and reports what an ads platform would complain about: products
   * without gtin / brand, items without any identifier, exclusions.
   */
  async validate(
    userId: string,
    marketKey?: string,
  ): Promise<FeedValidationReport> {
    const store = await this.storeOf(userId);
    const settings = await this.ensureToken(store.id);
    const market = await this.markets.resolve(store.id, marketKey);
    const { items, products, skipped, shipping, multiPackVariants } =
      await this.collect(store, settings, market);
    const missingGtin: { id: string; title: string }[] = [];
    const missingBrand: { id: string; title: string }[] = [];
    let missingIdentifier = 0;
    let missingShippingPrice = 0;
    let missingDeliveryTime = 0;
    let noShippingNeeded = 0;
    const locale = this.localeOf(store, market);
    for (const p of products) {
      const title = pickTranslation(p.translations, locale)?.title ?? p.id;
      if (!p.gtin) missingGtin.push({ id: p.id, title });
      if (!p.brand && !settings.default_brand) {
        missingBrand.push({ id: p.id, title });
      }
    }
    for (const item of items) {
      if (!item.gtin && !item.mpn) missingIdentifier++;
      if (shipping.noShipping.has(item.item_group_id ?? item.id)) {
        noShippingNeeded++;
        continue;
      }
      const rowOf = (country: string) =>
        item.shipping.find((s) => s.country === country);
      const everyCountry = (ok: (row: FeedShipping) => boolean) =>
        shipping.countries.length > 0 &&
        shipping.countries.every((country) => {
          const row = rowOf(country);
          return row != null && ok(row);
        });
      if (!everyCountry((row) => row.price != null)) missingShippingPrice++;
      if (
        !everyCountry(
          (row) =>
            row.price != null &&
            row.handling_days != null &&
            row.transit_days != null,
        )
      ) {
        missingDeliveryTime++;
      }
    }
    const excludedRows = await this.prisma.product.findMany({
      where: { creator_id: store.creator_id, feed_excluded: true },
      select: {
        id: true,
        translations: { select: { locale: true, title: true } },
      },
      take: 200,
      orderBy: { updated_at: 'desc' },
    });
    return {
      market_key: market?.key ?? null,
      currency: await this.currencyOf(store, market),
      products: products.length,
      items: items.length,
      skipped,
      missing_gtin: missingGtin.slice(0, 100),
      missing_brand: missingBrand.slice(0, 100),
      missing_identifier: missingIdentifier,
      missing_shipping_price: missingShippingPrice,
      missing_delivery_time: missingDeliveryTime,
      no_shipping_needed: noShippingNeeded,
      multi_pack_variants: multiPackVariants,
      excluded: excludedRows.map((p) => ({
        id: p.id,
        title: pickTranslation(p.translations, locale)?.title ?? p.id,
      })),
    };
  }

  private async storeOf(userId: string): Promise<FeedStore> {
    const { id } = await this.storeApps.storeOfCreator(userId);
    const store = await this.prisma.store.findUnique({
      where: { id },
      select: feedStoreSelect,
    });
    if (!store) {
      throw new NotFoundException({
        code: 'STORE_NOT_FOUND',
        message: 'Store not found',
      });
    }
    return store;
  }

  private async rawSettings(
    storeId: string,
  ): Promise<Record<string, unknown> | null> {
    const row = await this.prisma.storeApp.findUnique({
      where: { store_id_app_key: { store_id: storeId, app_key: 'feeds' } },
      select: { settings: true },
    });
    return row?.settings && typeof row.settings === 'object'
      ? (row.settings as Record<string, unknown>)
      : null;
  }

  /** Normalised settings with a token, generating and storing one if missing. */
  private async ensureToken(storeId: string): Promise<FeedsSettings> {
    const settings = normalizeFeedsSettings(
      (await this.rawSettings(storeId)) ?? {},
    );
    if (settings.token) return settings;
    const next = { ...settings, token: generateFeedToken() };
    await this.storeApps.updateSettings(storeId, 'feeds', next);
    await this.storeApps.settingsChanged(storeId);
    return next;
  }

  private async urlsOf(
    store: FeedStore,
    settings: FeedsSettings,
  ): Promise<FeedUrls[]> {
    const apiBase = (
      this.config.get<string>('PUBLIC_API_URL') || 'http://localhost:3001'
    ).replace(/\/$/, '');
    const base = `${apiBase}/api/feeds/${encodeURIComponent(store.slug)}/${settings.token}`;
    const markets = await this.markets.listLive(store.id);
    if (!markets || markets.length === 0) {
      return [
        {
          market_key: null,
          market_name: null,
          currency: await this.currencyOf(store, null),
          google: `${base}/google.xml`,
          facebook: `${base}/facebook.csv`,
        },
      ];
    }
    return markets.map((m) => {
      const q = m.is_default ? '' : `?market=${encodeURIComponent(m.key)}`;
      return {
        market_key: m.key,
        market_name: m.name,
        currency: m.currency,
        google: `${base}/google.xml${q}`,
        facebook: `${base}/facebook.csv${q}`,
      };
    });
  }

  // ── Item building ─────────────────────────────────────────────────────────

  private async collect(
    store: FeedStore,
    settings: FeedsSettings,
    market: MarketContext | null,
  ): Promise<{
    items: FeedItem[];
    products: FeedProductRow[];
    skipped: { excluded: number; hidden_in_market: number };
    /** What validate() needs to judge the g:shipping rows of the items. */
    shipping: { countries: string[]; noShipping: Set<string> };
    /** Variants left out as multi-packs (settings.single_unit_options). */
    multiPackVariants: number;
  }> {
    const where: Prisma.ProductWhereInput = {
      creator_id: store.creator_id,
      status: 'PUBLISHED',
      feed_excluded: false,
    };
    if (market) {
      // Products the creator switched off in this market are not listed.
      where.NOT = {
        market_prices: {
          some: { market_id: market.id, variant_id: null, available: false },
        },
      };
    }
    const [rows, excluded, collections, currency] = await Promise.all([
      this.prisma.product.findMany({
        where,
        select: feedProductSelect,
        orderBy: { created_at: 'asc' },
      }),
      this.prisma.product.count({
        where: {
          creator_id: store.creator_id,
          status: 'PUBLISHED',
          feed_excluded: true,
        },
      }),
      this.loadCollections(store.creator_id),
      this.currencyOf(store, market),
    ]);
    const priceRows = market
      ? await this.marketPricing.loadPrices(
          market.id,
          rows.map((p) => p.id),
        )
      : null;
    const tax = await this.taxSetup(store, market);
    const locale = this.localeOf(store, market);
    const baseUrl = await this.storeLink(store, market);
    // Origin that serves relative media URLs (/uploads/...): the public API.
    const mediaOrigin =
      this.config.get<string>('PUBLIC_API_URL') || 'http://localhost:3001';
    const shippingCountries = (
      market?.countries.length
        ? market.countries
        : tax.ctx.taxCountry
          ? [tax.ctx.taxCountry]
          : []
    ).slice(0, MAX_SHIPPING_ROWS);

    // Price every product once (also needed for its shipping subtotal).
    const pricedRows: {
      p: FeedProductRow;
      priced: ReturnType<FeedsService['priceOf']>;
    }[] = [];
    let hidden = 0;
    for (const p of rows) {
      const priced = this.priceOf(p, market, priceRows?.get(p.id));
      if (priced.hidden) {
        hidden++;
        continue;
      }
      pricedRows.push({ p, priced });
    }
    const deliveryRates = await this.deliveryRates(
      pricedRows,
      shippingCountries,
      market,
      locale,
    );
    const handling =
      publicMerchantPolicies(
        parseMerchantPolicies(store.merchant_policies),
        [],
        null,
      ).handling_days ?? null;
    const noShipping = new Set<string>();
    // One list per product, shared by all its variant items: the product
    // page also publishes one shippingDetails for every variant offer.
    const shippingOf = (p: FeedProductRow): FeedShipping[] => {
      if (!lineRequiresShipping(p)) {
        noShipping.add(p.id);
        return [];
      }
      const rates = deliveryRates?.get(p.id)?.rates ?? [];
      const out: FeedShipping[] = [];
      for (const country of shippingCountries) {
        const rate = rates.find((r) => r.country === country);
        if (rate && rate.service != null) {
          out.push({
            country,
            // The label only renames the service.
            service: settings.shipping_label ?? rate.service,
            price: rate.cost,
            handling_days: handling,
            transit_days:
              rate.min_days != null && rate.max_days != null
                ? { min: rate.min_days, max: rate.max_days }
                : null,
          });
        } else if (settings.shipping_label) {
          // Nothing known for this country (no shipping method, no
          // delivery to it): the label alone, as before shipping costs.
          out.push({ country, service: settings.shipping_label });
        }
      }
      return out;
    };

    const items: FeedItem[] = [];
    const products: FeedProductRow[] = [];
    let multiPackVariants = 0;
    for (const { p, priced } of pricedRows) {
      products.push(p);
      const tr = pickTranslation(p.translations, locale);
      if (!tr) continue;
      // M164: the canonical slug of the feed locale (same fallback chain as
      // the storefront canonical), so Merchant Center never sees a redirect.
      const linkSlug =
        productLinkSlug(p.translations, locale, store.language_config?.primary_locale) ?? tr.slug;
      const gross = (amount: number) => this.grossOf(tax, p, amount, currency);
      const productImages = p.images.filter((i) => !i.variant_id);
      const featured = productImages.find((i) => i.is_featured);
      const orderedImages = (
        featured
          ? [featured, ...productImages.filter((i) => i !== featured)]
          : productImages
      ).map((i) => ({ ...i, url: absoluteFeedUrl(i.url, mediaOrigin) }));
      const path = collectionPath(
        p.creator_categories,
        collections,
        locale,
        p.primary_creator_category_id,
      );
      const base = {
        title: tr.title,
        description: tr.description || '',
        link: `${baseUrl}/products/${encodeSlugForUrl(linkSlug)}`,
        currency,
        brand: p.brand || settings.default_brand,
        gtin: p.gtin,
        mpn: p.mpn,
        condition: conditionOf(p.condition),
        google_product_category: p.google_product_category,
        product_type: path.path,
        custom_label_0: path.leaf,
        shipping: shippingOf(p),
      };
      // Google semantics: `price` is the regular price, `sale_price` the
      // one the customer pays; a compare-at price is the regular one.
      const prices = (price: number, compareAt: number | undefined) => {
        const current = gross(price);
        const regular =
          compareAt && compareAt > price ? gross(compareAt) : null;
        return regular
          ? { price: regular, sale_price: current }
          : { price: current, sale_price: null };
      };
      if (settings.include_variants && p.variants.length > 0) {
        // Multi-packs of a pack-quantity option are left out. Judged among
        // the variants that would be listed, so the smallest quantity (and
        // with it at least one item of the product) always stays.
        const multiPacks =
          settings.single_unit_options.length > 0
            ? multiPackVariantIds(
                p.variants.filter((v) =>
                  priced.variants.some((x) => x.id === v.id),
                ),
                settings.single_unit_options,
                labelsForLocale(p.translations, locale),
              )
            : null;
        for (const v of p.variants) {
          const pv = priced.variants.find((x) => x.id === v.id);
          if (!pv) continue;
          if (multiPacks?.has(v.id)) {
            multiPackVariants++;
            continue;
          }
          const vImages = [
            ...v.images.map((i) => absoluteFeedUrl(i.url, mediaOrigin)),
            ...orderedImages.map((i) => i.url),
          ];
          const opts = optionsOf(
            v.options,
            labelsForLocale(p.translations, locale),
          );
          items.push({
            ...base,
            // M170 B: the variant's own landing URL. `base.link` is already
            // the canonical market slug (M164), so the storefront answers it
            // without a redirect and preselects this variant (price, image
            // and availability in the HTML match this item).
            link: `${base.link}?variant=${v.id}`,
            id: v.id,
            item_group_id: p.id,
            // The variant's own manufacturer part number wins (own-brand
            // stores: mpn = variant sku); else the product's.
            mpn: v.mpn?.trim() || p.mpn,
            ...prices(pv.price, pv.compare_at_price),
            // Checkout enforces a variant's stock whenever it has a number
            // (whatever the product's track_inventory says); none = unlimited.
            availability: availabilityOf(
              v.stock_quantity != null,
              v.stock_quantity,
            ),
            image_link: vImages[0] ?? null,
            additional_image_links: vImages.slice(1),
            color: opts.color,
            size: opts.size,
          });
        }
      } else {
        items.push({
          ...base,
          id: p.id,
          item_group_id: null,
          ...prices(priced.base_price, priced.compare_at_price),
          availability: availabilityOf(p.track_inventory, p.stock_quantity),
          image_link: orderedImages[0]?.url ?? null,
          additional_image_links: orderedImages.slice(1).map((i) => i.url),
          color: null,
          size: null,
        });
      }
    }
    return {
      items,
      products,
      skipped: { excluded, hidden_in_market: hidden },
      shipping: { countries: shippingCountries, noShipping },
      multiPackVariants,
    };
  }

  /**
   * Cheapest delivery rate per product and feed country, from the same
   * computation as the product page's JSON-LD (the storefront shipping-rates
   * read): subtotal = the product's base price in the feed currency, one
   * unit. One batched call for the whole catalogue (at most 3 queries).
   * Null when there is nothing to compute: no feed country, or a market
   * without a rate (shipping costs cannot be converted; the page publishes
   * none either).
   */
  private async deliveryRates(
    pricedRows: {
      p: FeedProductRow;
      priced: { base_price: number };
    }[],
    countries: string[],
    market: MarketContext | null,
    locale: string,
  ): Promise<Map<string, ProductDeliveryRates> | null> {
    if (countries.length === 0 || pricedRows.length === 0) return null;
    if (market && market.rate == null) return null;
    return this.shippingService.deliveryRatesForProducts({
      products: pricedRows.map(({ p, priced }) => ({
        id: p.id,
        subtotal: priced.base_price,
        shipping_profile_id: p.shipping_profile_id,
        provider_id: p.provider_id,
        creator_id: p.creator_id,
        requires_shipping: p.requires_shipping,
      })),
      countries,
      locale,
      money: market
        ? {
            toBase: (a: number) => this.marketPricing.toBaseMoney(market, a),
            fromBase: (a: number) => this.marketPricing.convertMoney(market, a),
          }
        : null,
    });
  }

  /** Market prices through the pricing helper; base prices without a market. */
  private priceOf(
    p: FeedProductRow,
    market: MarketContext | null,
    rows: ReturnType<
      Awaited<ReturnType<MarketPricingService['loadPrices']>>['get']
    >,
  ) {
    const basePrice = Number(p.base_price);
    if (market) {
      return this.marketPricing.priceProduct(
        market,
        {
          id: p.id,
          base_price: basePrice,
          compare_at_price: p.compare_at_price
            ? Number(p.compare_at_price)
            : null,
          variants: p.variants.map((v) => ({
            id: v.id,
            price_adjustment: v.price_adjustment,
            compare_at_price: v.compare_at_price
              ? Number(v.compare_at_price)
              : null,
          })),
        },
        rows,
      );
    }
    return {
      hidden: false,
      base_price: basePrice,
      compare_at_price: p.compare_at_price
        ? Number(p.compare_at_price)
        : undefined,
      variants: p.variants.map((v) => ({
        id: v.id,
        price: basePrice + Number(v.price_adjustment || 0),
        compare_at_price: v.compare_at_price
          ? Number(v.compare_at_price)
          : undefined,
      })),
    };
  }

  /**
   * Customer-facing (gross) price: INCLUSIVE stores keep their prices; an
   * EXCLUSIVE store adds the rate of the product's class for the market's
   * first country (the registration country without a market).
   */
  private grossOf(
    tax: TaxSetup,
    product: { tax_class_id: string | null; tax_exempt: boolean },
    amount: number,
    currency: string,
  ): number {
    if (tax.ctx.pricingMode === TaxPricingMode.INCLUSIVE) {
      return roundMoney(amount, currency);
    }
    const rateBp = effectiveRateBp(
      resolveRatesForLine(tax.ctx, tax.data, product, {
        country: tax.country,
      }).rates,
    );
    return roundMoney(amount * (1 + rateBp / 10000), currency);
  }

  private async taxSetup(
    store: FeedStore,
    market: MarketContext | null,
  ): Promise<TaxSetup> {
    const ctx = await this.taxService.contextFor(store);
    const data =
      ctx.pricingMode === TaxPricingMode.INCLUSIVE
        ? { rates: [], classes: [] }
        : await this.taxService.loadTaxData(ctx);
    return { ctx, data, country: market?.countries[0] ?? ctx.taxCountry };
  }

  private async currencyOf(
    store: FeedStore,
    market: MarketContext | null,
  ): Promise<string> {
    if (market) return market.currency;
    const config = await this.prisma.platformConfig.findFirst({
      select: { default_currency: true },
    });
    return resolveStoreCurrency(store, config?.default_currency);
  }

  private localeOf(store: FeedStore, market: MarketContext | null): string {
    return (
      market?.defaultLocale || store.language_config?.primary_locale || 'en'
    );
  }

  /**
   * Public base URL of the store in the market (no trailing slash): the
   * market's primary host, else the store's public host (storefront-hosts:
   * default market primary with the markets app on, legacy custom_domain
   * with it off), else the platform slug URL.
   */
  private async storeLink(
    store: FeedStore,
    market: MarketContext | null,
  ): Promise<string> {
    if (market?.primaryHostname) return `https://${market.primaryHostname}`;
    const publicHost = await loadPublicHost(
      { prisma: this.prisma, storeApps: this.storeApps },
      store,
    );
    if (publicHost) return `https://${publicHost.replace(/\/$/, '')}`;
    const base = (
      this.config.get<string>('STOREFRONT_URL') || 'http://localhost:3003'
    ).replace(/\/$/, '');
    return `${base}/store/${store.slug}`;
  }

  /**
   * PUBLIC collections only: INTERNAL rows (tags) must never leak into
   * product_type / custom_label_0, so a product linked only to INTERNAL rows
   * yields no collection path at all (collectionPath skips unknown ids).
   */
  private async loadCollections(
    creatorId: string,
  ): Promise<Map<string, CollectionNode>> {
    const rows = await this.prisma.creatorCategory.findMany({
      where: { creator_id: creatorId, visibility: 'PUBLIC' },
      select: {
        id: true,
        parent_id: true,
        translations: { select: { locale: true, name: true } },
      },
    });
    const map = new Map<string, CollectionNode>();
    for (const r of rows) {
      map.set(r.id, {
        id: r.id,
        parent_id: r.parent_id,
        names: new Map(r.translations.map((t) => [t.locale, t.name])),
      });
    }
    return map;
  }
}

// ── Pure helpers ────────────────────────────────────────────────────────────

/** Constant-time token comparison (both are short ASCII strings). */
export function tokenMatches(expected: string, given: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function pickTranslation<T extends { locale: string }>(
  rows: T[],
  locale: string,
): T | null {
  return (
    rows.find((t) => t.locale === locale) ??
    rows.find((t) => t.locale === 'en') ??
    rows[0] ??
    null
  );
}

export function conditionOf(value: string | null): FeedCondition {
  return value === 'refurbished' || value === 'used' ? value : 'new';
}

export function availabilityOf(
  trackInventory: boolean,
  stock: number | null | undefined,
): 'in_stock' | 'out_of_stock' {
  // Same rule as checkout: only a tracked, known stock of 0 or less is out
  // of stock; a missing stock number is unlimited.
  if (!trackInventory || stock == null) return 'in_stock';
  return stock > 0 ? 'in_stock' : 'out_of_stock';
}

/**
 * Colour / size from a variant's `options` by option name. The option is
 * detected on the canonical name; the value is the label of the feed
 * language when `labels` has one (M159).
 */
export function optionsOf(
  options: unknown,
  labels?: VariantOptionLabels | null,
): {
  color: string | null;
  size: string | null;
} {
  const out = { color: null as string | null, size: null as string | null };
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    return out;
  }
  for (const [name, value] of Object.entries(
    options as Record<string, unknown>,
  )) {
    if (typeof value !== 'string' || !value.trim()) continue;
    const key = name.trim().toLowerCase();
    const shown = () => {
      const label = optionValueLabel(labels, name, value);
      return label === value ? value.trim() : label;
    };
    if (out.color == null && COLOR_OPTION_NAMES.includes(key)) {
      out.color = shown();
    } else if (out.size == null && SIZE_OPTION_NAMES.includes(key)) {
      out.size = shown();
    }
  }
  return out;
}

/**
 * "Parent > Child" of the product's primary collection (M6; falls back to
 * the first linked one when no primary is set or it is unknown), plus the
 * leaf name.
 */
export function collectionPath(
  links: { creator_category_id: string }[],
  collections: Map<string, CollectionNode>,
  locale: string,
  primaryId: string | null = null,
): { path: string | null; leaf: string | null } {
  const first =
    (primaryId ? collections.get(primaryId) : undefined) ??
    links
      .map((l) => collections.get(l.creator_category_id))
      .find((n): n is CollectionNode => Boolean(n));
  if (!first) return { path: null, leaf: null };
  const nameOf = (n: CollectionNode) =>
    n.names.get(locale) ??
    n.names.get('en') ??
    n.names.values().next().value ??
    '';
  const chain: string[] = [];
  let node: CollectionNode | undefined = first;
  const seen = new Set<string>();
  while (node && !seen.has(node.id)) {
    seen.add(node.id);
    chain.unshift(nameOf(node));
    node = node.parent_id ? collections.get(node.parent_id) : undefined;
  }
  const names = chain.filter(Boolean);
  return {
    path: names.length ? names.join(' > ') : null,
    leaf: nameOf(first) || null,
  };
}
