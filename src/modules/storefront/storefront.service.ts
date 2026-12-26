import {
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import {
  LISTING_INDEX_PORT,
  SUPPLIER_SYNC_APP_KEY,
  type ListingIndexAnswer,
  type ListingIndexPort,
} from '../../common/ports/listing-index.port';
import {
  PRODUCT_SEARCH_PORT,
  SMART_SEARCH_APP_KEY,
  type ProductSearchAnswer,
  type ProductSearchPort,
} from '../../common/ports/product-search.port';
import { rewritePageMenuItems } from '../menus/page-menu-links';
import { PrismaService } from '../../prisma/prisma.service';
import {
  filterPublishedContentSections,
  PRODUCT_CONTENT_APP_KEY,
  PublicContentSection,
} from '../pages-v2/product-content.rules';
import {
  tagRuleCustomProductWhere,
  tagRuleProductWhere,
} from '../creator-categories/tag-rule';
import {
  findBySlugTolerant,
  slugLookupFilters,
} from '../../common/slug/wp-slug';
import { CREATOR_CATEGORY_MAX_DEPTH } from '../creator-categories/primary-collection';
import { StoreAppsService } from '../store-apps/store-apps.service';
import { MarketsContextService } from '../markets/markets-context.service';
import { MarketPricingService } from '../markets/market-pricing.service';
import { marketizeBundles, marketizePromotions } from './market-offers';
import { toMarketRoute, type MarketContext } from '../markets/market-context';
import { marketAllowsMethod } from '../markets/payment-methods';
import {
  PricingType,
  Prisma,
  ProductVariant,
  StoreStatus,
  StoreType,
  UserRole,
} from '@prisma/client';
import { resolveStoreCurrency } from '../../common/money/currency.util';
import {
  TaxService,
  buildTaxContext,
  effectiveRateBp,
  resolveRatesForLine,
  type TaxStoreFields,
} from '../taxes/tax.service';
import {
  isKustomEnabledForStore,
  kustomCreatorSelect,
} from '../payments/kustom/kustom.eligibility';
import { isOwnKeyCardReady, isOwnKeyTestMode } from '../payments/payment-route';
import { PersonalizationService } from '../personalization/personalization.service';
import { ShippingService } from '../shipping/shipping.service';
import {
  cheapestDeliveryRate,
  type ProductDeliveryRate,
} from '../shipping/product-delivery-rate';
import {
  legacyRow,
  shapeFieldsForStorefront,
  shapeOptionConfigForStorefront,
  usesAdvancedFields,
  usesAdvancedOptionConfig,
} from '../personalization/personalization-runtime';
import type { PFieldDef } from '@multi-stores/core/personalization/types';
import { DesignerTemplatesService } from '../designer/designer-templates.service';
import { isBuyerPersonalisedProduct } from './personalised-product';
import { countPublishedInCollections } from './collection-counts';
import {
  cookiePageSelect,
  cookiePageWhere,
  resolveCookiePageSlug,
} from './cookie-page';
import { publicCheckoutSettings } from '../stores/checkout-settings';
import { effectiveCodEnabled } from '../stores/cod-policy';
import {
  parseMerchantPolicies,
  publicMerchantPolicies,
  storeHandlingDays,
  type PublicReturnPolicy,
} from '../stores/merchant-policies';
import { effectiveProductStock } from '../products/effective-stock';
import { sanitizeAuthPagesConfig } from '../stores/theme-config';
import {
  StorefrontGateService,
  isEditHintViewer,
  type StorefrontViewer,
} from './storefront-gate.service';
import { compareManualOrder } from '../creator-categories/product-order';
import {
  compareDefault,
  compareManual,
  compareRelevance,
  compareName,
  comparePrice,
  compareTail,
  emptyListResult,
  listLocale,
  normalizeListQuery,
  sourceOrderBy,
  titleFor,
  toProductsPage,
  type ListComparator,
  type ListKey,
  type WindowQuery,
} from './product-list-query';
import {
  labelRowsForLocale,
  labelsForLocale,
  trimLabelRows,
  type LabelRow,
} from '../../common/catalog/variant-option-labels';
import { publicImage } from '../../common/catalog/image-alt-translations';
import {
  normalizeFacetQuery,
  runFacets,
  toFacetRow,
  type FacetCategory,
  type FacetCollection,
  type FacetQuery,
  type FacetRow,
} from './product-list-facets';
import { storeSellerDetails } from '../legal/platform-seller';
import {
  STORE_LEGAL_KIND,
  STORE_LEGAL_SLUGS,
} from '../legal/store-templates/store-templates';
import {
  loadStoreLegalRows,
  resolveLegalPage,
} from '../legal/store-templates/store-legal-resolver';
import {
  PRODUCT_VIDEOS_INCLUDE,
  storefrontVideosField,
} from '../products/product-video.mapper';
import {
  PRODUCT_STORIES_INCLUDE,
  storefrontStoriesField,
} from '../products/product-story.mapper';
import { lineRequiresShipping } from '../../common/shipping/requires-shipping';
import {
  resolveCartDisplay,
  type CartDisplayEntry,
  type CartDisplayLine,
} from './cart-display';
import { CART_DISPLAY_MAX_LINES } from './dto/cart-display.dto';
import { CART_FIELDS_MAX_LINES } from './dto/cart-fields.dto';
import { sanitizeThemeSeo } from './theme-seo';

/** The legacy freeform Store.theme_config JSON as getStore() reads it. */
interface LegacyThemeConfig {
  primaryColor?: string | null;
  secondaryColor?: string | null;
  fontFamily?: string | null;
  typography?: Record<string, unknown>;
  header?: Record<string, unknown>;
  templateId?: string | null;
  socials?: Record<string, unknown>;
  contact?: Record<string, unknown>;
  seo?: Record<string, unknown>;
  translations?: Record<string, unknown>;
  hero?: Record<string, unknown>;
  auth?: unknown;
}

/** The part of Promotion.conditions the storefront badges read. */
interface PromotionConditions {
  product_ids?: string[];
}

/** A variant row plus the custom price its CustomProductVariant carries. */
type PricedVariant = ProductVariant & { _custom_price?: number };

/**
 * Feed data (M5.6) is merchant-only: gtin / mpn / google_product_category /
 * condition / feed_excluded never reach the storefront, and `brand` is
 * served only when set (products without it keep their pre-feeds payload).
 */
// Store columns private to the owner / an admin (single list in
// stores/store-secrets.ts, also applied by publicStoreRow on GET /stores/:slug).
export { PRIVATE_STORE_KEYS } from '../stores/store-secrets';

/**
 * The public payload of a store that is not LIVE (SPEC §3): enough for the
 * web to render a branded "coming soon" / "temporarily closed" page (name,
 * logo, theme tokens, locales) and nothing of the catalog. `indexing` tells
 * the storefront to emit noindex.
 */
export function storeClosedPayload(
  slug: string,
  store: {
    status: StoreStatus;
    name: string;
    logo_url: string | null;
    theme_key: string;
    theme_customizations: unknown;
    theme_config: unknown;
    language_config: {
      primary_locale: string;
      secondary_locales: string[];
    } | null;
  },
) {
  const themeConfig = (store.theme_config as LegacyThemeConfig | null) || {};
  const paused = store.status === StoreStatus.PAUSED;
  return {
    slug,
    name: store.name,
    logo_url: store.logo_url,
    status: store.status,
    coming_soon: !paused,
    paused,
    is_active: false,
    indexing: 'noindex' as const,
    language_config: store.language_config
      ? {
          primary_locale: store.language_config.primary_locale,
          secondary_locales: store.language_config.secondary_locales,
        }
      : null,
    theme_key: store.theme_key || 'minimal',
    theme_customizations: store.theme_customizations || {},
    theme: {
      primaryColor: themeConfig.primaryColor || null,
      secondaryColor: themeConfig.secondaryColor || null,
      fontFamily: themeConfig.fontFamily || undefined,
      typography: themeConfig.typography || {},
      socials: themeConfig.socials || {},
      contact: themeConfig.contact || {},
    },
    pages: [],
    apps: {},
  };
}

export type StoreClosedPayload = ReturnType<typeof storeClosedPayload>;

/** Sitemap of a store that must not be indexed: no URLs at all. */
export function emptySitemap(primaryLocale: string, secondary: string[]) {
  return {
    locales: Array.from(new Set([primaryLocale, ...secondary])),
    primaryLocale,
    indexing: 'noindex' as const,
    home: null,
    static_pages: [],
    landing_pages: [],
    products: [],
    collections: [],
    legal_pages: [],
  };
}

export function withoutFeedFields<
  T extends {
    gtin?: unknown;
    mpn?: unknown;
    brand?: unknown;
    google_product_category?: unknown;
    condition?: unknown;
    feed_excluded?: unknown;
  },
>(
  p: T,
): Omit<
  T,
  | 'gtin'
  | 'mpn'
  | 'brand'
  | 'google_product_category'
  | 'condition'
  | 'feed_excluded'
> & { brand?: string } {
  const {
    gtin: _gtin,
    mpn: _mpn,
    brand,
    google_product_category: _gpc,
    condition: _condition,
    feed_excluded: _excluded,
    ...rest
  } = p;
  void _gtin;
  void _mpn;
  void _gpc;
  void _condition;
  void _excluded;
  return typeof brand === 'string' && brand ? { ...rest, brand } : rest;
}

/** One answer of POST /storefront/:slug/cart-fields (QShot hand-off). */
export interface CartFieldsEntry {
  product_id: string | null;
  custom_product_id: string | null;
  /** Product page slug in the request locale (fallback link); null if none. */
  slug: string | null;
  custom_fields: ReturnType<typeof shapeFieldsForStorefront>;
  /** Creator-filled values (custom products); empty for own products. */
  field_values: {
    custom_field_id: string;
    value: string | null;
    file_url: string | null;
  }[];
  /** Personalization app on for this product (app form, server-validated). */
  personalization_enabled: boolean;
}

/** Slug of a translation: request locale, its base, store primary, en, first. */
export function pickSlug(
  rows: readonly { locale: string; slug: string | null }[],
  locale: string | null,
  primary: string | null,
): string | null {
  const withSlug = rows.filter((r) => !!r.slug);
  const base = locale ? locale.split(/[-_]/)[0].toLowerCase() : null;
  const find = (l: string | null) =>
    l
      ? withSlug.find((r) => r.locale.toLowerCase() === l.toLowerCase())
      : undefined;
  return (
    (find(locale) ?? find(base) ?? find(primary) ?? find('en') ?? withSlug[0])
      ?.slug ?? null
  );
}

/**
 * How the product page finds a creator's product by any of its translated
 * slugs — the same query for own products (tried first) and, for
 * non-INDEPENDENT stores, custom products. Ordered by updated_at so a
 * duplicate-slug collision resolves to the most recently edited product
 * instead of an implementation-defined row. Shared with
 * `resolveProductRef` (owner edit button) so both always agree. The
 * incoming slug is normalized like WP's query context (percent-decoded,
 * NFC, lower case) to the form slugs are stored in.
 */
export function productBySlugQuery(
  creatorId: string,
  productSlug: string,
  /** The case-insensitive fallback (legacy slugs with capitals). */
  insensitive = false,
  /**
   * Statuses the product may have: PUBLISHED alone for the public, plus
   * DRAFT for the owner's product preview (see getProduct). ARCHIVED is
   * never served.
   */
  statuses: readonly ProductPreviewStatus[] = PUBLIC_PRODUCT_STATUSES,
) {
  const [exact, ci] = slugLookupFilters(productSlug);
  return {
    where: {
      creator_id: creatorId,
      status:
        statuses.length === 1
          ? statuses[0]
          : { in: statuses as ProductPreviewStatus[] },
      translations: { some: { slug: insensitive ? ci : exact } },
    },
    orderBy: { updated_at: 'desc' as const },
  };
}

/** A storefront product resolved to its id (own or custom product). */
export interface StorefrontProductTarget {
  kind: 'product' | 'custom_product';
  id: string;
}

/**
 * Id-only twin of the product page lookup (M171 reviews read): resolves a
 * product slug in the SAME order as `getProduct` — own exact, custom exact,
 * then the case-insensitive fallbacks (own, custom); custom products only on
 * a non-INDEPENDENT store — so a legacy-case slug can never resolve to
 * another product than the page shows. Public statuses by default. Keep in
 * step with `getProduct` when its lookup order changes.
 */
export async function resolveProductTargetBySlug(
  prisma: Pick<PrismaService, 'product' | 'customProduct'>,
  store: { creator_id: string; store_type: StoreType },
  productSlug: string,
  statuses: readonly ProductPreviewStatus[] = PUBLIC_PRODUCT_STATUSES,
): Promise<StorefrontProductTarget | null> {
  const servesCustom = store.store_type !== StoreType.INDEPENDENT;
  const own = (insensitive: boolean) =>
    prisma.product.findFirst({
      ...productBySlugQuery(
        store.creator_id,
        productSlug,
        insensitive,
        statuses,
      ),
      select: { id: true },
    });
  const custom = (insensitive: boolean) =>
    prisma.customProduct.findFirst({
      ...productBySlugQuery(
        store.creator_id,
        productSlug,
        insensitive,
        statuses,
      ),
      select: { id: true },
    });

  const ownExact = await own(false);
  if (ownExact) return { kind: 'product', id: ownExact.id };
  if (servesCustom) {
    const customExact = await custom(false);
    if (customExact) return { kind: 'custom_product', id: customExact.id };
  }
  const ownInsensitive = await own(true);
  if (ownInsensitive) return { kind: 'product', id: ownInsensitive.id };
  if (servesCustom) {
    const customInsensitive = await custom(true);
    if (customInsensitive) {
      return { kind: 'custom_product', id: customInsensitive.id };
    }
  }
  return null;
}

export type { PublicReturnPolicy };

/** One destination's cheapest delivery rate (M161 B6). */
export type ProductShippingRate = ProductDeliveryRate;

export interface ProductShippingRates {
  requires_shipping: boolean;
  currency: string;
  rates: ProductShippingRate[];
  /** M170 C: only when the store configured a handling time. */
  handling_days?: { min: number; max: number };
  /** M170 C: return policies that cover at least one requested country. */
  return_policies?: PublicReturnPolicy[];
}

/** A product's published page content (M180), see getProductPageContent. */
export interface ProductPageContent {
  /** Id of the product's content page. */
  id: string;
  published_at: Date | null;
  sections: PublicContentSection[];
}

/** At most this many destination countries per shipping-rates request. */
export const MAX_RATE_COUNTRIES = 10;

/**
 * `?countries=DE,at,XYZ` → ['DE', 'AT']: upper-cased ISO alpha-2 codes,
 * de-duplicated, invalid ones dropped, capped at MAX_RATE_COUNTRIES.
 */
export function parseRateCountries(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const code = part.trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(code) || out.includes(code)) continue;
    out.push(code);
    if (out.length >= MAX_RATE_COUNTRIES) break;
  }
  return out;
}

/** Product statuses the product page may serve (never ARCHIVED). */
export type ProductPreviewStatus = 'PUBLISHED' | 'DRAFT';
const PUBLIC_PRODUCT_STATUSES: readonly ProductPreviewStatus[] = ['PUBLISHED'];
/** Owner / admin preview of a direct product URL: a DRAFT is served too. */
const OWNER_PRODUCT_STATUSES: readonly ProductPreviewStatus[] = [
  'PUBLISHED',
  'DRAFT',
];

/** Drops the importer identity (`external_ref`) from a variant before it is served. */
export function publicVariant<T extends { external_ref?: unknown }>(
  v: T,
): Omit<T, 'external_ref'> {
  const { external_ref: _ref, ...rest } = v;
  void _ref;
  return rest;
}

/**
 * Public shape of a store collection: no importer identity, owner id or
 * matching rules (the web reads none of them).
 */
export function publicCreatorCategory<
  T extends {
    external_ref?: unknown;
    creator_id?: unknown;
    match_rule?: unknown;
    match_tags?: unknown;
    match_tag_ids?: unknown;
  },
>(
  c: T,
): Omit<
  T,
  'external_ref' | 'creator_id' | 'match_rule' | 'match_tags' | 'match_tag_ids'
> {
  // Tags rename: `match_tag_ids` is the owner-API alias of `match_tags`;
  // neither is public (a TAGS rule lists INTERNAL ids).
  const {
    external_ref: _ref,
    creator_id: _owner,
    match_rule: _rule,
    match_tags: _tags,
    match_tag_ids: _tagIds,
    ...rest
  } = c;
  void _ref;
  void _owner;
  void _rule;
  void _tags;
  void _tagIds;
  return rest;
}

/**
 * M6.3: remove the menu items matched by `drop` together with every item
 * under them (by parent_id), keeping the order of the rest.
 */
export function dropMenuItemsWithDescendants<
  T extends { id: string; parent_id: string | null },
>(items: T[], drop: (item: T) => boolean): T[] {
  const gone = new Set(items.filter(drop).map((it) => it.id));
  if (!gone.size) return items;
  let grew = true;
  while (grew) {
    grew = false;
    for (const it of items) {
      if (!gone.has(it.id) && it.parent_id && gone.has(it.parent_id)) {
        gone.add(it.id);
        grew = true;
      }
    }
  }
  return items.filter((it) => !gone.has(it.id));
}

/** What `buildCollectionPaths` reads of a creator's collection row (M6.7). */
export interface CollectionPathRow {
  id: string;
  slug: string;
  parent_id: string | null;
  is_active: boolean;
  visibility: string;
}

/** M6.7: the hierarchical URL of a collection and whether it is served. */
export interface CollectionPathInfo {
  /** Slugs root -> self; `path[path.length - 1]` is the row's own slug. */
  path: string[];
  /**
   * True when the row and every ancestor are active and PUBLIC, the chain is
   * complete (every parent is among `rows`) and within the depth cap.
   */
  reachable: boolean;
}

/**
 * M6.7: compute `/collections/<root>/<child>/<self>` paths for a creator's
 * collections from their `parent_id` chains. Pure: `rows` is the creator's
 * collection set (one findMany). A parent missing from `rows`, a cycle or a
 * chain longer than CREATOR_CATEGORY_MAX_DEPTH hops breaks the chain; such
 * a node (and an inactive / INTERNAL one, or one under such an ancestor) is
 * `reachable: false` and must not be served as a page.
 */
export function buildCollectionPaths(
  rows: readonly CollectionPathRow[],
): Map<string, CollectionPathInfo> {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const out = new Map<string, CollectionPathInfo>();
  for (const row of rows) {
    const path = [row.slug];
    let reachable = row.is_active && row.visibility !== 'INTERNAL';
    const seen = new Set<string>([row.id]);
    let cursor = row.parent_id;
    for (let hop = 0; cursor; hop++) {
      if (hop >= CREATOR_CATEGORY_MAX_DEPTH || seen.has(cursor)) {
        reachable = false;
        break;
      }
      const parent = byId.get(cursor);
      if (!parent) {
        reachable = false;
        break;
      }
      seen.add(parent.id);
      path.unshift(parent.slug);
      if (!parent.is_active || parent.visibility === 'INTERNAL')
        reachable = false;
      cursor = parent.parent_id;
    }
    out.set(row.id, { path, reachable });
  }
  return out;
}

/**
 * M6.7: menu items as served. A `COLLECTION` item whose collection is not
 * reachable (unknown id included) goes with its descendants; the kept ones
 * get `url` = `/collections/<path…>` of the collection.
 */
export function rewriteCollectionMenuItems<
  T extends {
    id: string;
    parent_id: string | null;
    kind: string;
    resource_id: string | null;
    url: string | null;
  },
>(items: T[], paths: ReadonlyMap<string, CollectionPathInfo>): T[] {
  const isCollection = (it: T) => it.kind === 'COLLECTION' && !!it.resource_id;
  const kept = dropMenuItemsWithDescendants(
    items,
    (it) => isCollection(it) && !paths.get(it.resource_id!)?.reachable,
  );
  return kept.map((it) =>
    isCollection(it)
      ? {
          ...it,
          url: `/collections/${paths.get(it.resource_id!)!.path.join('/')}`,
        }
      : it,
  );
}

/** Name in `locale`, else English, else the first one (facet labels). */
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

/** Shape check for `creator_category_id` (M6.4) before it reaches Prisma. */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Product-list collection filter, shared by the slug and id resolvers. */
export interface CollectionFilter {
  id: string;
  match_rule: 'MANUAL' | 'TAGS';
  /** TAGS rule: INTERNAL CreatorCategory ids (tags) the product must link to. */
  match_tags: string[];
}

/**
 * Turn a looked-up collection row into the product-list filter, or null when
 * the list must be empty: missing, inactive, or INTERNAL unless the caller
 * allows internal labels (the id filter of the builder section, M6.4).
 */
export function collectionFilterFrom(
  cc: {
    id: string;
    match_rule: string;
    match_tags: string[];
    is_active: boolean;
    visibility: string;
  } | null,
  opts: { allowInternal: boolean },
): CollectionFilter | null {
  if (!cc || !cc.is_active) return null;
  if (cc.visibility === 'INTERNAL' && !opts.allowInternal) return null;
  return {
    id: cc.id,
    match_rule: cc.match_rule as 'MANUAL' | 'TAGS',
    match_tags: cc.match_tags,
  };
}

/** Includes of the product list (full and windowed reads alike). */
const LIST_OWN_INCLUDE = {
  translations: true,
  images: {
    take: 1,
    orderBy: [{ is_featured: 'desc' }, { sort_order: 'asc' }],
  },
  variants: { where: { is_active: true } },
  category: { include: { translations: true } },
} satisfies Prisma.ProductInclude;

const LIST_CUSTOM_INCLUDE = {
  translations: true,
  mockup_images: { take: 1, orderBy: { sort_order: 'asc' } },
  selected_variants: { include: { variant: true } },
  product: {
    include: {
      images: {
        take: 1,
        orderBy: [{ is_featured: 'desc' }, { sort_order: 'asc' }],
      },
      variants: { where: { is_active: true } },
      category: { include: { translations: true } },
      provider: {
        select: { id: true, company_name: true, logo_url: true },
      },
    },
  },
} satisfies Prisma.CustomProductInclude;

/**
 * `card=1` variants: the same rows with up to two images (the product card
 * shows the second one on hover). Only the image `take` differs, so the row
 * types are the ones of the default includes. M159: the custom row also reads
 * the base product's option label rows (card swatch / size names); the row
 * type does not list them, read them through `customLabelRows`.
 */
const LIST_OWN_INCLUDE_CARD = {
  ...LIST_OWN_INCLUDE,
  images: { ...LIST_OWN_INCLUDE.images, take: 2 },
} satisfies Prisma.ProductInclude;

const LIST_CUSTOM_INCLUDE_CARD = {
  ...LIST_CUSTOM_INCLUDE,
  mockup_images: { ...LIST_CUSTOM_INCLUDE.mockup_images, take: 2 },
  product: {
    include: {
      ...LIST_CUSTOM_INCLUDE.product.include,
      images: { ...LIST_CUSTOM_INCLUDE.product.include.images, take: 2 },
      translations: { select: { locale: true, variant_option_labels: true } },
    },
  },
} satisfies Prisma.CustomProductInclude;

/** Base-product label rows of a `card=1` custom row (absent otherwise). */
const customLabelRows = (cp: ListedCustomRow): LabelRow[] | undefined =>
  (cp.product as { translations?: LabelRow[] }).translations;

/**
 * `search_meta` of a paged answer: present only when the smart_search app
 * answered the request's search (the port's object, as it is). Stage 2: an
 * answer that carries near results (`nearIds`) also says which items of
 * THIS page are near ones (`near_ids`, in page order; absent when none).
 * `semantic` only says near candidates were added to the answer: the
 * listing rules may hide every one of them, so it can come without
 * `near_ids` on any page. A `near_only` answer of which the listing shows
 * nothing is the empty result of stage 1 (no `search_meta`): there is
 * nothing "related" to announce.
 */
const searchMetaOf = (
  ctx: { search?: ProductSearchAnswer },
  items: readonly { id: string }[],
  total: number,
): {
  search_meta?: ProductSearchAnswer['meta'] & { near_ids?: string[] };
} => {
  if (!ctx.search) return {};
  const nearIds = ctx.search.nearIds;
  if (!nearIds) return { search_meta: ctx.search.meta };
  if (ctx.search.meta.near_only && total === 0) return {};
  const near = items.filter((i) => nearIds.has(i.id)).map((i) => i.id);
  return {
    search_meta: {
      ...ctx.search.meta,
      ...(near.length ? { near_ids: near } : {}),
    },
  };
};

const listOwnInclude = (card: boolean): typeof LIST_OWN_INCLUDE =>
  card ? LIST_OWN_INCLUDE_CARD : LIST_OWN_INCLUDE;
const listCustomInclude = (card: boolean): typeof LIST_CUSTOM_INCLUDE =>
  card ? LIST_CUSTOM_INCLUDE_CARD : LIST_CUSTOM_INCLUDE;

type ListedOwnRow = Prisma.ProductGetPayload<{
  include: typeof LIST_OWN_INCLUDE;
}>;
type ListedCustomRow = Prisma.CustomProductGetPayload<{
  include: typeof LIST_CUSTOM_INCLUDE;
}>;
type ListStore = Prisma.StoreGetPayload<{ include: { creator: true } }>;
/** Light key row of a custom product (titles only for `sort=name`). */
type LightCustomKeyRow = {
  id: string;
  created_at: Date;
  final_price: Prisma.Decimal;
  translations?: { locale: string; title: string }[];
};

/** What the product list resolved before reading rows (any mode). */
interface ListContext {
  store: ListStore;
  market: MarketContext | null;
  ownWhere: Prisma.ProductWhereInput;
  customWhere: Prisma.CustomProductWhereInput;
  isIndependent: boolean;
  creatorCategory: CollectionFilter | null;
  locale?: string;
  /**
   * `card=1`: the rows also carry what the enhanced product card reads
   * (second image; option config and compare-at price on custom rows).
   * Off = the documented payload, byte for byte.
   */
  card: boolean;
  /**
   * `card=2` of a store with the supplier_sync app: trimmed cards (no
   * variant list, `card_summary` instead). Absent or false for every other
   * store, whatever `card` value it sends.
   */
  lean?: boolean;
  /**
   * smart_search app: the ranked ids that answered the request's `search`.
   * Set only when the app handled the search; `ownWhere` / `customWhere`
   * then carry `id in` instead of the title clause. Absent for every other
   * request: the list paths below run unchanged.
   */
  search?: ProductSearchAnswer;
}

/**
 * What a trimmed card (`card=2`) reads of a product: the list include
 * without `variants` and `category`, with only the translation columns the
 * card and its option labels need.
 */
const LIST_OWN_INCLUDE_LEAN = {
  translations: {
    select: {
      locale: true,
      title: true,
      slug: true,
      variant_option_labels: true,
    },
  },
  images: LIST_OWN_INCLUDE_CARD.images,
} satisfies Prisma.ProductInclude;

/** A linked collection row as the product queries include it (M6). */
export type PublicCollectionRow = Prisma.CreatorCategoryGetPayload<{
  include: { translations: true };
}>;

/** One node of `primary_collection_path` (root -> leaf). */
export interface PublicCollectionPathNode {
  id: string;
  slug: string;
  /** M6.7: slugs root -> self (the node's `/collections/` URL). */
  path: string[];
  translations: PublicCollectionRow['translations'];
}

/** What the custom-product price helpers read; every query includes more. */
interface CustomProductPricingSource {
  pricing_type: PricingType;
  final_price: Prisma.Decimal | null;
  margin_amount?: Prisma.Decimal | null;
  selected_variants?:
    | {
        variant_id: string;
        custom_price: Prisma.Decimal | null;
        variant: ProductVariant;
      }[]
    | null;
  product: { base_price: Prisma.Decimal; variants?: ProductVariant[] | null };
}

/**
 * The promotions a storefront payload may show as a badge (M182). A
 * promotion that carries a coupon code is private (only the code or its
 * campaign link applies it) and is never listed, whatever its type. A
 * FREE_SHIPPING promotion is never a badge either: without a code nothing
 * applies it at checkout, so the badge would promise what the order does
 * not give. The filter is part of the query so a code never leaves the DB.
 */
export function publicBadgePromotionWhere(
  creatorId: string,
  now: Date,
): Prisma.PromotionWhereInput {
  return {
    creator_id: creatorId,
    level: 'CREATOR_TO_CUSTOMER',
    status: 'ACTIVE',
    starts_at: { lte: now },
    coupon_code: null,
    type: { notIn: ['COUPON', 'FREE_SHIPPING'] },
    OR: [{ expires_at: null }, { expires_at: { gte: now } }],
  };
}

@Injectable()
export class StorefrontService {
  private readonly logger = new Logger(StorefrontService.name);
  /** Last "smart search answer was cut" warning (one per minute at most). */
  private searchCappedLoggedAt = 0;

  /**
   * smart_search app: more products matched than one answer holds, so the
   * weakest matches are missing from the list. Logged only (the answer is
   * unchanged), without the search text, at most once a minute per process.
   */
  private logSearchCapped(storeId: string, answer: ProductSearchAnswer): void {
    const now = Date.now();
    if (
      now - this.searchCappedLoggedAt < 60_000 &&
      now >= this.searchCappedLoggedAt
    ) {
      return;
    }
    this.searchCappedLoggedAt = now;
    this.logger.warn(
      `Smart search of store ${storeId}: more products matched than the ${
        answer.ids.length + answer.customIds.length
      } ids one answer holds; the list was cut there`,
    );
  }
  /** Stores this process answered through the listing index (see getProducts). */
  private readonly indexedStores = new Set<string>();

  constructor(
    private prisma: PrismaService,
    private readonly storeApps: StoreAppsService,
    private readonly markets: MarketsContextService,
    private readonly marketPricing: MarketPricingService,
    private readonly taxService: TaxService,
    // M4.1 personalization app: optional and trailing (positional tests).
    // Absent = every product payload is the M4.0 one.
    @Optional() private readonly personalization?: PersonalizationService,
    // M4.2 designer app: optional and trailing (positional tests). Absent or
    // app off = no `designer` key in the product payload.
    @Optional() private readonly designerTemplates?: DesignerTemplatesService,
    // Public gate / owner preview (SPEC §3): optional and trailing. Absent
    // = status alone decides (LIVE or no status column = open).
    @Optional() private readonly gate?: StorefrontGateService,
    // M161 B6: product shipping rates for JSON-LD; optional and trailing.
    // Absent = the shipping-rates route returns no rates.
    @Optional() private readonly shipping?: ShippingService,
    // supplier_sync app: listing index (optional and trailing). Absent, or a
    // store without the app = the product list below, unchanged.
    @Optional()
    @Inject(LISTING_INDEX_PORT)
    private readonly listingIndex?: ListingIndexPort,
    // smart_search app: ranked product ids for a search text (optional and
    // trailing). Absent, a store without the app, or a null answer = the
    // title search below, unchanged.
    @Optional()
    @Inject(PRODUCT_SEARCH_PORT)
    private readonly productSearch?: ProductSearchPort,
  ) {}

  /**
   * Whether a loaded store may be served to the viewer: LIVE (or a lean
   * row without status) always; otherwise only the owner / an admin
   * (preview). Every public read below asks this once.
   */
  private async open(
    store: { id: string; status?: StoreStatus },
    viewer?: StorefrontViewer | null,
  ): Promise<boolean> {
    if (this.gate) return this.gate.allows(store, viewer);
    return store.status === undefined || store.status === StoreStatus.LIVE;
  }

  private storeNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'STOREFRONT_STORE_NOT_FOUND',
      message: 'Store not found',
    });
  }

  /**
   * Personalization app (D2/D10): whether a creator's own product gets the
   * app payload. Only asked (one cached flag) for a product that uses an
   * M4.1 feature; every other product keeps the M4.0 payload.
   */
  private async personalizationOn(
    storeId: string,
    fields: readonly PFieldDef[],
    optionConfig: unknown,
  ): Promise<boolean> {
    if (!this.personalization) return false;
    if (!usesAdvancedFields(fields) && !usesAdvancedOptionConfig(optionConfig))
      return false;
    return this.personalization.isEnabled(storeId);
  }

  /**
   * Designer app (M5.5): add-on prices of the `designer` block are base
   * amounts; in a market they are converted like every base amount (the
   * cart and orders convert them the same way). Without a rate the add-ons
   * are left out (checkout could not price them). Unchanged without a
   * market or without add-ons.
   */
  private marketizeDesignerAddons<
    T extends { addons?: { price: number }[] } | null,
  >(designer: T, market: MarketContext | null): T {
    if (!designer || !market || !designer.addons?.length) return designer;
    try {
      return {
        ...designer,
        addons: designer.addons.map((a) => ({
          ...a,
          price: this.marketPricing.convertMoney(market, a.price),
        })),
      };
    } catch {
      const { addons: _dropped, ...rest } = designer;
      return rest as T;
    }
  }

  /**
   * The storefront `personalization` block (contract §1): the
   * free-shipping threshold already in the request currency.
   */
  private async personalizationBlock(
    store: {
      id: string;
      store_type: StoreType;
      currency: string | null;
      tax_country?: string | null;
    },
    productId: string,
    market: MarketContext | null,
    /** The product's own shipping profile when already loaded (no re-resolution). */
    profile?: Parameters<PersonalizationService['freeShippingThreshold']>[4],
  ): Promise<{
    enabled: true;
    free_shipping_threshold: number | null;
    currency: string;
  }> {
    const service = this.personalization!;
    const settings = await service.settings(store.id);
    let threshold: number | null = null;
    try {
      threshold = await service.freeShippingThreshold(
        productId,
        store,
        market,
        settings,
        profile,
      );
    } catch (e) {
      // A badge must never break the product page.
      this.logger.warn(
        `Free-shipping badge of product ${productId} (store ${store.id}) failed, shown without a threshold: ${String(e)}`,
      );
      threshold = null;
    }
    let currency: string;
    if (market) {
      currency = market.currency;
    } else {
      const config = await this.prisma.platformConfig.findFirst({
        select: { default_currency: true },
      });
      currency = resolveStoreCurrency(store, config?.default_currency);
    }
    return { enabled: true, free_shipping_threshold: threshold, currency };
  }

  /**
   * b2b app (D2): the estimated tax rate (basis points) of each product -
   * the registration-country estimate the cart uses, since no destination
   * is known on a catalog page - so the web can show net prices to a
   * company without a per-buyer cache split. Null when the app is off, so
   * the catalog payload stays byte-identical; one extra rate-table query
   * per request otherwise.
   */
  private async taxRatesFor(
    store: TaxStoreFields,
    products: { tax_class_id: string | null; tax_exempt: boolean }[],
  ): Promise<number[] | null> {
    if (!(await this.storeApps.isEnabled(store.id, 'b2b'))) return null;
    const ctx = await this.taxService.contextFor(store);
    const data = await this.taxService.loadTaxData(ctx);
    const destination = { country: ctx.taxCountry };
    return products.map((p) =>
      effectiveRateBp(resolveRatesForLine(ctx, data, p, destination).rates),
    );
  }

  /**
   * Market context of a storefront read (?market=): null when the app is
   * off (every caller then runs its pre-markets code), the default market
   * when the app is on and no key was given, 404 MARKET_NOT_FOUND /
   * MARKET_NOT_LIVE for an unknown or draft key. `preview` (market-preview
   * host, `?preview=1`) lets a DRAFT market render; reads only.
   */
  private resolveMarket(
    storeId: string,
    marketKey?: string,
    preview?: boolean,
  ): Promise<MarketContext | null> {
    return preview && marketKey
      ? this.markets.resolve(storeId, marketKey, { preview: true })
      : this.markets.resolve(storeId, marketKey);
  }

  /**
   * Apply a market's prices to own products already shaped for the
   * storefront (base_price / variants[].price as numbers). Products hidden
   * in the market are dropped. Override rows are loaded in one query.
   */
  private async applyMarketPrices<
    T extends {
      id: string;
      base_price: number;
      compare_at_price?: number;
      variants: {
        id: string;
        price: number;
        price_adjustment: unknown;
        compare_at_price?: number;
      }[];
    },
  >(ctx: MarketContext, products: T[]): Promise<T[]> {
    const rows = await this.marketPricing.loadPrices(
      ctx.id,
      products.map((p) => p.id),
    );
    const out: T[] = [];
    for (const p of products) {
      const priced = this.marketPricing.priceProduct(
        ctx,
        {
          id: p.id,
          base_price: p.base_price,
          compare_at_price: p.compare_at_price ?? null,
          variants: p.variants.map((v) => ({
            id: v.id,
            price_adjustment: v.price_adjustment,
            compare_at_price: v.compare_at_price ?? null,
          })),
        },
        rows.get(p.id),
      );
      if (priced.hidden) continue;
      const byId = new Map(priced.variants.map((v) => [v.id, v]));
      out.push({
        ...p,
        base_price: priced.base_price,
        compare_at_price: priced.compare_at_price,
        variants: p.variants.map((v) => ({
          ...v,
          price: byId.get(v.id)?.price ?? v.price,
          compare_at_price: byId.get(v.id)?.compare_at_price,
        })),
      });
    }
    return out;
  }

  /**
   * Fetch ACTIVE bundles attached to either an own Product or a CustomProduct,
   * scoped to the given creator. Returns a unified shape suitable for storefront
   * rendering — translations and offers are included.
   */
  private async getBundlesForProduct(
    creatorId: string,
    opts: { productId?: string; customProductId?: string },
  ) {
    const or: Prisma.BundleWhereInput[] = [];
    if (opts.productId) {
      or.push({ products: { some: { product_id: opts.productId } } });
    }
    if (opts.customProductId) {
      or.push({
        custom_products: { some: { custom_product_id: opts.customProductId } },
      });
    }
    if (or.length === 0) return [];
    const where: Prisma.BundleWhereInput = {
      creator_id: creatorId,
      status: 'ACTIVE',
      OR: or,
    };

    return this.prisma.bundle.findMany({
      where,
      include: {
        translations: true,
        offers: {
          include: { translations: true },
          orderBy: { sort_order: 'asc' },
        },
      },
      orderBy: { updated_at: 'desc' },
    });
  }

  // Public platform metadata. platform_name (Admin → Settings → Platform Info)
  // is the single source of the platform name inherited across all apps.
  async getPlatformMeta(): Promise<{ platform_name: string }> {
    const cfg = await this.prisma.platformConfig.findFirst({
      select: { platform_name: true },
    });
    return { platform_name: cfg?.platform_name?.trim() || 'ShopsDoor' };
  }

  /**
   * M160: guest cart line titles / variant labels in the page locale. Ids
   * in, display text out (same order and length); no prices, stock or
   * market data. Only published products of the store's creator answer;
   * anything else is null. Title fallback: request locale → base language
   * → the STORE canonical language (not a market default) → en → first row.
   */
  async getCartDisplay(
    slug: string,
    dto: { locale?: string; lines: CartDisplayLine[] },
    viewer?: StorefrontViewer | null,
  ): Promise<{ items: (CartDisplayEntry | null)[] }> {
    const lines = (dto.lines ?? []).slice(0, CART_DISPLAY_MAX_LINES);
    const store = await this.prisma.store.findUnique({
      where: { slug },
      include: {
        creator: true,
        language_config: { select: { primary_locale: true } },
      },
    });
    if (!store) throw this.storeNotFound();
    if (!(await this.open(store, viewer)) || !store.creator) {
      return { items: lines.map(() => null) };
    }
    const creatorId = store.creator.id;
    const uniq = (ids: (string | null | undefined)[]) => [
      ...new Set(ids.filter((id): id is string => !!id)),
    ];
    const productIds = uniq(
      lines.filter((l) => !l.custom_product_id).map((l) => l.product_id),
    );
    const customIds = uniq(lines.map((l) => l.custom_product_id));
    const variantIds = uniq(lines.map((l) => l.variant_id));
    // Three small indexed reads; an empty id list skips its query.
    const products = productIds.length
      ? await this.prisma.product.findMany({
          where: {
            id: { in: productIds },
            creator_id: creatorId,
            status: 'PUBLISHED',
          },
          select: {
            id: true,
            translations: {
              select: {
                locale: true,
                title: true,
                variant_option_labels: true,
              },
            },
          },
        })
      : [];
    const customProducts = customIds.length
      ? await this.prisma.customProduct.findMany({
          where: {
            id: { in: customIds },
            creator_id: creatorId,
            status: 'PUBLISHED',
          },
          select: {
            id: true,
            product_id: true,
            translations: { select: { locale: true, title: true } },
            product: {
              select: {
                translations: {
                  select: {
                    locale: true,
                    title: true,
                    variant_option_labels: true,
                  },
                },
              },
            },
          },
        })
      : [];
    const variants = variantIds.length
      ? await this.prisma.productVariant.findMany({
          where: { id: { in: variantIds } },
          select: { id: true, product_id: true, options: true },
        })
      : [];
    const items = resolveCartDisplay(
      lines,
      {
        products: new Map(products.map((p) => [p.id, p] as const)),
        customProducts: new Map(customProducts.map((c) => [c.id, c] as const)),
        variants: new Map(variants.map((v) => [v.id, v] as const)),
      },
      dto.locale ?? null,
      store.language_config?.primary_locale ?? null,
    );
    return { items };
  }

  /**
   * QShot hand-off: the personalization fields of cart lines (same shape as
   * the product read: `custom_fields` via shapeFieldsForStorefront), so the
   * cart can ask for values a line arrived without. Ids in, one entry per
   * line out (same order); only published products of the store's creator
   * answer, anything else is null. A custom product answers its base
   * fields minus the creator-filled ones, plus those values (legacy shape).
   */
  async getCartFields(
    slug: string,
    dto: {
      locale?: string;
      lines: { product_id?: string; custom_product_id?: string }[];
    },
    viewer?: StorefrontViewer | null,
  ): Promise<{ items: (CartFieldsEntry | null)[] }> {
    const lines = (dto.lines ?? []).slice(0, CART_FIELDS_MAX_LINES);
    const store = await this.prisma.store.findUnique({
      where: { slug },
      include: {
        creator: true,
        language_config: { select: { primary_locale: true } },
      },
    });
    if (!store) throw this.storeNotFound();
    if (!(await this.open(store, viewer)) || !store.creator) {
      return { items: lines.map(() => null) };
    }
    const creatorId = store.creator.id;
    const uniq = (ids: (string | null | undefined)[]) => [
      ...new Set(ids.filter((id): id is string => !!id)),
    ];
    const productIds = uniq(
      lines.filter((l) => !l.custom_product_id).map((l) => l.product_id),
    );
    const customIds = uniq(lines.map((l) => l.custom_product_id));
    const fieldsInclude = {
      include: { translations: true },
      orderBy: [{ sort_order: 'asc' as const }, { id: 'asc' as const }],
    };
    const products = productIds.length
      ? await this.prisma.product.findMany({
          where: {
            id: { in: productIds },
            creator_id: creatorId,
            status: 'PUBLISHED',
          },
          select: {
            id: true,
            variant_option_config: true,
            translations: { select: { locale: true, slug: true } },
            custom_fields: fieldsInclude,
          },
        })
      : [];
    const customProducts = customIds.length
      ? await this.prisma.customProduct.findMany({
          where: {
            id: { in: customIds },
            creator_id: creatorId,
            status: 'PUBLISHED',
          },
          select: {
            id: true,
            translations: { select: { locale: true, slug: true } },
            field_values: {
              select: { custom_field_id: true, value: true, file_url: true },
            },
            product: { select: { custom_fields: fieldsInclude } },
          },
        })
      : [];
    const primary = store.language_config?.primary_locale ?? null;
    const slugOf = (rows: { locale: string; slug: string | null }[]) =>
      pickSlug(rows, dto.locale ?? null, primary);

    const ownEntries = new Map<string, CartFieldsEntry>();
    for (const p of products) {
      const appOn = await this.personalizationOn(
        store.id,
        p.custom_fields as unknown as PFieldDef[],
        p.variant_option_config,
      );
      ownEntries.set(p.id, {
        product_id: p.id,
        custom_product_id: null,
        slug: slugOf(p.translations),
        custom_fields: shapeFieldsForStorefront(p.custom_fields, appOn),
        field_values: [],
        personalization_enabled: appOn,
      });
    }
    const customEntries = new Map<string, CartFieldsEntry>();
    for (const c of customProducts) {
      const prefilled = new Set(c.field_values.map((fv) => fv.custom_field_id));
      customEntries.set(c.id, {
        product_id: null,
        custom_product_id: c.id,
        slug: slugOf(c.translations),
        // Custom products are always legacy (D2), like the product read.
        custom_fields: shapeFieldsForStorefront(
          c.product.custom_fields.filter((cf) => !prefilled.has(cf.id)),
          false,
        ),
        field_values: c.field_values,
        personalization_enabled: false,
      });
    }
    return {
      items: lines.map((l) =>
        l.custom_product_id
          ? (customEntries.get(l.custom_product_id) ?? null)
          : l.product_id
            ? (ownEntries.get(l.product_id) ?? null)
            : null,
      ),
    };
  }

  // Lightweight read so the storefront can decide caching without pulling the
  // full store payload. Defaults to enabled when the store isn't found.
  async getCacheConfig(slug: string): Promise<{ enabled: boolean }> {
    const store = await this.prisma.store.findUnique({
      where: { slug },
      select: { cache_enabled: true },
    });
    return { enabled: store?.cache_enabled ?? true };
  }

  /**
   * Public gate (SPEC §3): only a LIVE store serves its catalog. DRAFT /
   * PENDING_REVIEW / CHANGES_REQUESTED answer a "coming soon" shell, PAUSED
   * a "temporarily closed" one (both 200, no catalog), SUSPENDED and
   * unknown slugs 404. The owner / an admin (`viewer`) gets the full
   * payload of a non-LIVE store; `ownerPreview` is the explicit variant.
   */
  async getStore(
    slug: string,
    marketKey?: string,
    preview?: boolean,
    viewer?: StorefrontViewer | null,
  ) {
    // One row read serves both the gate and the full payload, so a LIVE
    // store costs exactly the queries it did before the gate existed.
    const row = await this.loadStoreRow(slug);
    if (!row || row.status === StoreStatus.SUSPENDED) {
      throw this.storeNotFound();
    }
    if (row.status !== StoreStatus.LIVE) {
      if (!(await this.open(row, viewer))) {
        return storeClosedPayload(slug, row);
      }
      // Served non-LIVE only to the owner / an admin (gate above).
      return {
        ...(await this.fullStore(slug, marketKey, preview, row, true)),
        preview: true,
      };
    }
    // Only a TEST-mode own key depends on who is looking (owner / admin
    // checkout preview), so a LIVE store costs no extra query otherwise.
    const ownerView =
      !!viewer && !!this.gate && isOwnKeyTestMode(row)
        ? await this.gate.isOwnerOrAdmin(row.id, viewer)
        : false;
    return this.fullStore(slug, marketKey, preview, row, ownerView);
  }

  /**
   * GET /storefront/:slug/preview (owner JWT or admin): the full payload
   * regardless of status, so the owner can see a DRAFT store as the public
   * will. 403 for anyone else.
   */
  async ownerPreview(
    slug: string,
    viewer: StorefrontViewer | null | undefined,
    marketKey?: string,
  ) {
    if (!viewer) {
      throw new UnauthorizedException({
        code: 'STOREFRONT_PREVIEW_UNAUTHORIZED',
        message: 'Sign in to preview this store',
      });
    }
    const forbidden = () =>
      new ForbiddenException({
        code: 'STOREFRONT_PREVIEW_FORBIDDEN',
        message: 'Only the store owner can preview this store',
      });
    if (isEditHintViewer(viewer)) {
      // The token proves ownership of one store id; it must be this slug.
      const own = await this.prisma.store.findFirst({
        where: { slug, id: viewer.store_id },
        select: { id: true },
      });
      if (!own) throw forbidden();
    } else if (viewer.role !== UserRole.ADMIN) {
      const own = await this.prisma.store.findFirst({
        where: { slug, creator: { user_id: viewer.id } },
        select: { id: true },
      });
      if (!own) throw forbidden();
    }
    const full = await this.fullStore(slug, marketKey, true, undefined, true);
    return { ...full, preview: true };
  }

  /** The store row of the public payload (null for an unknown slug). */
  private loadStoreRow(slug: string) {
    return this.prisma.store.findUnique({
      where: { slug },
      include: {
        language_config: true,
        static_pages: {
          where: { status: 'PUBLISHED' },
          include: { translations: { select: { locale: true, title: true } } },
          orderBy: { sort_order: 'asc' },
        },
        creator: {
          select: {
            display_name: true,
            avatar_url: true,
            bio: true,
            cover_url: true,
            stripe_payouts_enabled: true,
            stripe_charges_enabled: true,
            stripe_account_type: true,
          },
        },
        // Own Stripe key (INDEPENDENT): status + mode, never key material.
        stripe_keys: { select: { status: true, livemode: true } },
      },
    });
  }

  private async fullStore(
    slug: string,
    marketKey?: string,
    preview?: boolean,
    loaded?: NonNullable<
      Awaited<ReturnType<StorefrontService['loadStoreRow']>>
    >,
    // The viewer is the owner / an admin: a TEST-mode own key counts as
    // card-ready for them only (same rule as /payments/config).
    ownerView = false,
  ) {
    const store = loaded ?? (await this.loadStoreRow(slug));
    if (!store) throw this.storeNotFound();
    const themeConfig = (store.theme_config as LegacyThemeConfig | null) || {};
    const platformConfig = await this.prisma.platformConfig.findFirst();
    const taxContext = buildTaxContext(store, platformConfig);

    // Kustom readiness is read separately: the creator select above is spread
    // into the response, and the shared secret must never travel with it.
    const kustomCreator = await this.prisma.creator.findUnique({
      where: { id: store.creator_id },
      select: kustomCreatorSelect,
    });

    // Store apps in effect for this store (`{}` for a store without apps).
    const apps = await this.storeApps.storefrontApps(store.id);

    // Markets app: null when off — the payload below is then byte-identical
    // to the pre-markets one (no market/markets keys, language_config and
    // currency untouched).
    const market = await this.resolveMarket(store.id, marketKey, preview);
    const markets = market
      ? ((await this.markets.listLive(store.id)) ?? [])
      : [];

    // Builder (v2) static pages that are live. A legacy page migrated into the
    // builder is deleted from static_pages, so without this merge it silently
    // vanishes from the storefront nav (header/footer links). "Live" for v2
    // means a published snapshot exists — the status column is not consulted
    // (see getPublishedPage). On slug collision the v2 page wins because the
    // storefront page route also prefers the v2 snapshot.
    const v2StaticPages = await this.prisma.page.findMany({
      where: {
        store_id: store.id,
        type: 'STATIC',
        slug: { not: null },
        published_version_id: { not: null },
      },
      select: {
        slug: true,
        sort_order: true,
        translations: { select: { locale: true, title: true } },
      },
      orderBy: { sort_order: 'asc' },
    });
    const v2Slugs = new Set(v2StaticPages.map((p) => p.slug));
    const mergedPages = [
      ...v2StaticPages.map((p) => ({
        slug: p.slug as string,
        sort_order: p.sort_order,
        translations: p.translations
          .filter((t) => !!t.title)
          .map((t) => ({ locale: t.locale, title: t.title as string })),
      })),
      ...store.static_pages.filter((p) => !v2Slugs.has(p.slug)),
    ];

    // Consent v2 cookie page: any live visitor-facing builder page (a LANDING
    // page is not in `pages`) or a published legacy page under a known slug.
    const v2CookiePages = await this.prisma.page.findMany({
      where: cookiePageWhere(store.id),
      select: cookiePageSelect,
    });
    const cookiePageSlug = resolveCookiePageSlug(
      v2CookiePages.map((p) => p.slug),
      store.static_pages.map((p) => p.slug),
    );

    // Checkout behaviour (M5.1): the raw column never travels; the public
    // `checkout` key is added below only when the store overrides a default.
    const {
      checkout_settings: rawCheckoutSettings,
      ga4_measurement_id,
      meta_pixel_id,
      tiktok_pixel_id,
      clarity_project_id,
      gtm_container_id,
      gtm_mode,
      consent_required,
      // Server-side tracking (Meta Conversions API): the encrypted token and
      // the test event code never travel to the storefront.
      meta_capi_token: _metaCapiToken,
      meta_test_event_code: _metaTestEventCode,
      // Owner/admin-only columns (headless contract D3, PRIVATE_STORE_KEYS):
      // the owner reads them from /stores/my/store, /taxes/my/settings and
      // /mail/store/notifications, never from this public payload. The tax
      // pair still feeds `tax` above through buildTaxContext(store).
      notification_email: _notificationEmail,
      status_reason: _statusReason,
      golive_requested_at: _goliveRequestedAt,
      stripe_key_lock_until: _stripeKeyLockUntil,
      cache_enabled: _cacheEnabled,
      oss_registered: _ossRegistered,
      shipping_tax_class_id: _shippingTaxClassId,
      // M170 C: the raw policies are published only through the product
      // shipping-rates read. M178: the handling days alone also travel here
      // as `handling_days` (see below).
      merchant_policies: rawMerchantPolicies,
      ...storeRow
    } = store;
    const handlingDays = storeHandlingDays(rawMerchantPolicies);
    const checkout = publicCheckoutSettings(rawCheckoutSettings);
    // Card checkout availability. Marketplace stores need the creator able
    // to receive payout transfers (Express onboarding complete); independent
    // stores charge directly, so they need a Standard account that can take
    // charges — or their own Stripe key (OWN_KEY) being ACTIVE. Note:
    // checkout still re-checks the recipients at payment time. Computed once
    // so the M157 market narrowing below uses the same expression.
    const cardPaymentsEnabled =
      store.store_type === StoreType.INDEPENDENT
        ? isOwnKeyCardReady(store, { allowTest: ownerView }) ||
          (store.creator.stripe_account_type === 'standard' &&
            store.creator.stripe_charges_enabled)
        : // Marketplace needs an account that can receive transfers — a
          // Standard account left over from an independent phase cannot,
          // so the card option must not be offered.
          store.creator.stripe_account_type !== 'standard' &&
          store.creator.stripe_payouts_enabled;

    return {
      ...storeRow,
      // Cash on delivery is only really offered by an independent store
      // (stores/cod-policy.ts); the raw flag never travels.
      cod_enabled: effectiveCodEnabled(store),
      // Independent stores may price in their own currency; everyone else
      // shows the platform default.
      currency: resolveStoreCurrency(store, platformConfig?.default_currency),
      // Tax display settings: who taxes this store's orders, whether the
      // catalog prices include tax and the registration country the cart
      // estimates with. Rates themselves come from POST /orders/quote.
      tax: {
        pricing_mode: taxContext.pricingMode,
        display_prices_incl_tax: taxContext.displayPricesInclTax,
        country: taxContext.taxCountry,
        registrant: taxContext.registrant,
      },
      // Store type drives the storefront's product mix and checkout flow.
      store_type: store.store_type,
      // Seller of record the storefront shows (footer company details,
      // structured data): the platform operator for MARKETPLACE stores,
      // the store's own trader details for INDEPENDENT ones.
      seller_details: storeSellerDetails(store, platformConfig?.support_email),
      // Card checkout availability (see cardPaymentsEnabled above).
      card_payments_enabled: cardPaymentsEnabled,
      // Kustom Checkout availability: independent stores only, creator setup
      // complete. Same rule as GET /payments/config's kustomEnabled.
      kustom_enabled: isKustomEnabledForStore({
        store_type: store.store_type,
        is_active: store.is_active,
        creator: kustomCreator,
        currency: resolveStoreCurrency(store, platformConfig?.default_currency),
      }),
      // Enabled store apps keyed by app key; always present (`{}` when none)
      // so the storefront payload has a stable shape.
      apps,
      // Checkout behaviour overrides — only present when non-default.
      ...(checkout ? { checkout } : {}),
      // M178: handling days of the merchant policies, only when configured.
      // The storefront adds them to a shipping method's transit days so the
      // customer sees one total delivery time.
      ...(handlingDays ? { handling_days: handlingDays } : {}),
      // Tracking + cookie consent (3.9): public vendor ids only. The
      // storefront renders the cookie banner when at least one id is set.
      tracking: {
        ga4_measurement_id: ga4_measurement_id ?? null,
        meta_pixel_id: meta_pixel_id ?? null,
        tiktok_pixel_id: tiktok_pixel_id ?? null,
        // Microsoft Clarity: the storefront loads it only after an explicit
        // "accept", even when consent_required is false.
        clarity_project_id: clarity_project_id ?? null,
        // Google Tag Manager (M188): always marketing-gated on the
        // storefront; preview = only browsers that opened the store with
        // ?gtm_preview=1. The id is published only while the mode is on.
        gtm_container_id:
          gtm_container_id && gtm_mode !== 'off' ? gtm_container_id : null,
        gtm_mode:
          gtm_container_id && (gtm_mode === 'preview' || gtm_mode === 'live')
            ? gtm_mode
            : 'off',
        consent_required,
      },
      pages: mergedPages,
      // Slug of the store's published cookie page, or null (consent v2).
      cookie_page_slug: cookiePageSlug,
      // New theme system: storefront resolves the registry by theme_key and
      // merges theme_customizations on top.
      theme_key: store.theme_key || 'minimal',
      theme_customizations: store.theme_customizations || {},
      // Legacy theme object — retained until the storefront fully migrates to
      // the registry-based system. Reads from theme_config (the old freeform JSON).
      theme: {
        // Null when the creator hasn't set an explicit brand colour, so the
        // storefront can fall back to the active theme's tokens (driven by
        // theme_key) instead of a hard-coded blue that masks theme switches.
        primaryColor: themeConfig.primaryColor || null,
        secondaryColor: themeConfig.secondaryColor || null,
        fontFamily: themeConfig.fontFamily || undefined,
        typography: themeConfig.typography || {},
        header: themeConfig.header || {},
        templateId: themeConfig.templateId || 'default',
        socials: themeConfig.socials || {},
        contact: themeConfig.contact || {},
        // M166 F: other keys unchanged; `brandName` trimmed, capped, string only.
        seo: sanitizeThemeSeo(themeConfig.seo),
        translations: themeConfig.translations || {},
        // Per-page hero/banner settings for the products listing and collection
        // pages. Freeform config — the storefront reads `products` / `collections`
        // sub-objects (enabled, image_url, height, overlay, show_count).
        hero: themeConfig.hero || {},
        // Account pages (login / register / password reset) background;
        // whitelisted here because theme_config is freeform.
        auth: sanitizeAuthPagesConfig(themeConfig.auth),
      },
      // With a market: the market's currency and locales override the
      // store-level ones so every page reading language_config.primary_locale
      // becomes market-aware (M1-DESIGN D3), plus the market routes.
      ...(market
        ? {
            currency: market.currency,
            language_config: {
              ...store.language_config,
              primary_locale: market.defaultLocale,
              secondary_locales: market.locales,
            },
            kustom_enabled:
              isKustomEnabledForStore({
                store_type: store.store_type,
                is_active: store.is_active,
                creator: kustomCreator,
                currency: market.currency,
              }) && marketAllowsMethod(market, 'kustom'),
            // M157: a market may narrow the store's methods. Re-stated only
            // when the market has the setting, so every other payload stays
            // byte-identical (a re-stated key keeps its original position).
            ...(market.paymentMethods != null
              ? {
                  card_payments_enabled:
                    cardPaymentsEnabled && marketAllowsMethod(market, 'card'),
                  cod_enabled:
                    effectiveCodEnabled(store) &&
                    marketAllowsMethod(market, 'cod'),
                }
              : {}),
            market: toMarketRoute(market),
            markets,
          }
        : {}),
    };
  }

  /**
   * Resolve the collection filter of the product list to `{ id, match_rule,
   * match_tags }`, or null when nothing should match. `creator_category_id`
   * (M6.4) looks the collection up by id within the store's creator and
   * accepts PUBLIC and INTERNAL rows; it wins over the slug. The slug form is
   * what storefront URLs use, so it refuses INTERNAL labels (M6.3).
   */
  private async resolveCollectionFilter(
    creatorId: string,
    filters: { creator_category?: string; creator_category_id?: string },
  ): Promise<CollectionFilter | null> {
    const select = {
      id: true,
      match_rule: true,
      match_tags: true,
      is_active: true,
      visibility: true,
    } as const;
    // Query values arrive unvalidated (a repeated key is an array): anything
    // that is not a plain string — or, for the id, not uuid-shaped — matches
    // nothing instead of reaching Prisma and failing the request.
    if (filters.creator_category_id) {
      const id = filters.creator_category_id;
      if (typeof id !== 'string' || !UUID_RE.test(id)) return null;
      const cc = await this.prisma.creatorCategory.findFirst({
        where: { id, creator_id: creatorId },
        select,
      });
      return collectionFilterFrom(cc, { allowInternal: true });
    }
    if (filters.creator_category) {
      const raw = filters.creator_category;
      if (typeof raw !== 'string') return null;
      const cc = await findBySlugTolerant(raw, (slug) =>
        this.prisma.creatorCategory.findFirst({
          where: { creator_id: creatorId, slug },
          select,
        }),
      );
      return collectionFilterFrom(cc, { allowInternal: false });
    }
    return null;
  }

  async getProducts(
    slug: string,
    filters: {
      // Raw query values, normalised by normalizeListQuery (never a 400).
      // Without `page` and `limit` the full list is served as before.
      page?: unknown;
      limit?: unknown;
      sort?: unknown;
      category_id?: string;
      creator_category?: string;
      // M6.4: collection id (uuid). Reached only from the builder
      // "collection products" section, so INTERNAL labels are allowed here.
      // When both are sent the id wins.
      creator_category_id?: string;
      search?: string;
      locale?: string;
      // Opt-in product card data; only the exact value '1' counts.
      card?: unknown;
      // Opt-in shopper filters and facet counts (product-list-facets.ts).
      // All absent = the list below, unchanged.
      collection?: unknown;
      type?: unknown;
      color?: unknown;
      size?: unknown;
      price_min?: unknown;
      price_max?: unknown;
      in_stock?: unknown;
      facets?: unknown;
    },
    marketKey?: string,
    preview?: boolean,
    viewer?: StorefrontViewer | null,
  ) {
    const query = normalizeListQuery(filters);
    const store = await this.prisma.store.findUnique({
      where: { slug },
      include: { creator: true },
    });
    if (!store) throw this.storeNotFound();
    // Closed store (SPEC §3): nothing listed unless the owner / admin
    // previews (same shape as an empty catalog).
    if (!(await this.open(store, viewer))) return emptyListResult(query);

    const market = await this.resolveMarket(store.id, marketKey, preview);

    // supplier_sync app (listing index). No query and no await: a field
    // test, a comparison on the loaded row and one lookup in the app rows
    // that resolveMarket has just read into the StoreApps cache. False for
    // every store without the app, and every branch below starts with it.
    const indexed =
      this.listingIndex !== undefined &&
      store.store_type === StoreType.INDEPENDENT &&
      this.storeApps.peekEnabled(store.id, SUPPLIER_SYNC_APP_KEY);
    // Visibility of a gate that flips off (app switched off, or its cached
    // rows dropped between the read and the peek): such a store is back on
    // the unbounded in-memory list. In-process set, empty unless a store
    // was served through the index; no query, no await.
    if (indexed) this.indexedStores.add(store.id);
    else if (
      this.indexedStores.size > 0 &&
      this.indexedStores.delete(store.id)
    ) {
      this.logger.warn(
        `Product list of store ${store.id}: the supplier_sync gate is off for this request (app off or app rows not cached); the list is answered by the in-memory path`,
      );
    }

    // Resolve the requested collection (by id or slug) up front so the same
    // filter applies to both the own-products and custom-products queries.
    const requested = Boolean(
      filters.creator_category_id || filters.creator_category,
    );
    const creatorCategory = requested
      ? await this.resolveCollectionFilter(store.creator.id, filters)
      : null;
    // Unknown, inactive or (for the slug filter) INTERNAL collection —
    // return nothing, like an inactive one.
    if (requested && !creatorCategory) return emptyListResult(query);

    // Independent stores sell the creator's own products only — never list
    // custom products (provider resells) on their storefront.
    const isIndependent = store.store_type === StoreType.INDEPENDENT;

    // smart_search app (ids first). The gate costs no query: a field test,
    // the search text and one lookup in the app rows resolveMarket has just
    // read into the StoreApps cache. Null (app off, no port, index not
    // ready, nothing matched, any failure inside the port) = the title
    // search below, exactly as before. With an answer the title clause is
    // REPLACED by `id in`: the ids only narrow the list, every other
    // condition (status, market, collection) still decides what is listed.
    let smart =
      this.productSearch !== undefined &&
      filters.search &&
      this.storeApps.peekEnabled(store.id, SMART_SEARCH_APP_KEY)
        ? await this.productSearch.match({
            storeId: store.id,
            search: filters.search,
            locale: filters.locale,
            includeCustom: !isIndependent,
            // Stage 2: near results only where they can be labelled and
            // keep their place: a paged list in relevance order. A later
            // page only repeats the near tail its first page was given.
            ...(query.mode === 'paged' && !query.sort
              ? { near: true, ...(query.offset > 0 ? { nearKnown: true } : {}) }
              : {}),
          })
        : null;
    if (smart?.capped) this.logSearchCapped(store.id, smart);
    // Stage 2: no word matched and only near results came back. The title
    // search of stage 1 would have run here; it is kept whenever it finds
    // something (decided below, once both wheres are complete).
    const nearOnly = smart?.meta.near_only === true;

    // Creator's own products (creator_id set on Product)
    const ownWhere: Prisma.ProductWhereInput = {
      creator_id: store.creator.id,
      status: 'PUBLISHED',
    };
    if (filters.category_id) ownWhere.category_id = filters.category_id;
    if (smart) {
      ownWhere.id = { in: smart.ids };
    } else if (filters.search) {
      ownWhere.translations = {
        some: { title: { contains: filters.search, mode: 'insensitive' } },
      };
    }
    if (creatorCategory) {
      if (creatorCategory.match_rule === 'TAGS') {
        // Linked to any of the listed INTERNAL rows (tags); an empty rule
        // lists nothing.
        if (!creatorCategory.match_tags.length) return emptyListResult(query);
        Object.assign(
          ownWhere,
          tagRuleProductWhere(creatorCategory.match_tags),
        );
      } else {
        ownWhere.creator_categories = {
          some: { creator_category_id: creatorCategory.id },
        };
      }
    }
    if (market) {
      // Products the creator switched off in this market are not listed.
      ownWhere.NOT = {
        market_prices: {
          some: { market_id: market.id, variant_id: null, available: false },
        },
      };
      // No rate (fixed rule): only products with a manual override can be
      // priced, so the others are excluded here already (exact counts);
      // applyMarketPrices below still drops anything unpriceable.
      if (market.rate == null) {
        ownWhere.market_prices = {
          some: {
            market_id: market.id,
            variant_id: null,
            price: { not: null },
          },
        };
      }
    }

    // Custom products (creator took a provider product and added their design)
    const customWhere: Prisma.CustomProductWhereInput = {
      creator_id: store.creator.id,
      status: 'PUBLISHED',
    };
    if (filters.category_id) {
      customWhere.product = { category_id: filters.category_id };
    }
    if (smart) {
      customWhere.id = { in: smart.customIds };
    } else if (filters.search) {
      customWhere.translations = {
        some: { title: { contains: filters.search, mode: 'insensitive' } },
      };
    }
    if (creatorCategory) {
      if (creatorCategory.match_rule === 'TAGS') {
        // Custom products link to tags (INTERNAL rows) directly, like a
        // manual collection — never through the base provider product.
        Object.assign(
          customWhere,
          tagRuleCustomProductWhere(creatorCategory.match_tags),
        );
      } else {
        // Manual collections link the CustomProduct directly via
        // CustomProductCreatorCategory — not the underlying base Product.
        customWhere.creator_categories = {
          some: { creator_category_id: creatorCategory.id },
        };
      }
    }

    if (nearOnly && filters.search) {
      // The same conditions with the title clause of stage 1 in place of
      // the near ids. A hit means stage 1 has an answer: it is given, as it
      // was before stage 2, whatever the embedder's state. Related products
      // only replace an empty result.
      const title = { contains: filters.search, mode: 'insensitive' as const };
      const ownTitle: Prisma.ProductWhereInput = {
        ...ownWhere,
        translations: { some: { title } },
      };
      delete ownTitle.id;
      const customTitle: Prisma.CustomProductWhereInput = {
        ...customWhere,
        translations: { some: { title } },
      };
      delete customTitle.id;
      const hit =
        (await this.prisma.product.count({ where: ownTitle, take: 1 })) > 0 ||
        (!isIndependent &&
          (await this.prisma.customProduct.count({
            where: customTitle,
            take: 1,
          })) > 0);
      if (hit) {
        smart = null;
        delete ownWhere.id;
        ownWhere.translations = ownTitle.translations;
        delete customWhere.id;
        customWhere.translations = customTitle.translations;
      }
    }

    const ctx: ListContext = {
      store,
      market,
      ownWhere,
      customWhere,
      isIndependent,
      creatorCategory,
      locale: filters.locale,
      card: filters.card === '1',
      ...(indexed && filters.card === '2' ? { lean: true } : {}),
      ...(smart ? { search: smart } : {}),
    };
    // Shopper filters / facet counts: a separate path, taken only when one
    // of its parameters is present.
    const facetQuery = normalizeFacetQuery(filters);
    // Store with the supplier_sync app: filters, counts and order from the
    // listing index, and a capped unpaged list.
    if (indexed) return this.listIndexedStore(query, ctx, facetQuery, filters);
    if (facetQuery.engaged) {
      return this.listProductsFaceted(query, ctx, facetQuery);
    }
    if (query.mode !== 'all') return this.listProductsWindow(query, ctx);

    const [ownProducts, customProducts] = await Promise.all([
      this.prisma.product.findMany({
        where: ownWhere,
        include: listOwnInclude(ctx.card),
        orderBy: { created_at: 'desc' },
      }),
      isIndependent
        ? Promise.resolve<ListedCustomRow[]>([])
        : this.prisma.customProduct.findMany({
            where: customWhere,
            include: listCustomInclude(ctx.card),
            orderBy: { created_at: 'desc' },
          }),
    ]);

    const listed = await this.shapeListedProducts(
      store,
      market,
      ownProducts,
      customProducts,
      ctx.card,
      ctx.locale,
    );

    // A MANUAL collection lists its products in the creator's drag order
    // (link sort_order, one index space for own + custom), newest first on
    // ties. TAGS collections and plain lists keep own-then-custom by date.
    // The storefront sorts client-side for its explicit sort options.
    // smart_search answered the search: best match first instead (the sort
    // is stable, so rows keep the order above on equal rank).
    if (smart) {
      const rankOf = (p: { id: string }) =>
        smart.rank.get(p.id) ?? Number.MAX_SAFE_INTEGER;
      return [...listed].sort((a, b) => rankOf(a) - rankOf(b));
    }
    if (creatorCategory?.match_rule === 'MANUAL' && listed.length > 1) {
      return this.sortByManualOrder(
        creatorCategory.id,
        listed,
        ownProducts,
        customProducts,
      );
    }
    return listed;
  }

  /**
   * Shape loaded list rows for the storefront: own then custom, with
   * market prices, personalization shaping, promotions and (b2b app)
   * `tax_rate_bp`. Shared by the full list and the windowed modes, so an
   * item is the same object whichever mode served it.
   */
  private async shapeListedProducts(
    store: ListStore,
    market: MarketContext | null,
    ownProducts: ListedOwnRow[],
    customProducts: ListedCustomRow[],
    card = false,
    /** M159: request locale; option labels of other locales are dropped. */
    locale?: string,
  ) {
    // Vendor (provider) exposure is an opt-in marketplace-only setting.
    const showVendor = this.showVendor(store);

    const mappedCustom = customProducts.map((cp) => {
      const variants = this.computeVariants(cp);
      const displayPrice = this.computeDisplayPrice(cp, variants);
      const optionLabelRows = card
        ? labelRowsForLocale(customLabelRows(cp), locale)
        : [];

      return {
        id: cp.id,
        base_price: displayPrice,
        // The provider's stock of the base product (shared by every store
        // reselling it), with the own-product semantics: counted only when
        // track_inventory is true; variants carry their own `stock`. With
        // variants the number is the sum of the listed ones (effective-stock).
        track_inventory: cp.product.track_inventory,
        stock_quantity: effectiveProductStock(
          cp.product,
          this.customSourceVariants(cp),
        ),
        status: cp.status,
        translations: cp.translations,
        images:
          cp.mockup_images.length > 0
            ? cp.mockup_images.map((img) => ({
                url: img.url,
                alt_text: null,
                sort_order: img.sort_order,
              }))
            : cp.product.images,
        variants,
        category: cp.product.category,
        pricing_type: cp.pricing_type,
        vendor: showVendor ? (cp.product.provider ?? null) : null,
        _type: 'custom_product' as const,
        // `card=1` only: what an own row already carries, with the values
        // of the product page (base product).
        ...(card
          ? {
              variant_option_config: shapeOptionConfigForStorefront(
                cp.product.variant_option_config,
                false,
              ),
              compare_at_price: cp.product.compare_at_price
                ? Number(cp.product.compare_at_price)
                : undefined,
            }
          : {}),
        // M159 (`card=1`, only when the base product has labels for the
        // locale): the base product's label rows for the card model.
        ...(optionLabelRows.length > 0
          ? { option_label_translations: optionLabelRows }
          : {}),
      };
    });

    // Normalize own products too (Decimal → Number)
    // cost_price is a merchant-only margin input; never serve it publicly.
    const mappedOwn = ownProducts.map(
      ({ cost_price: _costPrice, external_ref: _externalRef, ...p }) => ({
        ...withoutFeedFields(p),
        // M159: only the request locale's option labels.
        translations: trimLabelRows(p.translations, locale),
        // Variant sales never touch the product row: serve the sum of the
        // variants when they all carry a number (effective-stock).
        stock_quantity: effectiveProductStock(p, p.variants),
        base_price: Number(p.base_price),
        compare_at_price: p.compare_at_price
          ? Number(p.compare_at_price)
          : undefined,
        variants: (p.variants || []).map((v) => ({
          ...publicVariant(v),
          price: Number(p.base_price) + Number(v.price_adjustment || 0),
          compare_at_price: v.compare_at_price
            ? Number(v.compare_at_price)
            : undefined,
          stock: v.stock_quantity ?? 999,
        })),
      }),
    );

    // Fetch all active creator promotions (public badges only) for display
    const allPromos = await this.prisma.promotion.findMany({
      where: publicBadgePromotionWhere(store.creator.id, new Date()),
      include: { translations: true },
    });

    // Attach matching promotions to each product
    const attachPromos = (productId: string) =>
      allPromos
        .filter((p) => {
          const conds = p.conditions as PromotionConditions | null;
          if (!conds?.product_ids?.length) return true;
          return conds.product_ids.includes(productId);
        })
        .map((p) => ({
          id: p.id,
          type: p.type,
          value: Number(p.value),
          translations: p.translations,
        }));

    const ownPriced = market
      ? await this.applyMarketPrices(market, mappedOwn)
      : mappedOwn;
    // Personalization app (C36): with the app off, stored card config is
    // not exposed (`valueMeta` removed, `card` shown as `text`). Products
    // without it are returned as they are.
    const listingAppOn =
      !!this.personalization &&
      ownPriced.some((p) =>
        usesAdvancedOptionConfig(p.variant_option_config),
      ) &&
      (await this.personalization.isEnabled(store.id));
    const ownListed = listingAppOn
      ? ownPriced
      : ownPriced.map((p) =>
          usesAdvancedOptionConfig(p.variant_option_config)
            ? {
                ...p,
                variant_option_config: shapeOptionConfigForStorefront(
                  p.variant_option_config,
                  false,
                ) as typeof p.variant_option_config,
              }
            : p,
        );

    const ownWithPromos = ownListed.map((p) => ({
      ...p,
      promotions: attachPromos(p.id),
    }));
    const customWithPromos = mappedCustom.map((p) => ({
      ...p,
      promotions: attachPromos(p.id),
    }));

    // b2b app: `tax_rate_bp` per product (own, then custom), app on only.
    const rates = await this.taxRatesFor(store, [
      ...ownWithPromos.map((p) => ({
        tax_class_id: p.tax_class_id,
        tax_exempt: p.tax_exempt,
      })),
      ...customProducts.map((cp) => ({
        tax_class_id: cp.product.tax_class_id,
        tax_exempt: cp.product.tax_exempt,
      })),
    ]);
    const ownCount = ownWithPromos.length;
    const listed = rates
      ? [
          ...ownWithPromos.map((p, i) => ({ ...p, tax_rate_bp: rates[i] })),
          ...customWithPromos.map((p, i) => ({
            ...p,
            tax_rate_bp: rates[ownCount + i],
          })),
        ]
      : [...ownWithPromos, ...customWithPromos];

    return listed;
  }

  /**
   * `limit` and `page` modes of the product list: one algorithm.
   *
   * 1. Light keys per source (`id`, `created_at`, stored price; titles for
   *    `sort=name`). Orders the database can express read only `offset +
   *    limit` keys per source; a MANUAL collection's default order and
   *    `sort=name` scan the matching keys (their order is not a Prisma
   *    orderBy: one index space across two link tables, a to-many title).
   * 2. Merge both sources in memory with the order's comparator (total:
   *    every comparator ends on kind + id) and cut the window.
   * 3. Hydrate the window ids only (same where, same includes), shape them
   *    through the shared pipeline and emit them in window order. A row
   *    that disappeared in between is dropped, never replaced.
   * `total` (paged only) is the true match count of the same where.
   */
  private async listProductsWindow(q: WindowQuery, ctx: ListContext) {
    const { ownWhere, customWhere, isIndependent } = ctx;
    const { offset, limit, sort } = q;
    const take = offset + limit;
    // smart_search answered the search and the shopper chose no order: best
    // match first (also inside a MANUAL collection). Like the drag order it
    // is not a Prisma orderBy, so the matching keys are scanned; `id in`
    // bounds them to the port's answer.
    const relevance = !sort ? ctx.search?.rank : undefined;
    const manual =
      !relevance && !sort && ctx.creatorCategory?.match_rule === 'MANUAL';
    const byName = sort === 'name';
    const paged = q.mode === 'paged';

    let keys: ListKey[];
    let comparator: ListComparator;
    let total = 0;
    if (manual || byName || relevance) {
      const locale = listLocale(ctx.locale);
      const titles = byName
        ? { translations: { select: { locale: true, title: true } } }
        : {};
      const [own, custom] = await Promise.all([
        this.prisma.product.findMany({
          where: ownWhere,
          select: { id: true, created_at: true, base_price: true, ...titles },
        }),
        isIndependent
          ? Promise.resolve<LightCustomKeyRow[]>([])
          : this.prisma.customProduct.findMany({
              where: customWhere,
              select: {
                id: true,
                created_at: true,
                final_price: true,
                ...titles,
              },
            }),
      ]);
      const title = (row: object) =>
        byName
          ? titleFor(
              (row as { translations: { locale: string; title: string }[] })
                .translations,
              locale,
            )
          : undefined;
      keys = [
        ...own.map((r) => ({
          kind: 'p' as const,
          id: r.id,
          created_at: r.created_at,
          price: Number(r.base_price),
          title: title(r),
        })),
        ...custom.map((r) => ({
          kind: 'cp' as const,
          id: r.id,
          created_at: r.created_at,
          price: Number(r.final_price),
          title: title(r),
        })),
      ];
      total = keys.length;
      comparator = relevance
        ? compareRelevance(relevance)
        : manual
          ? compareManual(
              await this.manualSortOrders(
                ctx.creatorCategory!.id,
                custom.length > 0,
              ),
            )
          : compareName(locale);
    } else {
      const [own, custom, ownCount, customCount] = await Promise.all([
        this.prisma.product.findMany({
          where: ownWhere,
          select: { id: true, created_at: true, base_price: true },
          orderBy: sourceOrderBy(sort, 'base_price'),
          take,
        }),
        isIndependent
          ? Promise.resolve<LightCustomKeyRow[]>([])
          : this.prisma.customProduct.findMany({
              where: customWhere,
              select: { id: true, created_at: true, final_price: true },
              orderBy: sourceOrderBy(sort, 'final_price'),
              take,
            }),
        paged ? this.prisma.product.count({ where: ownWhere }) : 0,
        paged && !isIndependent
          ? this.prisma.customProduct.count({ where: customWhere })
          : 0,
      ]);
      keys = [
        ...own.map((r) => ({
          kind: 'p' as const,
          id: r.id,
          created_at: r.created_at,
          price: Number(r.base_price),
        })),
        ...custom.map((r: LightCustomKeyRow) => ({
          kind: 'cp' as const,
          id: r.id,
          created_at: r.created_at,
          price: Number(r.final_price),
        })),
      ];
      total = ownCount + customCount;
      comparator =
        sort === 'newest'
          ? compareTail
          : sort === 'price_asc' || sort === 'price_desc'
            ? comparePrice(sort === 'price_asc' ? 'asc' : 'desc')
            : compareDefault;
    }

    keys.sort(comparator);
    const window = keys.slice(offset, offset + limit);
    const items = window.length
      ? await this.hydrateListWindow(window, ctx)
      : [];
    return paged
      ? {
          ...toProductsPage(q, items, total),
          ...searchMetaOf(ctx, items, total),
        }
      : items;
  }

  /**
   * The list with shopper filters and / or facet counts (opt-in, see
   * product-list-facets.ts). Every mode, one algorithm:
   *
   * 1. Light rows of every product of the base list (same where as the
   *    other paths): price, stock, variant options, category, collection
   *    links; titles only for `sort=name`. One read per source, plus one
   *    market price read, the store's public collections and the listed
   *    categories (labels) when they are needed. No per-product query.
   * 2. Filter and count in memory, order with the comparators of the
   *    windowed modes (price = the listed price, market price included),
   *    cut the window.
   * 3. Hydrate the window ids through the shared pipeline, so an item is
   *    the same object as on the other paths.
   * `all` answers the filtered plain array, `limit` its first N, `paged`
   * the page plus `facets` when `facets=1`.
   */
  private async listProductsFaceted(
    q: ReturnType<typeof normalizeListQuery>,
    ctx: ListContext,
    fq: FacetQuery,
  ) {
    const { ownWhere, customWhere, isIndependent, market } = ctx;
    const sort = q.mode === 'all' ? undefined : q.sort;
    const byName = sort === 'name';
    const locale = listLocale(ctx.locale);
    const variantSelect = {
      id: true,
      options: true,
      stock_quantity: true,
      price_adjustment: true,
      compare_at_price: true,
      is_active: true,
    } as const;
    const links = { select: { creator_category_id: true } } as const;
    const titles = { select: { locale: true, title: true } } as const;
    // M159: facet labels in the shopper's language (only when facets are
    // answered); values stay canonical.
    const withLabels = !!locale && fq.facets && q.mode === 'paged';
    const labelLocales: string[] = locale
      ? [...new Set([locale, locale.split(/[-_]/)[0]])]
      : [];
    const labelRows = {
      where: { locale: { in: labelLocales } },
      select: { locale: true, variant_option_labels: true },
    } satisfies Prisma.ProductTranslationFindManyArgs;
    const ownTranslations =
      byName && withLabels
        ? {
            select: { locale: true, title: true, variant_option_labels: true },
          }
        : byName
          ? titles
          : withLabels
            ? labelRows
            : null;

    const [own, custom] = await Promise.all([
      this.prisma.product.findMany({
        where: ownWhere,
        select: {
          id: true,
          created_at: true,
          base_price: true,
          compare_at_price: true,
          track_inventory: true,
          stock_quantity: true,
          category_id: true,
          variant_option_config: true,
          variants: { where: { is_active: true }, select: variantSelect },
          creator_categories: links,
          ...(ownTranslations ? { translations: ownTranslations } : {}),
        },
      }),
      isIndependent
        ? Promise.resolve([])
        : this.prisma.customProduct.findMany({
            where: customWhere,
            select: {
              id: true,
              created_at: true,
              final_price: true,
              pricing_type: true,
              margin_amount: true,
              selected_variants: {
                select: {
                  variant_id: true,
                  custom_price: true,
                  variant: { select: variantSelect },
                },
              },
              product: {
                select: {
                  base_price: true,
                  track_inventory: true,
                  stock_quantity: true,
                  category_id: true,
                  variant_option_config: true,
                  variants: {
                    where: { is_active: true },
                    select: variantSelect,
                  },
                  ...(withLabels ? { translations: labelRows } : {}),
                },
              },
              creator_categories: links,
              ...(byName ? { translations: titles } : {}),
            },
          }),
    ]);

    const titleOf = (row: object) =>
      byName
        ? titleFor(
            (row as { translations?: { locale: string; title: string }[] })
              .translations ?? [],
            locale,
          )
        : undefined;

    const labelsOf = (row: object) =>
      labelsForLocale(
        (row as { translations?: LabelRow[] }).translations ?? [],
        locale,
      );

    // Own products: market price (one read); hidden ones are dropped as in
    // applyMarketPrices.
    const marketRows = market
      ? await this.marketPricing.loadPrices(
          market.id,
          own.map((p) => p.id),
        )
      : null;
    const rows: FacetRow[] = [];
    for (const p of own) {
      let price = Number(p.base_price);
      if (market) {
        const priced = this.marketPricing.priceProduct(
          market,
          {
            id: p.id,
            base_price: price,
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
          marketRows?.get(p.id),
        );
        if (priced.hidden) continue;
        price = priced.base_price;
      }
      rows.push(
        toFacetRow({
          kind: 'p',
          id: p.id,
          created_at: p.created_at,
          price,
          title: titleOf(p),
          category_id: p.category_id,
          links: p.creator_categories.map((l) => l.creator_category_id),
          track_inventory: p.track_inventory,
          stock_quantity: p.stock_quantity,
          variants: p.variants,
          variant_option_config: p.variant_option_config,
          optionLabels: withLabels ? labelsOf(p) : null,
        }),
      );
    }
    for (const cp of custom) {
      const source = cp as unknown as CustomProductPricingSource;
      const variants = this.customSourceVariants(source);
      const price = this.computeDisplayPrice(
        source,
        this.computeVariants(source),
      );
      rows.push(
        toFacetRow({
          kind: 'cp',
          id: cp.id,
          created_at: cp.created_at,
          price,
          title: titleOf(cp),
          category_id: cp.product.category_id,
          links: cp.creator_categories.map((l) => l.creator_category_id),
          track_inventory: cp.product.track_inventory,
          stock_quantity: effectiveProductStock(cp.product, variants),
          variants,
          variant_option_config: cp.product.variant_option_config,
          optionLabels: withLabels ? labelsOf(cp.product) : null,
        }),
      );
    }

    const { filters } = fq;
    const withFacets = fq.facets && q.mode === 'paged';
    const [collections, categories] = await Promise.all([
      withFacets || filters.collection.length > 0
        ? this.facetCollections(ctx.store.creator.id, locale)
        : Promise.resolve<FacetCollection[]>([]),
      withFacets || filters.type.length > 0
        ? this.facetCategories(rows, locale)
        : Promise.resolve<FacetCategory[]>([]),
    ]);

    const { matched, facets } = runFacets(
      { rows, filters, collections, categories },
      withFacets,
    );

    // smart_search answered the search, no chosen order: best match first.
    const relevance = !sort ? ctx.search?.rank : undefined;
    const manual =
      !relevance && !sort && ctx.creatorCategory?.match_rule === 'MANUAL';
    const comparator: ListComparator = relevance
      ? compareRelevance(relevance)
      : manual
        ? compareManual(
            await this.manualSortOrders(
              ctx.creatorCategory!.id,
              matched.some((r) => r.kind === 'cp'),
            ),
          )
        : byName
          ? compareName(locale)
          : sort === 'newest'
            ? compareTail
            : sort === 'price_asc' || sort === 'price_desc'
              ? comparePrice(sort === 'price_asc' ? 'asc' : 'desc')
              : compareDefault;
    const keys: ListKey[] = matched.map((r) => ({
      kind: r.kind,
      id: r.id,
      created_at: r.created_at,
      price: r.price,
      title: r.title,
    }));
    keys.sort(comparator);
    const window =
      q.mode === 'all' ? keys : keys.slice(q.offset, q.offset + q.limit);
    const items = window.length
      ? await this.hydrateListWindow(window, ctx)
      : [];
    if (q.mode !== 'paged') return items;
    return {
      ...toProductsPage(q, items, keys.length),
      ...searchMetaOf(ctx, items, keys.length),
      ...(facets ? { facets } : {}),
    };
  }

  /** Active public collections of the creator, labelled in `locale`. */
  private async facetCollections(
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

  /** The platform categories the listed rows use, labelled in `locale`. */
  private async facetCategories(
    rows: FacetRow[],
    locale?: string,
  ): Promise<FacetCategory[]> {
    const ids = [
      ...new Set(
        rows.map((r) => r.category_id).filter((x): x is string => !!x),
      ),
    ];
    if (!ids.length) return [];
    const cats = await this.prisma.category.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        slug: true,
        translations: { select: { locale: true, name: true } },
      },
    });
    return cats.map((c) => ({
      id: c.id,
      slug: c.slug,
      label: pickName(c.translations, locale) || c.slug,
    }));
  }

  /**
   * Product list of a store with the supplier_sync app (the only caller is
   * the `indexed` branch of getProducts).
   *
   * - The unpaged list (no `page`, no `limit`) answers its first N items
   *   (the store's cap), still a plain array in the same order.
   * - With filters or `facets=1` the listing index answers total, page ids
   *   and facet counts in SQL; the page is then hydrated live like every
   *   other list. When the index cannot answer (not built / not READY) the
   *   in-memory path runs, as for a store without the app.
   */
  private async listIndexedStore(
    query: ReturnType<typeof normalizeListQuery>,
    ctx: ListContext,
    fq: FacetQuery,
    filters: { category_id?: unknown; search?: unknown },
  ) {
    const port = this.listingIndex!;
    const q: WindowQuery =
      query.mode === 'all'
        ? {
            mode: 'limit',
            offset: 0,
            limit: await port.unpagedCap(ctx.store.id),
          }
        : query;
    if (!fq.engaged) return this.listProductsWindow(q, ctx);
    const answer = await port.list({
      storeId: ctx.store.id,
      creatorId: ctx.store.creator.id,
      market: ctx.market,
      baseCollection: ctx.creatorCategory,
      categoryId: filters.category_id,
      // smart_search answered the search: its ranked ids replace the title
      // pattern (never both), as in ownWhere.
      ...(ctx.search
        ? { searchIds: ctx.search.ids }
        : { search: filters.search }),
      locale: ctx.locale,
      query: q,
      facetQuery: fq,
    });
    if (!answer) return this.listProductsFaceted(q, ctx, fq);
    return this.finishIndexedList(q, ctx, answer);
  }

  /** The tail of listProductsFaceted on the index's answer. */
  private async finishIndexedList(
    q: WindowQuery,
    ctx: ListContext,
    answer: ListingIndexAnswer,
  ) {
    const window: ListKey[] = answer.ids.map((id) => ({
      kind: 'p',
      id,
      // Only kind and id are read when a window is hydrated.
      created_at: new Date(0),
      price: 0,
    }));
    // A product unpublished or deleted since the index was built is
    // dropped here, never replaced (same rule as the windowed modes).
    const items = window.length
      ? await this.hydrateListWindow(window, ctx)
      : [];
    if (q.mode !== 'paged') return items;
    return {
      ...toProductsPage(q, items, answer.total),
      ...searchMetaOf(ctx, items, answer.total),
      ...(answer.facets ? { facets: answer.facets } : {}),
    };
  }

  /**
   * Trimmed cards of a window (`card=2`, supplier_sync stores only): live
   * product rows without their variants, shaped by the shared pipeline
   * (promotions, market price, b2b tax rate, no cost / feed fields), then
   * reduced to the card contract plus `card_summary`, which the listing
   * port aggregates in the database.
   */
  private async hydrateLeanWindow(window: ListKey[], ctx: ListContext) {
    const ids = window.filter((k) => k.kind === 'p').map((k) => k.id);
    if (!ids.length) return [];
    const rows = await this.prisma.product.findMany({
      where: { AND: [ctx.ownWhere, { id: { in: ids } }] },
      include: LIST_OWN_INCLUDE_LEAN,
    });
    const storedBase = new Map(rows.map((r) => [r.id, Number(r.base_price)]));
    // Option labels of the request locale, read before the shared pipeline
    // trims the rows.
    const labelsOf = new Map(
      rows.map((r) => [r.id, labelsForLocale(r.translations, ctx.locale)]),
    );
    const shaped = await this.shapeListedProducts(
      ctx.store,
      ctx.market,
      // The pipeline reads `variants` and `category` of a row; a trimmed
      // card has neither.
      rows.map((r) => ({
        ...r,
        variants: [],
        category: null,
      })) as unknown as ListedOwnRow[],
      [],
      true,
      ctx.locale,
    );
    const summaries = await this.listingIndex!.cardSummaries({
      storeId: ctx.store.id,
      market: ctx.market,
      products: shaped.map((p) => ({
        id: p.id,
        base_price: p.base_price,
        stored_base_price: storedBase.get(p.id) ?? p.base_price,
        track_inventory: p.track_inventory,
        stock_quantity: p.stock_quantity,
        variant_option_config:
          'variant_option_config' in p ? p.variant_option_config : null,
        labels: labelsOf.get(p.id) ?? null,
      })),
    });
    const byId = new Map(shaped.map((p) => [p.id, p]));
    return ids.flatMap((id) => {
      const p = byId.get(id);
      const summary = summaries.get(id);
      if (!p || !summary) return [];
      const row = p as typeof p & {
        created_at?: Date;
        requires_shipping?: boolean;
        compare_at_price?: number;
        tax_rate_bp?: number;
      };
      return [
        {
          id: row.id,
          base_price: row.base_price,
          ...(row.compare_at_price !== undefined
            ? { compare_at_price: row.compare_at_price }
            : {}),
          created_at: row.created_at,
          requires_shipping: row.requires_shipping,
          translations: (
            row.translations as {
              locale: string;
              title: string;
              slug: string;
            }[]
          ).map((t) => ({ locale: t.locale, title: t.title, slug: t.slug })),
          images: (
            row.images as { url: string; alt_text: string | null }[]
          ).map((i) => ({ url: i.url, alt_text: i.alt_text })),
          promotions: row.promotions,
          ...(row.tax_rate_bp !== undefined
            ? { tax_rate_bp: row.tax_rate_bp }
            : {}),
          card_summary: summary,
        },
      ];
    });
  }

  /** Full rows of a window, shaped, in window order. */
  private async hydrateListWindow(window: ListKey[], ctx: ListContext) {
    // Trimmed cards (supplier_sync stores, `card=2`): a different read. The
    // callers only pass the items on, so their static type stays the full
    // row; the payload is the trimmed card contract.
    if (ctx.lean) {
      return (await this.hydrateLeanWindow(window, ctx)) as unknown as Awaited<
        ReturnType<typeof this.shapeListedProducts>
      >;
    }
    const ownIds = window.filter((k) => k.kind === 'p').map((k) => k.id);
    const customIds = window.filter((k) => k.kind === 'cp').map((k) => k.id);
    const [ownRows, customRows] = await Promise.all([
      ownIds.length
        ? this.prisma.product.findMany({
            where: { AND: [ctx.ownWhere, { id: { in: ownIds } }] },
            include: listOwnInclude(ctx.card),
          })
        : Promise.resolve<ListedOwnRow[]>([]),
      customIds.length
        ? this.prisma.customProduct.findMany({
            where: { AND: [ctx.customWhere, { id: { in: customIds } }] },
            include: listCustomInclude(ctx.card),
          })
        : Promise.resolve<ListedCustomRow[]>([]),
    ]);
    const shaped = await this.shapeListedProducts(
      ctx.store,
      ctx.market,
      ownRows,
      customRows,
      ctx.card,
      ctx.locale,
    );
    const byToken = new Map(
      shaped.map((p) => [
        `${'_type' in p && p._type === 'custom_product' ? 'cp' : 'p'}:${p.id}`,
        p,
      ]),
    );
    return window.flatMap((k) => {
      const item = byToken.get(`${k.kind}:${k.id}`);
      return item ? [item] : [];
    });
  }

  /**
   * Link sort_order of a MANUAL collection, keyed by `p:<id>` /
   * `cp:<id>` (one index space). The custom link table is read only when
   * custom rows are listed.
   */
  private async manualSortOrders(
    creatorCategoryId: string,
    withCustom: boolean,
  ): Promise<Map<string, number>> {
    const [ownLinks, customLinks] = await Promise.all([
      this.prisma.productCreatorCategory.findMany({
        where: { creator_category_id: creatorCategoryId },
        select: { product_id: true, sort_order: true },
      }),
      withCustom
        ? this.prisma.customProductCreatorCategory.findMany({
            where: { creator_category_id: creatorCategoryId },
            select: { custom_product_id: true, sort_order: true },
          })
        : Promise.resolve([]),
    ]);
    const sortOf = new Map<string, number>();
    for (const l of ownLinks) sortOf.set(`p:${l.product_id}`, l.sort_order);
    for (const l of customLinks)
      sortOf.set(`cp:${l.custom_product_id}`, l.sort_order);
    return sortOf;
  }

  /**
   * Order a MANUAL collection's merged list by the collection's link
   * sort_order (see compareManualOrder). Items are told apart by
   * `_type === 'custom_product'`.
   */
  private async sortByManualOrder<
    T extends { id: string; _type?: 'custom_product' },
  >(
    creatorCategoryId: string,
    items: T[],
    ownRows: { id: string; created_at: Date }[],
    customRows: { id: string; created_at: Date }[],
  ): Promise<T[]> {
    const sortOf = await this.manualSortOrders(
      creatorCategoryId,
      customRows.length > 0,
    );
    const createdOf = new Map<string, Date>();
    for (const r of ownRows) createdOf.set(`p:${r.id}`, r.created_at);
    for (const r of customRows) createdOf.set(`cp:${r.id}`, r.created_at);
    const keyed = items.map((item) => {
      const kind: 'p' | 'cp' = item._type === 'custom_product' ? 'cp' : 'p';
      const token = `${kind}:${item.id}`;
      return {
        item,
        key: {
          kind,
          id: item.id,
          sort_order: sortOf.get(token) ?? Number.MAX_SAFE_INTEGER,
          created_at: createdOf.get(token) ?? null,
        },
      };
    });
    keyed.sort((a, b) => compareManualOrder(a.key, b.key));
    return keyed.map((k) => k.item);
  }

  /**
   * Fetch active CREATOR_TO_CUSTOMER promotions that target a specific product
   * or apply to all products (no product_ids in conditions).
   */
  private async getActivePromotionsForProduct(
    creatorId: string,
    productId: string,
  ) {
    const promotions = await this.prisma.promotion.findMany({
      where: publicBadgePromotionWhere(creatorId, new Date()),
      include: { translations: true },
    });

    // Filter: only promotions with no product targeting OR targeting this product
    return promotions
      .filter((p) => {
        const conds = p.conditions as PromotionConditions | null;
        if (!conds?.product_ids?.length) return true; // applies to all
        return conds.product_ids.includes(productId);
      })
      .map((p) => ({
        id: p.id,
        type: p.type,
        value: Number(p.value),
        conditions: p.conditions,
        starts_at: p.starts_at,
        expires_at: p.expires_at,
        translations: p.translations,
      }));
  }

  async getProduct(
    slug: string,
    productSlug: string,
    _locale?: string,
    marketKey?: string,
    preview?: boolean,
    viewer?: StorefrontViewer | null,
  ) {
    const store = await this.prisma.store.findUnique({
      where: { slug },
      include: { creator: true },
    });
    if (!store) throw this.storeNotFound();
    // Closed store: a product page is 404 unless the owner / admin previews.
    if (!(await this.open(store, viewer))) throw this.storeNotFound();

    const market = await this.resolveMarket(store.id, marketKey, preview);

    // Owner product preview: the direct product URL also serves a DRAFT
    // (own or custom product) to the store owner / an admin, so a product
    // can be checked on the storefront before it is published. Lists,
    // search, feeds and the sitemap stay PUBLISHED-only; the payload keeps
    // `status: 'DRAFT'` so the web shows a preview banner. Anonymous and
    // customer viewers never trigger the owner lookup.
    const statuses =
      viewer && this.gate && (await this.gate.isOwnerOrAdmin(store.id, viewer))
        ? OWNER_PRODUCT_STATUSES
        : PUBLIC_PRODUCT_STATUSES;

    // Try creator's own product first (see productBySlugQuery for the order).
    const findOwn = (insensitive: boolean) =>
      this.prisma.product.findFirst({
        ...productBySlugQuery(
          store.creator.id,
          productSlug,
          insensitive,
          statuses,
        ),
        include: {
          translations: true,
          // Product-level gallery only — variant-linked rows would flood the
          // gallery with one duplicate per size/color combination.
          images: {
            where: { variant_id: null },
            orderBy: [{ is_featured: 'desc' }, { sort_order: 'asc' }],
            // M170 A: the product page opts in to the localized alt texts.
            omit: { alt_translations: false },
          },
          // Gallery videos; served only when there is at least one.
          videos: PRODUCT_VIDEOS_INCLUDE,
          // Customer stories; served only when there is at least one.
          stories: PRODUCT_STORIES_INCLUDE,
          attributes: {
            include: { template: { include: { translations: true } } },
          },
          variants: { where: { is_active: true }, include: { images: true } },
          category: { include: { translations: true } },
          creator_categories: {
            include: { creator_category: { include: { translations: true } } },
            orderBy: { sort_order: 'asc' },
          },
          custom_fields: {
            include: { translations: true },
            orderBy: [{ sort_order: 'asc' as const }, { id: 'asc' as const }],
          },
          faqs: {
            include: { translations: true },
            orderBy: { sort_order: 'asc' },
          },
          shipping_profile: {
            include: {
              zones: {
                include: {
                  methods: {
                    where: { is_active: true },
                    orderBy: { sort_order: 'asc' },
                  },
                },
              },
            },
          },
        },
      });
    // Exact matches (own, then custom) win over the case-insensitive
    // fallback for legacy slugs with capitals (slugLookupFilters).
    let product = await findOwn(false);
    let customInsensitive = false;
    if (!product) {
      const customExact =
        store.store_type !== StoreType.INDEPENDENT &&
        !!(await this.prisma.customProduct.findFirst({
          ...productBySlugQuery(store.creator.id, productSlug, false, statuses),
          select: { id: true },
        }));
      if (!customExact) {
        product = await findOwn(true);
        customInsensitive = true;
      }
    }

    if (product) {
      const prodBasePrice = Number(product.base_price);

      // A product that requires no shipping (service / digital product)
      // serves no shipping profile: no shipping table, no default fallback
      // and no free-shipping threshold on the product page.
      const requiresShipping = lineRequiresShipping(product);
      // If no product-level shipping profile, fall back to provider's default
      let shippingProfile = requiresShipping ? product.shipping_profile : null;
      if (requiresShipping && !shippingProfile && product.provider_id) {
        const defaultProfile = await this.prisma.shippingProfile.findFirst({
          where: { provider_id: product.provider_id, is_default: true },
          include: {
            zones: {
              include: {
                methods: {
                  where: { is_active: true },
                  orderBy: { sort_order: 'asc' },
                },
              },
            },
          },
        });
        if (defaultProfile) shippingProfile = defaultProfile;
      }

      let promotions = await this.getActivePromotionsForProduct(
        store.creator.id,
        product.id,
      );
      let bundles = await this.getBundlesForProduct(store.creator.id, {
        productId: product.id,
      });
      if (market) {
        // Markets app: FIXED amounts are stored in the base currency; show
        // them (and let the web bundle math use them) in the market's.
        const convert = (amount: number) =>
          market.rate == null
            ? null
            : this.marketPricing.convertMoney(market, amount);
        promotions = marketizePromotions(promotions, convert);
        bundles = marketizeBundles(bundles, convert);
      }

      // Personalization app (M4.1 C36): tree + valueMeta + block when on;
      // otherwise the M4.0 rows (new columns removed, app rows dropped).
      const fieldDefs = product.custom_fields as unknown as PFieldDef[];
      const appOn = await this.personalizationOn(
        store.id,
        fieldDefs,
        product.variant_option_config,
      );

      // cost_price is a merchant-only margin input; never serve it publicly.
      // Legacy ProductTag rows (`tags`) are retired: not read, not served.
      // The raw `videos` / `stories` relations are replaced by the wire shape
      // below, and left out entirely when empty (payloads without them stay
      // byte-identical).
      const {
        cost_price: _costPrice,
        external_ref: _externalRef,
        videos: videoRows,
        stories: storyRows,
        ...ownerProduct
      } = product;
      const publicProduct = withoutFeedFields(ownerProduct);
      // Designer app (M4.2 §4.1): the editor block, only when the app is on
      // and the product's link is enabled; the key is absent otherwise.
      const designer = this.marketizeDesignerAddons(
        this.designerTemplates
          ? await this.designerTemplates.storefrontBlock(store.id, product.id)
          : null,
        market,
      );
      const shaped = {
        ...publicProduct,
        // Manufacturer part number for the page's JSON-LD: served only for the
        // store's own products (a supplier's model code stays merchant-only),
        // and only when set. Variant mpn rides on each variant row.
        ...(ownerProduct.mpn && !ownerProduct.provider_id
          ? { mpn: ownerProduct.mpn }
          : {}),
        // M170 A: `alt_translations` only on images that have a map (an
        // image without one serializes exactly as before).
        images: product.images.map(publicImage),
        // As on the list row: the sum of the variants when all are numbered.
        stock_quantity: effectiveProductStock(product, product.variants),
        custom_fields: shapeFieldsForStorefront(product.custom_fields, appOn),
        variant_option_config: shapeOptionConfigForStorefront(
          product.variant_option_config,
          appOn,
        ) as typeof product.variant_option_config,
        shipping_profile: shippingProfile,
        base_price: prodBasePrice,
        compare_at_price: product.compare_at_price
          ? Number(product.compare_at_price)
          : undefined,
        variants: (product.variants || []).map((v) => ({
          ...publicVariant(v),
          price: prodBasePrice + Number(v.price_adjustment || 0),
          compare_at_price: v.compare_at_price
            ? Number(v.compare_at_price)
            : undefined,
          stock: v.stock_quantity ?? 999,
        })),
        ...(await this.primaryCollectionFields(
          product.creator_id,
          product.primary_creator_category_id,
          (product.creator_categories || []).map((pcc) => pcc.creator_category),
        )),
        promotions,
        bundles,
        // b2b app: estimated rate (variants share the product's class).
        ...(await this.taxRateEntry(store, product)),
        ...(appOn
          ? {
              personalization: await this.personalizationBlock(
                store,
                product.id,
                market,
                // Own profile only: a missing one resolves to the creator's
                // default inside freeThresholdFor (null threshold for a
                // product that requires no shipping).
                (requiresShipping ? product.shipping_profile : null) ??
                  undefined,
              ),
            }
          : {}),
        ...(designer ? { designer } : {}),
        ...storefrontVideosField(videoRows),
        ...storefrontStoriesField(storyRows),
      };
      if (market) {
        // Market prices; a product hidden in this market is a 404 here.
        const [priced] = await this.applyMarketPrices(market, [shaped]);
        if (!priced) {
          throw new NotFoundException({
            code: 'STOREFRONT_PRODUCT_NOT_FOUND',
            message: 'Product not found',
          });
        }
        return priced;
      }
      return shaped;
    }

    // Independent stores sell the creator's own products only — never serve
    // custom products (provider resells), so skip the fallback and 404 as if
    // the product doesn't exist.
    if (store.store_type === StoreType.INDEPENDENT) {
      throw new NotFoundException({
        code: 'STOREFRONT_PRODUCT_NOT_FOUND',
        message: 'Product not found',
      });
    }

    // Fall back to custom product. Same ordering rationale as above.
    const customProduct = await this.prisma.customProduct.findFirst({
      ...productBySlugQuery(
        store.creator.id,
        productSlug,
        customInsensitive,
        statuses,
      ),
      include: {
        translations: true,
        mockup_images: { orderBy: { sort_order: 'asc' } },
        selected_variants: {
          include: { variant: { include: { images: true } } },
        },
        field_values: {
          include: { custom_field: { include: { translations: true } } },
        },
        faqs: {
          include: { translations: true },
          orderBy: { sort_order: 'asc' },
        },
        creator_categories: {
          include: { creator_category: { include: { translations: true } } },
          orderBy: { sort_order: 'asc' },
        },
        product: {
          include: {
            // Product-level gallery only (see creator-product include above).
            images: {
              where: { variant_id: null },
              orderBy: [{ is_featured: 'desc' }, { sort_order: 'asc' }],
              // M170 A: as on the creator-product include above.
              omit: { alt_translations: false },
            },
            // Custom products show the base product's videos (D5), also when
            // mockups replace the images.
            videos: PRODUCT_VIDEOS_INCLUDE,
            // And the base product's customer stories (customer-stories S7).
            stories: PRODUCT_STORIES_INCLUDE,
            attributes: {
              include: { template: { include: { translations: true } } },
            },
            variants: { where: { is_active: true }, include: { images: true } },
            category: { include: { translations: true } },
            provider: {
              select: { id: true, company_name: true, logo_url: true },
            },
            custom_fields: {
              include: { translations: true },
              orderBy: [{ sort_order: 'asc' as const }, { id: 'asc' as const }],
            },
            faqs: {
              include: { translations: true },
              orderBy: { sort_order: 'asc' },
            },
            shipping_profile: {
              include: {
                zones: {
                  include: {
                    methods: {
                      where: { is_active: true },
                      orderBy: { sort_order: 'asc' },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!customProduct)
      throw new NotFoundException({
        code: 'STOREFRONT_PRODUCT_NOT_FOUND',
        message: 'Product not found',
      });

    const variants = this.computeVariants(customProduct);
    const displayPrice = this.computeDisplayPrice(customProduct, variants);

    // Determine which custom fields the customer still needs to fill
    const prefilledFieldIds = new Set(
      customProduct.field_values.map((fv) => fv.custom_field_id),
    );
    // Custom products are always legacy (D2): the M4.0 rows.
    const customerFields = shapeFieldsForStorefront(
      customProduct.product.custom_fields.filter(
        (cf) => !prefilledFieldIds.has(cf.id),
      ),
      false,
    );

    const baseProduct = customProduct.product;

    // A custom product inherits "requires no shipping" from its base
    // product: no shipping profile and no default fallback then.
    const requiresShipping = lineRequiresShipping(baseProduct);
    // Resolve shipping profile (fallback to provider default)
    let shippingProfile = requiresShipping
      ? baseProduct.shipping_profile
      : null;
    if (requiresShipping && !shippingProfile && baseProduct.provider_id) {
      const defaultProfile = await this.prisma.shippingProfile.findFirst({
        where: { provider_id: baseProduct.provider_id, is_default: true },
        include: {
          zones: {
            include: {
              methods: {
                where: { is_active: true },
                orderBy: { sort_order: 'asc' },
              },
            },
          },
        },
      });
      if (defaultProfile) shippingProfile = defaultProfile;
    }

    const promotions = await this.getActivePromotionsForProduct(
      store.creator.id,
      customProduct.id,
    );
    const bundles = await this.getBundlesForProduct(store.creator.id, {
      customProductId: customProduct.id,
    });

    return {
      id: customProduct.id,
      base_price: displayPrice,
      compare_at_price: baseProduct.compare_at_price
        ? Number(baseProduct.compare_at_price)
        : undefined,
      // The provider's stock of the base product, as on the list row.
      track_inventory: baseProduct.track_inventory,
      stock_quantity: effectiveProductStock(
        baseProduct,
        this.customSourceVariants(customProduct),
      ),
      status: customProduct.status,
      product_type: baseProduct.product_type,
      customization_type: baseProduct.customization_type,
      variant_option_config: shapeOptionConfigForStorefront(
        baseProduct.variant_option_config,
        false,
      ),
      translations: customProduct.translations,
      images:
        customProduct.mockup_images.length > 0
          ? customProduct.mockup_images.map((img) => ({
              url: img.url,
              alt_text: null,
              sort_order: img.sort_order,
            }))
          : baseProduct.images.map(publicImage),
      ...storefrontVideosField(baseProduct.videos),
      ...storefrontStoriesField(baseProduct.stories),
      attributes: baseProduct.attributes,
      variants,
      category: baseProduct.category,
      ...(await this.primaryCollectionFields(
        customProduct.creator_id,
        customProduct.primary_creator_category_id,
        (customProduct.creator_categories || []).map(
          (cpcc) => cpcc.creator_category,
        ),
      )),
      custom_fields: customerFields,
      faqs: [...(customProduct.faqs || []), ...baseProduct.faqs],
      field_values: customProduct.field_values.map((fv) =>
        fv.custom_field
          ? {
              ...fv,
              custom_field: legacyRow(fv.custom_field),
            }
          : fv,
      ),
      pricing_type: customProduct.pricing_type,
      shipping_profile: shippingProfile,
      // Present only when the base product requires no shipping.
      ...(requiresShipping ? {} : { requires_shipping: false as const }),
      promotions,
      bundles,
      vendor: this.showVendor(store) ? (baseProduct.provider ?? null) : null,
      _type: 'custom_product' as const,
      // b2b app: estimated rate of the base product (app on only).
      ...(await this.taxRateEntry(store, baseProduct)),
    };
  }

  /**
   * Owner edit button: which product `/products/<productSlug>` shows, as the
   * same lookup getProduct runs (own product first; custom products only
   * for non-INDEPENDENT stores). Null when the page would 404.
   */
  async resolveProductRef(
    store: { creator_id: string; store_type: StoreType },
    productSlug: string,
  ): Promise<{ kind: 'own' | 'custom'; id: string } | null> {
    // Same order as getProduct: exact own, exact custom, then the
    // case-insensitive fallback (legacy slugs with capitals).
    for (const insensitive of [false, true]) {
      const query = productBySlugQuery(
        store.creator_id,
        productSlug,
        insensitive,
      );
      const own = await this.prisma.product.findFirst({
        ...query,
        select: { id: true },
      });
      if (own) return { kind: 'own', id: own.id };
      if (store.store_type === StoreType.INDEPENDENT) continue;
      const custom = await this.prisma.customProduct.findFirst({
        ...query,
        select: { id: true },
      });
      if (custom) return { kind: 'custom', id: custom.id };
    }
    return null;
  }

  /** `{ tax_rate_bp }` for one product when the b2b app is on, else `{}`. */
  private async taxRateEntry(
    store: TaxStoreFields,
    product: { tax_class_id: string | null; tax_exempt: boolean },
  ): Promise<{ tax_rate_bp?: number }> {
    const rates = await this.taxRatesFor(store, [product]);
    return rates ? { tax_rate_bp: rates[0] } : {};
  }

  /**
   * Whether the storefront may expose the base product's provider as the
   * vendor. Opt-in per store and marketplace-only: an independent store sells
   * its own products, so there is no third-party vendor to show.
   */
  private showVendor(store: {
    show_vendor_name: boolean;
    store_type: StoreType;
  }): boolean {
    return (
      store.show_vendor_name === true &&
      store.store_type === StoreType.MARKETPLACE
    );
  }

  async getCategories(slug: string, viewer?: StorefrontViewer | null) {
    const store = await this.prisma.store.findUnique({
      where: { slug },
      include: { creator: true },
    });
    if (!store) throw this.storeNotFound();
    if (!(await this.open(store, viewer))) return [];

    // Independent stores never expose custom products, so their categories
    // come from the creator's own products only (mirrors getProducts).
    const isIndependent = store.store_type === StoreType.INDEPENDENT;

    // Categories that have published own products or published custom products for this creator
    const [ownCategories, customCategories] = await Promise.all([
      this.prisma.category.findMany({
        where: {
          products: {
            some: { creator_id: store.creator.id, status: 'PUBLISHED' },
          },
        },
        include: { translations: true },
        orderBy: { sort_order: 'asc' },
      }),
      isIndependent
        ? []
        : this.prisma.category.findMany({
            where: {
              products: {
                some: {
                  custom_products: {
                    some: { creator_id: store.creator.id, status: 'PUBLISHED' },
                  },
                },
              },
            },
            include: { translations: true },
            orderBy: { sort_order: 'asc' },
          }),
    ]);

    // Merge deduplicating by id
    const seen = new Set<string>();
    const categories = [...ownCategories, ...customCategories].filter((c) => {
      if (seen.has(c.id)) return false;
      seen.add(c.id);
      return true;
    });

    return categories;
  }

  /**
   * M6.7: `{ path, reachable }` of every collection of the creator, from one
   * findMany (see `buildCollectionPaths`).
   */
  private async collectionPaths(
    creatorId: string,
  ): Promise<Map<string, CollectionPathInfo>> {
    const rows = await this.prisma.creatorCategory.findMany({
      where: { creator_id: creatorId },
      select: {
        id: true,
        slug: true,
        parent_id: true,
        is_active: true,
        visibility: true,
      },
    });
    return buildCollectionPaths(rows);
  }

  /**
   * M6: the collection fields of a product payload. `creator_categories`
   * is the linked collections that are served as pages, primary first
   * (M6.3: INTERNAL labels are never served; M6.7: nor is a collection
   * whose ancestor chain is inactive, INTERNAL or broken), each with its
   * `path`; `primary_creator_category_id` is null when the primary is
   * missing or unreachable; `primary_collection_path` is root -> leaf
   * (the ancestors, then the primary), `[]` when there is no primary.
   * Paths come from one query of the creator's collections.
   */
  private async primaryCollectionFields(
    creatorId: string | null,
    primaryId: string | null,
    linked: PublicCollectionRow[],
  ) {
    const present = linked.filter((cc) => !!cc);
    const ownerId = creatorId ?? present[0]?.creator_id ?? null;
    // One query, only when something is linked: the creator's collections
    // with their translations, so the paths and the ancestor nodes of the
    // primary come from the same rows.
    const rows =
      ownerId && present.length
        ? await this.prisma.creatorCategory.findMany({
            where: { creator_id: ownerId },
            select: {
              id: true,
              slug: true,
              parent_id: true,
              is_active: true,
              visibility: true,
              translations: true,
            },
          })
        : [];
    const byId = new Map(rows.map((r) => [r.id, r]));
    const paths = buildCollectionPaths(rows);
    const pathOf = (id: string) => paths.get(id)?.path ?? [];
    const active = present.filter((cc) => paths.get(cc.id)?.reachable);
    const primary = primaryId
      ? active.find((cc) => cc.id === primaryId)
      : undefined;
    const ordered = primary
      ? [primary, ...active.filter((cc) => cc !== primary)]
      : active;
    const path: PublicCollectionPathNode[] = [];
    if (primary) {
      // The primary is reachable, so its chain is complete, active, PUBLIC
      // and within the depth cap: walk it up and emit root -> leaf.
      const ancestors: PublicCollectionPathNode[] = [];
      for (
        let cursor = byId.get(primary.parent_id ?? '');
        cursor && ancestors.length < CREATOR_CATEGORY_MAX_DEPTH;
        cursor = byId.get(cursor.parent_id ?? '')
      ) {
        ancestors.unshift({
          id: cursor.id,
          slug: cursor.slug,
          path: pathOf(cursor.id),
          translations: cursor.translations,
        });
      }
      path.push(...ancestors, {
        id: primary.id,
        slug: primary.slug,
        path: pathOf(primary.id),
        translations: primary.translations,
      });
    }
    return {
      creator_categories: ordered.map((cc) => ({
        ...publicCreatorCategory(cc),
        path: pathOf(cc.id),
      })),
      primary_creator_category_id: primary ? primary.id : null,
      primary_collection_path: path,
    };
  }

  /**
   * Public tree of the creator's active PUBLIC collections for this store
   * (root -> child -> grandchild, three levels at most since M6; INTERNAL
   * labels are left out, M6.3). M6.7: every node carries `path` (slugs
   * root -> self); a node whose ancestor chain is not served (inactive or
   * INTERNAL parent, or a chain deeper than the cap) is left out with its
   * subtree. Every translation row is served whole, so it carries the
   * short `description` (hero) and the M6.2 `long_description` (below the
   * products).
   */
  async getCreatorCategories(slug: string, viewer?: StorefrontViewer | null) {
    const store = await this.prisma.store.findUnique({
      where: { slug },
      include: { creator: true },
    });
    if (!store) throw this.storeNotFound();
    if (!(await this.open(store, viewer))) return [];

    const rows = await this.prisma.creatorCategory.findMany({
      where: {
        creator_id: store.creator.id,
        is_active: true,
        visibility: 'PUBLIC',
      },
      include: { translations: true },
      orderBy: [{ parent_id: 'asc' }, { sort_order: 'asc' }],
    });

    // M4.4: `published_product_count` is added to every row, but only when
    // some row is flagged `noindex_when_empty` (other stores: no extra query,
    // unchanged shape). The web noindexes empty flagged collections.
    const flagged = rows.some((r) => r.noindex_when_empty);
    const counts = flagged
      ? await countPublishedInCollections(
          this.prisma,
          store.creator.id,
          store.store_type !== StoreType.INDEPENDENT,
          rows,
        )
      : null;

    type Node = ReturnType<
      typeof publicCreatorCategory<(typeof rows)[number]>
    > & {
      path: string[];
      children: Node[];
      published_product_count?: number;
    };
    // `rows` is already the active PUBLIC set, so a parent missing from it
    // is exactly an unreachable chain.
    const paths = buildCollectionPaths(rows);
    const map = new Map<string, Node>();
    for (const r of rows) {
      const info = paths.get(r.id);
      if (!info?.reachable) continue;
      map.set(r.id, {
        ...publicCreatorCategory(r),
        path: info.path,
        ...(counts ? { published_product_count: counts.get(r.id) ?? 0 } : {}),
        children: [],
      });
    }
    const roots: Node[] = [];
    for (const node of map.values()) {
      if (node.parent_id) {
        map.get(node.parent_id)!.children.push(node);
      } else {
        roots.push(node);
      }
    }
    return roots;
  }

  async getPage(
    slug: string,
    pageSlug: string,
    viewer?: StorefrontViewer | null,
  ) {
    const store = await this.prisma.store.findUnique({ where: { slug } });
    if (store && !(await this.open(store, viewer))) throw this.storeNotFound();
    if (!store)
      throw new NotFoundException({
        code: 'STOREFRONT_STORE_NOT_FOUND',
        message: 'Store not found',
      });

    const page = await findBySlugTolerant(pageSlug, (slug) =>
      this.prisma.staticPage.findFirst({
        where: { store_id: store.id, slug },
        include: { translations: true },
      }),
    );

    if (!page || page.status !== 'PUBLISHED') {
      throw new NotFoundException({
        code: 'STOREFRONT_PAGE_NOT_FOUND',
        message: 'Page not found',
      });
    }

    return page;
  }

  /**
   * M180: the published page content of one product (sections built in the
   * page builder on the product's own PRODUCT_CONTENT page), rendered by the
   * web inside the product template. Read-only and cacheable (GET).
   *
   * Answers null, never an error page, for everything a viewer must not
   * see or that does not exist: a store closed to the viewer, the
   * `product_content` app off, a product that does not resolve for this
   * viewer (unknown slug, DRAFT / ARCHIVED for the public) or that is hidden
   * in the market, a custom (marketplace) product, and a product with no
   * published content. The product resolves exactly like `getProduct`
   * (resolveProductTargetBySlug; a DRAFT only for the owner / an admin), so
   * a public, cached answer can never hold content of a draft product.
   * Unknown store and unknown / draft market keep their 404, like the
   * sibling product reads.
   *
   * The frozen snapshot is filtered on every read
   * (filterPublishedContentSections): allowed keys, root rows, the cap, no
   * h1, and per section only the requested locale plus the primary
   * locale(s).
   */
  async getProductPageContent(
    slug: string,
    productSlug: string,
    locale?: string,
    marketKey?: string,
    preview?: boolean,
    viewer?: StorefrontViewer | null,
  ): Promise<ProductPageContent | null> {
    const store = await this.prisma.store.findUnique({
      where: { slug },
      include: { language_config: { select: { primary_locale: true } } },
    });
    if (!store) throw this.storeNotFound();
    if (!(await this.open(store, viewer))) return null;
    // App off hides published content (unlike product_layout). Fails
    // closed: an unreadable app state counts as off.
    if (
      (await this.storeApps.enabledOrUnknown(
        store.id,
        PRODUCT_CONTENT_APP_KEY,
      )) !== true
    )
      return null;

    const market = await this.resolveMarket(store.id, marketKey, preview);
    const statuses =
      viewer && this.gate && (await this.gate.isOwnerOrAdmin(store.id, viewer))
        ? OWNER_PRODUCT_STATUSES
        : PUBLIC_PRODUCT_STATUSES;
    const target = await resolveProductTargetBySlug(
      this.prisma,
      store,
      productSlug,
      statuses,
    );
    // Own products only; a custom product has no content page yet.
    if (!target || target.kind !== 'product') return null;

    if (market) {
      // Same rule as getProduct: hidden in this market = no product page.
      const row = await this.prisma.product.findUnique({
        where: { id: target.id },
        select: { id: true, base_price: true },
      });
      if (!row) return null;
      const [priced] = await this.applyMarketPrices(market, [
        { id: row.id, base_price: Number(row.base_price), variants: [] },
      ]);
      if (!priced) return null;
    }

    // Store and type are part of the lookup: neither "type matches owner"
    // nor "page store = product's store" is a database constraint.
    const page = await this.prisma.page.findFirst({
      where: {
        product_id: target.id,
        store_id: store.id,
        type: 'PRODUCT_CONTENT',
        published_version_id: { not: null },
      },
      select: {
        id: true,
        published_version: { select: { snapshot: true, published_at: true } },
      },
    });
    if (!page || !page.published_version) return null;

    const sections = filterPublishedContentSections(
      page.published_version.snapshot,
      [
        locale,
        store.language_config?.primary_locale || 'en',
        market?.defaultLocale,
      ],
    );
    if (sections.length === 0) return null;
    return {
      id: page.id,
      published_at: page.published_version.published_at,
      sections,
    };
  }

  /**
   * M161 B6: the cheapest DELIVERY rate per destination country for one
   * product, for the product page's JSON-LD `shippingDetails`. Read-only and
   * cacheable (GET). A closed store, an unknown or hidden product, or a
   * missing shipping service gives no rates, never an error page.
   * Price basis: the product's base price (market-priced with a market).
   */
  async getProductShippingRates(
    slug: string,
    productSlug: string,
    countriesRaw?: string,
    marketKey?: string,
    preview?: boolean,
    viewer?: StorefrontViewer | null,
  ): Promise<ProductShippingRates> {
    const store = await this.prisma.store.findUnique({
      where: { slug },
      include: { creator: true },
    });
    if (!store) throw this.storeNotFound();
    const market = await this.resolveMarket(store.id, marketKey, preview);
    let currency: string;
    if (market) {
      currency = market.currency;
    } else {
      const config = await this.prisma.platformConfig.findFirst({
        select: { default_currency: true },
      });
      currency = resolveStoreCurrency(store, config?.default_currency);
    }
    const none: ProductShippingRates = {
      requires_shipping: true,
      currency,
      rates: [],
    };
    if (!(await this.open(store, viewer))) return none;
    const countries = parseRateCountries(countriesRaw);
    if (countries.length === 0 || !this.shipping) return none;
    // Shipping costs are priced in the base currency; a market without a
    // rate cannot convert them.
    if (market && market.rate == null) return none;

    const statuses =
      viewer && this.gate && (await this.gate.isOwnerOrAdmin(store.id, viewer))
        ? OWNER_PRODUCT_STATUSES
        : PUBLIC_PRODUCT_STATUSES;

    // Same tolerant lookup order as getProduct: own exact, custom exact,
    // own case-insensitive, custom case-insensitive.
    const findOwn = (insensitive: boolean) =>
      this.prisma.product.findFirst({
        ...productBySlugQuery(
          store.creator.id,
          productSlug,
          insensitive,
          statuses,
        ),
        select: { id: true, base_price: true },
      });
    const findCustom = (insensitive: boolean) =>
      store.store_type === StoreType.INDEPENDENT
        ? Promise.resolve(null)
        : this.prisma.customProduct.findFirst({
            ...productBySlugQuery(
              store.creator.id,
              productSlug,
              insensitive,
              statuses,
            ),
            select: { id: true, final_price: true },
          });

    let productId: string | null = null;
    // Subtotal in the market currency when a market is set, else base.
    let subtotal = 0;
    const own = (await findOwn(false)) ?? null;
    const custom = own ? null : await findCustom(false);
    const ownCi = own || custom ? null : await findOwn(true);
    const customCi = own || custom || ownCi ? null : await findCustom(true);
    const ownRow = own ?? ownCi;
    const customRow = custom ?? customCi;
    if (ownRow) {
      productId = ownRow.id;
      const base = Number(ownRow.base_price);
      if (market) {
        const [priced] = await this.applyMarketPrices(market, [
          { id: ownRow.id, base_price: base, variants: [] },
        ]);
        // Hidden in this market: no product page, so no rates.
        if (!priced) return none;
        subtotal = priced.base_price;
      } else {
        subtotal = base;
      }
    } else if (customRow) {
      productId = customRow.id;
      const base = Number(customRow.final_price) || 0;
      subtotal = market ? this.marketPricing.convertMoney(market, base) : base;
    }
    if (!productId) return none;

    const money = market
      ? {
          toBase: (a: number) => this.marketPricing.toBaseMoney(market, a),
          fromBase: (a: number) => this.marketPricing.convertMoney(market, a),
        }
      : null;
    const rates: ProductShippingRate[] = [];
    for (const country of countries) {
      const quote = await this.shipping.estimate(
        {
          product_ids: [productId],
          country_code: country,
          item_count: 1,
          subtotal,
          store_id: store.id,
          ...(market ? { market_key: market.key } : {}),
        },
        money,
      );
      // The rule shared with the Google feed (product-delivery-rate.ts).
      const outcome = cheapestDeliveryRate(quote, country);
      if (outcome.kind === 'no_shipping') {
        return { requires_shipping: false, currency, rates: [] };
      }
      if (outcome.kind === 'rate') rates.push(outcome.rate);
    }
    // M170 C: handling time + return policies, only on this final return of
    // a shippable product. Every early return above stays as it was, and a
    // store without the setting adds no key at all.
    const policies = parseMerchantPolicies(store.merchant_policies);
    // M172: the personalised-product exception. The product is only looked
    // at when the store switched the exception on (no extra query otherwise).
    const personalised =
      policies?.personalized_no_returns === true
        ? await this.isPersonalisedForReturns(
            store.id,
            ownRow ? { own: ownRow.id } : { custom: productId },
          )
        : false;
    return {
      requires_shipping: true,
      currency,
      rates,
      ...publicMerchantPolicies(
        policies,
        countries,
        money ? money.fromBase : null,
        personalised,
      ),
    };
  }

  /**
   * M172: whether the buyer supplies own content for this product (rule in
   * personalised-product.ts), judged on the same buyer-facing data as the
   * product read: an own product's fields as `getProduct` shapes them plus a
   * live designer link; a custom product's base fields its creator did not
   * pre-fill (always the legacy shape, no designer). A product that cannot
   * be loaded is not personalised.
   */
  private async isPersonalisedForReturns(
    storeId: string,
    target: { own: string } | { custom: string },
  ): Promise<boolean> {
    if ('custom' in target) {
      const row = await this.prisma.customProduct.findUnique({
        where: { id: target.custom },
        select: {
          field_values: { select: { custom_field_id: true } },
          product: { select: { custom_fields: true } },
        },
      });
      if (!row) return false;
      const prefilled = new Set(
        row.field_values.map((fv) => fv.custom_field_id),
      );
      return isBuyerPersonalisedProduct({
        fields: shapeFieldsForStorefront(
          row.product.custom_fields.filter((cf) => !prefilled.has(cf.id)),
          false,
        ),
      });
    }
    const row = await this.prisma.product.findUnique({
      where: { id: target.own },
      select: { variant_option_config: true, custom_fields: true },
    });
    if (!row) return false;
    const appOn = await this.personalizationOn(
      storeId,
      row.custom_fields as unknown as PFieldDef[],
      row.variant_option_config,
    );
    if (
      isBuyerPersonalisedProduct({
        fields: shapeFieldsForStorefront(row.custom_fields, appOn),
      })
    ) {
      return true;
    }
    return isBuyerPersonalisedProduct({
      designer: this.designerTemplates
        ? await this.designerTemplates.storefrontLive(storeId, target.own)
        : false,
    });
  }

  /**
   * Return any published product the storefront can use as a sample to render
   * a PRODUCT_TEMPLATE in the dashboard's preview iframe. Falls back to a
   * minimal stub (used by the placeholder magic sections) if the store has no
   * published products yet.
   */
  /**
   * Compact site map of every URL the storefront sitemap.xml needs to emit:
   * - the homepage and every published v2 STATIC/LANDING page
   * - every published product's translated slug
   * - the store's locale set so the sitemap can render hreflang alternates
   * Server-side aggregation keeps the storefront route to a single fetch.
   */
  async getSitemapData(
    storeSlug: string,
    marketKey?: string,
    preview?: boolean,
    viewer?: StorefrontViewer | null,
  ) {
    const store = await this.prisma.store.findUnique({
      where: { slug: storeSlug },
      include: {
        creator: { select: { id: true } },
        language_config: true,
      },
    });
    if (!store)
      throw new NotFoundException({
        code: 'STOREFRONT_STORE_NOT_FOUND',
        message: 'Store not found',
      });
    // Non-LIVE stores are not indexable: an empty sitemap (SPEC §3), except
    // for the owner / admin preview.
    if (!(await this.open(store, viewer))) {
      return emptySitemap(
        store.language_config?.primary_locale || 'en',
        store.language_config?.secondary_locales || [],
      );
    }

    // With a market, its locales drive the sitemap and hidden products are
    // left out; without one (app off) the output is unchanged.
    const market = await this.resolveMarket(store.id, marketKey, preview);
    const hiddenIds = new Set<string>();
    if (market) {
      const hidden = await this.prisma.productMarketPrice.findMany({
        where: { market_id: market.id, variant_id: null, available: false },
        select: { product_id: true },
      });
      hidden.forEach((h) => hiddenIds.add(h.product_id));
    }

    const primaryLocale = market
      ? market.defaultLocale
      : store.language_config?.primary_locale || 'en';
    const secondaryLocales = market
      ? market.locales
      : store.language_config?.secondary_locales || [];
    const locales = Array.from(new Set([primaryLocale, ...secondaryLocales]));

    // v2 published pages — only those with a published_version_id.
    // Only the page types the sitemap lists; a product's content page
    // (PRODUCT_CONTENT) has no URL of its own.
    const v2Pages = await this.prisma.page.findMany({
      where: {
        store_id: store.id,
        type: { in: ['HOME', 'STATIC', 'LANDING'] },
        published_version_id: { not: null },
      },
      select: {
        type: true,
        static_kind: true,
        slug: true,
        updated_at: true,
      },
    });

    // Legacy static pages that are still PUBLISHED and not yet migrated to v2.
    // Kept so sitemap doesn't drop pages during the migration window.
    const legacyPages = await this.prisma.staticPage.findMany({
      where: { store_id: store.id, status: 'PUBLISHED' },
      select: { slug: true, type: true, updated_at: true },
    });

    // Store legal pages (plans/store-legal-pages/SPEC.md): an INDEPENDENT
    // store serves all four /legal/{slug} URLs (own page, else the default
    // template), so its legal-kind pages are listed there and not again
    // under their own /{slug}. MARKETPLACE stores serve the same four URLs
    // with the platform-seller template (never an own page).
    const independent = store.store_type === StoreType.INDEPENDENT;
    const legalKinds = new Set<string>(
      STORE_LEGAL_SLUGS.map((s) => STORE_LEGAL_KIND[s]),
    );
    const isLegalKind = (kind: string | null | undefined) =>
      independent && !!kind && legalKinds.has(kind);
    const storeLegalRows = independent
      ? await loadStoreLegalRows(this.prisma, store.id)
      : null;

    // Published own products + custom products. For sitemap we only need slug
    // + lastmod, so we project a thin shape. Independent stores never expose
    // custom products, so their sitemap lists own products only (mirrors
    // getProducts).
    const [ownProducts, customProducts, collections] = await Promise.all([
      this.prisma.product.findMany({
        where: { creator_id: store.creator.id, status: 'PUBLISHED' },
        select: {
          id: true,
          updated_at: true,
          translations: { select: { locale: true, slug: true } },
        },
      }),
      store.store_type === StoreType.INDEPENDENT
        ? []
        : this.prisma.customProduct.findMany({
            where: { creator_id: store.creator.id, status: 'PUBLISHED' },
            select: {
              id: true,
              updated_at: true,
              translations: { select: { locale: true, slug: true } },
            },
          }),
      // Collections are linkable, indexable storefront pages but were missing
      // from the sitemap entirely. INTERNAL labels have no page (M6.3).
      this.prisma.creatorCategory.findMany({
        where: {
          creator_id: store.creator.id,
          is_active: true,
          visibility: 'PUBLIC',
        },
        select: {
          id: true,
          slug: true,
          parent_id: true,
          is_active: true,
          visibility: true,
          updated_at: true,
          noindex_when_empty: true,
          match_rule: true,
          match_tags: true,
        },
      }),
    ]);

    // M4.4: collections flagged `noindex_when_empty` are left out while they
    // list no published product (queries only when a flag is set).
    const flaggedCollections = collections.filter((c) => c.noindex_when_empty);
    const emptyCollectionIds = new Set<string>();
    if (flaggedCollections.length) {
      const counts = await countPublishedInCollections(
        this.prisma,
        store.creator.id,
        store.store_type !== StoreType.INDEPENDENT,
        flaggedCollections,
      );
      for (const c of flaggedCollections) {
        if (!counts.get(c.id)) emptyCollectionIds.add(c.id);
      }
    }
    const collectionPaths = buildCollectionPaths(collections);

    return {
      locales,
      primaryLocale,
      // Slugs go raw so the storefront can build canonical + alternate URLs
      // however it likes (cookie-based locale vs subpath, etc.).
      home: v2Pages.find((p) => p.type === 'HOME')
        ? { lastmod: v2Pages.find((p) => p.type === 'HOME')!.updated_at }
        : null,
      static_pages: [
        ...v2Pages
          .filter(
            (p) => p.type === 'STATIC' && p.slug && !isLegalKind(p.static_kind),
          )
          .map((p) => ({ slug: p.slug!, lastmod: p.updated_at })),
        ...legacyPages
          .filter((p) => !isLegalKind(p.type))
          .map((p) => ({ slug: p.slug, lastmod: p.updated_at })),
      ],
      landing_pages: v2Pages
        .filter((p) => p.type === 'LANDING' && p.slug)
        .map((p) => ({ slug: p.slug!, lastmod: p.updated_at })),
      products: [...ownProducts, ...customProducts]
        .filter((p) => !hiddenIds.has(p.id))
        .map((p) => {
          // The sitemap's canonical is the PRIMARY-locale URL, so the slug has
          // to be the primary locale's. Picking whichever translation happened
          // to have one first emitted a canonical in an arbitrary language.
          const t =
            p.translations.find(
              (tr) => tr.locale === primaryLocale && !!tr.slug,
            ) || p.translations.find((tr) => !!tr.slug);
          if (!t) return null;
          // Per-locale slugs: the market sitemap emits one <url> per locale
          // with translated product paths (D9/L12). Every translation is
          // listed, because alternates point at other markets' locales too
          // (M161 A). M165: `id` and `slugs` are sent with and without a
          // market so the storefront can resolve `product:<id>` link
          // references; the legacy (no-market) sitemap XML reads `slug` only.
          const slugs: Record<string, string> = {};
          for (const tr of p.translations) {
            if (tr.slug) slugs[tr.locale] = tr.slug;
          }
          return { id: p.id, slug: t.slug, slugs, lastmod: p.updated_at };
        })
        .filter(
          (
            p,
          ): p is {
            id: string;
            slug: string;
            slugs: Record<string, string>;
            lastmod: Date;
          } => !!p,
        ),
      // M6.7: `path` is the hierarchical URL; a collection under an
      // unserved ancestor (not in this active PUBLIC set) is left out.
      collections: collections
        .filter((c) => !emptyCollectionIds.has(c.id))
        .flatMap((c) => {
          const info = collectionPaths.get(c.id);
          return info?.reachable
            ? [{ slug: c.slug, path: info.path, lastmod: c.updated_at }]
            : [];
        }),
      legal_pages: storeLegalRows
        ? STORE_LEGAL_SLUGS.map((slug) => {
            const own = resolveLegalPage(slug, storeLegalRows);
            // Never null (the web sitemap needs a date): a template-backed
            // slug changes with the store's trader details, so it uses
            // the store's own updated_at.
            return {
              slug,
              lastmod:
                own.state === 'published' && own.page
                  ? own.page.updated_at
                  : store.updated_at,
            };
          })
        : // MARKETPLACE: the template filled with the platform seller; it
          // only changes with the store (name / URL) or a release.
          STORE_LEGAL_SLUGS.map((slug) => ({
            slug,
            lastmod: store.updated_at,
          })),
      ...(market
        ? {
            market: toMarketRoute(market),
            markets: (await this.markets.listLive(store.id)) ?? [],
          }
        : {}),
    };
  }

  async getSampleProduct(storeSlug: string, viewer?: StorefrontViewer | null) {
    const store = await this.prisma.store.findUnique({
      where: { slug: storeSlug },
      include: { creator: true },
    });
    if (!store) throw this.storeNotFound();
    if (!(await this.open(store, viewer))) return null;

    const own = await this.prisma.product.findFirst({
      where: { creator_id: store.creator.id, status: 'PUBLISHED' },
      include: {
        translations: {
          select: { locale: true, title: true, description: true, slug: true },
        },
        images: { orderBy: [{ is_featured: 'desc' }, { sort_order: 'asc' }] },
        videos: PRODUCT_VIDEOS_INCLUDE,
        stories: PRODUCT_STORIES_INCLUDE,
        variants: { where: { is_active: true }, include: { images: true } },
        faqs: {
          include: { translations: true },
          orderBy: { sort_order: 'asc' },
        },
      },
      orderBy: { updated_at: 'desc' },
    });
    if (own) {
      const slug = own.translations.find((t) => !!t.slug)?.slug || own.id;
      const basePrice = Number(own.base_price);
      return {
        id: own.id,
        slug,
        base_price: basePrice,
        compare_at_price: own.compare_at_price
          ? Number(own.compare_at_price)
          : undefined,
        translations: own.translations,
        images: own.images.map((img) => ({
          url: img.url,
          alt_text: img.alt_text,
          sort_order: img.sort_order,
        })),
        ...storefrontVideosField(own.videos),
        ...storefrontStoriesField(own.stories),
        // Mirror the live product payload: the preview renders the real
        // ProductDetailClient, which needs options/images per variant and the
        // option config (styles, color/image maps) to not fall over.
        variant_option_config: own.variant_option_config,
        variants: own.variants.map((v) => ({
          id: v.id,
          options: v.options ?? {},
          price: basePrice + Number(v.price_adjustment || 0),
          compare_at_price: v.compare_at_price
            ? Number(v.compare_at_price)
            : undefined,
          stock: v.stock_quantity ?? undefined,
          sku: v.sku ?? undefined,
          mpn: v.mpn ?? undefined,
          images: v.images || [],
        })),
        faqs: own.faqs,
      };
    }

    // Marketplace (influencer) stores usually sell only custom products:
    // fall back to the creator's most recently updated published one, in
    // exactly the payload the product page serves (getProduct by its slug),
    // so every product block of the template editor has real data.
    // INDEPENDENT stores never serve custom products (getProduct 404s them).
    if (store.store_type !== StoreType.INDEPENDENT) {
      const custom = await this.prisma.customProduct.findFirst({
        where: { creator_id: store.creator.id, status: 'PUBLISHED' },
        select: {
          id: true,
          translations: { select: { slug: true } },
        },
        orderBy: { updated_at: 'desc' },
      });
      const slug = custom?.translations.find((t) => !!t.slug)?.slug;
      if (custom && slug) {
        try {
          const payload = await this.getProduct(
            storeSlug,
            slug,
            undefined,
            undefined,
            undefined,
            viewer,
          );
          // An owner's DRAFT own product with the same slug would win the
          // product-page lookup; only the custom product itself is a sample.
          if (payload.id === custom.id) return { ...payload, slug };
        } catch (err) {
          if (!(err instanceof NotFoundException)) throw err;
        }
      }
    }

    // No published product in the store yet — return a placeholder so the
    // builder still has something to render in the preview iframe.
    return null;
  }

  /**
   * Navigation menus for a store, with items ordered. Public read used by the
   * storefront chrome (header/footer) to resolve a menu key → items. M6.3 /
   * M6.7: an item that links a collection that is not served (INTERNAL,
   * inactive, unknown, or under such an ancestor) is dropped together with
   * its descendants, and the `url` of the kept COLLECTION items is the
   * collection's hierarchical `/collections/<path…>` at serve time (one
   * extra query, only when some item is a COLLECTION; the stored url is
   * not touched). A PAGE item's `url` is its linked page's current
   * `/<slug>` (one query per page system, only when some item links a page).
   */
  async getMenus(storeSlug: string, viewer?: StorefrontViewer | null) {
    const store = await this.prisma.store.findUnique({
      where: { slug: storeSlug },
      select: { id: true, creator_id: true, status: true },
    });
    if (!store) throw this.storeNotFound();
    if (!(await this.open(store, viewer))) return [];
    const menus = await this.prisma.menu.findMany({
      where: { store_id: store.id },
      include: {
        items: {
          orderBy: { sort_order: 'asc' },
          select: {
            id: true,
            parent_id: true,
            kind: true,
            resource_id: true,
            label: true,
            label_i18n: true,
            url: true,
            open_in_new_tab: true,
            sort_order: true,
          },
        },
      },
      orderBy: { created_at: 'asc' },
    });

    const linksCollection = menus.some((m) =>
      m.items.some((it) => it.kind === 'COLLECTION' && it.resource_id),
    );
    const paths = linksCollection
      ? await this.collectionPaths(store.creator_id)
      : null;

    const pageSlugs = await this.menuPageSlugs(store.id, menus);

    return menus.map((m) => {
      const items = paths
        ? rewriteCollectionMenuItems(m.items, paths)
        : m.items;
      return {
        id: m.id,
        key: m.key,
        name: m.name,
        items: pageSlugs ? rewritePageMenuItems(items, pageSlugs) : items,
      };
    });
  }

  /**
   * Current slug of every root page (v2 or legacy) a PAGE menu item links,
   * by page id; null when no item links a page. A renamed page's menu link
   * then follows the new slug even if its stored URL is stale.
   */
  private async menuPageSlugs(
    storeId: string,
    menus: { items: { kind: string; resource_id: string | null }[] }[],
  ): Promise<Map<string, string> | null> {
    const ids = [
      ...new Set(
        menus.flatMap((m) =>
          m.items
            .filter((it) => it.kind === 'PAGE' && !!it.resource_id)
            .map((it) => it.resource_id as string),
        ),
      ),
    ];
    if (!ids.length) return null;
    const [v2, legacy] = await Promise.all([
      this.prisma.page.findMany({
        where: { id: { in: ids }, store_id: storeId, slug: { not: null } },
        select: { id: true, slug: true },
      }),
      this.prisma.staticPage.findMany({
        where: { id: { in: ids }, store_id: storeId },
        select: { id: true, slug: true },
      }),
    ]);
    const out = new Map<string, string>();
    for (const p of legacy) if (p.slug) out.set(p.id, p.slug);
    for (const p of v2) if (p.slug) out.set(p.id, p.slug);
    return out;
  }

  /**
   * Read the live published version of a v2 Page. Returns the frozen snapshot
   * so storefront rendering doesn't see in-progress drafts. Returns null if
   * there is no published version yet — caller decides whether to fall back
   * to default content.
   *
   * - HOME, PRODUCT_TEMPLATE, HEADER, FOOTER, CATALOG_TEMPLATE,
   *   COLLECTION_TEMPLATE and (M185) the four BLOG_*_TEMPLATE types: there's
   *   one per store, no slug needed.
   * - STATIC and LANDING: identified by (store, slug).
   */
  async getPublishedPage(
    storeSlug: string,
    opts:
      | {
          type:
            | 'HOME'
            | 'PRODUCT_TEMPLATE'
            | 'HEADER'
            | 'FOOTER'
            | 'CATALOG_TEMPLATE'
            | 'COLLECTION_TEMPLATE'
            | 'BLOG_INDEX_TEMPLATE'
            | 'BLOG_POST_TEMPLATE'
            | 'BLOG_CATEGORY_TEMPLATE'
            | 'BLOG_TAG_TEMPLATE'
            | 'BLOG_AUTHOR_TEMPLATE';
        }
      | { type: 'STATIC' | 'LANDING'; slug: string }
      // Either slugged type (M6.6: landing pages are served at the root too).
      | { type: 'SLUG'; slug: string },
    viewer?: StorefrontViewer | null,
  ) {
    const store = await this.prisma.store.findUnique({
      where: { slug: storeSlug },
    });
    if (!store) throw this.storeNotFound();
    // Closed store: no published snapshot for the public (null = "nothing
    // published yet" on the storefront), full for the owner / admin.
    if (!(await this.open(store, viewer))) return null;

    // Only rows with a published snapshot qualify. Singleton types are
    // looked up by (store, type) alone, so if a duplicate draft row ever
    // exists (e.g. two concurrent ensures) the published one still wins.
    const whereType: Prisma.PageWhereInput = {
      store_id: store.id,
      type: opts.type === 'SLUG' ? { in: ['STATIC', 'LANDING'] } : opts.type,
      published_version_id: { not: null },
    };
    const bySlug =
      opts.type === 'STATIC' || opts.type === 'LANDING' || opts.type === 'SLUG';
    const find = (slug?: Prisma.StringFilter) =>
      this.prisma.page.findFirst({
        where: slug ? { ...whereType, slug } : whereType,
        include: { published_version: true },
      });
    const page = bySlug
      ? await findBySlugTolerant(opts.slug, find)
      : await find();
    if (!page || !page.published_version) return null;
    return {
      id: page.id,
      type: page.type,
      slug: page.slug,
      seo: page.seo,
      snapshot: page.published_version.snapshot,
      published_at: page.published_version.published_at,
    };
  }

  // ── Price computation helpers ──────────────────────────

  /**
   * The base-product variants an imported product shows: the creator's
   * selection when there is one, else every (active) variant of the base.
   */
  private customSourceVariants(
    cp: CustomProductPricingSource,
  ): PricedVariant[] {
    const hasSelectedVariants =
      cp.selected_variants && cp.selected_variants.length > 0;
    return hasSelectedVariants
      ? cp.selected_variants!.map((sv) => ({
          ...sv.variant,
          _custom_price: sv.custom_price ? Number(sv.custom_price) : undefined,
        }))
      : cp.product.variants || [];
  }

  private computeVariants(cp: CustomProductPricingSource) {
    // Determine which variants to show
    const sourceVariants = this.customSourceVariants(cp);

    return sourceVariants.map((v) => {
      const price = this.computeVariantPrice(cp, v);
      return {
        ...publicVariant(v),
        _custom_price: undefined,
        price,
        compare_at_price: v.compare_at_price
          ? Number(v.compare_at_price)
          : undefined,
        stock: v.stock_quantity ?? 999,
      };
    });
  }

  private computeVariantPrice(
    cp: CustomProductPricingSource,
    variant: PricedVariant,
  ): number {
    switch (cp.pricing_type) {
      case PricingType.SINGLE:
        return Number(cp.final_price) + Number(variant.price_adjustment || 0);

      case PricingType.PER_VARIANT: {
        // custom_price from CustomProductVariant
        if (variant._custom_price !== undefined) {
          return variant._custom_price;
        }
        // Fallback: look up from selected_variants
        const sv = cp.selected_variants?.find(
          (s) => s.variant_id === variant.id,
        );
        return sv?.custom_price
          ? Number(sv.custom_price)
          : Number(cp.product.base_price) +
              Number(variant.price_adjustment || 0);
      }

      case PricingType.MARGIN:
        return (
          Number(cp.product.base_price) +
          Number(variant.price_adjustment || 0) +
          Number(cp.margin_amount || 0)
        );

      default:
        return Number(cp.final_price) + Number(variant.price_adjustment || 0);
    }
  }

  private computeDisplayPrice(
    cp: CustomProductPricingSource,
    variants: { price: number }[],
  ): number {
    if (cp.pricing_type === PricingType.SINGLE) {
      return Number(cp.final_price);
    }
    if (variants.length > 0) {
      return Math.min(...variants.map((v) => v.price));
    }
    return Number(cp.final_price) || 0;
  }
}
