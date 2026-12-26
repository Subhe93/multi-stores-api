import { CallHandler, ExecutionContext } from '@nestjs/common';
import { lastValueFrom, of } from 'rxjs';
import { StoreStatus, StoreType, UserRole } from '@prisma/client';
import {
  PRIVATE_STORE_KEYS,
  StorefrontService,
  publicBadgePromotionWhere,
  type StoreClosedPayload,
} from './storefront.service';
import type { PrismaService } from '../../prisma/prisma.service';
import type { StoreAppsService } from '../store-apps/store-apps.service';
import type { MarketsContextService } from '../markets/markets-context.service';
import type { MarketPricingService } from '../markets/market-pricing.service';
import type { TaxService } from '../taxes/tax.service';
import { TransformInterceptor } from '../../common/interceptors/transform.interceptor';

// Public storefront contract (plans/headless-booking D2, docs/storefront-api.md).
// External sites (the Prima Trafikskola custom site) read these payloads
// server-side. This spec fails when a documented key disappears or when a
// blocklisted (private) key appears. Adding a NEW nullable key is allowed
// (additive policy) and must be documented in docs/storefront-api.md.

/** Keys the docs promise on GET /storefront/:slug (LIVE store). */
const STORE_DOCUMENTED_KEYS = [
  'id',
  'slug',
  'name',
  'description',
  'logo_url',
  'favicon_url',
  'custom_domain',
  'status',
  'is_active',
  'store_type',
  'currency',
  'language_config',
  'tax',
  'seller_details',
  'card_payments_enabled',
  'kustom_enabled',
  'apps',
  'tracking',
  'pages',
  'cookie_page_slug',
  'theme_key',
  'theme_customizations',
  'theme',
] as const;

/** Keys that must never be in the public store payload. */
const STORE_BLOCKLIST = [
  ...PRIVATE_STORE_KEYS,
  'meta_capi_token',
  'meta_test_event_code',
  'checkout_settings',
  'ga4_measurement_id',
  'meta_pixel_id',
  'tiktok_pixel_id',
  'clarity_project_id',
  'gtm_container_id',
  'gtm_mode',
  'consent_required',
] as const;

/** Keys the docs promise on every own product (list and detail). */
const PRODUCT_DOCUMENTED_KEYS = [
  'id',
  'status',
  'product_type',
  'base_price',
  'track_inventory',
  'stock_quantity',
  'translations',
  'images',
  'variants',
  'promotions',
  'created_at',
  'updated_at',
] as const;

/** Merchant-only product columns that never travel. */
const PRODUCT_BLOCKLIST = [
  'cost_price',
  'external_ref',
  'gtin',
  'mpn',
  'google_product_category',
  'condition',
  'feed_excluded',
  'tags',
] as const;

/**
 * Documented additive product keys: they pass through when the column has a
 * value (own-product scalars are spread). `max_per_order` is added by
 * headless-booking B2a, `requires_shipping` by the no-shipping products
 * feature; the spec pins that the read path carries them.
 */
const PRODUCT_ADDITIVE_KEYS = {
  max_per_order: 2,
  // "Physical product" setting (always present on own products).
  requires_shipping: true,
} as const;

const PRIVATE_VALUES = {
  notification_email: 'owner-private@example.com',
  status_reason: 'Internal admin note',
  golive_requested_at: new Date('2026-11-01T10:00:00Z'),
  stripe_key_lock_until: new Date('2026-11-15T10:00:00Z'),
  cache_enabled: false,
  oss_registered: true,
  shipping_tax_class_id: 'tax-class-private',
  // M170 C: the raw policies stay with the owner.
  merchant_policies: {
    handling: { min_days: 1, max_days: 2 },
    returns: [{ countries: ['SE'], category: 'finite', days: 14 }],
  },
};

function storeRow(status: StoreStatus) {
  return {
    id: 's1',
    slug: 'prima',
    custom_domain: 'boka.example.se',
    name: 'Prima',
    description: 'Driving school',
    logo_url: '/uploads/logo.webp',
    favicon_url: null,
    creator_id: 'c1',
    store_type: StoreType.INDEPENDENT,
    currency: 'SEK',
    status,
    went_live_at: null,
    trader_details: null,
    is_active: status === StoreStatus.LIVE,
    cod_enabled: false,
    show_vendor_name: false,
    tax_rate_bp: null,
    theme_key: 'minimal',
    theme_customizations: {},
    theme_config: {},
    tax_pricing_mode: 'INCLUSIVE',
    tax_basis: 'SHIPPING',
    tax_country: 'SE',
    use_platform_tax_rates: true,
    display_prices_incl_tax: true,
    checkout_settings: null,
    ga4_measurement_id: null,
    meta_pixel_id: null,
    tiktok_pixel_id: null,
    clarity_project_id: null,
    gtm_container_id: null,
    gtm_mode: 'off',
    consent_required: true,
    meta_capi_token: null,
    meta_test_event_code: null,
    created_at: new Date('2026-10-01T10:00:00Z'),
    updated_at: new Date('2026-11-01T10:00:00Z'),
    // Worst case: every private column is set.
    ...PRIVATE_VALUES,
    language_config: {
      id: 'lc1',
      store_id: 's1',
      primary_locale: 'sv',
      secondary_locales: ['en'],
      auto_translate: false,
      fallback_locale: 'en',
    },
    static_pages: [],
    creator: {
      display_name: 'Prima',
      avatar_url: null,
      bio: null,
      cover_url: null,
      stripe_payouts_enabled: false,
      stripe_charges_enabled: false,
      stripe_account_type: null,
    },
    stripe_keys: null,
  };
}

function buildStore(
  status: StoreStatus,
  overrides: Record<string, unknown> = {},
) {
  const store = { ...storeRow(status), ...overrides };
  const prisma = {
    store: {
      findUnique: jest.fn(() => Promise.resolve(store)),
      findFirst: jest.fn(() => Promise.resolve({ id: 's1' })),
    },
    platformConfig: {
      findFirst: jest.fn(() =>
        Promise.resolve({ default_currency: 'SEK', tax_country: 'SE' }),
      ),
    },
    creator: {
      findUnique: jest.fn(() =>
        Promise.resolve({
          kustom_enabled: true,
          kustom_merchant_id: 'K1',
          kustom_shared_secret: 'secret',
        }),
      ),
    },
    page: { findMany: jest.fn(() => Promise.resolve([])) },
  };
  const service = new StorefrontService(
    prisma as unknown as PrismaService,
    {
      storefrontApps: jest.fn(() => Promise.resolve({})),
    } as unknown as StoreAppsService,
    {
      resolve: jest.fn(() => Promise.resolve(null)),
      listLive: jest.fn(() => Promise.resolve(null)),
    } as unknown as MarketsContextService,
    {} as MarketPricingService,
    {} as TaxService,
  );
  return { service };
}

function expectNoPrivateStoreData(payload: unknown) {
  const obj = payload as Record<string, unknown>;
  for (const key of STORE_BLOCKLIST) expect(obj).not.toHaveProperty(key);
  const json = JSON.stringify(payload);
  expect(json).not.toContain(PRIVATE_VALUES.notification_email);
  expect(json).not.toContain(PRIVATE_VALUES.status_reason);
  expect(json).not.toContain(PRIVATE_VALUES.shipping_tax_class_id);
}

describe('public contract: GET /storefront/:slug', () => {
  it('the blocklist names exactly the D3 private columns', () => {
    expect([...PRIVATE_STORE_KEYS].sort()).toEqual(
      Object.keys(PRIVATE_VALUES).sort(),
    );
  });

  it('LIVE store: documented keys present, private columns absent', async () => {
    const { service } = buildStore(StoreStatus.LIVE);
    const payload = (await service.getStore('prima')) as Exclude<
      Awaited<ReturnType<StorefrontService['getStore']>>,
      StoreClosedPayload
    >;
    for (const key of STORE_DOCUMENTED_KEYS)
      expect(payload).toHaveProperty(key);
    expect(payload).toMatchObject({
      slug: 'prima',
      currency: 'SEK',
      store_type: StoreType.INDEPENDENT,
      language_config: { primary_locale: 'sv', secondary_locales: ['en'] },
      tax: {
        pricing_mode: 'INCLUSIVE',
        display_prices_incl_tax: true,
        country: 'SE',
      },
      kustom_enabled: true,
      apps: {},
      tracking: {
        ga4_measurement_id: null,
        meta_pixel_id: null,
        tiktok_pixel_id: null,
        clarity_project_id: null,
        gtm_container_id: null,
        gtm_mode: 'off',
        consent_required: true,
      },
      pages: [],
      cookie_page_slug: null,
    });
    expectNoPrivateStoreData(payload);
  });

  // M188: the GTM id is public only while the mode is preview or live; the
  // raw columns never reach the top level.
  it.each([
    ['live', 'GTM-WH48P24B', 'GTM-WH48P24B', 'live'],
    ['preview', 'GTM-WH48P24B', 'GTM-WH48P24B', 'preview'],
    ['off', 'GTM-WH48P24B', null, 'off'],
    ['live', null, null, 'off'],
  ])(
    'GTM mode %s with id %s publishes tracking.gtm_container_id=%s, gtm_mode=%s',
    async (mode, id, publicId, publicMode) => {
      const { service } = buildStore(StoreStatus.LIVE, {
        gtm_container_id: id,
        gtm_mode: mode,
      });
      const payload = await service.getStore('prima');
      expect(payload).toMatchObject({
        tracking: { gtm_container_id: publicId, gtm_mode: publicMode },
      });
      expectNoPrivateStoreData(payload);
    },
  );

  // M178: only the handling days of the merchant policies are public, so
  // the storefront can show one total delivery time (handling + transit).
  it('LIVE store with handling: handling_days is public, the raw policies are not', async () => {
    const { service } = buildStore(StoreStatus.LIVE);
    const payload = await service.getStore('prima');
    expect(payload).toMatchObject({ handling_days: { min: 1, max: 2 } });
    expect(payload).not.toHaveProperty('merchant_policies');
    // Nothing else of the policies leaks (the return policy days).
    expect(JSON.stringify(payload)).not.toContain('"returns"');
    expect(JSON.stringify(payload)).not.toContain('"finite"');
  });

  it.each([
    ['null', null],
    [
      'returns only',
      {
        returns: [{ countries: ['SE'], category: 'finite', days: 14 }],
      },
    ],
    ['a malformed value', { handling: { min_days: 5, max_days: 1 } }],
  ])(
    'LIVE store with merchant_policies %s: no handling_days key',
    async (_label, merchant_policies) => {
      const { service } = buildStore(StoreStatus.LIVE, { merchant_policies });
      const payload = await service.getStore('prima');
      expect(payload).not.toHaveProperty('handling_days');
      expect(payload).not.toHaveProperty('merchant_policies');
    },
  );

  it('closed shell never carries handling_days', async () => {
    const { service } = buildStore(StoreStatus.DRAFT);
    expect(await service.getStore('prima')).not.toHaveProperty('handling_days');
  });

  it('owner preview (non-LIVE) never carries the private columns either', async () => {
    const { service } = buildStore(StoreStatus.PENDING_REVIEW);
    const res = await service.ownerPreview('prima', {
      id: 'admin',
      role: UserRole.ADMIN,
    });
    expect(res).toMatchObject({ preview: true, slug: 'prima' });
    expectNoPrivateStoreData(res);
  });

  it('closed shell: no catalog, no private data', async () => {
    const { service } = buildStore(StoreStatus.DRAFT);
    const res = await service.getStore('prima');
    expect(res).toMatchObject({ coming_soon: true, is_active: false });
    expectNoPrivateStoreData(res);
  });
});

function ownProductRow() {
  return {
    id: 'p1',
    provider_id: null,
    creator_id: 'c1',
    category_id: 'cat1',
    product_type: 'TRADITIONAL',
    customization_type: null,
    base_price: 4500,
    compare_at_price: null,
    cost_price: 1200,
    sku: 'RISK1-2026-12-01',
    track_inventory: true,
    stock_quantity: 3,
    weight: null,
    weight_unit: 'kg',
    variant_option_config: null,
    shipping_profile_id: null,
    tax_class_id: null,
    tax_exempt: false,
    status: 'PUBLISHED',
    is_featured: false,
    external_ref: 'wc-123',
    gtin: '4006381333931',
    mpn: 'M-1',
    brand: null,
    google_product_category: '1604',
    condition: 'new',
    feed_excluded: false,
    primary_creator_category_id: null,
    created_at: new Date('2026-11-01T10:00:00Z'),
    updated_at: new Date('2026-11-02T10:00:00Z'),
    ...PRODUCT_ADDITIVE_KEYS,
    translations: [
      {
        id: 't1',
        product_id: 'p1',
        locale: 'sv',
        title: 'Riskettan 2026-12-01 17:00',
        description: '<p>Kurs</p>',
        slug: 'riskettan-2026-12-01',
        meta_title: null,
        meta_desc: null,
        short_description: null,
      },
    ],
    images: [
      {
        id: 'i1',
        product_id: 'p1',
        variant_id: null,
        url: '/uploads/products/risk1.webp',
        alt_text: null,
        sort_order: 0,
        is_featured: true,
      },
    ],
    variants: [
      {
        id: 'v1',
        product_id: 'p1',
        sku: null,
        price_adjustment: 500,
        compare_at_price: null,
        stock_quantity: null,
        is_active: true,
        options: { language: 'English' },
        external_ref: 'wc-var-1',
        images: [],
      },
    ],
    category: null,
    attributes: [],
    creator_categories: [],
    custom_fields: [],
    faqs: [],
    shipping_profile: null,
  };
}

function buildCatalog() {
  const store = {
    id: 's1',
    slug: 'prima',
    creator_id: 'c1',
    store_type: StoreType.INDEPENDENT,
    status: StoreStatus.LIVE,
    show_vendor_name: false,
    currency: 'SEK',
    tax_country: 'SE',
    creator: { id: 'c1' },
  };
  const prisma = {
    store: { findUnique: jest.fn(() => Promise.resolve(store)) },
    product: {
      findMany: jest.fn(() => Promise.resolve([ownProductRow()])),
      findFirst: jest.fn(() => Promise.resolve(ownProductRow())),
      count: jest.fn(() => Promise.resolve(1)),
    },
    customProduct: {
      findMany: jest.fn(() => Promise.resolve([])),
      findFirst: jest.fn(() => Promise.resolve(null)),
    },
    promotion: { findMany: jest.fn(() => Promise.resolve([])) },
    bundle: { findMany: jest.fn(() => Promise.resolve([])) },
    creatorCategory: {
      findMany: jest.fn(() =>
        Promise.resolve([
          {
            id: 'cc1',
            creator_id: 'c1',
            parent_id: null,
            slug: 'riskettan',
            thumbnail_url: null,
            match_rule: 'MANUAL',
            match_tags: [],
            sort_order: 0,
            is_active: true,
            external_ref: 'wc-cat-1',
            noindex_when_empty: false,
            visibility: 'PUBLIC',
            created_at: new Date('2026-10-01T10:00:00Z'),
            updated_at: new Date('2026-10-01T10:00:00Z'),
            translations: [
              {
                id: 'cct1',
                creator_category_id: 'cc1',
                locale: 'sv',
                name: 'Riskettan',
                description: null,
                long_description: null,
                meta_title: null,
                meta_desc: null,
              },
            ],
          },
        ]),
      ),
    },
    platformConfig: {
      findFirst: jest.fn(() => Promise.resolve({ default_currency: 'SEK' })),
    },
  };
  const service = new StorefrontService(
    prisma as unknown as PrismaService,
    {
      isEnabled: jest.fn(() => Promise.resolve(false)),
      getSettings: jest.fn(() => Promise.resolve({})),
    } as unknown as StoreAppsService,
    {
      resolve: jest.fn(() => Promise.resolve(null)),
    } as unknown as MarketsContextService,
    {} as MarketPricingService,
    {} as TaxService,
  );
  return { service, prisma };
}

function expectProductContract(p: Record<string, unknown>) {
  for (const key of PRODUCT_DOCUMENTED_KEYS) expect(p).toHaveProperty(key);
  for (const key of PRODUCT_BLOCKLIST) expect(p).not.toHaveProperty(key);
  expect(p).toMatchObject({
    id: 'p1',
    status: 'PUBLISHED',
    // Decimal columns arrive as numbers; base_price is in the store
    // currency and includes tax when tax.pricing_mode is INCLUSIVE.
    base_price: 4500,
    track_inventory: true,
    stock_quantity: 3,
    translations: [
      {
        locale: 'sv',
        title: 'Riskettan 2026-12-01 17:00',
        slug: 'riskettan-2026-12-01',
      },
    ],
    images: [{ url: '/uploads/products/risk1.webp', sort_order: 0 }],
    promotions: [],
    ...PRODUCT_ADDITIVE_KEYS,
  });
  const variants = p.variants as Record<string, unknown>[];
  expect(variants).toHaveLength(1);
  // price = base_price + price_adjustment; an untracked variant stock
  // (null) is served as 999.
  expect(variants[0]).toMatchObject({
    id: 'v1',
    price: 5000,
    stock: 999,
    options: { language: 'English' },
  });
  expect(variants[0]).not.toHaveProperty('external_ref');
  expect(JSON.stringify(p)).not.toContain('wc-');
}

describe('public contract: products', () => {
  it('GET /storefront/:slug/products without page is a plain array of the documented shape (full list, or the first N with limit)', async () => {
    const { service } = buildCatalog();
    for (const filters of [{}, { limit: 1 }, { limit: 5 }]) {
      const list = (await service.getProducts('prima', filters)) as Record<
        string,
        unknown
      >[];
      expect(Array.isArray(list)).toBe(true);
      expect(list).toHaveLength(1);
      expectProductContract(list[0]);
    }
  });

  it('GET /storefront/:slug/products with page is { items, total, page, limit, has_more }, items of the same shape', async () => {
    const { service } = buildCatalog();
    const first = (await service.getProducts('prima', {
      page: 1,
      limit: 1,
    })) as { items: Record<string, unknown>[] };
    expect(first).toMatchObject({
      total: 1,
      page: 1,
      limit: 1,
      has_more: false,
    });
    expect(first.items).toHaveLength(1);
    expectProductContract(first.items[0]);
    // A page beyond the end: no items, the true total.
    await expect(
      service.getProducts('prima', { page: 2, limit: 1 }),
    ).resolves.toEqual({
      items: [],
      total: 1,
      page: 2,
      limit: 1,
      has_more: false,
    });
  });

  it('GET /storefront/:slug/products/:productSlug carries the same core keys', async () => {
    const { service } = buildCatalog();
    const p = (await service.getProduct(
      'prima',
      'riskettan-2026-12-01',
    )) as Record<string, unknown>;
    // The product page alone serves the own product's mpn (for its JSON-LD);
    // every other product read keeps it merchant-only.
    expect(p.mpn).toBe('M-1');
    const { mpn: _mpn, ...withoutMpn } = p;
    void _mpn;
    expectProductContract(withoutMpn);
    expect(p).toHaveProperty('custom_fields');
    expect(p).toHaveProperty('bundles');
    // Empty video / story relations are omitted entirely.
    expect(p).not.toHaveProperty('videos');
    expect(p).not.toHaveProperty('stories');
  });

  it('email_note (headless booking E2) is never requested nor served', async () => {
    // PrismaService omits ProductTranslation.email_note globally; a read only
    // gets it by naming the column. The storefront never does.
    const { service, prisma } = buildCatalog();
    const list = await service.getProducts('prima', {});
    const one = await service.getProduct('prima', 'riskettan-2026-12-01');
    expect(JSON.stringify([list, one])).not.toContain('email_note');
    const args = [
      ...prisma.product.findMany.mock.calls,
      ...prisma.product.findFirst.mock.calls,
    ];
    expect(args.length).toBeGreaterThan(0);
    expect(JSON.stringify(args)).not.toContain('email_note');
  });

  it('GET /storefront/:slug/creator-categories hides importer and rule internals', async () => {
    const { service } = buildCatalog();
    const tree = (await service.getCreatorCategories('prima')) as Record<
      string,
      unknown
    >[];
    expect(tree).toHaveLength(1);
    expect(tree[0]).toMatchObject({
      id: 'cc1',
      slug: 'riskettan',
      parent_id: null,
      path: ['riskettan'],
      children: [],
      translations: [{ locale: 'sv', name: 'Riskettan' }],
    });
    for (const key of [
      'external_ref',
      'creator_id',
      'match_rule',
      'match_tags',
    ]) {
      expect(tree[0]).not.toHaveProperty(key);
    }
  });
});

// Imported (custom) products of a MARKETPLACE store: the SELLING price only
// (never the provider's cost price) and, since the imported-stock fix, the
// provider's stock of the base product with the own-product semantics.

/** Keys the docs promise on every imported product (list and detail). */
const CUSTOM_PRODUCT_DOCUMENTED_KEYS = [
  'id',
  'status',
  'base_price',
  'track_inventory',
  'stock_quantity',
  'translations',
  'images',
  'variants',
  'pricing_type',
  '_type',
] as const;

function baseProviderRow() {
  return {
    ...ownProductRow(),
    id: 'base1',
    provider_id: 'prov1',
    creator_id: null,
    base_price: 45,
    cost_price: 12,
    compare_at_price: null,
    track_inventory: true,
    stock_quantity: 7,
    external_ref: 'wc-base',
    variants: [],
    provider: { id: 'prov1', company_name: 'Newroj', logo_url: null },
    videos: [],
    stories: [],
  };
}

function customProductRow() {
  return {
    id: 'cp1',
    creator_id: 'c1',
    product_id: 'base1',
    status: 'PUBLISHED',
    pricing_type: 'SINGLE',
    final_price: 150,
    margin_amount: null,
    primary_creator_category_id: null,
    created_at: new Date('2026-11-01T10:00:00Z'),
    updated_at: new Date('2026-11-02T10:00:00Z'),
    translations: [
      { id: 'ct1', locale: 'sv', title: 'Hoodie', slug: 'hoodie' },
    ],
    mockup_images: [{ id: 'm1', url: '/uploads/mockup.webp', sort_order: 0 }],
    selected_variants: [],
    field_values: [],
    faqs: [],
    creator_categories: [],
    product: baseProviderRow(),
  };
}

function buildCustomCatalog() {
  const store = {
    id: 's1',
    slug: 'shop',
    creator_id: 'c1',
    store_type: StoreType.MARKETPLACE,
    status: StoreStatus.LIVE,
    show_vendor_name: false,
    currency: 'SEK',
    tax_country: 'SE',
    creator: { id: 'c1' },
  };
  const prisma = {
    store: { findUnique: jest.fn(() => Promise.resolve(store)) },
    product: {
      findMany: jest.fn(() => Promise.resolve([])),
      findFirst: jest.fn(() => Promise.resolve(null)),
    },
    customProduct: {
      findMany: jest.fn(() => Promise.resolve([customProductRow()])),
      findFirst: jest.fn(() => Promise.resolve(customProductRow())),
    },
    shippingProfile: { findFirst: jest.fn(() => Promise.resolve(null)) },
    promotion: { findMany: jest.fn(() => Promise.resolve([])) },
    bundle: { findMany: jest.fn(() => Promise.resolve([])) },
    creatorCategory: { findMany: jest.fn(() => Promise.resolve([])) },
    platformConfig: {
      findFirst: jest.fn(() => Promise.resolve({ default_currency: 'SEK' })),
    },
  };
  const service = new StorefrontService(
    prisma as unknown as PrismaService,
    {
      isEnabled: jest.fn(() => Promise.resolve(false)),
      getSettings: jest.fn(() => Promise.resolve({})),
    } as unknown as StoreAppsService,
    {
      resolve: jest.fn(() => Promise.resolve(null)),
    } as unknown as MarketsContextService,
    {} as MarketPricingService,
    {} as TaxService,
  );
  return { service, prisma };
}

function expectCustomProductContract(p: Record<string, unknown>) {
  for (const key of CUSTOM_PRODUCT_DOCUMENTED_KEYS) {
    expect(p).toHaveProperty(key);
  }
  expect(p).toMatchObject({
    id: 'cp1',
    _type: 'custom_product',
    // The creator's selling price, never the provider's 45.
    base_price: 150,
    // The provider's stock of the base product.
    track_inventory: true,
    stock_quantity: 7,
  });
  const json = JSON.stringify(p);
  expect(p).not.toHaveProperty('cost_price');
  expect(json).not.toContain('cost_price');
  expect(json).not.toContain('"base_price":45');
  expect(json).not.toContain('wc-');
}

describe('public contract: imported (custom) products', () => {
  it('the list row carries the selling price and the base product stock', async () => {
    const { service } = buildCustomCatalog();
    const list = (await service.getProducts('shop', {})) as Record<
      string,
      unknown
    >[];
    expect(list).toHaveLength(1);
    expectCustomProductContract(list[0]);
  });

  it('the detail carries the same keys', async () => {
    const { service } = buildCustomCatalog();
    const p = (await service.getProduct('shop', 'hoodie')) as Record<
      string,
      unknown
    >;
    expectCustomProductContract(p);
  });

  it('an untracked base product reads as untracked', async () => {
    const { service, prisma } = buildCustomCatalog();
    const row = customProductRow();
    row.product = {
      ...row.product,
      track_inventory: false,
      stock_quantity: null as unknown as number,
    };
    prisma.customProduct.findMany.mockResolvedValueOnce([row]);
    const [p] = (await service.getProducts('shop', {})) as Record<
      string,
      unknown
    >[];
    expect(p).toMatchObject({ track_inventory: false, stock_quantity: null });
  });
});

describe('public contract: envelope', () => {
  it('every success is wrapped as { success: true, data, timestamp }', async () => {
    const out = await lastValueFrom(
      new TransformInterceptor().intercept(
        {} as ExecutionContext,
        { handle: () => of([{ id: 'p1' }]) } as CallHandler,
      ),
    );
    expect(out).toMatchObject({ success: true, data: [{ id: 'p1' }] });
    expect(Object.keys(out).sort()).toEqual(['data', 'success', 'timestamp']);
    expect(typeof (out as { timestamp: unknown }).timestamp).toBe('string');
  });
});

// "Store without customer accounts" and the return button label: additive
// keys of the `checkout` block, served only when true / set. The strict
// cases above cover the stores without them.
describe('public contract: checkout block additive keys', () => {
  const base = {
    after_add_to_cart: 'stay',
    phone_required: false,
    pay_button_label: null,
    coupon_param: ['coupon'],
    coupon_autoapply: false,
  };
  const site = {
    ...base,
    external_site_url: 'https://example.se/',
    return_url: null,
    return_mode: 'button',
    back_label: null,
  };

  async function checkoutOf(settings: unknown) {
    const { service } = buildStore(StoreStatus.LIVE);
    const prisma = (
      service as unknown as {
        prisma: {
          store: { findUnique: () => Promise<{ checkout_settings: unknown }> };
        };
      }
    ).prisma;
    (await prisma.store.findUnique()).checkout_settings = settings;
    const payload = (await service.getStore('prima')) as unknown as Record<
      string,
      unknown
    >;
    expect(payload).not.toHaveProperty('checkout_settings');
    return payload;
  }

  it('no_customer_accounts: true only while on', async () => {
    expect(
      (await checkoutOf({ no_customer_accounts: true })).checkout,
    ).toStrictEqual({ ...base, no_customer_accounts: true });
    for (const off of [
      null,
      {},
      { no_customer_accounts: false },
      { no_customer_accounts: 'true' },
    ])
      expect(await checkoutOf(off)).not.toHaveProperty('checkout');
  });

  it('show_shipping_early: true only while on', async () => {
    expect(
      (await checkoutOf({ show_shipping_early: true })).checkout,
    ).toStrictEqual({ ...base, show_shipping_early: true });
    for (const off of [
      null,
      {},
      { show_shipping_early: false },
      { show_shipping_early: 'true' },
    ])
      expect(await checkoutOf(off)).not.toHaveProperty('checkout');
  });

  it('return_label: only when set next to a valid external site', async () => {
    expect(
      (
        await checkoutOf({
          external_site_url: 'https://example.se/',
          return_label: { sv: 'Till bokningen' },
          no_customer_accounts: true,
        })
      ).checkout,
    ).toStrictEqual({
      ...site,
      return_label: { sv: 'Till bokningen' },
      no_customer_accounts: true,
    });
    expect(
      await checkoutOf({ return_label: { sv: 'Till bokningen' } }),
    ).not.toHaveProperty('checkout');
  });

  it('focus_product_layout: only goods, only next to a valid external site', async () => {
    expect(
      (
        await checkoutOf({
          external_site_url: 'https://example.se/',
          external_focus: true,
          focus_product_layout: 'goods',
        })
      ).checkout,
    ).toStrictEqual({
      ...site,
      external_focus: true,
      focus_product_layout: 'goods',
    });
    for (const layout of [undefined, null, 'booking', 'other'])
      expect(
        (
          await checkoutOf({
            external_site_url: 'https://example.se/',
            focus_product_layout: layout,
          })
        ).checkout,
      ).toStrictEqual(site);
    expect(
      await checkoutOf({ focus_product_layout: 'goods' }),
    ).not.toHaveProperty('checkout');
  });

  it('checkout_legal_links: true only while on, with or without a site', async () => {
    expect(
      (await checkoutOf({ checkout_legal_links: true })).checkout,
    ).toStrictEqual({ ...base, checkout_legal_links: true });
    expect(
      (
        await checkoutOf({
          external_site_url: 'https://example.se/',
          checkout_legal_links: true,
        })
      ).checkout,
    ).toStrictEqual({ ...site, checkout_legal_links: true });
    for (const off of [
      null,
      {},
      { checkout_legal_links: false },
      { checkout_legal_links: 'true' },
    ])
      expect(await checkoutOf(off)).not.toHaveProperty('checkout');
  });

  it('external_revalidate_url (owner-only cache endpoint) never travels', async () => {
    const payload = await checkoutOf({
      external_site_url: 'https://example.se/',
      external_revalidate_url: 'https://example.se/api/revalidate',
    });
    expect(payload.checkout).toStrictEqual(site);
    expect(JSON.stringify(payload)).not.toContain('external_revalidate_url');
    expect(JSON.stringify(payload)).not.toContain('api/revalidate');
  });

  it('a store with a site but without the new keys keeps its exact block', async () => {
    for (const settings of [
      { external_site_url: 'https://example.se/' },
      { external_site_url: 'https://example.se/', return_label: {} },
      { external_site_url: 'https://example.se/', return_label: null },
    ])
      expect((await checkoutOf(settings)).checkout).toStrictEqual(site);
  });
});

// ── Product page content (M180) ────────────────────────────────
// GET /storefront/:slug/products/:productSlug/page-content. The answer is
// cached on the store tag for the public, so everything a public viewer
// must not see has to be `null`, never content.

interface ContentProduct {
  id: string;
  status: 'PUBLISHED' | 'DRAFT' | 'ARCHIVED';
  slug: string;
  base_price?: number;
}

function contentSnapshot() {
  const tr = (locale: string) => ({ locale, content: { heading: `Heading ${locale}` } });
  const row = (id: string, section_key: string, extra: Record<string, unknown> = {}) => ({
    id,
    parent_id: null,
    section_key,
    settings: {},
    sort_order: 0,
    translations: [tr('sv'), tr('en'), tr('de')],
    ...extra,
  });
  return {
    page: { type: 'PRODUCT_CONTENT', static_kind: null, slug: null, seo: {}, translations: [] },
    sections: [
      row('a', 'rich-text', { settings: { heading_level: 'h1' } }),
      row('b', 'embed-code'),
      row('c', 'faq-list', { parent_id: 'a' }),
      row('d', 'image-with-text', { sort_order: 3 }),
    ],
  };
}

function buildPageContent(
  opts: {
    status?: StoreStatus;
    storeType?: StoreType;
    app?: boolean | null;
    products?: ContentProduct[];
    customProducts?: ContentProduct[];
    /** product id → published snapshot (absent = nothing published). */
    published?: Record<string, unknown>;
    market?: Record<string, unknown> | null;
    hiddenInMarket?: string[];
  } = {},
) {
  const store = {
    id: 's1',
    slug: 'shop',
    creator_id: 'c1',
    store_type: opts.storeType ?? StoreType.INDEPENDENT,
    status: opts.status ?? StoreStatus.LIVE,
    language_config: { primary_locale: 'sv' },
  };
  const products = opts.products ?? [{ id: 'p1', status: 'PUBLISHED', slug: 'blue-mug' }];
  const customProducts = opts.customProducts ?? [];
  const published = opts.published ?? { p1: contentSnapshot() };

  type SlugWhere = {
    creator_id: string;
    status: string | { in: string[] };
    translations: { some: { slug: { equals?: string; in?: string[]; mode?: string } } };
  };
  const bySlug = (rows: ContentProduct[]) =>
    jest.fn(({ where }: { where: SlugWhere }) => {
      const statuses = typeof where.status === 'string' ? [where.status] : where.status.in;
      const f = where.translations.some.slug;
      const hit = rows.find((r) => {
        if (where.creator_id !== 'c1' || !statuses.includes(r.status)) return false;
        if (f.mode === 'insensitive')
          return r.slug.toLowerCase() === (f.equals ?? '').toLowerCase();
        return f.in ? f.in.includes(r.slug) : r.slug === f.equals;
      });
      return Promise.resolve(hit ? { id: hit.id } : null);
    });

  const prisma = {
    store: { findUnique: jest.fn(() => Promise.resolve(store)) },
    product: {
      findFirst: bySlug(products),
      findUnique: jest.fn(({ where }: { where: { id: string } }) => {
        const p = products.find((x) => x.id === where.id);
        return Promise.resolve(p ? { id: p.id, base_price: p.base_price ?? 100 } : null);
      }),
    },
    customProduct: { findFirst: bySlug(customProducts) },
    page: {
      findFirst: jest.fn(
        ({ where }: { where: { product_id: string; store_id: string; type: string } }) => {
          const snapshot = published[where.product_id];
          return Promise.resolve(
            snapshot && where.store_id === 's1' && where.type === 'PRODUCT_CONTENT'
              ? {
                  id: `page-${where.product_id}`,
                  published_version: {
                    snapshot,
                    published_at: new Date('2026-12-01T10:00:00Z'),
                  },
                }
              : null,
          );
        },
      ),
    },
  };
  const storeApps = {
    enabledOrUnknown: jest.fn((_storeId: string, key: string) =>
      Promise.resolve(key === 'product_content' ? (opts.app === undefined ? true : opts.app) : false),
    ),
  };
  const markets = { resolve: jest.fn(() => Promise.resolve(opts.market ?? null)) };
  const marketPricing = {
    loadPrices: jest.fn(() => Promise.resolve(new Map())),
    priceProduct: jest.fn((_ctx: unknown, p: { id: string; base_price: number }) => ({
      hidden: (opts.hiddenInMarket ?? []).includes(p.id),
      base_price: p.base_price,
      compare_at_price: null,
      variants: [],
    })),
  };
  // Owner preview: any viewer of these tests is the store owner.
  const gate = {
    allows: jest.fn((s: { status?: StoreStatus }, viewer: unknown) =>
      Promise.resolve(s.status === StoreStatus.LIVE || !!viewer),
    ),
    isOwnerOrAdmin: jest.fn((_storeId: string, viewer: unknown) => Promise.resolve(!!viewer)),
  };
  const service = new StorefrontService(
    prisma as unknown as PrismaService,
    storeApps as unknown as StoreAppsService,
    markets as unknown as MarketsContextService,
    marketPricing as unknown as MarketPricingService,
    {} as TaxService,
    undefined,
    undefined,
    gate as never,
  );
  const read = (
    productSlug = 'blue-mug',
    args: { locale?: string; market?: string; viewer?: boolean } = {},
  ) =>
    service.getProductPageContent(
      'shop',
      productSlug,
      args.locale,
      args.market,
      false,
      args.viewer ? ({ id: 'u1', role: UserRole.CREATOR } as never) : null,
    );
  return { service, prisma, storeApps, read };
}

describe('public contract: GET /storefront/:slug/products/:productSlug/page-content', () => {
  it('returns the published sections, filtered for the public', async () => {
    const { read, prisma } = buildPageContent();
    const out = await read('blue-mug', { locale: 'en' });
    expect(out).toEqual({
      id: 'page-p1',
      published_at: new Date('2026-12-01T10:00:00Z'),
      sections: [
        {
          id: 'a',
          parent_id: null,
          section_key: 'rich-text',
          // h1 never leaves the API.
          settings: { heading_level: 'h2' },
          sort_order: 0,
          // Requested locale + the store's primary locale only (no `de`).
          translations: [
            { locale: 'sv', content: { heading: 'Heading sv' } },
            { locale: 'en', content: { heading: 'Heading en' } },
          ],
        },
        // `embed-code` (excluded key) and the child row are stripped.
        {
          id: 'd',
          parent_id: null,
          section_key: 'image-with-text',
          settings: {},
          sort_order: 1,
          translations: [
            { locale: 'sv', content: { heading: 'Heading sv' } },
            { locale: 'en', content: { heading: 'Heading en' } },
          ],
        },
      ],
    });
    // The lookup is scoped by product, store and type, published only.
    expect(prisma.page.findFirst.mock.calls[0][0].where).toEqual({
      product_id: 'p1',
      store_id: 's1',
      type: 'PRODUCT_CONTENT',
      published_version_id: { not: null },
    });
  });

  it('without a locale only the primary locale travels', async () => {
    const out = await buildPageContent().read('blue-mug');
    expect(out?.sections[0].translations.map((t) => t.locale)).toEqual(['sv']);
  });

  it.each([false, null])('app %p: null, and the product is not even looked up', async (app) => {
    const { read, prisma } = buildPageContent({ app });
    expect(await read()).toBeNull();
    expect(prisma.product.findFirst).not.toHaveBeenCalled();
    expect(prisma.page.findFirst).not.toHaveBeenCalled();
  });

  it('closed store: null for the public, content for the owner preview', async () => {
    const closed = buildPageContent({ status: StoreStatus.DRAFT });
    expect(await closed.read()).toBeNull();
    expect(closed.storeApps.enabledOrUnknown).not.toHaveBeenCalled();
    expect(closed.prisma.page.findFirst).not.toHaveBeenCalled();
    expect((await closed.read('blue-mug', { viewer: true }))?.id).toBe('page-p1');
  });

  it('DRAFT product: null without a viewer (a cached public answer never holds draft-product content)', async () => {
    const f = buildPageContent({
      products: [{ id: 'p1', status: 'DRAFT', slug: 'blue-mug' }],
    });
    expect(await f.read()).toBeNull();
    // The public lookup only ever asks for PUBLISHED products.
    for (const [arg] of f.prisma.product.findFirst.mock.calls)
      expect(arg.where.status).toBe('PUBLISHED');
    expect(f.prisma.page.findFirst).not.toHaveBeenCalled();
    // The owner previewing the draft product gets its published content.
    expect((await f.read('blue-mug', { viewer: true }))?.id).toBe('page-p1');
  });

  it('ARCHIVED product: null for everyone', async () => {
    const f = buildPageContent({
      products: [{ id: 'p1', status: 'ARCHIVED', slug: 'blue-mug' }],
    });
    expect(await f.read()).toBeNull();
    expect(await f.read('blue-mug', { viewer: true })).toBeNull();
  });

  it('unknown product slug: null', async () => {
    expect(await buildPageContent().read('no-such-product')).toBeNull();
  });

  it('market-hidden product: null; visible in the market: content', async () => {
    const market = { id: 'm1', key: 'no', defaultLocale: 'nb', locales: [], currency: 'NOK', rate: 1 };
    const hidden = buildPageContent({ market, hiddenInMarket: ['p1'] });
    expect(await hidden.read('blue-mug', { market: 'no' })).toBeNull();
    expect(hidden.prisma.page.findFirst).not.toHaveBeenCalled();
    const shown = buildPageContent({ market });
    expect((await shown.read('blue-mug', { market: 'no' }))?.id).toBe('page-p1');
  });

  it('custom (marketplace) product: null', async () => {
    const f = buildPageContent({
      storeType: StoreType.MARKETPLACE,
      products: [],
      customProducts: [{ id: 'cp1', status: 'PUBLISHED', slug: 'blue-mug' }],
      published: { cp1: contentSnapshot() },
    });
    expect(await f.read()).toBeNull();
    expect(f.prisma.page.findFirst).not.toHaveBeenCalled();
  });

  it('nothing published: null', async () => {
    expect(await buildPageContent({ published: {} }).read()).toBeNull();
  });

  it('a snapshot with no section left after the filter: null', async () => {
    const f = buildPageContent({
      published: {
        p1: { sections: [{ id: 'x', parent_id: null, section_key: 'hero-banner', settings: {}, translations: [] }] },
      },
    });
    expect(await f.read()).toBeNull();
  });

  it('a legacy-case slug resolves to the same product as getProduct (exact first, then case-insensitive)', async () => {
    const snap = (heading: string) => ({
      sections: [
        {
          id: 's',
          parent_id: null,
          section_key: 'rich-text',
          settings: {},
          translations: [{ locale: 'sv', content: { heading } }],
        },
      ],
    });
    const f = buildPageContent({
      products: [
        { id: 'legacy', status: 'PUBLISHED', slug: 'Blue-Mug' },
        { id: 'exact', status: 'PUBLISHED', slug: 'blue-mug' },
      ],
      published: { legacy: snap('legacy'), exact: snap('exact') },
    });
    // The exact match wins over the legacy-case row.
    expect((await f.read('blue-mug'))?.id).toBe('page-exact');
    // Alone, the legacy-case row is found by the case-insensitive fallback.
    const only = buildPageContent({
      products: [{ id: 'legacy', status: 'PUBLISHED', slug: 'Blue-Mug' }],
      published: { legacy: snap('legacy') },
    });
    expect((await only.read('blue-mug'))?.id).toBe('page-legacy');
  });

  it('unknown store keeps its 404', async () => {
    const f = buildPageContent();
    f.prisma.store.findUnique.mockResolvedValueOnce(null as never);
    await expect(f.read()).rejects.toMatchObject({ status: 404 });
  });
});

// M182: a promotion that carries a coupon code is private (the code or its
// campaign link applies it), and a FREE_SHIPPING promotion is never a badge
// (without a code nothing applies it at checkout). Neither reaches a public
// payload, and no payload carries a coupon code.
describe('public contract: promotion badges (M182)', () => {
  const now = Date.now();
  const promoRow = (over: Record<string, unknown>) => ({
    id: 'x',
    creator_id: 'c1',
    provider_id: null,
    level: 'CREATOR_TO_CUSTOMER',
    status: 'ACTIVE',
    type: 'PERCENTAGE',
    value: 10,
    conditions: {},
    coupon_code: null,
    usage_limit: null,
    usage_count: 0,
    starts_at: new Date(now - 60_000),
    expires_at: null,
    translations: [],
    ...over,
  });
  const ROWS = [
    promoRow({ id: 'badge-percent' }),
    promoRow({ id: 'badge-fixed', type: 'FIXED_AMOUNT', value: 20 }),
    promoRow({ id: 'coupon', type: 'COUPON', coupon_code: 'SECRETCODE1' }),
    promoRow({ id: 'coupon-no-code', type: 'COUPON' }),
    promoRow({
      id: 'free-shipping-code',
      type: 'FREE_SHIPPING',
      value: 0,
      coupon_code: 'SECRETCODE2',
    }),
    promoRow({ id: 'free-shipping-no-code', type: 'FREE_SHIPPING', value: 0 }),
    promoRow({ id: 'percent-with-code', coupon_code: 'SECRETCODE3' }),
    promoRow({ id: 'paused', status: 'PAUSED' }),
    promoRow({ id: 'expired', expires_at: new Date(now - 1000) }),
    promoRow({ id: 'other-creator', creator_id: 'c2' }),
  ];

  /** The rows a database would return for the badge filter. */
  function rowsMatching(where: Record<string, unknown>) {
    const w = where as {
      creator_id: string;
      level: string;
      status: string;
      starts_at: { lte: Date };
      coupon_code: null;
      type: { notIn: string[] };
      OR: [{ expires_at: null }, { expires_at: { gte: Date } }];
    };
    return ROWS.filter(
      (r) =>
        r.creator_id === w.creator_id &&
        r.level === w.level &&
        r.status === w.status &&
        r.starts_at <= w.starts_at.lte &&
        ('coupon_code' in w ? r.coupon_code === w.coupon_code : true) &&
        !w.type.notIn.includes(r.type) &&
        (r.expires_at === null ||
          (r.expires_at as Date) >= w.OR[1].expires_at.gte),
    );
  }

  it('the filter hides every promotion with a code and every FREE_SHIPPING one', () => {
    const where = publicBadgePromotionWhere('c1', new Date());
    expect(where).toMatchObject({
      coupon_code: null,
      type: { notIn: ['COUPON', 'FREE_SHIPPING'] },
    });
    expect(
      rowsMatching(where as Record<string, unknown>).map((r) => r.id),
    ).toEqual(['badge-percent', 'badge-fixed']);
  });

  function buildWithPromotions() {
    const built = buildCatalog();
    built.prisma.promotion.findMany.mockImplementation(((args: {
      where: Record<string, unknown>;
    }) => Promise.resolve(rowsMatching(args.where))) as never);
    return built;
  }

  it('list and detail carry the public badges only, and no code', async () => {
    const { service } = buildWithPromotions();
    const list = (await service.getProducts('prima', {})) as Record<
      string,
      unknown
    >[];
    const one = (await service.getProduct(
      'prima',
      'riskettan-2026-12-01',
    )) as Record<string, unknown>;
    for (const payload of [list[0], one]) {
      expect((payload.promotions as { id: string }[]).map((p) => p.id)).toEqual(
        ['badge-percent', 'badge-fixed'],
      );
      const json = JSON.stringify(payload);
      expect(json).not.toContain('coupon_code');
      expect(json).not.toContain('SECRETCODE');
      expect(json).not.toContain('FREE_SHIPPING');
    }
  });

  // M182b added `translations` to the code-gated coupon answers only; the
  // public badge keeps exactly the keys it had.
  it('the badge payload shape is unchanged (list and detail)', async () => {
    const { service } = buildWithPromotions();
    const list = (await service.getProducts('prima', {})) as Record<
      string,
      unknown
    >[];
    const one = (await service.getProduct(
      'prima',
      'riskettan-2026-12-01',
    )) as Record<string, unknown>;
    const keys = (payload: Record<string, unknown>) =>
      (payload.promotions as Record<string, unknown>[]).map((p) =>
        Object.keys(p).sort(),
      );
    expect(keys(list[0])).toEqual([
      ['id', 'translations', 'type', 'value'],
      ['id', 'translations', 'type', 'value'],
    ]);
    expect(keys(one)).toEqual(
      Array(2).fill([
        'conditions',
        'expires_at',
        'id',
        'starts_at',
        'translations',
        'type',
        'value',
      ]),
    );
    expect((list[0].promotions as unknown[])[0]).toEqual({
      id: 'badge-percent',
      type: 'PERCENTAGE',
      value: 10,
      translations: [],
    });
  });

  it('a row with a code never leaves the service even if the query returned it', async () => {
    // Defence in depth: the mapped badge has no coupon_code key at all.
    const { service, prisma } = buildCatalog();
    prisma.promotion.findMany.mockResolvedValue([
      promoRow({ id: 'leak', coupon_code: 'SECRETCODE9' }),
    ] as never);
    const list = await service.getProducts('prima', {});
    const one = await service.getProduct('prima', 'riskettan-2026-12-01');
    expect(JSON.stringify([list, one])).not.toContain('SECRETCODE9');
  });
});
