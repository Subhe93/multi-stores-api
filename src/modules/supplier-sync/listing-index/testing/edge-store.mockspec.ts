/*
 * Deterministic small store for the database-backed listing specs: fixed
 * ids, fixed timestamps, every edge the listing rules name (products without
 * variants tracked / untracked / at zero, null variant stock, inactive
 * variants, colour without size and size without colour, keys that differ by
 * case and spaces, a dual swatch, translated option labels, a TAGS
 * collection, internal tags, a MANUAL collection with tied sort_order, equal
 * prices and equal created_at, a product hidden in a market, a fixed-rule
 * market without a rate, a second locale, titles with digits and accents, an
 * empty title).
 *
 * The same catalog is seeded under several slugs (a store without any app,
 * one with markets only, one with markets + supplier_sync), so a spec can
 * compare stores that differ in nothing but their app rows. Seeding is
 * idempotent (an existing store is left untouched) and only ever runs on a
 * client opened by `openGuardedPrisma` (nb_loadtest).
 */
import { createHash } from 'crypto';
import type { Prisma, PrismaClient } from '@prisma/client';

/** Stable uuid-shaped id of a label inside a namespace. */
export function edgeId(ns: string, label: string): string {
  const h = createHash('md5').update(`${ns}:${label}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Like edgeId, but ordered by `seq` (variant ids follow insertion order). */
function seqId(ns: string, seq: number, label: string): string {
  const h = createHash('md5').update(`${ns}:${label}`).digest('hex');
  return `${seq.toString(16).padStart(8, '0')}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const T0 = Date.UTC(2026, 10, 1, 9, 0, 0);
const at = (hours: number) => new Date(T0 + hours * 3600_000);

interface VariantSpec {
  options: Record<string, unknown>;
  stock: number | null;
  adj?: number;
  active?: boolean;
  compareAt?: number;
}

interface ProductSpec {
  key: string;
  category: 'tops' | 'bags';
  price: number;
  compareAt?: number;
  /** Hours after T0 (equal values = equal created_at). */
  created: number;
  status?: 'PUBLISHED' | 'DRAFT';
  track?: boolean;
  stock?: number | null;
  titles: Record<string, string>;
  /** Option labels per locale (M159). */
  labels?: Record<string, unknown>;
  config?: unknown;
  variants?: VariantSpec[];
  images?: number;
  /** Collection key -> link sort_order. */
  links?: Record<string, number>;
  /** Market key -> product-level row. */
  market?: Record<string, { price?: number; available?: boolean }>;
  /** Market key -> variant index -> override price. */
  variantMarket?: Record<string, Record<number, number>>;
}

const COLOUR = 'Färg';
const SIZE = 'Storlek';

const PRODUCTS: ProductSpec[] = [
  {
    key: 'p01',
    category: 'tops',
    price: 100,
    compareAt: 140,
    created: 10,
    titles: { sv: 'Tröja 10', en: 'Sweater 10' },
    labels: {
      en: {
        names: { [COLOUR]: 'Colour', [SIZE]: 'Size' },
        values: { [COLOUR]: { Röd: 'Red' } },
      },
    },
    config: [
      {
        name: COLOUR,
        style: 'color',
        values: ['Röd', 'Navy Blue'],
        colorMap: { Röd: '#c8102e', 'Navy Blue': '#1b2a49' },
      },
      { name: SIZE, style: 'text', values: ['S', 'M'] },
    ],
    variants: [
      { options: { [COLOUR]: 'Röd', [SIZE]: 'S' }, stock: 5 },
      { options: { [COLOUR]: 'Röd', [SIZE]: 'M' }, stock: 0, adj: 10 },
      { options: { [COLOUR]: 'Navy Blue', [SIZE]: 'S' }, stock: null },
      { options: { [COLOUR]: 'Navy Blue', [SIZE]: 'M' }, stock: 0, adj: 10 },
    ],
    images: 2,
    links: { new: 2, 'tag-sale': 0 },
    variantMarket: { eu: { 1: 12.5 } },
  },
  {
    key: 'p02',
    category: 'tops',
    price: 100,
    created: 10,
    titles: { sv: 'Tröja 2', en: 'Sweater 2' },
    config: [
      {
        name: COLOUR,
        style: 'color',
        values: ['navy  blue', 'Svart/Vit', 'Grön'],
        colorMap: { 'navy  blue': '#000080' },
        dualColorMap: { 'Svart/Vit': ['#000000', '#ffffff'] },
      },
      { name: SIZE, style: 'text', values: ['M', 'L', 'XL'] },
    ],
    variants: [
      { options: { [COLOUR]: 'navy  blue', [SIZE]: 'M' }, stock: 3 },
      { options: { [COLOUR]: 'Svart/Vit', [SIZE]: 'L' }, stock: 2 },
      { options: { [COLOUR]: 'Svart/Vit', [SIZE]: 'M' }, stock: 0 },
      {
        options: { [COLOUR]: 'Grön', [SIZE]: 'XL' },
        stock: 9,
        active: false,
      },
    ],
    images: 2,
    links: { new: 1 },
  },
  {
    key: 'p03',
    category: 'bags',
    price: 80,
    created: 9,
    track: true,
    stock: 0,
    titles: { sv: 'Ärtväska', en: 'Pea bag' },
    images: 1,
    links: { sale: 0 },
  },
  {
    key: 'p04',
    category: 'bags',
    price: 250,
    created: 8,
    track: false,
    stock: null,
    titles: { sv: 'Öljacka', en: 'Oil jacket' },
    images: 1,
  },
  {
    key: 'p05',
    category: 'bags',
    price: 80,
    compareAt: 95,
    created: 7,
    track: true,
    stock: 3,
    titles: { sv: 'Apa', en: 'Monkey' },
    images: 1,
    links: { new: 1 },
  },
  {
    key: 'p06',
    category: 'tops',
    price: 60,
    created: 6,
    titles: { sv: 'Skor numeriska', en: 'Numeric shoes' },
    config: [{ name: SIZE, style: 'text', values: ['38', '40', '42'] }],
    variants: [
      { options: { [SIZE]: '38' }, stock: null },
      { options: { [SIZE]: '40' }, stock: null },
      { options: { [SIZE]: '42' }, stock: null, adj: 5 },
    ],
    images: 1,
    links: { 'tag-new': 0 },
  },
  {
    key: 'p07',
    category: 'tops',
    price: 45,
    created: 5,
    titles: { sv: 'Slutsåld färg', en: 'Sold out colour' },
    variants: [
      { options: { Color: 'Red' }, stock: 0 },
      { options: { Color: 'Blue' }, stock: 0 },
    ],
    images: 1,
    links: { hidden: 0, new: 7 },
  },
  {
    key: 'p08',
    category: 'tops',
    price: 300,
    created: 4,
    titles: { sv: 'Tröja 1', en: 'Sweater 1' },
    labels: {
      en: { values: { [COLOUR]: { Gul: 'Yellow', Röd: 'Red' } } },
    },
    config: [
      {
        name: COLOUR,
        style: 'color',
        values: ['Röd', 'Gul'],
        colorMap: { Röd: '#ff0000', Gul: '#facc15' },
      },
      { name: SIZE, style: 'text', values: ['S'] },
    ],
    variants: [
      { options: { [COLOUR]: 'Röd', [SIZE]: 'S' }, stock: 1 },
      { options: { [COLOUR]: 'Gul', [SIZE]: 'S' }, stock: 2 },
    ],
    images: 2,
    links: { new: 0, kids: 0 },
  },
  {
    key: 'p09',
    category: 'tops',
    price: 120,
    created: 3,
    titles: { sv: '' },
    variants: [
      { options: { [COLOUR]: 'Blå, mörk', [SIZE]: 'One size' }, stock: 4 },
    ],
    images: 0,
  },
  {
    key: 'p10',
    category: 'bags',
    price: 150,
    created: 2,
    track: true,
    stock: 20,
    titles: { en: 'Zebra bag' },
    images: 1,
    links: { sale: 3 },
  },
  {
    key: 'p11',
    category: 'tops',
    price: 999,
    created: 12,
    status: 'DRAFT',
    titles: { sv: 'Utkast', en: 'Draft' },
    variants: [{ options: { [COLOUR]: 'Lila', [SIZE]: 'S' }, stock: 5 }],
    links: { new: 3 },
  },
  {
    key: 'p12',
    category: 'tops',
    price: 180,
    created: 1,
    titles: { sv: 'Dold i EU', en: 'Hidden in EU' },
    variants: [
      { options: { [COLOUR]: 'Röd', [SIZE]: 'L' }, stock: 6 },
      { options: { [COLOUR]: 'Gul', [SIZE]: 'L' }, stock: 0 },
    ],
    images: 1,
    links: { new: 5 },
    market: { eu: { available: false }, fx: { price: 21 } },
  },
  {
    key: 'p13',
    category: 'bags',
    price: 180,
    created: 1,
    track: true,
    stock: 8,
    titles: { sv: 'Fast pris', en: 'Fixed price' },
    images: 1,
    links: { sale: 1, 'tag-sale': 0 },
    market: { eu: { price: 9.5 }, fx: { price: 19 } },
  },
  {
    key: 'p14',
    category: 'tops',
    price: 75,
    created: 0,
    titles: { sv: 'tröja liten', en: 'small sweater' },
    variants: [
      { options: { [COLOUR]: 'röd', [SIZE]: 'XS' }, stock: 2 },
      { options: { [COLOUR]: 'röd', [SIZE]: '3XL' }, stock: null, adj: 20 },
      { options: { [COLOUR]: 7, [SIZE]: ' ' }, stock: 1 },
    ],
    images: 1,
  },
];

interface CollectionSpec {
  key: string;
  slug: string;
  parent?: string;
  sort: number;
  rule?: 'MANUAL' | 'TAGS';
  tags?: string[];
  active?: boolean;
  visibility?: 'PUBLIC' | 'INTERNAL';
  names: Record<string, string>;
}

const COLLECTIONS: CollectionSpec[] = [
  {
    key: 'new',
    slug: 'nyheter',
    sort: 0,
    names: { sv: 'Nyheter', en: 'New in' },
  },
  { key: 'sale', slug: 'rea', sort: 0, names: { sv: 'Rea', en: 'Sale' } },
  { key: 'kids', slug: 'barn', parent: 'new', sort: 1, names: { sv: 'Barn' } },
  {
    key: 'tag-sale',
    slug: 'tag-sale',
    sort: 0,
    visibility: 'INTERNAL',
    names: { sv: 'tag sale' },
  },
  {
    key: 'tag-new',
    slug: 'tag-new',
    sort: 0,
    visibility: 'INTERNAL',
    names: { sv: 'tag new' },
  },
  {
    key: 'campaign',
    slug: 'kampanj',
    sort: 2,
    rule: 'TAGS',
    tags: ['tag-sale', 'tag-new'],
    names: { sv: 'Kampanj', en: 'Campaign' },
  },
  { key: 'empty', slug: 'tom', sort: 3, names: { sv: 'Tom' } },
  {
    key: 'hidden',
    slug: 'gomd',
    sort: 4,
    active: false,
    names: { sv: 'Gömd' },
  },
];

export interface EdgeStore {
  slug: string;
  storeId: string;
  creatorId: string;
  /** Product key (p01…) -> id. */
  products: Record<string, string>;
  /** Collection key -> id. */
  collections: Record<string, string>;
  /** Market key -> id (always: default; with markets: eu, fx). */
  markets: Record<string, string>;
}

export interface EdgeStoreOptions {
  slug: string;
  /** markets app on, with a LIVE EUR market and a DRAFT fixed-rule market. */
  markets: boolean;
}

function idsOf(slug: string): EdgeStore {
  return {
    slug,
    storeId: edgeId(slug, 'store'),
    creatorId: edgeId(slug, 'creator'),
    products: Object.fromEntries(
      PRODUCTS.map((p) => [p.key, edgeId(slug, `product:${p.key}`)]),
    ),
    collections: Object.fromEntries(
      COLLECTIONS.map((c) => [c.key, edgeId(slug, `collection:${c.key}`)]),
    ),
    markets: {
      default: edgeId(slug, 'market:default'),
      eu: edgeId(slug, 'market:eu'),
      fx: edgeId(slug, 'market:fx'),
    },
  };
}

/** Removes an edge store with everything it owns (new index tables included). */
export async function deleteEdgeStore(
  prisma: PrismaClient,
  slug: string,
): Promise<void> {
  const ids = idsOf(slug);
  for (const table of [
    'SupplierListingTitle',
    'SupplierListingPrice',
    'SupplierListingItem',
    'SupplierListingFacetValue',
    'SupplierListingState',
  ]) {
    try {
      await prisma.$executeRawUnsafe(
        `DELETE FROM "${table}" WHERE "store_id" = $1`,
        ids.storeId,
      );
    } catch {
      // The table does not exist before the migration: nothing to delete.
    }
  }
  await prisma.product.deleteMany({ where: { creator_id: ids.creatorId } });
  await prisma.creatorCategory.deleteMany({
    where: { creator_id: ids.creatorId },
  });
  await prisma.store.deleteMany({ where: { id: ids.storeId } });
  await prisma.creator.deleteMany({ where: { id: ids.creatorId } });
  await prisma.user.deleteMany({ where: { id: edgeId(slug, 'user') } });
}

export async function seedEdgeStore(
  prisma: PrismaClient,
  opts: EdgeStoreOptions,
): Promise<EdgeStore> {
  const { slug } = opts;
  const ids = idsOf(slug);
  const existing = await prisma.store.findUnique({
    where: { slug },
    select: { id: true },
  });
  if (existing) return ids;

  const catIds = {
    tops: edgeId('nb-edge-shared', 'category:tops'),
    bags: edgeId('nb-edge-shared', 'category:bags'),
  };
  for (const [key, names] of [
    ['tops', { sv: 'Toppar', en: 'Tops' }],
    ['bags', { sv: 'Väskor', en: 'Bags' }],
  ] as const) {
    const id = catIds[key];
    const found = await prisma.category.findUnique({ where: { id } });
    if (found) continue;
    await prisma.category.create({
      data: {
        id,
        slug: `nb-edge-${key}`,
        translations: {
          create: Object.entries(names).map(([locale, name]) => ({
            id: edgeId('nb-edge-shared', `category:${key}:${locale}`),
            locale,
            name,
          })),
        },
      },
    });
  }

  const userId = edgeId(slug, 'user');
  await prisma.user.create({
    data: {
      id: userId,
      email: `${slug}@example.invalid`,
      // Not a usable hash: nobody signs in to this account.
      password_hash: 'edge-store-no-login',
      role: 'CREATOR',
      status: 'ACTIVE',
      email_verified_at: at(0),
      created_at: at(0),
      updated_at: at(0),
    },
  });
  await prisma.creator.create({
    data: {
      id: ids.creatorId,
      user_id: userId,
      display_name: `Edge ${slug}`,
      verified: true,
    },
  });
  await prisma.store.create({
    data: {
      id: ids.storeId,
      creator_id: ids.creatorId,
      slug,
      name: `Listing edge store ${slug}`,
      store_type: 'INDEPENDENT',
      currency: 'SEK',
      status: 'LIVE',
      is_active: true,
      went_live_at: at(0),
      cache_enabled: false,
      tax_country: 'SE',
      created_at: at(0),
      updated_at: at(0),
      language_config: {
        create: {
          primary_locale: 'sv',
          secondary_locales: ['en'],
          fallback_locale: 'sv',
        },
      },
    },
  });
  const markets: Prisma.MarketCreateManyInput[] = [
    {
      id: ids.markets.default,
      store_id: ids.storeId,
      key: 'default',
      name: 'Sverige',
      countries: ['SE'],
      default_locale: 'sv',
      locales: ['en'],
      currency: 'SEK',
      is_default: true,
      status: 'LIVE',
      created_at: at(0),
      updated_at: at(0),
    },
  ];
  if (opts.markets) {
    markets.push(
      {
        id: ids.markets.eu,
        store_id: ids.storeId,
        key: 'eu',
        name: 'EU',
        countries: ['DE'],
        default_locale: 'en',
        locales: [],
        currency: 'EUR',
        is_default: false,
        status: 'LIVE',
        price_rule: {
          mode: 'convert',
          source: 'manual',
          rate: 0.09,
          rounding: { ending: '.99' },
        },
        created_at: at(1),
        updated_at: at(1),
      },
      {
        id: ids.markets.fx,
        store_id: ids.storeId,
        key: 'fx',
        name: 'Fixed',
        countries: ['US'],
        default_locale: 'en',
        locales: [],
        currency: 'USD',
        is_default: false,
        status: 'DRAFT',
        price_rule: { mode: 'fixed' },
        created_at: at(2),
        updated_at: at(2),
      },
    );
  }
  await prisma.market.createMany({ data: markets });
  if (opts.markets) {
    await prisma.storeApp.create({
      data: {
        id: edgeId(slug, 'app:markets'),
        store_id: ids.storeId,
        app_key: 'markets',
        available: true,
        enabled: true,
        enabled_at: at(0),
        created_at: at(0),
        updated_at: at(0),
      },
    });
  }

  await prisma.creatorCategory.createMany({
    data: COLLECTIONS.map((c) => ({
      id: ids.collections[c.key],
      creator_id: ids.creatorId,
      parent_id: c.parent ? ids.collections[c.parent] : null,
      slug: c.slug,
      sort_order: c.sort,
      match_rule: c.rule ?? 'MANUAL',
      match_tags: (c.tags ?? []).map((t) => ids.collections[t]),
      is_active: c.active ?? true,
      visibility: c.visibility ?? 'PUBLIC',
      created_at: at(0),
      updated_at: at(0),
    })),
  });
  await prisma.creatorCategoryTranslation.createMany({
    data: COLLECTIONS.flatMap((c) =>
      Object.entries(c.names).map(([locale, name]) => ({
        id: edgeId(slug, `collection:${c.key}:${locale}`),
        creator_category_id: ids.collections[c.key],
        locale,
        name,
      })),
    ),
  });

  const products: Prisma.ProductCreateManyInput[] = [];
  const translations: Prisma.ProductTranslationCreateManyInput[] = [];
  const images: Prisma.ProductImageCreateManyInput[] = [];
  const variants: Prisma.ProductVariantCreateManyInput[] = [];
  const links: Prisma.ProductCreatorCategoryCreateManyInput[] = [];
  const prices: Prisma.ProductMarketPriceCreateManyInput[] = [];
  let seq = 0;
  for (const p of PRODUCTS) {
    const id = ids.products[p.key];
    products.push({
      id,
      creator_id: ids.creatorId,
      category_id: catIds[p.category],
      product_type: 'TRADITIONAL',
      base_price: p.price,
      compare_at_price: p.compareAt ?? null,
      track_inventory: p.track ?? false,
      stock_quantity: p.stock ?? null,
      status: p.status ?? 'PUBLISHED',
      variant_option_config: (p.config ?? undefined) as Prisma.InputJsonValue,
      created_at: at(p.created),
      updated_at: at(p.created),
    });
    for (const [locale, title] of Object.entries(p.titles)) {
      translations.push({
        id: edgeId(slug, `tr:${p.key}:${locale}`),
        product_id: id,
        locale,
        title,
        description: `<p>${title}</p>`,
        slug: `${p.key}-${locale}`,
        variant_option_labels: (p.labels?.[locale] ??
          undefined) as Prisma.InputJsonValue,
      });
    }
    for (let i = 0; i < (p.images ?? 0); i++) {
      images.push({
        id: edgeId(slug, `img:${p.key}:${i}`),
        product_id: id,
        url: `/uploads/edge/${p.key}-${i}.webp`,
        alt_text: i === 0 ? `${p.key} image` : null,
        sort_order: i,
        is_featured: i === 0,
      });
    }
    const variantIds: string[] = [];
    for (const [i, v] of (p.variants ?? []).entries()) {
      const vid = seqId(slug, ++seq, `variant:${p.key}:${i}`);
      variantIds.push(vid);
      variants.push({
        id: vid,
        product_id: id,
        price_adjustment: v.adj ?? 0,
        compare_at_price: v.compareAt ?? null,
        stock_quantity: v.stock,
        is_active: v.active ?? true,
        options: v.options as Prisma.InputJsonValue,
      });
    }
    for (const [key, sort_order] of Object.entries(p.links ?? {})) {
      links.push({
        product_id: id,
        creator_category_id: ids.collections[key],
        sort_order,
      });
    }
    if (opts.markets) {
      for (const [mk, row] of Object.entries(p.market ?? {})) {
        prices.push({
          id: edgeId(slug, `mp:${p.key}:${mk}`),
          market_id: ids.markets[mk],
          product_id: id,
          variant_id: null,
          price: row.price ?? null,
          available: row.available ?? true,
          updated_at: at(0),
        });
      }
      for (const [mk, rows] of Object.entries(p.variantMarket ?? {})) {
        for (const [ix, price] of Object.entries(rows)) {
          prices.push({
            id: edgeId(slug, `mp:${p.key}:${mk}:${ix}`),
            market_id: ids.markets[mk],
            product_id: id,
            variant_id: variantIds[Number(ix)],
            price,
            available: true,
            updated_at: at(0),
          });
        }
      }
    }
  }
  await prisma.product.createMany({ data: products });
  await prisma.productTranslation.createMany({ data: translations });
  await prisma.productImage.createMany({ data: images });
  await prisma.productVariant.createMany({ data: variants });
  await prisma.productCreatorCategory.createMany({ data: links });
  if (prices.length)
    await prisma.productMarketPrice.createMany({ data: prices });
  return ids;
}

/** Switches a store app on for a store (edge stores of nb_loadtest only). */
export async function enableEdgeApp(
  prisma: PrismaClient,
  storeId: string,
  appKey: string,
  settings: Record<string, unknown> = {},
): Promise<void> {
  await prisma.storeApp.upsert({
    where: { store_id_app_key: { store_id: storeId, app_key: appKey } },
    create: {
      store_id: storeId,
      app_key: appKey,
      available: true,
      enabled: true,
      settings: settings as Prisma.InputJsonValue,
      enabled_at: at(0),
    },
    update: {
      available: true,
      enabled: true,
      settings: settings as Prisma.InputJsonValue,
    },
  });
}
