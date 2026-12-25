import { NotFoundException } from '@nestjs/common';
import { StoreType, TaxBasis, TaxPricingMode } from '@prisma/client';
import {
  FeedsService,
  availabilityOf,
  collectionPath,
  optionsOf,
} from './feeds.service';
import { MarketPricingService } from '../markets/market-pricing.service';
import { ShippingService } from '../shipping/shipping.service';
import type { MarketContext } from '../markets/market-context';
import { generateFeedToken } from './feeds-settings';

// ── Fixtures ────────────────────────────────────────────────────────────────

const STORE_ID = 'store-1';
const CREATOR_ID = 'creator-1';
const USER_ID = 'user-1';
const TOKEN = generateFeedToken();

function store(overrides: Record<string, unknown> = {}) {
  return {
    id: STORE_ID,
    slug: 'namz',
    name: 'Namz & Co',
    custom_domain: null,
    currency: 'SEK',
    is_active: true,
    creator_id: CREATOR_ID,
    store_type: StoreType.INDEPENDENT,
    tax_pricing_mode: TaxPricingMode.INCLUSIVE,
    tax_basis: TaxBasis.SHIPPING,
    tax_country: 'SE',
    oss_registered: false,
    use_platform_tax_rates: true,
    shipping_tax_class_id: null,
    display_prices_incl_tax: true,
    language_config: { primary_locale: 'sv' },
    ...overrides,
  };
}

function product(overrides: Record<string, unknown> = {}) {
  return {
    id: 'p1',
    product_type: 'TRADITIONAL',
    base_price: 100,
    compare_at_price: null,
    track_inventory: false,
    stock_quantity: null,
    tax_class_id: null,
    tax_exempt: false,
    gtin: '4006381333931',
    mpn: null,
    brand: 'Namz',
    google_product_category: null,
    condition: null,
    feed_excluded: false,
    translations: [
      {
        locale: 'sv',
        title: 'Tröja & Co',
        description: '<p>Mjuk</p>',
        slug: 'troja',
      },
      { locale: 'en', title: 'Tee', description: 'Soft', slug: 'tee' },
    ],
    images: [
      {
        url: 'https://cdn/a.jpg',
        variant_id: null,
        is_featured: false,
        sort_order: 0,
      },
      {
        url: 'https://cdn/b.jpg',
        variant_id: null,
        is_featured: true,
        sort_order: 1,
      },
    ],
    variants: [],
    creator_categories: [{ creator_category_id: 'cc-child' }],
    ...overrides,
  };
}

const SE_MARKET: MarketContext = {
  id: 'm-se',
  key: 'se',
  name: 'Sweden',
  countries: ['SE'],
  defaultLocale: 'sv',
  locales: ['en'],
  currency: 'SEK',
  storeCurrency: 'SEK',
  rate: 1,
  priceRule: { mode: 'convert' },
  isDefault: true,
  indexing: 'AUTO',
  status: 'LIVE',
  primaryHostname: 'namz.se',
  hostnames: ['namz.se'],
};

const EU_MARKET: MarketContext = {
  ...SE_MARKET,
  id: 'm-eu',
  key: 'eu',
  name: 'Europe',
  countries: ['DE', 'FR'],
  defaultLocale: 'en',
  locales: [],
  currency: 'EUR',
  rate: 0.1,
  isDefault: false,
  indexing: 'AUTO',
  primaryHostname: 'namz.shop',
  hostnames: ['namz.shop'],
};

interface World {
  store: ReturnType<typeof store> | null;
  settings: Record<string, unknown> | null;
  products: ReturnType<typeof product>[];
  priceRows: Record<string, unknown>[];
  markets: MarketContext[] | null;
  taxRates: Record<string, unknown>[];
  /** StoreDomain rows (storefront-hosts public host). */
  domains: Record<string, unknown>[];
  /** ShippingProfile rows with zones and methods. */
  shippingProfiles: Record<string, unknown>[];
  /** Rows of the option-names aggregate; null = the query fails. */
  optionNames: { name: string }[] | null;
}

function build(w: Partial<World> = {}) {
  const world: World = {
    store: store(),
    settings: { token: TOKEN, google: true, facebook: true },
    products: [product()],
    priceRows: [],
    markets: null,
    taxRates: [],
    domains: [],
    shippingProfiles: [],
    optionNames: [],
    ...w,
  };
  const calls = { productFindMany: 0, updateSettings: [] as unknown[] };
  const prisma = {
    $queryRaw: jest.fn(() =>
      world.optionNames
        ? Promise.resolve(world.optionNames)
        : Promise.reject(new Error('db down')),
    ),
    store: {
      findUnique: jest.fn(
        async ({ where }: { where: { slug?: string; id?: string } }) => {
          if (!world.store) return null;
          if (where.slug && where.slug !== world.store.slug) return null;
          if (where.id && where.id !== world.store.id) return null;
          return world.store;
        },
      ),
    },
    storeApp: {
      findUnique: jest.fn(async () =>
        world.settings ? { settings: world.settings } : null,
      ),
    },
    product: {
      findMany: jest.fn(
        async ({ where }: { where: Record<string, unknown> }) => {
          calls.productFindMany++;
          if (where.feed_excluded === true) {
            return world.products.filter((p) => p.feed_excluded);
          }
          return world.products.filter((p) => !p.feed_excluded);
        },
      ),
      count: jest.fn(
        async () => world.products.filter((p) => p.feed_excluded).length,
      ),
    },
    productMarketPrice: {
      findMany: jest.fn(async ({ where }: { where: { market_id: string } }) =>
        world.priceRows.filter((r) => r.market_id === where.market_id),
      ),
    },
    creatorCategory: {
      // Honours `where.visibility` so the INTERNAL-leak tests can assert
      // that only PUBLIC rows ever reach the feed.
      findMany: jest.fn(
        async ({ where }: { where?: { visibility?: string } } = {}) =>
          [
            {
              id: 'cc-root',
              parent_id: null,
              visibility: 'PUBLIC',
              translations: [
                { locale: 'sv', name: 'Kläder' },
                { locale: 'en', name: 'Clothing' },
              ],
            },
            {
              id: 'cc-child',
              parent_id: 'cc-root',
              visibility: 'PUBLIC',
              translations: [
                { locale: 'sv', name: 'Tröjor' },
                { locale: 'en', name: 'Tees' },
              ],
            },
            {
              id: 'cc-internal',
              parent_id: null,
              visibility: 'INTERNAL',
              translations: [{ locale: 'sv', name: 'Hemlig tagg' }],
            },
          ].filter(
            (r) => !where?.visibility || r.visibility === where.visibility,
          ),
      ),
    },
    platformConfig: {
      findFirst: jest.fn(async () => ({
        default_currency: 'EUR',
        default_tax_pricing_mode: TaxPricingMode.INCLUSIVE,
        platform_tax_country: 'SE',
        platform_oss_registered: false,
      })),
    },
    taxRate: { findMany: jest.fn(async () => world.taxRates) },
    storeDomain: {
      findMany: jest.fn(() => Promise.resolve(world.domains)),
    },
    taxClass: { findMany: jest.fn(async () => []) },
    shippingProfile: {
      findMany: jest.fn(
        async ({
          where,
        }: {
          where: {
            id?: { in: string[] };
            creator_id?: { in: string[] };
            provider_id?: { in: string[] };
            is_default?: boolean;
          };
        }) =>
          world.shippingProfiles.filter(
            (r) =>
              (!where.id || where.id.in.includes(r.id as string)) &&
              (!where.creator_id ||
                where.creator_id.in.includes(r.creator_id as string)) &&
              (!where.provider_id ||
                where.provider_id.in.includes(r.provider_id as string)) &&
              (where.is_default === undefined ||
                r.is_default === where.is_default),
          ),
      ),
    },
  };
  const storeApps = {
    isEnabled: jest.fn(() => Promise.resolve(world.markets !== null)),
    getSettings: jest.fn(async () => world.settings),
    storeOfCreator: jest.fn(async () => ({
      id: STORE_ID,
      store_type: StoreType.INDEPENDENT,
    })),
    updateSettings: jest.fn(
      async (_s: string, _k: string, settings: unknown) => {
        calls.updateSettings.push(settings);
        world.settings = settings as Record<string, unknown>;
        return true;
      },
    ),
    settingsChanged: jest.fn(async () => undefined),
  };
  const markets = {
    resolve: jest.fn(async (_storeId: string, key?: string) => {
      if (!world.markets) return null;
      if (key) {
        const m = world.markets.find((x) => x.key === key);
        if (!m) throw new NotFoundException({ code: 'MARKET_NOT_FOUND' });
        return m;
      }
      return world.markets.find((m) => m.isDefault) ?? null;
    }),
    listLive: jest.fn(async () =>
      world.markets
        ? world.markets.map((m) => ({
            key: m.key,
            name: m.name,
            currency: m.currency,
            is_default: m.isDefault,
          }))
        : null,
    ),
  };
  const config = {
    get: (key: string) =>
      ({
        PUBLIC_API_URL: 'https://api.example.com',
        STOREFRONT_URL: 'https://shop.example.com',
      })[key],
  };
  const taxService = {
    contextFor: jest.fn(async (s: ReturnType<typeof store>) => ({
      registrant: 'STORE',
      storeId: s.id,
      rateStoreId: s.id,
      taxCountry: s.tax_country,
      pricingMode: s.tax_pricing_mode,
      basis: s.tax_basis,
      ossRegistered: false,
      usePlatformRates: true,
      shippingTaxClassId: null,
      displayPricesInclTax: true,
    })),
    loadTaxData: jest.fn(async () => ({
      rates: world.taxRates,
      classes: [
        {
          id: 'tc-std',
          store_id: null,
          key: 'standard',
          name: null,
          is_default: true,
        },
      ],
    })),
  };
  const service = new FeedsService(
    prisma as never,
    config as never,
    storeApps as never,
    markets as never,
    new MarketPricingService(prisma as never),
    taxService as never,
    new ShippingService(prisma as never),
  );
  return { service, world, calls, prisma, storeApps };
}

// ── Public feed ─────────────────────────────────────────────────────────────

describe('FeedsService.publicFeed (M5.6)', () => {
  it('404 for an unknown store, a wrong token, the app off, or a format switched off', async () => {
    const { service, world } = build();
    await expect(
      service.publicFeed('nope', TOKEN, 'google'),
    ).rejects.toMatchObject({
      response: { code: 'FEED_NOT_FOUND' },
    });
    await expect(
      service.publicFeed('namz', generateFeedToken(), 'google'),
    ).rejects.toMatchObject({
      response: { code: 'FEED_NOT_FOUND' },
    });
    await expect(
      service.publicFeed('namz', 'short', 'google'),
    ).rejects.toBeInstanceOf(NotFoundException);
    world.settings = { ...world.settings, facebook: false };
    await expect(
      service.publicFeed('namz', TOKEN, 'facebook'),
    ).rejects.toMatchObject({
      response: { code: 'FEED_NOT_FOUND' },
    });
    world.settings = null; // app off
    await expect(
      service.publicFeed('namz', TOKEN, 'google'),
    ).rejects.toMatchObject({
      response: { code: 'FEED_NOT_FOUND' },
    });
    world.settings = { token: TOKEN };
    world.store = store({ is_active: false });
    await expect(
      service.publicFeed('namz', TOKEN, 'google'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('builds the Google feed without the markets app (store currency, platform URL, primary locale)', async () => {
    const { service } = build();
    const feed = await service.publicFeed('namz', TOKEN, 'google');
    expect(feed.cached).toBe(false);
    expect(feed.items).toBe(1);
    expect(feed.contentType).toBe('application/rss+xml; charset=utf-8');
    expect(feed.etag).toMatch(/^"[a-f0-9]{40}"$/);
    const xml = feed.body;
    expect(xml).toContain('<title>Namz &amp; Co</title>');
    expect(xml).toContain('<g:id>p1</g:id>');
    expect(xml).toContain('<g:title>Tröja &amp; Co</g:title>');
    expect(xml).toContain('<g:description>Mjuk</g:description>');
    expect(xml).toContain(
      '<g:link>https://shop.example.com/store/namz/products/troja</g:link>',
    );
    // Featured image first, the rest as additional.
    expect(xml).toContain(
      '<g:image_link>https://cdn/b.jpg</g:image_link><g:additional_image_link>https://cdn/a.jpg</g:additional_image_link>',
    );
    expect(xml).toContain('<g:price>100.00 SEK</g:price>');
    expect(xml).toContain('<g:brand>Namz</g:brand>');
    expect(xml).toContain('<g:gtin>4006381333931</g:gtin>');
    expect(xml).toContain('<g:condition>new</g:condition>');
    expect(xml).toContain(
      '<g:product_type>Kläder &gt; Tröjor</g:product_type>',
    );
    expect(xml).toContain('<g:custom_label_0>Tröjor</g:custom_label_0>');
    expect(xml).not.toContain('g:shipping');
  });

  it('never derives product_type / custom_label_0 from INTERNAL rows (tags)', async () => {
    const { service, prisma } = build({
      products: [
        // Linked only to an INTERNAL row: no collection path at all.
        product({
          id: 'p-int',
          creator_categories: [{ creator_category_id: 'cc-internal' }],
        }),
        // INTERNAL listed first, PUBLIC second: the PUBLIC link wins.
        product({
          id: 'p-mixed',
          creator_categories: [
            { creator_category_id: 'cc-internal' },
            { creator_category_id: 'cc-child' },
          ],
        }),
      ],
    });
    const feed = await service.publicFeed('namz', TOKEN, 'google');
    const xml = feed.body;
    const findMany = prisma.creatorCategory.findMany as jest.Mock;
    const [firstCall] = findMany.mock.calls as [
      [{ where: { visibility?: string } }],
    ];
    expect(firstCall[0].where.visibility).toBe('PUBLIC');
    expect(xml).not.toContain('Hemlig tagg');
    const items = xml.split('<item>').slice(1);
    const intItem = items.find((i) => i.includes('<g:id>p-int</g:id>'));
    const mixedItem = items.find((i) => i.includes('<g:id>p-mixed</g:id>'));
    expect(intItem).toBeDefined();
    expect(intItem).not.toContain('g:product_type');
    expect(intItem).not.toContain('g:custom_label_0');
    expect(mixedItem).toContain(
      '<g:product_type>Kläder &gt; Tröjor</g:product_type>',
    );
  });

  it('uses the default brand, shipping label and identifier_exists for bare products', async () => {
    const { service } = build({
      settings: {
        token: TOKEN,
        default_brand: 'House',
        shipping_label: 'Standard',
      },
      products: [product({ gtin: null, brand: null, condition: 'used' })],
    });
    const xml = (await service.publicFeed('namz', TOKEN, 'google')).body;
    expect(xml).toContain('<g:brand>House</g:brand>');
    expect(xml).toContain('<g:identifier_exists>no</g:identifier_exists>');
    expect(xml).toContain('<g:condition>used</g:condition>');
    // No market: the registration country.
    expect(xml).toContain(
      '<g:shipping><g:country>SE</g:country><g:service>Standard</g:service></g:shipping>',
    );
  });

  it('skips excluded products and reports them in the validation', async () => {
    const { service, prisma } = build({
      products: [product(), product({ id: 'p2', feed_excluded: true })],
    });
    const feed = await service.publicFeed('namz', TOKEN, 'google');
    expect(feed.items).toBe(1);
    expect(feed.body).not.toContain('<g:id>p2</g:id>');
    // Drafts never reach the query: status PUBLISHED is part of the where.
    const where = prisma.product.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({
      creator_id: CREATOR_ID,
      status: 'PUBLISHED',
      feed_excluded: false,
    });
    const report = await service.validate(USER_ID);
    expect(report).toMatchObject({
      products: 1,
      items: 1,
      skipped: { excluded: 1, hidden_in_market: 0 },
      missing_gtin: [],
      missing_brand: [],
      missing_identifier: 0,
    });
    expect(report.excluded).toEqual([{ id: 'p2', title: 'Tröja & Co' }]);
  });

  it('one item per active variant with item_group_id, color/size and variant stock', async () => {
    const { service } = build({
      products: [
        product({
          track_inventory: true,
          variants: [
            {
              id: 'v1',
              price_adjustment: 0,
              compare_at_price: null,
              stock_quantity: 3,
              options: { Color: 'Red', Size: 'L' },
              images: [{ url: 'https://cdn/red.jpg' }],
            },
            {
              id: 'v2',
              price_adjustment: 20,
              compare_at_price: 150,
              stock_quantity: 0,
              options: { Färg: 'Blå' },
              images: [],
            },
          ],
        }),
      ],
    });
    const csv = (await service.publicFeed('namz', TOKEN, 'facebook')).body;
    const lines = csv.trim().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain('v1,');
    expect(lines[1]).toContain(',in stock,new,100.00 SEK,');
    expect(lines[1]).toContain('https://cdn/red.jpg');
    expect(lines[1]).toContain(',p1,'); // item_group_id
    expect(lines[1]).toContain(',Red,L,');
    expect(lines[2]).toContain('v2,');
    expect(lines[2]).toContain(',out of stock,');
    // compare-at 150 > 120: regular 150, sale 120.
    expect(lines[2]).toContain(',150.00 SEK,');
    expect(lines[2]).toContain(',120.00 SEK,');
    expect(lines[2]).toContain(',Blå,,');
    // include_variants=false collapses to the product.
    const { service: s2 } = build({
      settings: { token: TOKEN, include_variants: false },
      products: [
        product({
          variants: [
            {
              id: 'v1',
              price_adjustment: 0,
              compare_at_price: null,
              stock_quantity: 3,
              options: {},
              images: [],
            },
          ],
        }),
      ],
    });
    expect(
      (await s2.publicFeed('namz', TOKEN, 'facebook')).body.trim().split('\n'),
    ).toHaveLength(2);
  });

  it('M170 B: a variant item links <canonical market slug>?variant=<id>; product items keep the base link', async () => {
    const RED = '3f6c1c1e-0b7e-4a57-9a53-2f1a8f1d2c11';
    const BLUE = '9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d';
    const variants = [
      {
        id: RED,
        price_adjustment: 0,
        compare_at_price: null,
        stock_quantity: 3,
        options: { Color: 'Red' },
        images: [],
      },
      {
        id: BLUE,
        price_adjustment: 20,
        compare_at_price: null,
        stock_quantity: 0,
        options: { Color: 'Blue' },
        images: [],
      },
    ];
    const world = () => ({
      markets: [SE_MARKET, EU_MARKET],
      products: [
        product({ variants }),
        // No variants: the product-level item, base link.
        product({
          id: 'p2',
          translations: [
            { locale: 'en', title: 'Sign', description: '', slug: 'sign' },
            { locale: 'sv', title: 'Skylt', description: '', slug: 'skylt' },
          ],
        }),
      ],
    });
    const links = (body: string) =>
      [...body.matchAll(/<g:link>([^<]*)<\/g:link>/g)].map((m) => m[1]);

    // Market feed: the slug is the market locale's canonical one (M164) and
    // each variant item carries its own id, the same value as g:id.
    const eu = await build(world()).service.publicFeed(
      'namz',
      TOKEN,
      'google',
      'eu',
    );
    expect(eu.items).toBe(3);
    expect(links(eu.body)).toEqual([
      `https://namz.shop/products/tee?variant=${RED}`,
      `https://namz.shop/products/tee?variant=${BLUE}`,
      'https://namz.shop/products/sign',
    ]);
    expect(eu.body).toContain(`<g:id>${RED}</g:id>`);
    expect(eu.body).toContain(`<g:id>${BLUE}</g:id>`);
    expect(eu.body).toContain('<g:item_group_id>p1</g:item_group_id>');

    // Default market: its own host and slug.
    const se = await build(world()).service.publicFeed('namz', TOKEN, 'google');
    expect(links(se.body)).toEqual([
      `https://namz.se/products/troja?variant=${RED}`,
      `https://namz.se/products/troja?variant=${BLUE}`,
      'https://namz.se/products/skylt',
    ]);

    // The Meta CSV shares FeedItem.link.
    const csv = (
      await build(world()).service.publicFeed('namz', TOKEN, 'facebook')
    ).body;
    expect(csv).toContain(`https://namz.se/products/troja?variant=${RED}`);
    expect(csv).toContain(`https://namz.se/products/troja?variant=${BLUE}`);
    expect(csv).toContain('https://namz.se/products/skylt,');

    // include_variants off: one product item, base link, no parameter.
    const collapsed = await build({
      ...world(),
      settings: { token: TOKEN, include_variants: false },
    }).service.publicFeed('namz', TOKEN, 'google');
    expect(links(collapsed.body)).toEqual([
      'https://namz.se/products/troja',
      'https://namz.se/products/skylt',
    ]);
    expect(collapsed.body).not.toContain('?variant=');
  });

  it('M170 B: a product without variants never gets the parameter (feed body unchanged)', async () => {
    const feed = await build().service.publicFeed('namz', TOKEN, 'google');
    expect(feed.body).toContain(
      '<g:link>https://shop.example.com/store/namz/products/troja</g:link>',
    );
    expect(feed.body).not.toContain('variant=');
  });

  it('links the legacy custom domain without the markets app', async () => {
    const { service } = build({
      store: store({ custom_domain: 'mybrand.se' }),
    });
    const feed = await service.publicFeed('namz', TOKEN, 'google');
    expect(feed.body).toContain('<link>https://mybrand.se</link>');
    expect(feed.body).toContain(
      '<g:link>https://mybrand.se/products/troja</g:link>',
    );
  });

  it('links the default market primary host over a retired custom domain when the market has no host', async () => {
    const { service } = build({
      store: store({ custom_domain: 'resumely.net' }),
      markets: [{ ...SE_MARKET, primaryHostname: null }],
      domains: [
        {
          hostname: 'namez.se',
          is_primary: true,
          redirect_to: null,
          status: 'ACTIVE',
          market: { is_default: true, status: 'LIVE' },
        },
      ],
    });
    const feed = await service.publicFeed('namz', TOKEN, 'google');
    expect(feed.body).toContain(
      '<g:link>https://namez.se/products/troja</g:link>',
    );
    expect(feed.body).not.toContain('resumely.net');
  });

  it('M164: the link uses the canonical slug of the feed locale (fallbacks, degenerate slugs, lowercase encoding)', async () => {
    const { service } = build({
      markets: [SE_MARKET, EU_MARKET],
      products: [
        // No en row: EU (en) falls back to the store primary (sv), not to
        // whatever row comes first.
        product({
          id: 'p1',
          translations: [
            {
              locale: 'de',
              title: 'Buchstabe',
              description: '',
              slug: '3d-buchstabe',
            },
            {
              locale: 'sv',
              title: 'Bokstav',
              description: '',
              slug: '3d-bokstav',
            },
          ],
        }),
        // Degenerate en slug: never a broken `/products/-` link.
        product({
          id: 'p2',
          translations: [
            { locale: 'en', title: 'Sign', description: '', slug: '-' },
            { locale: 'sv', title: 'Skylt', description: '', slug: 'skylt' },
          ],
        }),
        // Non-ASCII slug: lowercase percent-encoding like the page canonical.
        product({
          id: 'p3',
          translations: [
            { locale: 'en', title: 'Doors', description: '', slug: 'dörr' },
          ],
        }),
      ],
    });
    const eu = await service.publicFeed('namz', TOKEN, 'google', 'eu');
    expect(eu.body).toContain(
      '<g:link>https://namz.shop/products/3d-bokstav</g:link>',
    );
    expect(eu.body).toContain(
      '<g:link>https://namz.shop/products/skylt</g:link>',
    );
    expect(eu.body).toContain(
      '<g:link>https://namz.shop/products/d%c3%b6rr</g:link>',
    );
    expect(eu.body).not.toContain('/products/-<');
    // Title stays the feed-locale translation logic (unchanged).
    expect(eu.body).toContain('<g:title>Sign</g:title>');
    const se = await service.publicFeed('namz', TOKEN, 'google');
    expect(se.body).toContain(
      '<g:link>https://namz.se/products/3d-bokstav</g:link>',
    );
    expect(se.body).toContain(
      '<g:link>https://namz.se/products/skylt</g:link>',
    );
  });

  it('prices through the market helper, links the market domain, hides market-hidden products', async () => {
    const { service, prisma } = build({
      markets: [SE_MARKET, EU_MARKET],
      // The pricing helper applies a compare-at override only to a product
      // that has a base compare-at price (its existing rule).
      products: [
        product({ compare_at_price: 120 }),
        product({
          id: 'p2',
          translations: [
            { locale: 'en', title: 'Hidden', description: '', slug: 'hidden' },
          ],
        }),
      ],
      priceRows: [
        {
          product_id: 'p2',
          market_id: 'm-eu',
          variant_id: null,
          price: null,
          compare_at_price: null,
          available: false,
        },
        {
          product_id: 'p1',
          market_id: 'm-eu',
          variant_id: null,
          price: 9.5,
          compare_at_price: 12,
          available: true,
        },
      ],
    });
    const eu = await service.publicFeed('namz', TOKEN, 'google', 'eu');
    expect(eu.items).toBe(1);
    expect(eu.body).toContain(
      '<g:link>https://namz.shop/products/tee</g:link>',
    );
    expect(eu.body).toContain('<g:title>Tee</g:title>');
    // Override 9.5 EUR; compare-at override 12 is the regular price.
    expect(eu.body).toContain('<g:price>12.00 EUR</g:price>');
    expect(eu.body).toContain('<g:sale_price>9.50 EUR</g:sale_price>');
    expect(eu.body).not.toContain('Hidden');
    // The query also excludes products switched off in the market.
    const where = prisma.product.findMany.mock.calls[0][0].where;
    expect(where.NOT).toEqual({
      market_prices: {
        some: { market_id: 'm-eu', variant_id: null, available: false },
      },
    });
    // Default market without ?market=.
    const se = await service.publicFeed('namz', TOKEN, 'google');
    expect(se.body).toContain(
      '<g:link>https://namz.se/products/troja</g:link>',
    );
    expect(se.body).toContain(
      '<g:price>120.00 SEK</g:price><g:sale_price>100.00 SEK</g:sale_price>',
    );
    // Unknown market: the same opaque 404.
    await expect(
      service.publicFeed('namz', TOKEN, 'google', 'xx'),
    ).rejects.toMatchObject({
      response: { code: 'FEED_NOT_FOUND' },
    });
  });

  it('adds the market country rate on an EXCLUSIVE store', async () => {
    const { service } = build({
      store: store({ tax_pricing_mode: TaxPricingMode.EXCLUSIVE }),
      markets: [SE_MARKET],
      taxRates: [
        {
          id: 'r1',
          store_id: null,
          tax_class_id: 'tc-std',
          country: 'SE',
          region: null,
          postcode_pattern: null,
          rate_bp: 2500,
          label: null,
          priority: 0,
          applies_to_shipping: true,
          is_active: true,
        },
      ],
    });
    const xml = (await service.publicFeed('namz', TOKEN, 'google')).body;
    expect(xml).toContain('<g:price>125.00 SEK</g:price>');
  });

  it('caches a built body for 10 minutes per store + market + format', async () => {
    const { service, calls } = build();
    const first = await service.publicFeed('namz', TOKEN, 'google');
    const second = await service.publicFeed('namz', TOKEN, 'google');
    expect(second.cached).toBe(true);
    expect(second.body).toBe(first.body);
    expect(second.etag).toBe(first.etag);
    expect(calls.productFindMany).toBe(1);
    await service.publicFeed('namz', TOKEN, 'facebook');
    expect(calls.productFindMany).toBe(2);
    service.invalidate(STORE_ID);
    expect((await service.publicFeed('namz', TOKEN, 'google')).cached).toBe(
      false,
    );
  });
});

// ── Creator routes ──────────────────────────────────────────────────────────

describe('FeedsService creator routes', () => {
  it('mySettings generates and stores a token on first read, one URL set without markets', async () => {
    const { service, calls } = build({ settings: {} });
    const view = await service.mySettings(USER_ID);
    expect(view.store_slug).toBe('namz');
    expect(view.settings.token).toMatch(/^[a-f0-9]{32}$/);
    expect(calls.updateSettings).toHaveLength(1);
    expect(view.urls).toEqual([
      {
        market_key: null,
        market_name: null,
        currency: 'SEK',
        google: `https://api.example.com/api/feeds/namz/${view.settings.token}/google.xml`,
        facebook: `https://api.example.com/api/feeds/namz/${view.settings.token}/facebook.csv`,
      },
    ]);
    // Second read keeps the token.
    const again = await service.mySettings(USER_ID);
    expect(again.settings.token).toBe(view.settings.token);
    expect(calls.updateSettings).toHaveLength(1);
  });

  it('lists one URL pair per live market (?market= for non-default ones)', async () => {
    const { service } = build({ markets: [SE_MARKET, EU_MARKET] });
    const view = await service.mySettings(USER_ID);
    expect(view.urls.map((u) => [u.market_key, u.currency, u.google])).toEqual([
      [
        'se',
        'SEK',
        `https://api.example.com/api/feeds/namz/${TOKEN}/google.xml`,
      ],
      [
        'eu',
        'EUR',
        `https://api.example.com/api/feeds/namz/${TOKEN}/google.xml?market=eu`,
      ],
    ]);
  });

  it('rotateToken replaces the token, keeps the other settings and drops the cache', async () => {
    const { service, storeApps } = build({
      settings: { token: TOKEN, default_brand: 'House', facebook: false },
    });
    await service.publicFeed('namz', TOKEN, 'google');
    const view = await service.rotateToken(USER_ID);
    expect(view.settings.token).not.toBe(TOKEN);
    expect(view.settings).toMatchObject({
      default_brand: 'House',
      facebook: false,
      google: true,
    });
    expect(storeApps.settingsChanged).toHaveBeenCalledWith(STORE_ID);
    await expect(
      service.publicFeed('namz', TOKEN, 'google'),
    ).rejects.toBeInstanceOf(NotFoundException);
    const fresh = await service.publicFeed(
      'namz',
      view.settings.token as string,
      'google',
    );
    expect(fresh.cached).toBe(false);
  });

  it('validate reports products missing gtin / brand and bare identifiers', async () => {
    const { service } = build({
      products: [
        product(),
        product({ id: 'p2', gtin: null, mpn: null, brand: null }),
        product({ id: 'p3', gtin: null, mpn: 'M-3' }),
      ],
    });
    const report = await service.validate(USER_ID);
    expect(report.products).toBe(3);
    expect(report.missing_gtin.map((p) => p.id)).toEqual(['p2', 'p3']);
    expect(report.missing_brand.map((p) => p.id)).toEqual(['p2']);
    expect(report.missing_identifier).toBe(1);
    expect(report.currency).toBe('SEK');
    expect(report.market_key).toBeNull();
  });
});

describe('feed helpers', () => {
  it('optionsOf reads colour / size by option name in several languages', () => {
    expect(optionsOf({ Color: 'Red', size: 'M' })).toEqual({
      color: 'Red',
      size: 'M',
    });
    expect(optionsOf({ Storlek: 'L', Farbe: 'Rot' })).toEqual({
      color: 'Rot',
      size: 'L',
    });
    expect(optionsOf({ Material: 'Wool' })).toEqual({
      color: null,
      size: null,
    });
    expect(optionsOf(null)).toEqual({ color: null, size: null });
  });

  it('collectionPath walks parents and stops on cycles', () => {
    const map = new Map([
      ['a', { id: 'a', parent_id: 'b', names: new Map([['en', 'A']]) }],
      ['b', { id: 'b', parent_id: 'a', names: new Map([['en', 'B']]) }],
    ]);
    expect(collectionPath([{ creator_category_id: 'a' }], map, 'en')).toEqual({
      path: 'B > A',
      leaf: 'A',
    });
    expect(collectionPath([{ creator_category_id: 'zz' }], map, 'en')).toEqual({
      path: null,
      leaf: null,
    });
  });
});

describe('FeedsService in-flight de-duplication', () => {
  it('concurrent cache misses for the same feed share one catalogue load', async () => {
    const { service, calls } = build();
    const [a, b, c] = await Promise.all([
      service.publicFeed('namz', TOKEN, 'google'),
      service.publicFeed('namz', TOKEN, 'google'),
      service.publicFeed('namz', TOKEN, 'google'),
    ]);
    expect(calls.productFindMany).toBe(1);
    expect(a.body).toBe(b.body);
    expect(b.body).toBe(c.body);
    expect(a.cached).toBe(false);
    expect(b.cached).toBe(true);
    // A later request is served from the cache, still one load.
    expect((await service.publicFeed('namz', TOKEN, 'google')).cached).toBe(
      true,
    );
    expect(calls.productFindMany).toBe(1);
  });
});

// M6: the feed category path follows the primary collection.
describe('collectionPath primary collection (M6)', () => {
  const map = new Map([
    ['root', { id: 'root', parent_id: null, names: new Map([['en', 'Root']]) }],
    ['kid', { id: 'kid', parent_id: 'root', names: new Map([['en', 'Kid']]) }],
    [
      'other',
      { id: 'other', parent_id: null, names: new Map([['en', 'Other']]) },
    ],
  ]);
  const links = [
    { creator_category_id: 'other' },
    { creator_category_id: 'kid' },
  ];

  it('uses the primary when set', () => {
    expect(collectionPath(links, map, 'en', 'kid')).toEqual({
      path: 'Root > Kid',
      leaf: 'Kid',
    });
  });

  it('falls back to the first link when the primary is null or unknown', () => {
    expect(collectionPath(links, map, 'en', null)).toEqual({
      path: 'Other',
      leaf: 'Other',
    });
    expect(collectionPath(links, map, 'en', 'gone')).toEqual({
      path: 'Other',
      leaf: 'Other',
    });
  });
});

describe('availabilityOf (same rule as checkout)', () => {
  it('only a tracked, known stock of 0 or less is out of stock', () => {
    expect(availabilityOf(false, 0)).toBe('in_stock');
    expect(availabilityOf(true, null)).toBe('in_stock');
    expect(availabilityOf(true, undefined)).toBe('in_stock');
    expect(availabilityOf(true, 0)).toBe('out_of_stock');
    expect(availabilityOf(true, 4)).toBe('in_stock');
  });
});

// ── g:shipping cost and delivery time ───────────────────────────────────────

function shipMethod(over: Record<string, unknown> = {}) {
  return {
    id: 'sm-standard',
    name: 'Standardfrakt',
    translations: { en: 'Standard delivery' },
    type: 'DELIVERY',
    base_cost: 49,
    per_item_cost: 0,
    free_threshold: null,
    estimated_days_min: 3,
    estimated_days_max: 7,
    is_active: true,
    ...over,
  };
}

function shipProfile(over: Record<string, unknown> = {}) {
  return {
    id: 'sp-default',
    creator_id: CREATOR_ID,
    provider_id: null,
    is_default: true,
    zones: [
      {
        id: 'z-se',
        countries: ['SE'],
        base_cost: 0,
        per_item_cost: 0,
        free_threshold: null,
        estimated_days_min: 0,
        estimated_days_max: 0,
        hide_others_when_free: false,
        methods: [shipMethod()],
      },
    ],
    ...over,
  };
}

/** A fixture product that resolves to the creator's default profile. */
function shippable(over: Record<string, unknown> = {}) {
  return product({ creator_id: CREATOR_ID, ...over });
}

function shippingBlocks(xml: string): string[] {
  return xml.match(/<g:shipping>.*?<\/g:shipping>/g) ?? [];
}

describe('FeedsService g:shipping cost and delivery time', () => {
  it('carries the cheapest delivery price, handling and transit days of the product page', async () => {
    const { service } = build({
      store: store({
        merchant_policies: { handling: { min_days: 1, max_days: 2 } },
      }),
      products: [shippable()],
      shippingProfiles: [
        shipProfile({
          zones: [
            {
              ...shipProfile().zones[0],
              methods: [
                shipMethod({
                  id: 'sm-pickup',
                  name: 'Upphämtning',
                  translations: null,
                  type: 'PICKUP',
                  base_cost: 0,
                }),
                shipMethod({
                  id: 'sm-express',
                  name: 'Express',
                  translations: null,
                  base_cost: 99,
                  estimated_days_min: 1,
                  estimated_days_max: 2,
                }),
                shipMethod(),
              ],
            },
          ],
        }),
      ],
    });
    const xml = (await service.publicFeed('namz', TOKEN, 'google')).body;
    expect(shippingBlocks(xml)).toEqual([
      '<g:shipping><g:country>SE</g:country><g:service>Standardfrakt</g:service>' +
        '<g:price>49.00 SEK</g:price>' +
        '<g:min_handling_time>1</g:min_handling_time><g:max_handling_time>2</g:max_handling_time>' +
        '<g:min_transit_time>3</g:min_transit_time><g:max_transit_time>7</g:max_transit_time>' +
        '</g:shipping>',
    ]);
  });

  it('no handling time configured: price and transit days only', async () => {
    const { service } = build({
      products: [shippable()],
      shippingProfiles: [shipProfile()],
    });
    const xml = (await service.publicFeed('namz', TOKEN, 'google')).body;
    expect(shippingBlocks(xml)).toEqual([
      '<g:shipping><g:country>SE</g:country><g:service>Standardfrakt</g:service>' +
        '<g:price>49.00 SEK</g:price>' +
        '<g:min_transit_time>3</g:min_transit_time><g:max_transit_time>7</g:max_transit_time>' +
        '</g:shipping>',
    ]);
  });

  it('free shipping from the threshold is judged on ONE unit of the product base price', async () => {
    const profile = shipProfile({
      zones: [
        {
          ...shipProfile().zones[0],
          methods: [shipMethod({ free_threshold: 500 })],
        },
      ],
    });
    const { service } = build({
      products: [
        shippable({ id: 'p-cheap', base_price: 499 }),
        shippable({ id: 'p-dear', base_price: 500 }),
      ],
      shippingProfiles: [profile],
    });
    const xml = (await service.publicFeed('namz', TOKEN, 'google')).body;
    const [cheap, dear] = xml.split('<item>').slice(1);
    expect(cheap).toContain('<g:id>p-cheap</g:id>');
    expect(cheap).toContain(
      '<g:service>Standardfrakt</g:service><g:price>49.00 SEK</g:price>',
    );
    expect(dear).toContain('<g:id>p-dear</g:id>');
    expect(dear).toContain(
      '<g:service>Standardfrakt</g:service><g:price>0.00 SEK</g:price>',
    );
  });

  it('the shipping label only renames the service', async () => {
    const { service } = build({
      settings: { token: TOKEN, shipping_label: 'Standard' },
      products: [shippable()],
      shippingProfiles: [shipProfile()],
    });
    const xml = (await service.publicFeed('namz', TOKEN, 'google')).body;
    expect(shippingBlocks(xml)).toEqual([
      '<g:shipping><g:country>SE</g:country><g:service>Standard</g:service>' +
        '<g:price>49.00 SEK</g:price>' +
        '<g:min_transit_time>3</g:min_transit_time><g:max_transit_time>7</g:max_transit_time>' +
        '</g:shipping>',
    ]);
  });

  it('a product that needs no shipping gets no g:shipping, with or without a label', async () => {
    for (const label of [undefined, 'Standard']) {
      const { service } = build({
        settings: { token: TOKEN, ...(label ? { shipping_label: label } : {}) },
        products: [shippable({ requires_shipping: false })],
        shippingProfiles: [shipProfile()],
      });
      const xml = (await service.publicFeed('namz', TOKEN, 'google')).body;
      expect(xml).not.toContain('g:shipping');
    }
  });

  it('no shipping method for the country: exactly the output of before (label alone, or nothing)', async () => {
    const profiles = [
      // Default profile without a zone for SE.
      shipProfile({
        zones: [{ ...shipProfile().zones[0], countries: ['NO'] }],
      }),
    ];
    const withLabel = build({
      settings: { token: TOKEN, shipping_label: 'Standard' },
      products: [shippable()],
      shippingProfiles: profiles,
    });
    expect(
      shippingBlocks(
        (await withLabel.service.publicFeed('namz', TOKEN, 'google')).body,
      ),
    ).toEqual([
      '<g:shipping><g:country>SE</g:country><g:service>Standard</g:service></g:shipping>',
    ]);
    const without = build({
      products: [shippable()],
      shippingProfiles: profiles,
    });
    expect(
      (await without.service.publicFeed('namz', TOKEN, 'google')).body,
    ).not.toContain('g:shipping');
    // Pickup only: no delivery rate to publish either.
    const pickupOnly = build({
      products: [shippable()],
      shippingProfiles: [
        shipProfile({
          zones: [
            {
              ...shipProfile().zones[0],
              methods: [shipMethod({ type: 'PICKUP', base_cost: 0 })],
            },
          ],
        }),
      ],
    });
    expect(
      (await pickupOnly.service.publicFeed('namz', TOKEN, 'google')).body,
    ).not.toContain('g:shipping');
  });

  it('a store without shipping methods: byte-identical body whatever the product columns say', async () => {
    const bare = build();
    const withColumns = build({
      products: [shippable({ shipping_profile_id: null, provider_id: null })],
    });
    for (const format of ['google', 'facebook'] as const) {
      expect(
        (await withColumns.service.publicFeed('namz', TOKEN, format)).body,
      ).toBe((await bare.service.publicFeed('namz', TOKEN, format)).body);
    }
    // No profile to load: only the creator-default lookup ran, once per
    // built format.
    expect(withColumns.prisma.shippingProfile.findMany).toHaveBeenCalledTimes(
      2,
    );
    expect(bare.prisma.shippingProfile.findMany).not.toHaveBeenCalled();
  });

  it('market feed: one row per market country, cost converted to the market currency, method name in the feed locale', async () => {
    const { service } = build({
      markets: [SE_MARKET, EU_MARKET],
      products: [shippable()],
      shippingProfiles: [
        shipProfile({
          zones: [
            {
              ...shipProfile().zones[0],
              countries: ['DE', 'FR'],
              methods: [
                // Free from 600 SEK: the product costs 100 SEK = 10 EUR.
                shipMethod({ base_cost: 99, free_threshold: 600 }),
              ],
            },
          ],
        }),
      ],
    });
    const xml = (await service.publicFeed('namz', TOKEN, 'google', 'eu')).body;
    expect(xml).toContain('<g:price>10.00 EUR</g:price>');
    expect(shippingBlocks(xml)).toEqual(
      ['DE', 'FR'].map(
        (c) =>
          `<g:shipping><g:country>${c}</g:country><g:service>Standard delivery</g:service>` +
          '<g:price>9.90 EUR</g:price>' +
          '<g:min_transit_time>3</g:min_transit_time><g:max_transit_time>7</g:max_transit_time>' +
          '</g:shipping>',
      ),
    );
  });

  it('market without a rate: no shipping price (costs cannot be converted)', async () => {
    const { service, prisma } = build({
      markets: [
        SE_MARKET,
        { ...EU_MARKET, rate: null, priceRule: { mode: 'fixed' } } as never,
      ],
      priceRows: [
        {
          market_id: 'm-eu',
          product_id: 'p1',
          variant_id: null,
          price: 12,
          compare_at_price: null,
          available: true,
        },
      ],
      products: [shippable()],
      shippingProfiles: [shipProfile()],
    });
    const xml = (await service.publicFeed('namz', TOKEN, 'google', 'eu')).body;
    expect(xml).not.toContain('g:shipping');
    expect(prisma.shippingProfile.findMany).not.toHaveBeenCalled();
  });

  it('variant items share the product rows, and 300 products with 3 variants each cost 2 shipping queries', async () => {
    const variants = ['a', 'b', 'c'].map((s) => ({
      mpn: null,
      price_adjustment: s === 'c' ? 900 : 0,
      compare_at_price: null,
      stock_quantity: null,
      options: {},
      images: [],
    }));
    const products = Array.from({ length: 300 }, (_, i) =>
      shippable({
        id: `p${i}`,
        base_price: 100 + (i % 5),
        variants: variants.map((v, n) => ({ ...v, id: `p${i}-v${n}` })),
      }),
    );
    const { service, prisma } = build({
      settings: { token: TOKEN, include_variants: true },
      products,
      shippingProfiles: [
        shipProfile({
          zones: [
            {
              ...shipProfile().zones[0],
              methods: [shipMethod({ free_threshold: 500 })],
            },
          ],
        }),
      ],
    });
    const feed = await service.publicFeed('namz', TOKEN, 'google');
    expect(feed.items).toBe(900);
    // Every variant carries the product's rate, also the one priced above
    // the free-shipping threshold (the product page does the same).
    expect(shippingBlocks(feed.body)).toHaveLength(900);
    expect(new Set(shippingBlocks(feed.body)).size).toBe(1);
    expect(feed.body).not.toContain('<g:price>0.00 SEK</g:price>');
    // Creator default lookup + profiles with zones: nothing per product.
    expect(prisma.shippingProfile.findMany).toHaveBeenCalledTimes(2);
    expect(prisma.product.findMany).toHaveBeenCalledTimes(1);
  });

  it('the Meta CSV has no shipping column and stays as it was', async () => {
    const withShipping = build({
      products: [shippable()],
      shippingProfiles: [shipProfile()],
    });
    const bare = build();
    expect(
      (await withShipping.service.publicFeed('namz', TOKEN, 'facebook')).body,
    ).toBe((await bare.service.publicFeed('namz', TOKEN, 'facebook')).body);
  });

  it('validate counts items without shipping price, without delivery time and without need of shipping', async () => {
    const products = [
      shippable({ id: 'p-ok' }),
      // Own profile that does not deliver to SE.
      shippable({ id: 'p-nozone', shipping_profile_id: 'sp-no' }),
      shippable({ id: 'p-service', requires_shipping: false }),
    ];
    const shippingProfiles = [
      shipProfile(),
      shipProfile({
        id: 'sp-no',
        is_default: false,
        zones: [{ ...shipProfile().zones[0], countries: ['NO'] }],
      }),
    ];
    // Without a handling time Google cannot show a delivery estimate.
    const noHandling = build({ products, shippingProfiles });
    expect(await noHandling.service.validate(USER_ID)).toMatchObject({
      items: 3,
      missing_shipping_price: 1,
      missing_delivery_time: 2,
      no_shipping_needed: 1,
    });
    const full = build({
      store: store({
        merchant_policies: { handling: { min_days: 0, max_days: 1 } },
      }),
      products,
      shippingProfiles,
    });
    expect(await full.service.validate(USER_ID)).toMatchObject({
      missing_shipping_price: 1,
      missing_delivery_time: 1,
      no_shipping_needed: 1,
    });
    // A store without any shipping method: every shippable item is counted.
    const none = build({ products: [product()] });
    expect(await none.service.validate(USER_ID)).toMatchObject({
      missing_shipping_price: 1,
      missing_delivery_time: 1,
      no_shipping_needed: 0,
    });
  });
});

// ── Single unit only (pack-quantity options) ────────────────────────────────

function packVariant(id: string, options: Record<string, string>, adj = 0) {
  return {
    id,
    mpn: null,
    price_adjustment: adj,
    compare_at_price: null,
    stock_quantity: null,
    options,
    images: [],
  };
}

/** Namez shape: colour x pack quantity, plus a necklace and a plain product. */
function packProducts() {
  return [
    product({
      id: 'bottle',
      variants: [
        packVariant('b-red-1', { Färg: 'Röd', Antal: '1 flaska' }),
        packVariant('b-red-2', { Färg: 'Röd', Antal: '2 flaskor' }, 80),
        packVariant('b-red-3', { Färg: 'Röd', Antal: '3 flaskor' }, 150),
        packVariant('b-blue-1', { Färg: 'Blå', Antal: '1 flaska' }),
        packVariant('b-blue-2', { Färg: 'Blå', Antal: '2 flaskor' }, 80),
      ],
    }),
    product({
      id: 'necklace',
      variants: [
        packVariant('n-1', { Inskription: '1 Inskription' }),
        packVariant('n-2', { Inskription: '2 Inskriptioner' }, 50),
      ],
    }),
    product({ id: 'plain' }),
  ];
}

const idsOfCsv = (csv: string) =>
  csv
    .trim()
    .split('\n')
    .slice(1)
    .map((line) => line.split(',')[0]);

describe('FeedsService single unit only (pack-quantity options)', () => {
  it('no option configured: both bodies are byte-identical to a store without the setting', async () => {
    for (const format of ['google', 'facebook'] as const) {
      const before = build({ products: packProducts() });
      const empty = build({
        products: packProducts(),
        settings: { token: TOKEN, single_unit_options: [] },
      });
      const a = await before.service.publicFeed('namz', TOKEN, format);
      const b = await empty.service.publicFeed('namz', TOKEN, format);
      expect(b.body).toBe(a.body);
      expect(b.etag).toBe(a.etag);
      expect(b.items).toBe(8);
    }
  });

  it('lists only the smallest quantity per product, in the Google XML and the Meta CSV alike', async () => {
    const { service } = build({
      products: packProducts(),
      // Case and spaces of the name do not matter.
      settings: { token: TOKEN, single_unit_options: ['  antal '] },
    });
    const csv = await service.publicFeed('namz', TOKEN, 'facebook');
    expect(idsOfCsv(csv.body)).toEqual([
      'b-red-1',
      'b-blue-1',
      // "Inskription" was not picked: the necklace keeps both variants.
      'n-1',
      'n-2',
      'plain',
    ]);
    const xml = (await service.publicFeed('namz', TOKEN, 'google')).body;
    expect(xml.match(/<item>/g)).toHaveLength(5);
    expect(xml).not.toContain('<g:id>b-red-2</g:id>');
    expect(xml).not.toContain('<g:id>b-red-3</g:id>');
    expect(xml).not.toContain('<g:id>b-blue-2</g:id>');
    // The kept variant keeps its own id, group and landing URL.
    expect(xml).toContain('<g:id>b-red-1</g:id>');
    expect(xml).toContain('<g:item_group_id>bottle</g:item_group_id>');
    expect(xml).toContain('/products/troja?variant=b-red-1</g:link>');
  });

  it('the kept items are exactly the items of the unfiltered feed', async () => {
    const all = build({ products: packProducts() });
    const one = build({
      products: packProducts(),
      settings: { token: TOKEN, single_unit_options: ['Antal'] },
    });
    const rowsOf = async (s: FeedsService) =>
      (await s.publicFeed('namz', TOKEN, 'facebook')).body.trim().split('\n');
    const full = await rowsOf(all.service);
    const kept = await rowsOf(one.service);
    expect(kept).toEqual(
      full.filter((row) => !/^b-(red-2|red-3|blue-2),/.test(row)),
    );
  });

  it('matches the option by its label in the feed locale too', async () => {
    const { service } = build({
      markets: [SE_MARKET, EU_MARKET],
      settings: { token: TOKEN, single_unit_options: ['Quantity'] },
      products: [
        product({
          translations: [
            { locale: 'sv', title: 'Flaska', description: '', slug: 'flaska' },
            {
              locale: 'en',
              title: 'Bottle',
              description: '',
              slug: 'bottle',
              variant_option_labels: { names: { Antal: 'Quantity' } },
            },
          ],
          variants: [
            packVariant('v1', { Antal: '1 flaska' }),
            packVariant('v2', { Antal: '2 flaskor' }),
          ],
        }),
      ],
    });
    // EU market reads the English labels: "Quantity" is the option.
    const eu = await service.publicFeed('namz', TOKEN, 'facebook', 'eu');
    expect(idsOfCsv(eu.body)).toEqual(['v1']);
    // Swedish feed: neither the key nor its label is "Quantity".
    const se = await service.publicFeed('namz', TOKEN, 'facebook', 'se');
    expect(idsOfCsv(se.body)).toEqual(['v1', 'v2']);
  });

  it('values without a number keep every variant, and a product never loses all its items', async () => {
    const { service } = build({
      settings: { token: TOKEN, single_unit_options: ['Antal'] },
      products: [
        product({
          id: 'words',
          variants: [
            packVariant('w1', { Antal: 'Enkel' }),
            packVariant('w2', { Antal: 'Dubbel' }),
          ],
        }),
        product({
          id: 'packs',
          variants: [
            packVariant('k2', { Antal: '2-pack' }),
            packVariant('k4', { Antal: '4-pack' }),
          ],
        }),
      ],
    });
    const csv = await service.publicFeed('namz', TOKEN, 'facebook');
    expect(idsOfCsv(csv.body)).toEqual(['w1', 'w2', 'k2']);
  });

  it('is ignored with one item per product (include_variants off)', async () => {
    const off = { token: TOKEN, include_variants: false };
    const a = build({ products: packProducts(), settings: off });
    const b = build({
      products: packProducts(),
      settings: { ...off, single_unit_options: ['Antal'] },
    });
    expect((await b.service.publicFeed('namz', TOKEN, 'google')).body).toBe(
      (await a.service.publicFeed('namz', TOKEN, 'google')).body,
    );
  });

  it('a changed option list is not served from the body cached for the old one', async () => {
    const { service, world } = build({ products: packProducts() });
    expect((await service.publicFeed('namz', TOKEN, 'facebook')).items).toBe(8);
    world.settings = { token: TOKEN, single_unit_options: ['Antal'] };
    const next = await service.publicFeed('namz', TOKEN, 'facebook');
    expect(next.cached).toBe(false);
    expect(next.items).toBe(5);
  });

  it('validate counts the variants left out as multi-packs', async () => {
    const { service } = build({
      products: packProducts(),
      settings: { token: TOKEN, single_unit_options: ['Antal'] },
    });
    const report = await service.validate(USER_ID);
    expect(report.products).toBe(3);
    expect(report.items).toBe(5);
    expect(report.multi_pack_variants).toBe(3);
    const plain = build({ products: packProducts() });
    const untouched = await plain.service.validate(USER_ID);
    expect(untouched.items).toBe(8);
    expect(untouched.multi_pack_variants).toBe(0);
  });

  it('costs no extra query: the same catalogue reads with and without the setting', async () => {
    const many = () =>
      Array.from({ length: 200 }, (_, i) =>
        product({
          id: `p${i}`,
          variants: [
            packVariant(`p${i}-1`, { Antal: '1 st' }),
            packVariant(`p${i}-2`, { Antal: '2 st' }),
            packVariant(`p${i}-3`, { Antal: '3 st' }),
          ],
        }),
      );
    const count = (prisma: Record<string, unknown>) => {
      let n = 0;
      const walk = (o: Record<string, unknown>) => {
        for (const v of Object.values(o)) {
          if (jest.isMockFunction(v)) n += v.mock.calls.length;
          else if (v && typeof v === 'object')
            walk(v as Record<string, unknown>);
        }
      };
      walk(prisma);
      return n;
    };
    const a = build({ products: many() });
    const b = build({
      products: many(),
      settings: { token: TOKEN, single_unit_options: ['Antal'] },
    });
    const fa = await a.service.publicFeed('namz', TOKEN, 'google');
    const fb = await b.service.publicFeed('namz', TOKEN, 'google');
    expect(fa.items).toBe(600);
    expect(fb.items).toBe(200);
    expect(count(b.prisma)).toBe(count(a.prisma));
  });

  it('mySettings lists the option names of the store with one aggregate query, and survives its failure', async () => {
    const { service, prisma } = build({
      optionNames: [
        { name: 'Färg' },
        { name: ' Antal ' },
        { name: '' },
        { name: 'x'.repeat(61) },
      ],
    });
    const view = await service.mySettings(USER_ID);
    expect(view.option_names).toEqual(['Färg', 'Antal']);
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    const broken = build({ optionNames: null });
    const fallback = await broken.service.mySettings(USER_ID);
    expect(fallback.option_names).toEqual([]);
    expect(fallback.settings.single_unit_options).toEqual([]);
  });
});
