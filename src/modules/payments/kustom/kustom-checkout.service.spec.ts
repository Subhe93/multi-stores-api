import { BadRequestException, ConflictException, Logger } from '@nestjs/common';
import { Prisma, StoreType } from '@prisma/client';
import { KustomCheckoutService } from './kustom-checkout.service';
import { KustomClient } from './kustom.client';
import { withMarket, type StoreContext } from './kustom.service';
import type { KustomService } from './kustom.service';
import type { OrdersService } from '../../orders/orders.service';
import type { MailService } from '../../mail/mail.service';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { MarketsContextService } from '../../markets/markets-context.service';
import type { MarketContext } from '../../markets/market-context';
import { B2bService } from '../../b2b/b2b.service';
import { cartItemsUnavailable } from '../../orders/cart-items-availability';
import { StoreAppsService } from '../../store-apps/store-apps.service';
import { CatalogModeService } from '../../catalog-quote/catalog-mode.service';
import type { RevalidationService } from '../../../common/revalidation/revalidation.service';

// The market wiring of the session-first flow (M1-DESIGN §3.5): with a
// market the session snapshots market_id and the validated host, is priced
// in the market (quoteLines gets the key), defaults to the market's first
// country and language, and its merchant URLs land on the market host.
// Without one, every value is what the pre-markets code produced.

jest.mock('./kustom.client', () => ({
  ...jest.requireActual<typeof import('./kustom.client')>('./kustom.client'),
  KustomClient: jest.fn(),
}));

const STORE_ID = 's1';

const euMarket: MarketContext = {
  id: 'm-eu',
  key: 'eu',
  name: 'Europe',
  countries: ['DE', 'FR'],
  defaultLocale: 'en',
  locales: ['de'],
  currency: 'EUR',
  storeCurrency: 'SEK',
  rate: 0.1,
  priceRule: { mode: 'convert', source: 'manual', rate: 0.1 },
  isDefault: false,
  indexing: 'AUTO',
  status: 'LIVE',
  primaryHostname: 'namez.shop',
  hostnames: ['namez.shop', 'www.namez.shop'],
};

const storeCtx: StoreContext = {
  id: STORE_ID,
  slug: 'namez',
  customDomain: null,
  name: 'Store',
  termsPath: null,
  store_type: StoreType.INDEPENDENT,
  is_active: true,
  primaryLocale: 'sv',
  currency: 'SEK',
  creator: {
    id: 'c1',
    kustom_enabled: true,
    kustom_merchant_id: 'PK1',
    kustom_shared_secret: 'enc',
    kustom_environment: 'playground',
  },
  market: null,
};

function quoteFor(currency: string) {
  return {
    items: [
      {
        product_id: 'p1',
        variant_id: null,
        custom_product_id: null,
        bundle_offer_id: null,
        quantity: 1,
        unit_price: currency === 'EUR' ? 29.9 : 299,
        original_unit_price: null,
        total_price: currency === 'EUR' ? 29.9 : 299,
        tax_rate_bp: 0,
        tax_amount: 0,
        tax_class_key: null,
      },
    ],
    subtotal: currency === 'EUR' ? 29.9 : 299,
    shipping_cost: 0,
    discount_amount: 0,
    total: currency === 'EUR' ? 29.9 : 299,
    currency,
    tax_rate_bp: 0,
    tax_amount: 0,
    tax_lines: [],
    tax_total: 0,
    tax_pricing_mode: 'INCLUSIVE' as const,
    tax_basis_country: null,
    shipping_tax_amount: 0,
    shipping_tax_rate_bp: 0,
    shipping: null,
    coupon: null,
  };
}

/**
 * `b2b` switches the b2b app on for the store (a real B2bService over a
 * mocked StoreAppsService, so validation / normalisation run for real);
 * `session` is the stored row the validation / update paths load.
 */
function build(
  market: MarketContext | null,
  opts: {
    b2b?: boolean;
    session?: Record<string, unknown> | null;
    customer?: Record<string, unknown> | null;
    /** Designer app: a DesignerCartService double (8th, optional param). */
    designerCart?: Record<string, unknown>;
    /** AccountCredentialsService double (9th, optional param). */
    credentials?: Record<string, unknown>;
    /** Account found by email for a guest checkout (null = create one). */
    existingUser?: Record<string, unknown> | null;
    /** A/B experiments: an AbAttributionPort double (10th, optional param). */
    abAttribution?: Record<string, unknown>;
    /** Catalog mode port (11th, optional param; gap F3). */
    catalogMode?: unknown;
  } = {},
) {
  const sessions: Record<string, unknown>[] = [];
  const prisma = {
    kustomCheckoutSession: {
      create: jest.fn(({ data }: { data: Record<string, unknown> }) => {
        const row = { ...data, kustom_order_id: null };
        sessions.push(row);
        return Promise.resolve(row);
      }),
      update: jest.fn(({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({ ...(sessions[0] ?? opts.session), ...data }),
      ),
      findUnique: jest.fn(() => Promise.resolve(opts.session ?? null)),
      updateMany: jest.fn((_args: unknown) => Promise.resolve({ count: 1 })),
      delete: jest.fn(() => Promise.resolve()),
      deleteMany: jest.fn(() => Promise.resolve({ count: 0 })),
    },
    customer: {
      findUnique: jest.fn(() => Promise.resolve(opts.customer ?? null)),
    },
    user: {
      findUnique: jest.fn(() => Promise.resolve(opts.existingUser ?? null)),
      findFirst: jest.fn(() => Promise.resolve(null)),
      create: jest.fn((args: { data: { email: string } }) =>
        Promise.resolve({
          id: 'u-new',
          email: args.data.email,
          customer: { id: 'c-new' },
        }),
      ),
    },
    address: {
      findFirst: jest.fn((_args: unknown) => Promise.resolve(null)),
      create: jest.fn((_args: unknown) => Promise.resolve({ id: 'a1' })),
    },
    order: {
      findUnique: jest.fn(() => Promise.resolve(null)),
      update: jest.fn(() => Promise.resolve({})),
    },
    $transaction: jest.fn(() => Promise.resolve([])),
    product: {
      findMany: jest.fn(() =>
        Promise.resolve([
          { id: 'p1', translations: [{ locale: 'en', title: 'Tee' }] },
        ]),
      ),
    },
    customProduct: { findMany: jest.fn(() => Promise.resolve([])) },
    productVariant: { findMany: jest.fn(() => Promise.resolve([])) },
  };
  const bases = {
    storefrontBase: 'https://stores.example.com',
    apiBase: 'https://api.example.com',
  };
  const kustom = {
    loadStoreContextBySlug: jest.fn(() => Promise.resolve({ ...storeCtx })),
    loadStoreContext: jest.fn(() => Promise.resolve({ ...storeCtx })),
    safeTokenEqual: (a: string | null | undefined, b: string) =>
      Boolean(a) && a === b,
    credentialsFor: jest.fn(() =>
      Promise.resolve({
        merchantId: 'PK1',
        sharedSecret: 's',
        environment: 'playground',
        partnerId: null,
      }),
    ),
    requirePublicUrls: jest.fn(() => bases),
    urls: jest.fn(() => bases),
    toHttpException: jest.fn((err: unknown) => err),
  };
  const orders = {
    quoteLines: jest.fn(
      (
        _storeId: string,
        _lines: unknown,
        opts: { marketKey?: string | null },
      ) => Promise.resolve(quoteFor(opts.marketKey ? 'EUR' : 'SEK')),
    ),
    validatedHostname: jest.fn(
      (m: MarketContext, _slug: string, host?: string | null) =>
        host && m.hostnames.includes(host) ? host : m.primaryHostname,
    ),
    create: jest.fn((_userId: string, _dto: unknown, _opts: unknown) =>
      Promise.resolve({ id: 'o1', total: 299, currency: 'SEK' }),
    ),
  };
  const b2b = new B2bService({
    isEnabled: jest.fn(() => Promise.resolve(opts.b2b === true)),
    getSettings: jest.fn(() => Promise.resolve(null)),
  } as unknown as StoreAppsService);
  const markets = {
    resolve: jest.fn(() => Promise.resolve(market)),
    byId: jest.fn(() => Promise.resolve(market)),
  };
  const createCheckout = jest.fn((payload: Record<string, unknown>) =>
    Promise.resolve({
      ...payload,
      order_id: 'k-1',
      html_snippet: '<div/>',
      status: 'checkout_incomplete',
    }),
  );
  const updateCheckout = jest.fn(
    (_id: string, payload: Record<string, unknown>) =>
      Promise.resolve({
        ...payload,
        order_id: 'k-1',
        html_snippet: '<div/>',
        status: 'checkout_incomplete',
      }),
  );
  (KustomClient as unknown as jest.Mock).mockImplementation(() => ({
    createCheckout,
    updateCheckout,
  }));
  const service = new KustomCheckoutService(
    prisma as unknown as PrismaService,
    kustom as unknown as KustomService,
    orders as unknown as OrdersService,
    {} as MailService,
    markets as unknown as MarketsContextService,
    b2b,
    undefined,
    opts.designerCart as never,
    opts.credentials as never,
    opts.abAttribution as never,
    opts.catalogMode as never,
  );
  return {
    service,
    prisma,
    kustom,
    orders,
    markets,
    createCheckout,
    updateCheckout,
    sessions,
  };
}

const dto = {
  store_slug: 'namez',
  items: [{ product_id: 'p1', quantity: 1 }],
};

describe('withMarket', () => {
  it('overlays host, locale and currency; untouched without a market', () => {
    expect(withMarket(storeCtx, null)).toBe(storeCtx);
    expect(withMarket(storeCtx, { market: euMarket })).toMatchObject({
      customDomain: 'namez.shop',
      primaryLocale: 'en',
      currency: 'EUR',
      market: euMarket,
    });
    expect(
      withMarket(storeCtx, {
        market: euMarket,
        hostname: 'www.namez.shop',
        locale: 'de',
        currency: 'eur',
      }),
    ).toMatchObject({
      customDomain: 'www.namez.shop',
      primaryLocale: 'de',
      currency: 'EUR',
    });
    // A market without an ACTIVE host keeps the legacy custom domain.
    expect(
      withMarket(
        { ...storeCtx, customDomain: 'legacy.se' },
        { market: { ...euMarket, primaryHostname: null, hostnames: [] } },
      ).customDomain,
    ).toBe('legacy.se');
  });
});

describe('KustomCheckoutService.createSession with a market', () => {
  it('snapshots market_id + validated host, prices in the market and targets the market host', async () => {
    const { service, prisma, orders, markets, createCheckout } =
      build(euMarket);
    const res = await service.createSession(null, {
      ...dto,
      market_key: 'eu',
      hostname: 'www.namez.shop',
    });

    expect(markets.resolve).toHaveBeenCalledWith(STORE_ID, 'eu');
    expect(orders.validatedHostname).toHaveBeenCalledWith(
      euMarket,
      'namez',
      'www.namez.shop',
    );
    const created = prisma.kustomCheckoutSession.create.mock.calls[0][0].data;
    expect(created).toMatchObject({
      store_id: STORE_ID,
      market_id: 'm-eu',
      hostname: 'www.namez.shop',
      currency: 'EUR',
      locale: null,
      // The market's first country, not the currency's home market.
      country_code: 'DE',
    });

    expect(orders.quoteLines).toHaveBeenCalledWith(
      STORE_ID,
      expect.any(Array),
      expect.objectContaining({
        marketKey: 'eu',
        countryCode: 'DE',
        // No session locale: the market's default, not the store's.
        locale: 'en',
      }),
    );

    const payload = createCheckout.mock.calls[0][0] as {
      purchase_country: string;
      purchase_currency: string;
      merchant_urls: Record<string, string>;
    };
    expect(payload.purchase_country).toBe('DE');
    expect(payload.purchase_currency).toBe('EUR');
    expect(payload.merchant_urls.checkout).toMatch(
      /^https:\/\/www\.namez\.shop\/checkout\?kustom_session=/,
    );
    expect(payload.merchant_urls.push).toMatch(
      /^https:\/\/api\.example\.com\/api\/payments\/kustom\/checkout\/push\?/,
    );
    expect(res.totals?.currency).toBe('EUR');
    // The quote ran without a priced destination: 0 shipping is unknown.
    expect(res.totals?.shipping_quoted).toBe(false);
  });

  it('totals.shipping_quoted is true when a destination was priced (0 = free shipping)', () => {
    const { service } = build(null);
    const quote = {
      ...quoteFor('SEK'),
      shipping: {
        available: true,
        cost: 0,
        estimated_days: null,
        method: null,
        methods: [],
      },
    };
    const res = (
      service as unknown as {
        sessionResponse: (
          s: unknown,
          c: unknown,
          q: unknown,
        ) => { totals: { shipping_quoted: boolean; shipping_cost: number } };
      }
    ).sessionResponse(
      { id: 's1', token: 't1', kustom_order_id: 'k1' },
      { order_id: 'k1', html_snippet: '', status: 'checkout_incomplete' },
      quote,
    );
    expect(res.totals.shipping_cost).toBe(0);
    expect(res.totals.shipping_quoted).toBe(true);
  });

  it('totals.requires_shipping mirrors the quote: false only, absent otherwise', () => {
    const { service } = build(null);
    const respond = (quote: unknown) =>
      (
        service as unknown as {
          sessionResponse: (
            s: unknown,
            c: unknown,
            q: unknown,
          ) => { totals: Record<string, unknown> };
        }
      ).sessionResponse(
        { id: 's1', token: 't1', kustom_order_id: 'k1' },
        { order_id: 'k1', html_snippet: '', status: 'checkout_incomplete' },
        quote,
      ).totals;
    expect('requires_shipping' in respond(quoteFor('SEK'))).toBe(false);
    expect(
      respond({ ...quoteFor('SEK'), requires_shipping: false }),
    ).toMatchObject({ requires_shipping: false });
  });

  it('a session where nothing requires shipping: digital lines, no separate shipping address, totals key', async () => {
    const { service, orders, createCheckout } = build(null);
    const base = quoteFor('SEK');
    orders.quoteLines.mockResolvedValueOnce({
      ...base,
      requires_shipping: false,
      items: base.items.map((i) => ({ ...i, requires_shipping: false })),
    } as never);
    const res = await service.createSession(null, dto);
    const payload = createCheckout.mock.calls[0][0] as {
      order_lines: { type: string }[];
      options: { allow_separate_shipping_address: boolean };
    };
    expect(payload.order_lines.map((l) => l.type)).toEqual(['digital']);
    expect(payload.options.allow_separate_shipping_address).toBe(false);
    expect('shipping_address' in payload).toBe(false);
    expect('shipping_options' in payload).toBe(false);
    expect(res.totals).toMatchObject({ requires_shipping: false });
  });

  it('a session of physical products: physical lines, option on, no totals key', async () => {
    const { service, createCheckout } = build(null);
    const res = await service.createSession(null, dto);
    const payload = createCheckout.mock.calls[0][0] as {
      order_lines: { type: string }[];
      options: { allow_separate_shipping_address: boolean };
    };
    expect(payload.order_lines.map((l) => l.type)).toEqual(['physical']);
    expect(payload.options.allow_separate_shipping_address).toBe(true);
    expect(res.totals).not.toHaveProperty('requires_shipping');
  });

  it('a foreign host is replaced by the market primary; dto.locale wins over the market default', async () => {
    const { service, prisma, orders } = build(euMarket);
    await service.createSession(null, {
      ...dto,
      market_key: 'eu',
      hostname: 'evil.example',
      locale: 'de',
    });
    expect(
      prisma.kustomCheckoutSession.create.mock.calls[0][0].data,
    ).toMatchObject({
      hostname: 'namez.shop',
      locale: 'de',
      market_id: 'm-eu',
    });
    expect(orders.quoteLines).toHaveBeenCalledWith(
      STORE_ID,
      expect.any(Array),
      expect.objectContaining({ marketKey: 'eu', locale: 'de' }),
    );
  });

  it('refuses a market whose currency Kustom cannot process', async () => {
    const { service, prisma } = build({
      ...euMarket,
      key: 'tr',
      currency: 'TRY',
      countries: ['TR'],
    });
    await expect(
      service.createSession(null, { ...dto, market_key: 'tr' }),
    ).rejects.toMatchObject({
      response: { code: 'ORDER_KUSTOM_UNAVAILABLE' },
    });
    expect(prisma.kustomCheckoutSession.create).not.toHaveBeenCalled();
  });
});

// QA 2026-11-14: the shipping option's second line followed neither the
// shopper's language nor the method's own delivery text.
describe('KustomCheckoutService shipping option texts', () => {
  function quoteWithMethods() {
    const methods = [
      {
        id: 'named',
        name: 'Standardfrakt (Skickas inom 2–4 arbetsdagar)',
        type: 'STANDARD',
        cost: 49,
        estimated_days: { min: 3, max: 7 },
      },
      {
        id: 'plain',
        name: 'Express',
        type: 'EXPRESS',
        cost: 99,
        estimated_days: { min: 1, max: 2 },
      },
    ];
    return {
      ...quoteFor('SEK'),
      shipping_cost: 49,
      total: 348,
      shipping: {
        available: true,
        cost: 49,
        estimated_days: { min: 3, max: 7 },
        method: methods[0],
        methods,
      },
    };
  }

  it('formats the estimated days in the session locale and skips a name that states one', async () => {
    const { service, orders, createCheckout } = build(null);
    orders.quoteLines.mockImplementationOnce(
      () => Promise.resolve(quoteWithMethods()) as never,
    );
    await service.createSession(null, dto);
    const payload = createCheckout.mock.calls[0][0] as {
      shipping_options: { id: string; description?: string }[];
    };
    const byId = Object.fromEntries(
      payload.shipping_options.map((o) => [o.id, o]),
    );
    expect(byId.named.description).toBeUndefined();
    expect(byId.plain.description).toBe('1–2 arbetsdagar');
  });

  it('an English session gets English days', async () => {
    const { service, orders, createCheckout } = build(null);
    orders.quoteLines.mockImplementationOnce(
      () => Promise.resolve(quoteWithMethods()) as never,
    );
    await service.createSession(null, { ...dto, locale: 'en' });
    const payload = createCheckout.mock.calls[0][0] as {
      shipping_options: { id: string; description?: string }[];
    };
    expect(
      payload.shipping_options.find((o) => o.id === 'plain')?.description,
    ).toBe('1–2 business days');
  });

  // M178: with handling days on the store, the customer sees one total
  // (handling + transit). A name that states a time and pickup are untouched.
  describe('with handling days (M178)', () => {
    function quoteWithPickup() {
      const quote = quoteWithMethods();
      const pickup = {
        id: 'pickup',
        name: 'Pickup',
        type: 'PICKUP',
        cost: 0,
        estimated_days: { min: 1, max: 1 },
      };
      return {
        ...quote,
        shipping: {
          ...quote.shipping,
          methods: [...quote.shipping.methods, pickup],
        },
      };
    }

    async function optionsFor(handlingDays?: { min: number; max: number }) {
      const { service, orders, kustom, createCheckout } = build(null);
      if (handlingDays) {
        kustom.loadStoreContextBySlug.mockImplementation(() =>
          Promise.resolve({ ...storeCtx, handlingDays }),
        );
        kustom.loadStoreContext.mockImplementation(() =>
          Promise.resolve({ ...storeCtx, handlingDays }),
        );
      }
      orders.quoteLines.mockImplementationOnce(
        () => Promise.resolve(quoteWithPickup()) as never,
      );
      await service.createSession(null, dto);
      const payload = createCheckout.mock.calls[0][0] as {
        shipping_options: { id: string; description?: string }[];
      };
      return {
        payload,
        byId: Object.fromEntries(
          payload.shipping_options.map((o) => [o.id, o]),
        ),
      };
    }

    it('adds the handling days to the transit days of a delivery method', async () => {
      const { byId } = await optionsFor({ min: 1, max: 3 });
      expect(byId.plain.description).toBe('2–5 arbetsdagar');
    });

    it('never appends a range to a name that states one, and leaves pickup alone', async () => {
      const without = await optionsFor();
      const withHandling = await optionsFor({ min: 1, max: 3 });
      expect(withHandling.byId.named.description).toBeUndefined();
      expect(typeof without.byId.pickup.description).toBe('string');
      expect(withHandling.byId.pickup).toEqual(without.byId.pickup);
      expect(withHandling.byId.named).toEqual(without.byId.named);
    });

    it('changes nothing but the day text of delivery methods', async () => {
      const without = await optionsFor();
      const withHandling = await optionsFor({ min: 1, max: 3 });
      expect(without.byId.plain.description).toBe('1–2 arbetsdagar');
      // Session id and tokens are random per session: left out.
      const strip = (p: typeof without.payload) => ({
        ...p,
        merchant_reference1: null,
        merchant_urls: null,
        shipping_options: p.shipping_options.map((o) =>
          o.id === 'plain' ? { ...o, description: null } : o,
        ),
      });
      expect(strip(withHandling.payload)).toEqual(strip(without.payload));
    });
  });
});

describe('KustomCheckoutService.createSession without the markets app', () => {
  it('behaves exactly as before: store currency, currency home country, no market columns', async () => {
    const { service, prisma, orders, createCheckout } = build(null);
    await service.createSession(null, dto);
    const created = prisma.kustomCheckoutSession.create.mock.calls[0][0].data;
    expect(created).toMatchObject({ currency: 'SEK', country_code: 'SE' });
    expect(created).not.toHaveProperty('market_id');
    expect(created).not.toHaveProperty('hostname');
    expect(orders.validatedHostname).not.toHaveBeenCalled();
    expect(orders.quoteLines).toHaveBeenCalledWith(
      STORE_ID,
      expect.any(Array),
      expect.objectContaining({ marketKey: null, locale: 'sv' }),
    );
    const payload = createCheckout.mock.calls[0][0] as {
      purchase_currency: string;
      merchant_urls: Record<string, string>;
    };
    expect(payload.purchase_currency).toBe('SEK');
    expect(payload.merchant_urls.checkout).toMatch(
      /^https:\/\/stores\.example\.com\/store\/namez\/checkout\?kustom_session=/,
    );
  });
});

// ── b2b app ────────────────────────────────────────────────────────────────

const companyPrefill = {
  company_name: 'Prefill AB',
  org_number: '556737-0431',
  vat_number: 'SE556737043101',
  buyer_reference: null,
};

function sessionRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'sess-1',
    store_id: STORE_ID,
    customer_id: 'c1',
    token: 'sf-token',
    callback_token: 'cb-token',
    status: 'open',
    locale: null,
    currency: 'SEK',
    items: [{ product_id: 'p1', quantity: 1 }],
    coupon_code: null,
    notes: null,
    country_code: 'SE',
    region: null,
    postcode: null,
    purchase_country: 'SE',
    shipping_method_id: null,
    shipping_cost: null,
    kustom_order_id: 'k-1',
    order_id: null,
    market_id: null,
    hostname: null,
    buyer_type: null,
    company: null,
    expires_at: new Date(Date.now() + 60_000),
    ...overrides,
  };
}

const kustomAddress = {
  given_name: 'Anna',
  family_name: 'Svensson',
  email: 'anna@example.com',
  street_address: 'Sturegatan 6',
  postal_code: '114 35',
  city: 'Stockholm',
  country: 'SE',
};

const loggedIn = {
  id: 'c1',
  user: { id: 'u1', email: 'anna@example.com', store_id: STORE_ID },
};

// A logged-in customer with a saved Swedish address (customerPrefill).
const savedAddressCustomer = {
  ...loggedIn,
  phone: null,
  company_name: null,
  org_number: null,
  vat_number: null,
  addresses: [
    {
      full_name: 'Anna Svensson',
      line1: 'Sturegatan 6',
      line2: null,
      city: 'Stockholm',
      state: null,
      postal_code: '114 35',
      country_code: 'SE',
      phone: null,
      company_name: null,
      org_number: null,
      buyer_reference: null,
    },
  ],
};

describe('KustomCheckoutService.createSession with the b2b app', () => {
  it('without the app: no buyer columns, no customer-type option, no b2b totals', async () => {
    const { service, prisma, orders, createCheckout } = build(null);
    const res = await service.createSession(null, {
      ...dto,
      buyer_type: 'PERSON',
    });
    const created = prisma.kustomCheckoutSession.create.mock.calls[0][0].data;
    expect(created).not.toHaveProperty('buyer_type');
    expect(created).not.toHaveProperty('company');
    expect(orders.quoteLines.mock.calls[0][2]).not.toHaveProperty('buyerType');
    // QShot hand-off leniency is quote-only: Kustom prices strictly.
    expect(orders.quoteLines.mock.calls[0][2]).not.toHaveProperty(
      'allowIncomplete',
    );
    const payload = createCheckout.mock.calls[0][0] as {
      options: Record<string, unknown>;
    };
    expect(payload.options).not.toHaveProperty('allowed_customer_types');
    expect(payload).not.toHaveProperty('customer');
    expect(res.totals).not.toHaveProperty('b2b');
  });

  it('app on + COMPANY: snapshots the validated company, prices as a company and prefills Kustom', async () => {
    const { service, prisma, orders, createCheckout } = build(null, {
      b2b: true,
    });
    await service.createSession(null, {
      ...dto,
      buyer_type: 'COMPANY',
      company: {
        company_name: ' Neronet  Academy AB ',
        org_number: '5567370431',
        vat_number: 'se 5567370431 01',
        buyer_reference: 'Anna',
      },
    });
    const created = prisma.kustomCheckoutSession.create.mock.calls[0][0].data;
    expect(created).toMatchObject({
      buyer_type: 'COMPANY',
      company: {
        customer_type: 'COMPANY',
        company_name: 'Neronet Academy AB',
        org_number: '556737-0431',
        vat_number: 'SE556737043101',
        buyer_reference: 'Anna',
      },
    });
    expect(orders.quoteLines).toHaveBeenCalledWith(
      STORE_ID,
      expect.any(Array),
      expect.objectContaining({ buyerType: 'COMPANY' }),
    );
    const payload = createCheckout.mock.calls[0][0];
    expect(payload.options).toMatchObject({
      allowed_customer_types: ['person', 'organization'],
    });
    expect(payload.customer).toEqual({
      type: 'organization',
      organization_registration_id: '556737-0431',
      vat_id: 'SE556737043101',
    });
  });

  it('a COMPANY request on a store without the app is refused', async () => {
    const { service, prisma } = build(null);
    await expect(
      service.createSession(null, { ...dto, buyer_type: 'COMPANY' }),
    ).rejects.toMatchObject({ response: { code: 'B2B_COMPANY_NOT_ALLOWED' } });
    expect(prisma.kustomCheckoutSession.create).not.toHaveBeenCalled();
  });

  it('app on + company with a prefilled address: strict format → B2B_* 400', async () => {
    const { service, prisma } = build(null, {
      b2b: true,
      customer: savedAddressCustomer,
    });
    await expect(
      service.createSession('u1', {
        ...dto,
        buyer_type: 'COMPANY',
        company: { company_name: 'X AB', org_number: '559123-4568' },
      }),
    ).rejects.toMatchObject({
      response: { code: 'B2B_ORG_NUMBER_INVALID' },
    });
    expect(prisma.kustomCheckoutSession.create).not.toHaveBeenCalled();
  });

  it('app on + company without a prefilled address: presence-only (a Finnish number on an SE store passes)', async () => {
    const { service, prisma } = build(null, { b2b: true });
    await service.createSession(null, {
      ...dto,
      buyer_type: 'COMPANY',
      company: { company_name: 'Oy Suomi Ab', org_number: '1234567-8' },
    });
    const created = prisma.kustomCheckoutSession.create.mock.calls[0][0].data;
    expect(created).toMatchObject({
      buyer_type: 'COMPANY',
      company: { company_name: 'Oy Suomi Ab', org_number: '1234567-8' },
    });

    const { service: s2, prisma: p2 } = build(null, { b2b: true });
    await expect(
      s2.createSession(null, {
        ...dto,
        buyer_type: 'COMPANY',
        company: { company_name: 'X AB', org_number: '  ' },
      }),
    ).rejects.toMatchObject({
      response: { code: 'B2B_ORG_NUMBER_REQUIRED' },
    });
    expect(p2.kustomCheckoutSession.create).not.toHaveBeenCalled();
  });

  it('app on + PERSON: option only, no customer object', async () => {
    const { service, prisma, createCheckout } = build(null, { b2b: true });
    await service.createSession(null, { ...dto, buyer_type: 'PERSON' });
    const created = prisma.kustomCheckoutSession.create.mock.calls[0][0].data;
    expect(created).not.toHaveProperty('buyer_type');
    const payload = createCheckout.mock.calls[0][0];
    expect(payload.options).toMatchObject({
      allowed_customer_types: ['person', 'organization'],
    });
    expect(payload).not.toHaveProperty('customer');
  });
});

describe('KustomCheckoutService.updateSession with the b2b app', () => {
  it('buyer_type PERSON + company null re-prices as a person and clears the snapshot', async () => {
    const session = sessionRow({
      buyer_type: 'COMPANY',
      company: { ...companyPrefill, customer_type: 'COMPANY' },
    });
    const { service, prisma, orders, updateCheckout } = build(null, {
      b2b: true,
      session,
    });
    await service.updateSession('sess-1', {
      token: 'sf-token',
      buyer_type: 'PERSON',
      company: null,
    });
    expect(orders.quoteLines.mock.calls[0][2]).not.toHaveProperty('buyerType');
    const payload = updateCheckout.mock.calls[0][1];
    expect(payload).not.toHaveProperty('customer');
    expect(payload.options).toMatchObject({
      allowed_customer_types: ['person', 'organization'],
    });
    const stored = prisma.kustomCheckoutSession.updateMany.mock.calls[0][0] as {
      data: Record<string, unknown>;
    };
    expect(stored.data.buyer_type).toBeNull();
    expect(stored.data.company).toBe(Prisma.DbNull);
  });

  it('buyer_type COMPANY with a company re-prices as a company', async () => {
    const { service, prisma, orders, updateCheckout } = build(null, {
      b2b: true,
      session: sessionRow(),
    });
    await service.updateSession('sess-1', {
      token: 'sf-token',
      buyer_type: 'COMPANY',
      company: {
        company_name: 'Neronet Academy AB',
        org_number: '556737-0431',
      },
    });
    expect(orders.quoteLines.mock.calls[0][2]).toMatchObject({
      buyerType: 'COMPANY',
    });
    const payload = updateCheckout.mock.calls[0][1];
    expect(payload.customer).toEqual({
      type: 'organization',
      organization_registration_id: '556737-0431',
    });
    const stored = prisma.kustomCheckoutSession.updateMany.mock.calls[0][0] as {
      data: Record<string, unknown>;
    };
    expect(stored.data).toMatchObject({
      buyer_type: 'COMPANY',
      company: { company_name: 'Neronet Academy AB' },
    });
  });

  it('a COMPANY request on a store without the app is refused', async () => {
    const { service } = build(null, { session: sessionRow() });
    await expect(
      service.updateSession('sess-1', {
        token: 'sf-token',
        buyer_type: 'COMPANY',
      }),
    ).rejects.toMatchObject({ response: { code: 'B2B_COMPANY_NOT_ALLOWED' } });
  });
});

describe('KustomCheckoutService.handleValidation with the b2b app', () => {
  const body = {
    order_id: 'k-1',
    order_amount: 29900,
    purchase_currency: 'SEK',
    billing_address: kustomAddress,
    shipping_address: kustomAddress,
  };

  it('organisation body → orders.create gets COMPANY + the company Kustom reported (VAT from the prefill)', async () => {
    const { service, prisma, orders } = build(null, {
      b2b: true,
      session: sessionRow({
        buyer_type: 'COMPANY',
        company: { ...companyPrefill, customer_type: 'COMPANY' },
      }),
      customer: loggedIn,
    });
    const res = await service.handleValidation('sess-1', 'cb-token', {
      ...body,
      customer: {
        type: 'organization',
        organization_registration_id: '556036-0793',
      },
      billing_address: {
        ...kustomAddress,
        organization_name: 'Kustom Org AB',
        buyer_reference: 'PO-4711',
      },
    });
    expect(res).toEqual({ ok: true, body: { ok: true } });
    const company = {
      company_name: 'Kustom Org AB',
      org_number: '556036-0793',
      vat_number: 'SE556737043101',
      buyer_reference: 'PO-4711',
    };
    expect(orders.create).toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({ buyer_type: 'COMPANY', company }),
      expect.objectContaining({
        companySnapshot: { customer_type: 'COMPANY', ...company },
      }),
    );
    expect(orders.quoteLines.mock.calls[0][2]).toMatchObject({
      buyerType: 'COMPANY',
    });
    const address = prisma.address.create.mock.calls[0][0] as {
      data: Record<string, unknown>;
    };
    expect(address.data).toMatchObject({
      company_name: 'Kustom Org AB',
      org_number: '556036-0793',
      buyer_reference: 'PO-4711',
    });
    expect(prisma.address.findFirst.mock.calls[0][0]).toMatchObject({
      where: { company_name: 'Kustom Org AB', org_number: '556036-0793' },
    });
  });

  it('organisation flow without any name or number → a person order', async () => {
    const { service, orders } = build(null, {
      b2b: true,
      session: sessionRow(),
      customer: loggedIn,
    });
    const res = await service.handleValidation('sess-1', 'cb-token', {
      ...body,
      customer: { type: 'organization' },
    });
    expect(res).toEqual({ ok: true, body: { ok: true } });
    const createDto = orders.create.mock.calls[0][1] as Record<string, unknown>;
    expect(createDto).not.toHaveProperty('buyer_type');
    expect(createDto).not.toHaveProperty('company');
  });

  it('a malformed organisation number is stored as reported, never a 400', async () => {
    const { service, orders } = build(null, {
      b2b: true,
      session: sessionRow(),
      customer: loggedIn,
    });
    const res = await service.handleValidation('sess-1', 'cb-token', {
      ...body,
      customer: { type: 'organization', organization_registration_id: 'ABC' },
      billing_address: { ...kustomAddress, organization_name: 'Odd AB' },
    });
    expect(res).toEqual({ ok: true, body: { ok: true } });
    const createDto = orders.create.mock.calls[0][1] as Record<string, unknown>;
    expect(createDto.buyer_type).toBe('COMPANY');
    expect(createDto.company).toMatchObject({
      company_name: 'Odd AB',
      org_number: 'ABC',
    });
  });

  it('person body → no b2b keys anywhere', async () => {
    const { service, prisma, orders } = build(null, {
      b2b: true,
      session: sessionRow({
        buyer_type: 'COMPANY',
        company: { ...companyPrefill, customer_type: 'COMPANY' },
      }),
      customer: loggedIn,
    });
    await service.handleValidation('sess-1', 'cb-token', {
      ...body,
      customer: { type: 'person' },
    });
    const [, createDto, createOpts] = orders.create.mock.calls[0] as [
      string,
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(createDto).not.toHaveProperty('buyer_type');
    expect(createDto).not.toHaveProperty('company');
    expect(createOpts).not.toHaveProperty('companySnapshot');
    expect(orders.quoteLines.mock.calls[0][2]).not.toHaveProperty('buyerType');
    const address = prisma.address.create.mock.calls[0][0] as {
      data: Record<string, unknown>;
    };
    expect(address.data).toMatchObject({
      company_name: null,
      org_number: null,
      buyer_reference: null,
    });
  });

  it('without the app an organisation body is stored as a person', async () => {
    const { service, orders } = build(null, {
      session: sessionRow(),
      customer: loggedIn,
    });
    await service.handleValidation('sess-1', 'cb-token', {
      ...body,
      customer: { type: 'organization', organization_registration_id: '1' },
    });
    const createDto = orders.create.mock.calls[0][1] as Record<string, unknown>;
    expect(createDto).not.toHaveProperty('buyer_type');
    expect(createDto).not.toHaveProperty('company');
  });
});

describe('KustomCheckoutService designer ownership (M4.2 fixes)', () => {
  const D1 = '99999999-9999-4999-8999-999999999991';

  it('verifies the raw lines (with tokens) before storing; verified lines are marked', async () => {
    const designerCart = {
      verifySessionDesigns: jest.fn(() => Promise.resolve(new Set([D1]))),
    };
    const { service, prisma, orders } = build(null, { designerCart });
    await service.createSession(null, {
      store_slug: 'namez',
      items: [
        { product_id: 'p1', quantity: 1, design_id: D1, design_token: 'tok' },
        { product_id: 'p2', quantity: 1 },
      ],
    } as never);
    expect(designerCart.verifySessionDesigns).toHaveBeenCalledWith(
      STORE_ID,
      [
        expect.objectContaining({ design_id: D1, design_token: 'tok' }),
        expect.objectContaining({ product_id: 'p2', design_id: null }),
      ],
      null,
      [],
    );
    const items = prisma.kustomCheckoutSession.create.mock.calls[0][0].data
      .items as Record<string, unknown>[];
    // The token is never stored; the verification is.
    expect(items[0]).toMatchObject({ design_id: D1, design_verified: true });
    expect(items[0]).not.toHaveProperty('design_token');
    expect(items[1]).not.toHaveProperty('design_verified');
    // Order-bound quote: only the verified designs are priced.
    expect(orders.quoteLines).toHaveBeenCalledWith(
      STORE_ID,
      expect.any(Array),
      expect.objectContaining({
        designOwnership: { customerId: null, verifiedDesignIds: [D1] },
      }),
    );
  });

  it('an unverifiable design fails the session create (nothing stored)', async () => {
    const designerCart = {
      verifySessionDesigns: jest.fn(() =>
        Promise.reject(new Error('DESIGNER_DESIGN_FORBIDDEN')),
      ),
    };
    const { service, prisma } = build(null, { designerCart });
    await expect(
      service.createSession(null, {
        store_slug: 'namez',
        items: [{ product_id: 'p1', quantity: 1, design_id: D1 }],
      } as never),
    ).rejects.toThrow('DESIGNER_DESIGN_FORBIDDEN');
    expect(prisma.kustomCheckoutSession.create).not.toHaveBeenCalled();
  });

  it('no design lines: no verification call, lines stored as before', async () => {
    const designerCart = { verifySessionDesigns: jest.fn() };
    const { service, prisma } = build(null, { designerCart });
    await service.createSession(null, dto);
    expect(designerCart.verifySessionDesigns).not.toHaveBeenCalled();
    expect(
      prisma.kustomCheckoutSession.create.mock.calls[0][0].data.items,
    ).toEqual([
      {
        product_id: 'p1',
        custom_product_id: null,
        variant_id: null,
        bundle_offer_id: null,
        quantity: 1,
        custom_fields: null,
      },
    ]);
  });
});

describe('KustomCheckoutService.handleValidation account credentials', () => {
  const body = {
    order_id: 'k-1',
    order_amount: 29900,
    purchase_currency: 'SEK',
    billing_address: kustomAddress,
    shipping_address: kustomAddress,
  };
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  it('a NEW guest account gets one credentials email with the generated password and the store links', async () => {
    const send = jest.fn((_input: unknown) => Promise.resolve());
    const logSpies = (['log', 'warn', 'error', 'debug'] as const).map((m) =>
      jest.spyOn(Logger.prototype, m).mockImplementation(() => undefined),
    );
    const { service, prisma } = build(null, {
      session: sessionRow({ customer_id: null, locale: 'en' }),
      credentials: { send },
    });
    const res = await service.handleValidation('sess-1', 'cb-token', body);
    expect(res).toEqual({ ok: true, body: { ok: true } });
    await flush();

    expect(send).toHaveBeenCalledTimes(1);
    const input = send.mock.calls[0][0] as {
      password: string;
      user: { id: string; email: string; role: string };
      store: { id: string; name: string };
      storeBase: string;
      locale: string;
      name: string;
    };
    expect(input.user).toEqual({
      id: 'u-new',
      email: 'anna@example.com',
      role: 'CUSTOMER',
    });
    expect(input.password).toMatch(/^[A-Za-z2-9]{16}$/);
    expect(input.store).toEqual({ id: STORE_ID, name: 'Store' });
    expect(input.storeBase).toBe('https://stores.example.com/store/namez');
    expect(input.locale).toBe('en');
    expect(input.name).toBe('Anna');

    // The hash stored is of that very password; the plain value never
    // reaches the DB, the session row or a log line.
    const createArgs = prisma.user.create.mock.calls[0][0] as unknown as {
      data: { password_hash: string };
    };
    expect(createArgs.data.password_hash).not.toContain(input.password);
    const writes = JSON.stringify([
      prisma.kustomCheckoutSession.update.mock.calls,
      prisma.kustomCheckoutSession.updateMany.mock.calls,
      prisma.$transaction.mock.calls,
      prisma.user.create.mock.calls,
    ]);
    expect(writes).not.toContain(input.password);
    for (const spy of logSpies) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain(input.password);
      spy.mockRestore();
    }
  });

  it('a market host carries over to the credentials links', async () => {
    const send = jest.fn((_input: unknown) => Promise.resolve());
    const { service, orders } = build(euMarket, {
      session: sessionRow({
        customer_id: null,
        market_id: 'm-eu',
        hostname: 'namez.shop',
        currency: 'EUR',
        locale: 'de',
      }),
      credentials: { send },
    });
    orders.create.mockImplementationOnce(() =>
      Promise.resolve({ id: 'o1', total: 29.9, currency: 'EUR' }),
    );
    const res = await service.handleValidation('sess-1', 'cb-token', {
      ...body,
      order_amount: 2990,
      purchase_currency: 'EUR',
    });
    expect(res).toEqual({ ok: true, body: { ok: true } });
    await flush();
    expect(send).toHaveBeenCalledTimes(1);
    const input = send.mock.calls[0][0] as {
      storeBase: string;
      locale: string;
    };
    expect(input.storeBase).toBe('https://namez.shop');
    expect(input.locale).toBe('de');
  });

  it('an existing customer account sends nothing', async () => {
    const send = jest.fn((_input: unknown) => Promise.resolve());
    const { service, prisma } = build(null, {
      session: sessionRow({ customer_id: null }),
      credentials: { send },
      existingUser: {
        id: 'u1',
        email: 'anna@example.com',
        role: 'CUSTOMER',
        customer: { id: 'c1' },
      },
    });
    const res = await service.handleValidation('sess-1', 'cb-token', body);
    expect(res).toEqual({ ok: true, body: { ok: true } });
    await flush();
    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('accounts are per store: lookup by (session.store_id, email), a new account belongs to that store', async () => {
    const send = jest.fn((_input: unknown) => Promise.resolve());
    const { service, prisma } = build(null, {
      session: sessionRow({ customer_id: null }),
      credentials: { send },
    });
    await service.handleValidation('sess-1', 'cb-token', body);
    expect(prisma.user.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          store_id_email: { store_id: STORE_ID, email: 'anna@example.com' },
        },
      }),
    );
    const createArgs = prisma.user.create.mock.calls[0][0] as unknown as {
      data: { store_id: string; role: string };
    };
    expect(createArgs.data).toMatchObject({
      store_id: STORE_ID,
      role: 'CUSTOMER',
    });
  });

  it('a staff account with the same email no longer blocks: a separate customer is created in this store', async () => {
    const send = jest.fn((_input: unknown) => Promise.resolve());
    const staff = {
      id: 'u-staff',
      email: 'anna@example.com',
      role: 'CREATOR',
      store_id: null,
      customer: null,
    };
    const { service, prisma } = build(null, {
      session: sessionRow({ customer_id: null }),
      credentials: { send },
    });
    // The staff row only matches a platform-wide lookup, never a store one.
    prisma.user.findUnique.mockImplementation(((args: {
      where: Record<string, unknown>;
    }) =>
      Promise.resolve('store_id_email' in args.where ? null : staff)) as never);
    const res = await service.handleValidation('sess-1', 'cb-token', body);
    expect(res).toEqual({ ok: true, body: { ok: true } });
    expect(prisma.user.create).toHaveBeenCalledTimes(1);
    await flush();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("a logged-in customer of another store is not attached (the order gets this store's account)", async () => {
    const send = jest.fn((_input: unknown) => Promise.resolve());
    const { service, prisma, orders } = build(null, {
      session: sessionRow(),
      customer: { ...loggedIn, user: { ...loggedIn.user, store_id: 'other' } },
      credentials: { send },
    });
    await service.handleValidation('sess-1', 'cb-token', body);
    expect(prisma.user.create).toHaveBeenCalledTimes(1);
    expect((orders.create.mock.calls[0] as unknown[])[0]).toBe('u-new');
  });

  it('a logged-in customer sends nothing', async () => {
    const send = jest.fn((_input: unknown) => Promise.resolve());
    const { service } = build(null, {
      session: sessionRow(),
      customer: loggedIn,
      credentials: { send },
    });
    await service.handleValidation('sess-1', 'cb-token', body);
    await flush();
    expect(send).not.toHaveBeenCalled();
  });

  it('the account still gets its credentials when the order fails after it was created', async () => {
    const send = jest.fn((_input: unknown) => Promise.resolve());
    const { service, orders } = build(null, {
      session: sessionRow({ customer_id: null }),
      credentials: { send },
    });
    orders.create.mockImplementationOnce(() =>
      Promise.reject(new Error('out of stock')),
    );
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const res = await service.handleValidation('sess-1', 'cb-token', body);
    expect(res.ok).toBe(false);
    await flush();
    expect(send).toHaveBeenCalledTimes(1);
  });

  // "Store without customer accounts": the callback names the store whose
  // checkout created the account; the account row is created as before.
  it('names the checkout store so a no-accounts store can skip the email', async () => {
    const send = jest.fn((_input: unknown) => Promise.resolve());
    const { service, prisma } = build(null, {
      session: sessionRow({ customer_id: null }),
      credentials: { send },
    });
    await service.handleValidation('sess-1', 'cb-token', body);
    await flush();
    expect(prisma.user.create).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({
      checkoutStoreId: STORE_ID,
      store: { id: STORE_ID, name: 'Store' },
    });
  });
});

// FIXES-1 item 5: a deleted / unavailable cart line surfaces as the quote's
// 409 CART_ITEMS_UNAVAILABLE (not a 404 / 500), and no Kustom call is made.
describe('KustomCheckoutService sessions with unavailable cart lines', () => {
  const unavailable = () => cartItemsUnavailable([{ product_id: 'p-gone' }]);

  it('createSession: 409 CART_ITEMS_UNAVAILABLE, session row dropped', async () => {
    const { service, prisma, orders, createCheckout } = build(null);
    orders.quoteLines.mockRejectedValue(unavailable() as never);
    await expect(service.createSession(null, dto)).rejects.toMatchObject({
      status: 409,
      response: {
        code: 'CART_ITEMS_UNAVAILABLE',
        unavailable: [{ product_id: 'p-gone' }],
      },
    });
    expect(createCheckout).not.toHaveBeenCalled();
    expect(prisma.kustomCheckoutSession.delete).toHaveBeenCalled();
  });

  it('updateSession: 409 CART_ITEMS_UNAVAILABLE, Kustom untouched', async () => {
    const { service, orders, updateCheckout } = build(null, {
      session: sessionRow({}),
    });
    orders.quoteLines.mockRejectedValue(unavailable() as never);
    await expect(
      service.updateSession('sess-1', { token: 'sf-token', notes: 'x' }),
    ).rejects.toMatchObject({
      response: { code: 'CART_ITEMS_UNAVAILABLE' },
    });
    expect(updateCheckout).not.toHaveBeenCalled();
  });
});

// ── Meta Conversions API: browser context ──────────────────────────────────

describe('KustomCheckoutService tracking context (Meta Conversions API)', () => {
  const context = {
    fbp: 'fb.1.1700000000000.123456789',
    source_url: 'https://stores.example.com/store/namez/checkout',
    ip: '203.0.113.7',
    user_agent: 'Mozilla/5.0',
  };
  const body = {
    order_id: 'k-1',
    order_amount: 29900,
    purchase_currency: 'SEK',
    billing_address: kustomAddress,
    shipping_address: kustomAddress,
  };

  it('createSession stores the context on the session', async () => {
    const { service, prisma } = build(null);
    await service.createSession(null, dto, context);
    const created = prisma.kustomCheckoutSession.create.mock.calls[0][0].data;
    expect(created.tracking_context).toEqual(context);
  });

  it('createSession without a context writes no tracking column', async () => {
    const { service, prisma } = build(null);
    await service.createSession(null, dto);
    const created = prisma.kustomCheckoutSession.create.mock.calls[0][0].data;
    expect(created).not.toHaveProperty('tracking_context');
  });

  it('the session response never carries the context', async () => {
    const { service } = build(null);
    const res = await service.createSession(null, dto, context);
    const json = JSON.stringify(res);
    expect(json).not.toContain('tracking_context');
    expect(json).not.toContain('203.0.113.7');
  });

  it('validation copies the session context onto the order it creates', async () => {
    const { service, orders } = build(null, {
      session: sessionRow({ tracking_context: context }),
      customer: loggedIn,
    });
    await service.handleValidation('sess-1', 'cb-token', body);
    const [, , createOpts] = orders.create.mock.calls[0] as [
      string,
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(createOpts.trackingContext).toEqual(context);
  });

  it('a session without a context creates the order without one', async () => {
    const { service, orders } = build(null, {
      session: sessionRow(),
      customer: loggedIn,
    });
    await service.handleValidation('sess-1', 'cb-token', body);
    const [, , createOpts] = orders.create.mock.calls[0] as [
      string,
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(createOpts.trackingContext).toBeNull();
  });
});

// Headless booking B4: the booking refusals reach the storefront with their
// own reason (validation redirect) and stop a session before Klarna opens.
describe('KustomCheckoutService booking refusals (B4)', () => {
  const body = {
    order_id: 'k-1',
    order_amount: 29900,
    purchase_currency: 'SEK',
    billing_address: kustomAddress,
    shipping_address: kustomAddress,
  };
  const maxErr = () =>
    new BadRequestException({
      code: 'CART_MAX_PER_ORDER',
      message: 'max',
      params: { max: 2, product_id: 'p1' },
    });
  const reasonOf = async (err: unknown) => {
    const { service, orders } = build(null, {
      session: sessionRow({ customer_id: null }),
    });
    orders.create.mockImplementationOnce(() => Promise.reject(err));
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const res = await service.handleValidation('sess-1', 'cb-token', body);
    expect(res.ok).toBe(false);
    return new URL(
      (res as { redirectUrl: string }).redirectUrl,
    ).searchParams.get('reason');
  };

  it('maps CART_MAX_PER_ORDER to max_per_order', async () => {
    expect(await reasonOf(maxErr())).toBe('max_per_order');
  });

  it('maps a personnummer refusal (M4.0 code or app errors[]) to invalid_participant', async () => {
    expect(
      await reasonOf(
        new BadRequestException({
          code: 'CUSTOM_FIELD_INVALID_PERSONNUMMER',
          message: 'x',
        }),
      ),
    ).toBe('invalid_participant');
    expect(
      await reasonOf(
        new BadRequestException({
          code: 'PERSONALIZATION_INVALID',
          message: 'x',
          errors: [
            { code: 'CUSTOM_FIELD_REQUIRED' },
            { code: 'CUSTOM_FIELD_INVALID_PERSONNUMMER' },
          ],
        }),
      ),
    ).toBe('invalid_participant');
  });

  it('other refusals keep their reasons', async () => {
    expect(
      await reasonOf(
        new BadRequestException({ code: 'ORDER_INSUFFICIENT_STOCK' }),
      ),
    ).toBe('out_of_stock');
    expect(
      await reasonOf(
        new BadRequestException({
          code: 'PERSONALIZATION_INVALID',
          errors: [{ code: 'CUSTOM_FIELD_REQUIRED' }],
        }),
      ),
    ).toBe('unavailable');
    expect(await reasonOf(new Error('boom'))).toBe('unavailable');
  });

  it('createSession: an over-limit cart is refused before any Kustom call', async () => {
    const { service, orders, createCheckout } = build(null);
    orders.quoteLines.mockRejectedValue(maxErr() as never);
    await expect(service.createSession(null, dto)).rejects.toMatchObject({
      response: { code: 'CART_MAX_PER_ORDER' },
    });
    expect(createCheckout).not.toHaveBeenCalled();
  });

  it('updateSession: an over-limit change never reaches Kustom', async () => {
    const { service, orders, updateCheckout } = build(null, {
      session: sessionRow({}),
    });
    orders.quoteLines.mockRejectedValue(maxErr() as never);
    await expect(
      service.updateSession('sess-1', { token: 'sf-token', notes: 'x' }),
    ).rejects.toMatchObject({ response: { code: 'CART_MAX_PER_ORDER' } });
    expect(updateCheckout).not.toHaveBeenCalled();
  });
});

// M157: a market may exclude Kustom. clientFor is the chokepoint for create
// and update; validation rejects before the claim; a failure of
// orders.create with the market code maps to the same reason.
describe('KustomCheckoutService per market payment methods (M157)', () => {
  const cardOnlyEu: MarketContext = { ...euMarket, paymentMethods: ['card'] };
  const body = {
    order_id: 'k-1',
    order_amount: 29900,
    purchase_currency: 'SEK',
    billing_address: kustomAddress,
    shipping_address: kustomAddress,
  };

  it('create with market_key of a card-only market -> 400, no session row, no Kustom call', async () => {
    const { service, prisma, createCheckout } = build(cardOnlyEu);
    const clientsBefore = (KustomClient as unknown as jest.Mock).mock.calls
      .length;
    await expect(
      service.createSession(null, { ...dto, market_key: 'eu' }),
    ).rejects.toMatchObject({
      response: { code: 'MARKET_PAYMENT_METHOD_NOT_ALLOWED', method: 'kustom' },
    });
    expect(prisma.kustomCheckoutSession.create).not.toHaveBeenCalled();
    expect(createCheckout).not.toHaveBeenCalled();
    expect((KustomClient as unknown as jest.Mock).mock.calls.length).toBe(
      clientsBefore,
    );
  });

  it('create in a kustom-only market works as before', async () => {
    const { service, createCheckout } = build({
      ...euMarket,
      paymentMethods: ['kustom'],
    });
    await service.createSession(null, { ...dto, market_key: 'eu' });
    expect(createCheckout).toHaveBeenCalledTimes(1);
  });

  it('regression: unset market setting creates as before', async () => {
    const { service, createCheckout } = build({
      ...euMarket,
      paymentMethods: null,
    });
    await service.createSession(null, { ...dto, market_key: 'eu' });
    expect(createCheckout).toHaveBeenCalledTimes(1);
  });

  it('update of an open session after the market excluded Kustom -> 400, nothing sent', async () => {
    const { service, updateCheckout, prisma } = build(cardOnlyEu, {
      session: sessionRow({ market_id: 'm-eu' }),
    });
    await expect(
      service.updateSession('sess-1', { token: 'sf-token' }),
    ).rejects.toMatchObject({
      response: { code: 'MARKET_PAYMENT_METHOD_NOT_ALLOWED' },
    });
    expect(updateCheckout).not.toHaveBeenCalled();
    expect(prisma.kustomCheckoutSession.updateMany).not.toHaveBeenCalled();
  });

  it('validation in a market that excludes Kustom -> reject payment_method_unavailable, no claim, no order', async () => {
    const { service, prisma, orders } = build(cardOnlyEu, {
      session: sessionRow({ market_id: 'm-eu' }),
      customer: loggedIn,
    });
    const res = await service.handleValidation('sess-1', 'cb-token', body);
    expect(res.ok).toBe(false);
    expect((res as { redirectUrl: string }).redirectUrl).toContain(
      'reason=payment_method_unavailable',
    );
    expect(prisma.kustomCheckoutSession.updateMany).not.toHaveBeenCalled();
    expect(orders.create).not.toHaveBeenCalled();
  });

  it('validation: orders.create refusing with the market code maps to payment_method_unavailable', async () => {
    const { service, orders } = build(null, {
      session: sessionRow(),
      customer: loggedIn,
    });
    orders.create.mockRejectedValueOnce(
      new BadRequestException({
        code: 'MARKET_PAYMENT_METHOD_NOT_ALLOWED',
        method: 'kustom',
      }),
    );
    const res = await service.handleValidation('sess-1', 'cb-token', body);
    expect(res.ok).toBe(false);
    expect((res as { redirectUrl: string }).redirectUrl).toContain(
      'reason=payment_method_unavailable',
    );
  });

  it('create passes the store / currency / country context to the error mapping', async () => {
    const { service, createCheckout } = build(null);
    const kustomErr = new Error('boom');
    createCheckout.mockRejectedValueOnce(kustomErr);
    const internals = service as unknown as {
      kustom: { toHttpException: jest.Mock };
    };
    await expect(service.createSession(null, dto)).rejects.toBe(kustomErr);
    expect(internals.kustom.toHttpException).toHaveBeenCalledWith(
      kustomErr,
      'create the checkout session',
      { storeId: STORE_ID, currency: 'SEK', country: 'SE' },
    );
  });
});

// M175: the "c/o" line of the delivery address is stored with the address
// row the Kustom-first order is created with.
describe('KustomCheckoutService.handleValidation (M175 care_of)', () => {
  const body = {
    order_id: 'k-1',
    order_amount: 29900,
    purchase_currency: 'SEK',
    billing_address: kustomAddress,
    shipping_address: kustomAddress,
  };
  const createdAddress = (prisma: { address: { create: jest.Mock } }) =>
    (
      prisma.address.create.mock.calls[0] as [{ data: Record<string, unknown> }]
    )[0].data;
  const run = async (overrides: Record<string, unknown>) => {
    const { service, prisma } = build(null, {
      session: sessionRow(),
      customer: loggedIn,
    });
    const res = await service.handleValidation('sess-1', 'cb-token', {
      ...body,
      ...overrides,
    });
    expect(res).toEqual({ ok: true, body: { ok: true } });
    return prisma;
  };

  it('stores the trimmed c/o of the shipping address and matches on it', async () => {
    const prisma = await run({
      billing_address: { ...kustomAddress, care_of: 'Billing Person' },
      shipping_address: {
        ...kustomAddress,
        given_name: 'Karin',
        family_name: 'Berg',
        care_of: '  Familjen Lind  ',
      },
    });
    expect(createdAddress(prisma)).toMatchObject({
      full_name: 'Karin Berg',
      care_of: 'Familjen Lind',
    });
    expect(
      (prisma.address.findFirst.mock.calls[0] as [{ where: object }])[0].where,
    ).toMatchObject({ care_of: 'Familjen Lind' });
  });

  it('caps c/o at 120 characters', async () => {
    const prisma = await run({
      shipping_address: { ...kustomAddress, care_of: 'x'.repeat(300) },
    });
    expect(createdAddress(prisma).care_of).toBe('x'.repeat(120));
  });

  it('no c/o, or a blank one, is stored as null', async () => {
    for (const care_of of [undefined, '', '   ']) {
      const prisma = await run({
        shipping_address: { ...kustomAddress, care_of },
      });
      expect(createdAddress(prisma).care_of).toBeNull();
    }
  });

  it('a c/o on the billing address is not attached to a separate delivery address', async () => {
    const prisma = await run({
      billing_address: { ...kustomAddress, care_of: 'Billing Person' },
      shipping_address: kustomAddress,
    });
    expect(createdAddress(prisma).care_of).toBeNull();
  });

  it('without a shipping address the billing address and its c/o are used', async () => {
    const prisma = await run({
      billing_address: { ...kustomAddress, care_of: 'Billing Person' },
      shipping_address: undefined,
    });
    expect(createdAddress(prisma).care_of).toBe('Billing Person');
  });

  it('stores the Kustom billing name as the buyer of the order', async () => {
    const prisma = await run({
      billing_address: {
        ...kustomAddress,
        given_name: 'Erik',
        family_name: 'Berg',
      },
      shipping_address: {
        ...kustomAddress,
        given_name: 'Karin',
        family_name: 'Berg',
      },
    });
    const updates = (prisma.order.update as jest.Mock).mock.calls.map(
      (c) => (c as [{ data: Record<string, unknown> }])[0].data,
    );
    expect(updates).toContainEqual(
      expect.objectContaining({
        kustom_order_id: 'k-1',
        buyer_name: 'Erik Berg',
      }),
    );
    expect(createdAddress(prisma).full_name).toBe('Karin Berg');
  });
});

// M182: a FREE_SHIPPING coupon (typed or from a campaign link). The quote
// already carries shipping_cost 0; every option the iframe offers must cost
// 0 too, so switching method never changes the total Kustom charges.
describe('KustomCheckoutService with a free-shipping coupon (M182)', () => {
  function freeShippingQuote() {
    const methods = [
      {
        id: 'std',
        name: 'Standard',
        type: 'STANDARD',
        cost: 49,
        estimated_days: { min: 3, max: 7 },
      },
      {
        id: 'express',
        name: 'Express',
        type: 'EXPRESS',
        cost: 99,
        estimated_days: { min: 1, max: 2 },
      },
      {
        id: 'pickup',
        name: 'Pickup',
        type: 'PICKUP',
        cost: 0,
        estimated_days: { min: 1, max: 1 },
      },
    ];
    return {
      ...quoteFor('SEK'),
      // What OrdersService.quoteLines answers: method costs as quoted, the
      // order's shipping zeroed by the coupon.
      shipping_cost: 0,
      total: 299,
      shipping: {
        available: true,
        cost: 49,
        estimated_days: { min: 3, max: 7 },
        method: methods[0],
        methods,
      },
      coupon: {
        valid: true,
        promotion_id: 'fs1',
        type: 'FREE_SHIPPING',
        value: 0,
        discount_kind: null,
        discount_amount: 0,
        free_shipping: true,
        targeted: false,
        product_ids: [],
      },
    };
  }

  type Payload = {
    order_amount: number;
    order_lines: { type: string; total_amount: number }[];
    shipping_options: {
      id: string;
      price: number;
      tax_amount: number;
      shipping_method: string;
      preselected: boolean;
    }[];
  };

  it('prices every shipping option at 0 and sends no shipping fee line', async () => {
    const { service, orders, createCheckout } = build(null);
    orders.quoteLines.mockImplementationOnce(
      () => Promise.resolve(freeShippingQuote()) as never,
    );
    await service.createSession(null, { ...dto, coupon_code: 'FRIFRAKT' });
    expect(orders.quoteLines.mock.calls[0][2]).toMatchObject({
      couponCode: 'FRIFRAKT',
    });
    const payload = createCheckout.mock.calls[0][0] as unknown as Payload;
    expect(
      payload.shipping_options.map((o) => [o.id, o.price, o.tax_amount]),
    ).toEqual([
      ['std', 0, 0],
      ['express', 0, 0],
      ['pickup', 0, 0],
    ]);
    // Pickup stays a pickup option; the quoted method stays preselected.
    expect(
      payload.shipping_options.find((o) => o.id === 'pickup')?.shipping_method,
    ).toBe('PickUpStore');
    expect(payload.shipping_options.find((o) => o.preselected)?.id).toBe('std');
    expect(payload.order_lines.some((l) => l.type === 'shipping_fee')).toBe(
      false,
    );
    expect(payload.order_amount).toBe(29900);
    expect(payload.order_lines.reduce((s, l) => s + l.total_amount, 0)).toBe(
      payload.order_amount,
    );
  });

  it('without the coupon the same methods keep their prices', async () => {
    const { service, orders, createCheckout } = build(null);
    orders.quoteLines.mockImplementationOnce(
      () =>
        Promise.resolve({
          ...freeShippingQuote(),
          coupon: null,
          shipping_cost: 49,
          total: 348,
        }) as never,
    );
    await service.createSession(null, dto);
    const payload = createCheckout.mock.calls[0][0] as unknown as Payload;
    expect(payload.shipping_options.map((o) => o.price)).toEqual([
      4900, 9900, 0,
    ]);
    expect(payload.order_amount).toBe(34800);
  });
});

// A/B experiments (M181): the optional `ab` body field of a session never
// reaches the session row, the Kustom payload or the order; the service only
// tells the attribution port which order a session became.
describe('A/B experiments (M181)', () => {
  const ab = {
    vid: 'abcdefghijklmnopqrstuv',
    experiments: ['e0000000-0000-4000-8000-000000000001'],
  };
  const body = {
    order_id: 'k-1',
    order_amount: 29900,
    purchase_currency: 'SEK',
    billing_address: kustomAddress,
    shipping_address: kustomAddress,
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const port = (impl?: () => Promise<void>) => ({
    attributeOrder: jest.fn(() => Promise.resolve()),
    attributeSession: jest.fn(() => Promise.resolve()),
    linkSessionOrder: jest.fn(impl ?? (() => Promise.resolve())),
    onOrderPaid: jest.fn(() => Promise.resolve()),
  });
  // Session ids, callback tokens and expiry times are random per session.
  const stable = (value: unknown) =>
    JSON.parse(
      JSON.stringify(value, (key, v: unknown) =>
        ['id', 'token', 'callback_token', 'expires_at', 'session_id'].includes(
          key,
        )
          ? 'x'
          : typeof v === 'string'
            ? v.replace(/[0-9a-f-]{16,}/g, 'x')
            : v,
      ),
    ) as unknown;

  it('createSession: session row, Kustom payload, quote input and answer are identical with and without `ab`', async () => {
    const plain = build(null);
    const plainRes = await plain.service.createSession(null, dto);
    const abPort = port();
    const withAb = build(null, { abAttribution: abPort });
    const abRes = await withAb.service.createSession(null, {
      ...dto,
      ab,
    } as never);

    expect(
      stable(withAb.prisma.kustomCheckoutSession.create.mock.calls[0][0]),
    ).toEqual(
      stable(plain.prisma.kustomCheckoutSession.create.mock.calls[0][0]),
    );
    expect(stable(withAb.createCheckout.mock.calls[0][0])).toEqual(
      stable(plain.createCheckout.mock.calls[0][0]),
    );
    expect(stable(withAb.orders.quoteLines.mock.calls)).toEqual(
      stable(plain.orders.quoteLines.mock.calls),
    );
    expect(stable(abRes)).toEqual(stable(plainRes));
    // The amount Kustom is asked to authorize is the quoted total.
    expect(withAb.createCheckout.mock.calls[0][0].order_amount).toBe(
      plain.createCheckout.mock.calls[0][0].order_amount,
    );
    const stored = JSON.stringify([
      withAb.prisma.kustomCheckoutSession.create.mock.calls,
      withAb.createCheckout.mock.calls,
    ]);
    expect(stored).not.toContain(ab.vid);
    expect(stored).not.toContain(ab.experiments[0]);
    // The service fires no hook at session creation (the controller does).
    for (const fn of Object.values(abPort)) expect(fn).not.toHaveBeenCalled();
  });

  it('validation: the order is created with the same arguments and the port learns session -> order', async () => {
    const plain = build(null, { session: sessionRow(), customer: loggedIn });
    const plainRes = await plain.service.handleValidation(
      'sess-1',
      'cb-token',
      body,
    );
    const abPort = port();
    const withAb = build(null, {
      session: sessionRow(),
      customer: loggedIn,
      abAttribution: abPort,
    });
    const abRes = await withAb.service.handleValidation(
      'sess-1',
      'cb-token',
      body,
    );
    await settle();

    expect(withAb.orders.create.mock.calls).toEqual(
      plain.orders.create.mock.calls,
    );
    expect(abRes).toEqual(plainRes);
    expect(abPort.linkSessionOrder).toHaveBeenCalledTimes(1);
    expect(abPort.linkSessionOrder).toHaveBeenCalledWith(
      (sessionRow() as { id: string }).id,
      'o1',
    );
    expect(abPort.onOrderPaid).not.toHaveBeenCalled();
  });

  it('validation: an order the validation abandons is never linked (the retry links its own order)', async () => {
    const abPort = port();
    const withAb = build(null, {
      session: sessionRow(),
      customer: loggedIn,
      abAttribution: abPort,
    });
    // The stored total differs from the session total: step 5 abandons it.
    withAb.orders.create.mockResolvedValueOnce({
      id: 'o-dead',
      total: 1,
      currency: 'SEK',
    } as never);
    const res = await withAb.service.handleValidation(
      'sess-1',
      'cb-token',
      body,
    );
    await settle();
    expect(res.ok).toBe(false);
    expect(abPort.linkSessionOrder).not.toHaveBeenCalled();
  });

  it('validation: a rejecting or hanging port changes nothing', async () => {
    const expected = await build(null, {
      session: sessionRow(),
      customer: loggedIn,
    }).service.handleValidation('sess-1', 'cb-token', body);
    for (const impl of [
      () => Promise.reject(new Error('down')),
      () => new Promise<void>(() => undefined),
    ]) {
      const { service } = build(null, {
        session: sessionRow(),
        customer: loggedIn,
        abAttribution: port(impl),
      });
      await expect(
        service.handleValidation('sess-1', 'cb-token', body),
      ).resolves.toEqual(expected);
      await settle();
    }
  });
});

/*
 * Gap F3 (plans/namez-business/PHASE6-GAPS-CLOSED.md): with Kustom configured
 * on a catalog store by mistake, the Kustom-first session is refused before
 * its session row, not only later when it is priced. The REAL
 * CatalogModeService over the REAL StoreAppsService cache; only the app-row
 * read is a double.
 */
describe('KustomCheckoutService.createSession on a catalog store (gap F3)', () => {
  type Mock = jest.Mock & { mock: { invocationCallOrder: number[] } };
  const APP_ROW = {
    app_key: 'catalog_quote',
    available: true,
    enabled: true,
    settings: {},
    enabled_at: new Date('2026-12-01T00:00:00Z'),
  };

  function port(read: () => Promise<unknown[]>) {
    const findMany = jest.fn(read);
    const storeApps = new StoreAppsService(
      { storeApp: { findMany } } as unknown as PrismaService,
      {} as unknown as RevalidationService,
    );
    jest
      .spyOn(
        (storeApps as unknown as { logger: { warn: () => void } }).logger,
        'warn',
      )
      .mockImplementation(() => undefined);
    return { findMany, catalogMode: new CatalogModeService(storeApps) };
  }

  /** Every call on a tree of jest mocks, in the order it happened. */
  function callsOf(tree: Record<string, unknown>, prefix: string): string[] {
    const seen: { at: number; text: string }[] = [];
    const dump = (v: unknown) =>
      JSON.stringify(v, (k, x: unknown) =>
        k === 'id' ||
        k === 'token' ||
        k === 'callback_token' ||
        k === 'expires_at' ||
        x instanceof Date
          ? 'X'
          : x,
      );
    const visit = (node: Record<string, unknown>, name: string) => {
      for (const [key, value] of Object.entries(node)) {
        const full = `${name}.${key}`;
        if (jest.isMockFunction(value)) {
          const mock = value as Mock;
          mock.mock.calls.forEach((args: unknown[], i: number) => {
            seen.push({
              at: mock.mock.invocationCallOrder[i],
              text: volatile(`${full}(${dump(args)})`),
            });
          });
        } else if (value && typeof value === 'object') {
          visit(value as Record<string, unknown>, full);
        }
      }
    };
    visit(tree, prefix);
    return seen.sort((a, b) => a.at - b.at).map((x) => x.text);
  }

  /** Random per run: session ids (UUID), secrets (64 hex), timestamps. */
  const volatile = (text: string) =>
    text
      .replace(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g,
        'UUID',
      )
      .replace(/[0-9a-f]{64}/g, 'SECRET')
      .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, 'TIME');

  it('app in effect: 409 STORE_CATALOG_MODE, no session row, no purge, no Kustom call', async () => {
    const { findMany, catalogMode } = port(() => Promise.resolve([APP_ROW]));
    const { service, prisma, orders, createCheckout } = build(null, {
      catalogMode,
    });
    await expect(service.createSession(null, dto)).rejects.toMatchObject({
      status: 409,
      response: {
        code: 'STORE_CATALOG_MODE',
        message:
          'This store does not take orders. Please send a quote request.',
      },
    });
    expect(prisma.kustomCheckoutSession.create).not.toHaveBeenCalled();
    expect(prisma.kustomCheckoutSession.deleteMany).not.toHaveBeenCalled();
    expect(prisma.kustomCheckoutSession.updateMany).not.toHaveBeenCalled();
    expect(orders.quoteLines).not.toHaveBeenCalled();
    expect(createCheckout).not.toHaveBeenCalled();
    expect(findMany).toHaveBeenCalledWith({
      where: { store_id: STORE_ID },
      select: expect.any(Object),
    });
  });

  it('app state unknown (rows unreadable, nothing cached): not refused here (binding rule)', async () => {
    const { catalogMode } = port(() =>
      Promise.reject(new Error('connection lost')),
    );
    const { service, prisma } = build(null, { catalogMode });
    await service.createSession(null, dto);
    // Today's path: the session row is written; pricing (quoteLines, the
    // layer-3 call of the order code) is the next guard.
    expect(prisma.kustomCheckoutSession.create).toHaveBeenCalledTimes(1);
  });

  it('a normal store: the same statements, Kustom payload and answer as without the port', async () => {
    const shot = async (withPort: boolean) => {
      const { findMany, catalogMode } = port(() => Promise.resolve([]));
      const b = build(null, withPort ? { catalogMode } : {});
      const res = await b.service.createSession(null, dto);
      return {
        calls: callsOf(
          {
            prisma: b.prisma,
            orders: b.orders,
            kustom: b.kustom,
          } as unknown as Record<string, unknown>,
          'x',
        ),
        kustomPayload: callsOf({ createCheckout: b.createCheckout }, 'k'),
        appReads: withPort ? findMany.mock.calls.length : 0,
        answer: volatile(JSON.stringify(res)),
      };
    };
    const before = await shot(false);
    const after = await shot(true);
    expect(before.calls.length).toBeGreaterThan(0);
    expect(after.calls).toEqual(before.calls);
    expect(after.kustomPayload).toEqual(before.kustomPayload);
    expect(after.answer).toEqual(before.answer);
    // In this spec the b2b reads go through their own double; in the real
    // process this one read is the shared cached read the b2b and markets
    // steps of the same request make anyway.
    expect(after.appReads).toBe(1);
  });
});

// M190 terms-acceptance checkbox, session-first flow: the store's links,
// version and checkbox text are snapshotted on the session when it is
// created (with the browser's IP / user agent), the iframe shows a required
// checkbox, and the validation callback approves the purchase only when
// Kustom reports it as ticked. A store without the setting is untouched.
describe('KustomCheckoutService terms checkbox (M190)', () => {
  const TERMS = {
    terms_url: 'https://mollstrands.se/kopvillkor',
    privacy_url: '/legal/privacy',
    refund_url: null as string | null,
    terms_version: '2026-12',
  };
  const META = { ip: '203.0.113.7', userAgent: 'Mozilla/5.0 (X11)' };
  const BASE = 'https://stores.example.com/store/namez';
  const SV =
    'Jag godkänner köpvillkoren och har tagit del av integritetspolicyn';
  const SNAPSHOT = {
    terms_url: 'https://mollstrands.se/kopvillkor',
    privacy_url: `${BASE}/legal/privacy`,
    refund_url: null,
    terms_version: '2026-12',
    text: SV,
    locale: 'sv',
    hash: 'snapshot-hash',
    ip: '203.0.113.7',
    user_agent: 'Mozilla/5.0 (X11)',
  };
  const body = {
    order_id: 'k-1',
    order_amount: 29900,
    purchase_currency: 'SEK',
    billing_address: kustomAddress,
    shipping_address: kustomAddress,
  };
  const ticked = {
    merchant_requested: {
      additional_checkboxes: [{ id: 'terms_acceptance', checked: true }],
    },
  };
  /** The store context with (or without) the enabled checkbox. */
  const withTerms = (
    b: ReturnType<typeof build>,
    termsCheckbox: typeof TERMS | null = TERMS,
  ) => {
    const ctx = { ...storeCtx, termsCheckbox };
    b.kustom.loadStoreContextBySlug.mockImplementation(() =>
      Promise.resolve({ ...ctx }),
    );
    b.kustom.loadStoreContext.mockImplementation(() =>
      Promise.resolve({ ...ctx }),
    );
    return b;
  };
  const createOpts = (b: ReturnType<typeof build>) =>
    (
      b.orders.create.mock.calls[0] as [
        string,
        Record<string, unknown>,
        Record<string, unknown>,
      ]
    )[2];

  describe('createSession', () => {
    it('setting on: stores terms_context with ip / user agent and shows the required checkbox', async () => {
      const b = withTerms(build(null));
      await b.service.createSession(null, dto, null, META);
      const created = b.prisma.kustomCheckoutSession.create.mock.calls[0][0]
        .data as { terms_context: Record<string, unknown> };
      expect(created.terms_context).toStrictEqual({
        ...SNAPSHOT,
        hash: created.terms_context.hash,
      });
      expect(created.terms_context.hash).toMatch(/^[0-9a-f]{64}$/);

      const payload = b.createCheckout.mock.calls[0][0] as {
        merchant_urls: { terms: string };
        options: { additional_checkboxes?: unknown[] };
      };
      expect(payload.merchant_urls.terms).toBe(
        'https://mollstrands.se/kopvillkor',
      );
      expect(payload.options.additional_checkboxes).toStrictEqual([
        {
          id: 'terms_acceptance',
          text: `Jag godkänner [köpvillkoren](https://mollstrands.se/kopvillkor) och har tagit del av [integritetspolicyn](${BASE}/legal/privacy)`,
          checked: false,
          required: true,
        },
      ]);
    });

    it('the session answer never carries the snapshot or the IP', async () => {
      const b = withTerms(build(null));
      const json = JSON.stringify(
        await b.service.createSession(null, dto, null, META),
      );
      expect(json).not.toContain('terms_context');
      expect(json).not.toContain('203.0.113.7');
    });

    it('setting off: no column, and the Kustom payload equals the one of a store context without the key', async () => {
      const plain = build(null);
      await plain.service.createSession(null, dto);
      const off = withTerms(build(null), null);
      await off.service.createSession(null, dto, null, META);
      for (const b of [plain, off]) {
        const created =
          b.prisma.kustomCheckoutSession.create.mock.calls[0][0].data;
        expect(created).not.toHaveProperty('terms_context');
      }
      const volatileIds = (payload: unknown) =>
        JSON.stringify(payload).replace(
          /[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{64}/g,
          'x',
        );
      expect(volatileIds(off.createCheckout.mock.calls[0][0])).toBe(
        volatileIds(plain.createCheckout.mock.calls[0][0]),
      );
      const payload = plain.createCheckout.mock.calls[0][0] as {
        merchant_urls: { terms: string };
        options: Record<string, unknown>;
      };
      expect(payload.merchant_urls.terms).toBe(`${BASE}/legal/terms`);
      expect(payload.options).not.toHaveProperty('additional_checkboxes');
    });
  });

  describe('updateSession', () => {
    const update = (b: ReturnType<typeof build>) =>
      b.service.updateSession('sess-1', { token: 'sf-token', notes: 'x' });
    /** The 409 the storefront answers by creating a fresh session. */
    const expectStale = async (b: ReturnType<typeof build>) => {
      const err: unknown = await update(b).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).getStatus()).toBe(409);
      expect((err as ConflictException).getResponse()).toMatchObject({
        code: 'KUSTOM_SESSION_TERMS_CHANGED',
      });
      expect(b.updateCheckout).not.toHaveBeenCalled();
      expect(b.prisma.kustomCheckoutSession.update).not.toHaveBeenCalled();
    };

    it('setting on, session without a snapshot (opened before the switch): stale session, nothing sent to Kustom', async () => {
      await expectStale(withTerms(build(null, { session: sessionRow() })));
    });

    it('snapshot with an outdated version: stale session', async () => {
      await expectStale(
        withTerms(
          build(null, { session: sessionRow({ terms_context: SNAPSHOT }) }),
          { ...TERMS, terms_version: '2027-01' },
        ),
      );
    });

    it.each([
      ['terms link', { terms_url: 'https://mollstrands.se/nya-villkor' }],
      ['privacy link', { privacy_url: '/legal/integritet' }],
      ['refund link', { refund_url: '/legal/refund' }],
    ])('snapshot with another %s: stale session', async (_name, change) => {
      await expectStale(
        withTerms(
          build(null, { session: sessionRow({ terms_context: SNAPSHOT }) }),
          { ...TERMS, ...change },
        ),
      );
    });

    it('matching snapshot: updated as before, with the checkbox of the snapshot', async () => {
      const b = withTerms(
        build(null, { session: sessionRow({ terms_context: SNAPSHOT }) }),
      );
      await update(b);
      expect(b.updateCheckout).toHaveBeenCalledTimes(1);
      const payload = b.updateCheckout.mock.calls[0][1] as {
        merchant_urls: { terms: string };
        options: { additional_checkboxes: { text: string }[] };
      };
      expect(payload.merchant_urls.terms).toBe(
        'https://mollstrands.se/kopvillkor',
      );
      expect(payload.options.additional_checkboxes).toHaveLength(1);
      expect(payload.options.additional_checkboxes[0].text).toContain(
        '(https://mollstrands.se/kopvillkor)',
      );
    });

    it("setting off: a session without a snapshot is updated with today's payload", async () => {
      const plain = build(null, { session: sessionRow() });
      await update(plain);
      const off = withTerms(build(null, { session: sessionRow() }), null);
      await update(off);
      expect(JSON.stringify(off.updateCheckout.mock.calls[0][1])).toBe(
        JSON.stringify(plain.updateCheckout.mock.calls[0][1]),
      );
      expect(
        (plain.updateCheckout.mock.calls[0][1] as { options: object }).options,
      ).not.toHaveProperty('additional_checkboxes');
    });

    it('setting switched off meanwhile: the session keeps its snapshot checkbox', async () => {
      const b = withTerms(
        build(null, { session: sessionRow({ terms_context: SNAPSHOT }) }),
        null,
      );
      await update(b);
      const payload = b.updateCheckout.mock.calls[0][1] as {
        options: { additional_checkboxes: unknown[] };
      };
      expect(payload.options.additional_checkboxes).toHaveLength(1);
    });
  });

  describe('handleValidation', () => {
    const rejected = (res: unknown) => {
      expect(res).toMatchObject({ ok: false });
      expect((res as { redirectUrl: string }).redirectUrl).toBe(
        `${BASE}/checkout?error=kustom_validation&reason=terms_not_accepted`,
      );
    };

    it.each([
      [
        'the box is unticked',
        {
          merchant_requested: {
            additional_checkboxes: [{ id: 'terms_acceptance', checked: false }],
          },
        },
      ],
      ['merchant_requested is missing', {}],
      [
        'another checkbox is ticked',
        {
          merchant_requested: {
            additional_checkboxes: [{ id: 'newsletter', checked: true }],
          },
        },
      ],
      [
        'the list is malformed',
        { merchant_requested: { additional_checkboxes: 'yes' } },
      ],
    ])('rejects when %s: no claim, no order', async (_name, extra) => {
      const b = withTerms(
        build(null, {
          session: sessionRow({ terms_context: SNAPSHOT }),
          customer: loggedIn,
        }),
      );
      rejected(
        await b.service.handleValidation('sess-1', 'cb-token', {
          ...body,
          ...extra,
        }),
      );
      expect(b.orders.create).not.toHaveBeenCalled();
      expect(b.prisma.kustomCheckoutSession.updateMany).not.toHaveBeenCalled();
    });

    it('rejects a session opened before the setting was switched on (no snapshot), even with a ticked box', async () => {
      const b = withTerms(
        build(null, { session: sessionRow(), customer: loggedIn }),
      );
      rejected(
        await b.service.handleValidation('sess-1', 'cb-token', {
          ...body,
          ...ticked,
        }),
      );
      expect(b.orders.create).not.toHaveBeenCalled();
    });

    describe('a body without any checkbox state', () => {
      /** The Kustom client of the next call, with a readable order. */
      const withKustomOrder = (
        b: ReturnType<typeof build>,
        read: () => Promise<unknown>,
      ) => {
        const getCheckout = jest.fn(read);
        (KustomClient as unknown as jest.Mock).mockImplementation(() => ({
          createCheckout: b.createCheckout,
          updateCheckout: b.updateCheckout,
          getCheckout,
        }));
        return getCheckout;
      };
      const open = () =>
        withTerms(
          build(null, {
            session: sessionRow({
              terms_context: SNAPSHOT,
              kustom_order_id: 'k-1',
            }),
            customer: loggedIn,
          }),
        );

      it('reads the order from Kustom and approves a ticked box', async () => {
        const b = open();
        const getCheckout = withKustomOrder(b, () => Promise.resolve(ticked));
        const res = await b.service.handleValidation(
          'sess-1',
          'cb-token',
          body,
        );
        expect(res).toEqual({ ok: true, body: { ok: true } });
        expect(getCheckout).toHaveBeenCalledWith('k-1');
        expect(createOpts(b).termsAcceptance).toMatchObject({
          source: 'kustom',
        });
      });

      it.each([
        [
          'unticked there',
          () =>
            Promise.resolve({
              merchant_requested: {
                additional_checkboxes: [
                  { id: 'terms_acceptance', checked: false },
                ],
              },
            }),
        ],
        ['silent there as well', () => Promise.resolve({})],
        ['unreadable', () => Promise.reject(new Error('kustom down'))],
      ])('rejects when the order is %s', async (_name, read) => {
        const b = open();
        withKustomOrder(b, read);
        rejected(await b.service.handleValidation('sess-1', 'cb-token', body));
        expect(b.orders.create).not.toHaveBeenCalled();
      });

      it('never reads the order when the body reports an unticked box', async () => {
        const b = open();
        const getCheckout = withKustomOrder(b, () => Promise.resolve(ticked));
        rejected(
          await b.service.handleValidation('sess-1', 'cb-token', {
            ...body,
            merchant_requested: {
              additional_checkboxes: [
                { id: 'terms_acceptance', checked: false },
              ],
            },
          }),
        );
        expect(getCheckout).not.toHaveBeenCalled();
      });
    });

    it('a session with a snapshot still requires the box after the store switched the setting off', async () => {
      const b = withTerms(
        build(null, {
          session: sessionRow({ terms_context: SNAPSHOT }),
          customer: loggedIn,
        }),
        null,
      );
      rejected(await b.service.handleValidation('sess-1', 'cb-token', body));
      expect(b.orders.create).not.toHaveBeenCalled();
    });

    it('a ticked box creates the order with source kustom, from the snapshot', async () => {
      const b = withTerms(
        build(null, {
          session: sessionRow({ terms_context: SNAPSHOT }),
          customer: loggedIn,
        }),
        // The store bumped its version meanwhile: the snapshot still wins.
        { ...TERMS, terms_version: '2027-01' },
      );
      const before = Date.now();
      const res = await b.service.handleValidation('sess-1', 'cb-token', {
        ...body,
        ...ticked,
      });
      expect(res).toEqual({ ok: true, body: { ok: true } });
      const acceptance = createOpts(b).termsAcceptance as Record<
        string,
        string
      >;
      expect(acceptance).toStrictEqual({
        accepted_at: acceptance.accepted_at,
        terms_url: SNAPSHOT.terms_url,
        privacy_url: SNAPSHOT.privacy_url,
        refund_url: null,
        terms_version: '2026-12',
        text: SV,
        locale: 'sv',
        source: 'kustom',
        hash: 'snapshot-hash',
        // The browser of the session, not Kustom's server.
        ip: '203.0.113.7',
        user_agent: 'Mozilla/5.0 (X11)',
      });
      const at = Date.parse(acceptance.accepted_at);
      expect(at).toBeGreaterThanOrEqual(before);
      expect(at).toBeLessThanOrEqual(Date.now());
      // The client never sends the flag on this path.
      expect(b.orders.create.mock.calls[0][1]).not.toHaveProperty(
        'terms_accepted',
      );
    });

    it('setting off: validation is unchanged and passes no acceptance, with or without merchant_requested', async () => {
      for (const extra of [{}, ticked]) {
        const b = build(null, { session: sessionRow(), customer: loggedIn });
        const res = await b.service.handleValidation('sess-1', 'cb-token', {
          ...body,
          ...extra,
        });
        expect(res).toEqual({ ok: true, body: { ok: true } });
        expect(createOpts(b)).not.toHaveProperty('termsAcceptance');
      }
    });

    it('setting off: an already ordered session is re-approved as before (revalidateOrdered)', async () => {
      const run = async (terms: boolean) => {
        const b = build(null, {
          session: sessionRow({ status: 'ordered', order_id: 'o1' }),
          customer: loggedIn,
        });
        if (terms) withTerms(b);
        const res = await b.service.handleValidation(
          'sess-1',
          'cb-token',
          body,
        );
        expect(b.orders.create).not.toHaveBeenCalled();
        return res;
      };
      // An ordered session was accepted when its order was created; a
      // repeated validation is not asked for the checkbox again.
      expect(await run(true)).toEqual(await run(false));
    });
  });

  describe('getConfirmation', () => {
    const PUBLIC = {
      accepted_at: '2026-12-22T10:15:30.000Z',
      terms_url: SNAPSHOT.terms_url,
      privacy_url: SNAPSHOT.privacy_url,
      refund_url: null,
      terms_version: '2026-12',
      text: SV,
      locale: 'sv',
      source: 'kustom',
    };
    const confirm = async (extra: Record<string, unknown>) => {
      const b = build(null, {
        session: sessionRow({ status: 'ordered', order_id: 'o1' }),
      });
      (b.kustom as Record<string, unknown>).confirmOrder = jest.fn(() =>
        Promise.resolve({ order_id: 'o1', payment_status: 'paid', ...extra }),
      );
      return (await b.service.getConfirmation('sess-1', 'sf-token')) as Record<
        string,
        unknown
      >;
    };

    it('carries the public projection when the order has one', async () => {
      const res = await confirm({ terms_acceptance: PUBLIC });
      expect(res.terms_acceptance).toStrictEqual(PUBLIC);
    });

    it('has no key for an order without one', async () => {
      expect(await confirm({})).not.toHaveProperty('terms_acceptance');
    });
  });
});
