import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { StoreType, UserRole } from '@prisma/client';
import { buildOrderCreate } from './__fixtures__/order-create.harness';
import { CreateOrderDto } from './dto/order.dto';
import { GuestOrderDto } from './dto/guest-order.dto';
import { GuestOrderService } from './guest-order.service';
import { forGuest } from './guest-order-view';
import { OrdersController } from './orders.controller';
import { OrdersGuestController } from './orders-guest.controller';
import { OrdersService } from './orders.service';
import { publicTermsAcceptance } from '../../common/terms-acceptance/terms-acceptance';
import { PrismaService } from '../../prisma/prisma.service';
import { personalizationCoreArgs } from '../personalization/__fixtures__/personalization-service.factory';
import { PromotionsService } from '../promotions/promotions.service';
import { ShippingService } from '../shipping/shipping.service';
import { MailService } from '../mail/mail.service';
import { TaxService } from '../taxes/tax.service';
import { MarketsContextService } from '../markets/markets-context.service';
import { MarketPricingService } from '../markets/market-pricing.service';
import { B2bService } from '../b2b/b2b.service';
import type { MarketContext } from '../markets/market-context';
import type { AuthService } from '../auth/auth.service';
import type { GuestOrderTokenService } from '../auth/guest-order-token.service';
import type { StorefrontGateService } from '../storefront/storefront-gate.service';

// M190 terms-acceptance checkbox on the order path. A store that requires
// acceptance takes no order without it, whatever the payment method (COD,
// card, Kustom, guest); what is stored comes from the store settings and
// the request, never from the client. A store without the setting behaves
// exactly as before.

type Method = 'STRIPE' | 'COD' | 'KUSTOM';
const METHODS: Method[] = ['STRIPE', 'COD', 'KUSTOM'];

const TERMS = {
  terms_checkbox: true,
  terms_url: 'https://mollstrands.se/kopvillkor',
  privacy_url: '/legal/privacy',
  terms_version: '2026-12',
};
const META = { ip: '203.0.113.7', userAgent: 'Mozilla/5.0 (X11)' };
const SV = 'Jag godkänner köpvillkoren och har tagit del av integritetspolicyn';
const LINES = [{ product_id: 'p1', variant_id: null, quantity: 1 }];

const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

function build(
  checkoutSettings: unknown,
  opts: { customDomain?: string | null; market?: MarketContext | null } = {},
) {
  const h = buildOrderCreate({
    products: {
      p1: {
        creator_id: 'c1',
        provider_id: null,
        track_inventory: true,
        stock_quantity: 5,
      },
    },
    storeType: StoreType.INDEPENDENT,
    kustomReady: true,
    market: opts.market ?? null,
  });
  // The harness store row plus the two columns the terms checkbox reads.
  const baseStore = h.prisma.store.findUnique.getMockImplementation() as
    | (() => Promise<Record<string, unknown>>)
    | undefined;
  h.prisma.store.findUnique.mockImplementation((async () => ({
    ...(await baseStore?.()),
    checkout_settings: checkoutSettings,
    custom_domain: opts.customDomain ?? null,
  })) as never);
  const place = (
    method: Method,
    dto: Record<string, unknown> = {},
    options: Record<string, unknown> = {},
  ) =>
    h.service.create(
      'u1',
      {
        address_id: 'a1',
        store_id: 's1',
        payment_method: method,
        ...dto,
      } as never,
      { lines: LINES, ...options } as never,
    );
  const insertData = () =>
    (
      h.prisma.order.create.mock.calls[0] as unknown as [
        { data: Record<string, unknown> },
      ]
    )[0].data;
  return { h, place, insertData };
}

const untouched = (h: ReturnType<typeof build>['h']) => {
  expect(h.products.get('p1')?.stock_quantity).toBe(5);
  expect(h.prisma.product.updateMany).not.toHaveBeenCalled();
  expect(h.prisma.order.create).not.toHaveBeenCalled();
};

describe('orders.create with the terms checkbox ON', () => {
  it.each(METHODS)(
    '%s without terms_accepted -> 400 CHECKOUT_TERMS_NOT_ACCEPTED before any stock, coupon or order write',
    async (method) => {
      for (const dto of [
        {},
        { terms_accepted: false },
        { terms_accepted: 'true' },
      ]) {
        const { h, place } = build(TERMS);
        await expect(place(method, dto)).rejects.toMatchObject({
          status: 400,
          response: {
            code: 'CHECKOUT_TERMS_NOT_ACCEPTED',
            message: 'You must accept the purchase terms to place this order.',
          },
        });
        untouched(h);
        // Refused on loaded data: no product was even read.
        expect(h.prisma.product.findUnique).not.toHaveBeenCalled();
      }
    },
  );

  it('a guest order without it is refused the same way', async () => {
    const { h, place } = build(TERMS);
    await expect(
      place('STRIPE', {}, { guestCheckout: true }),
    ).rejects.toMatchObject({
      response: { code: 'CHECKOUT_TERMS_NOT_ACCEPTED' },
    });
    untouched(h);
  });

  it.each(METHODS)(
    '%s with terms_accepted: true -> placed, acceptance stored from the store settings',
    async (method) => {
      const { h, place, insertData } = build(TERMS);
      const before = Date.now();
      await expect(
        place(
          method,
          { terms_accepted: true, locale: 'sv' },
          { requestMeta: META },
        ),
      ).resolves.toBeDefined();
      expect(h.products.get('p1')?.stock_quantity).toBe(4);
      const stored = insertData().terms_acceptance as Record<string, string>;
      const base = 'https://stores.platform.test/store/shop-a';
      expect(stored).toStrictEqual({
        accepted_at: stored.accepted_at,
        terms_url: 'https://mollstrands.se/kopvillkor',
        // A store-relative path is stored absolute.
        privacy_url: `${base}/legal/privacy`,
        refund_url: null,
        terms_version: '2026-12',
        text: SV,
        locale: 'sv',
        source: 'checkbox',
        hash: sha(
          [
            'https://mollstrands.se/kopvillkor',
            `${base}/legal/privacy`,
            '',
            '2026-12',
            SV,
          ].join('\n'),
        ),
        ip: '203.0.113.7',
        user_agent: 'Mozilla/5.0 (X11)',
      });
      // Server time of the request.
      const at = Date.parse(stored.accepted_at);
      expect(at).toBeGreaterThanOrEqual(before);
      expect(at).toBeLessThanOrEqual(Date.now());
    },
  );

  it('relative links resolve against the store domain, else the market host', async () => {
    const own = build(TERMS, { customDomain: 'mollstrands-shop.se' });
    await own.place('STRIPE', { terms_accepted: true });
    expect(own.insertData().terms_acceptance).toMatchObject({
      privacy_url: 'https://mollstrands-shop.se/legal/privacy',
    });

    const market = {
      id: 'm1',
      key: 'default',
      name: 'Sweden',
      countries: ['SE'],
      defaultLocale: 'sv',
      locales: ['en'],
      currency: 'SEK',
      storeCurrency: 'SEK',
      rate: 1,
      priceRule: { mode: 'convert', source: 'manual', rate: 1 },
      isDefault: true,
      status: 'LIVE',
      indexing: 'AUTO',
      primaryHostname: 'namez.se',
      hostnames: ['namez.se', 'namez.shop'],
    } as MarketContext;
    const onMarket = build(TERMS, { customDomain: 'old.example', market });
    await onMarket.place('STRIPE', {
      terms_accepted: true,
      market_key: 'default',
      hostname: 'namez.shop',
      locale: 'en',
    });
    expect(onMarket.insertData().terms_acceptance).toMatchObject({
      privacy_url: 'https://namez.shop/legal/privacy',
      locale: 'en',
      text: 'I accept the purchase terms and have read the privacy policy',
    });
  });

  it('the locale is the request locale, else the store primary locale', async () => {
    const de = build(TERMS);
    await de.place('STRIPE', { terms_accepted: true, locale: 'de-DE' });
    expect(de.insertData().terms_acceptance).toMatchObject({ locale: 'de' });
    const primary = build(TERMS);
    await primary.place('STRIPE', { terms_accepted: true });
    // The harness store's primary locale is sv.
    expect(primary.insertData().terms_acceptance).toMatchObject({
      locale: 'sv',
      text: SV,
      ip: null,
      user_agent: null,
    });
  });

  it('settings are read at that moment: the stored version is the current one', async () => {
    const { place, insertData } = build({
      ...TERMS,
      terms_version: '2027-01',
      refund_url: 'https://mollstrands.se/retur',
    });
    await place('COD', { terms_accepted: true });
    expect(insertData().terms_acceptance).toMatchObject({
      terms_version: '2027-01',
      refund_url: 'https://mollstrands.se/retur',
    });
  });

  it('a server-built acceptance (Kustom validation) replaces the body flag and is stored as given', async () => {
    const { place, insertData } = build(TERMS);
    const fromKustom = {
      accepted_at: '2026-12-22T10:15:30.000Z',
      terms_url: 'https://mollstrands.se/kopvillkor',
      privacy_url: 'https://mollstrands.se/integritetspolicy',
      refund_url: null,
      terms_version: '2026-11',
      text: SV,
      locale: 'sv',
      source: 'kustom',
      hash: 'h',
      ip: '198.51.100.4',
      user_agent: 'Safari',
    };
    await place('KUSTOM', {}, { termsAcceptance: fromKustom });
    expect(insertData().terms_acceptance).toStrictEqual(fromKustom);
  });
});

describe('orders.create with the terms checkbox OFF (today)', () => {
  const OFF_ROWS: [string, unknown][] = [
    ['no settings', null],
    ['other settings only', { checkout_legal_links: true }],
    ['links stored, switch off', { ...TERMS, terms_checkbox: false }],
    ['a broken row (no version)', { ...TERMS, terms_version: '' }],
    ['a broken row (http link)', { ...TERMS, terms_url: 'http://x.se/t' }],
  ];

  it.each(OFF_ROWS)(
    '%s: every method is placed without the flag',
    async (_name, settings) => {
      for (const method of METHODS) {
        const { h, place, insertData } = build(settings);
        await expect(place(method)).resolves.toBeDefined();
        expect(h.products.get('p1')?.stock_quantity).toBe(4);
        expect(insertData()).not.toHaveProperty('terms_acceptance');
      }
    },
  );

  it('terms_accepted: true is ignored: nothing is written and the insert equals the one without it', async () => {
    const strip = (data: Record<string, unknown>) => {
      const {
        order_number: _n,
        created_at: _c,
        kustom_push_token: _k,
        ...rest
      } = data;
      void _n;
      void _c;
      void _k;
      return rest;
    };
    for (const method of METHODS) {
      const plain = build(null);
      await plain.place(method);
      const flagged = build(null);
      await flagged.place(
        method,
        { terms_accepted: true },
        { requestMeta: META },
      );
      expect(flagged.insertData()).not.toHaveProperty('terms_acceptance');
      expect(JSON.stringify(strip(flagged.insertData()))).toBe(
        JSON.stringify(strip(plain.insertData())),
      );
    }
  });

  it('a server-built acceptance is not written either', async () => {
    const { place, insertData } = build(null);
    await place('KUSTOM', {}, { termsAcceptance: { terms_url: 'x' } });
    expect(insertData()).not.toHaveProperty('terms_acceptance');
  });
});

describe('request bodies (forbidNonWhitelisted)', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  });
  const check = async (metatype: unknown, body: Record<string, unknown>) => {
    try {
      await pipe.transform(body, { type: 'body', metatype } as never);
      return [];
    } catch (err) {
      const res = (
        err as { getResponse: () => { message: string[] } }
      ).getResponse();
      return res.message;
    }
  };
  const order = { address_id: 'a1', store_id: 's1' };
  const guest = {
    store_id: 's1',
    store_slug: 'shop',
    email: 'anna@example.com',
    first_name: 'Anna',
    last_name: 'Lind',
    address: {
      full_name: 'Anna Lind',
      line1: 'Storgatan 1',
      city: 'Stockholm',
      postal_code: '11123',
      country_code: 'SE',
    },
    lines: [
      { product_id: '11111111-1111-4111-8111-111111111111', quantity: 1 },
    ],
  };

  it('POST /orders accepts terms_accepted as a boolean only', async () => {
    expect(
      await check(CreateOrderDto, { ...order, terms_accepted: true }),
    ).toEqual([]);
    expect(
      await check(CreateOrderDto, { ...order, terms_accepted: false }),
    ).toEqual([]);
    expect(
      await check(CreateOrderDto, { ...order, terms_accepted: 'yes' }),
    ).toEqual(['terms_accepted must be a boolean value']);
  });

  it('a client cannot inject links, a version, a text or an acceptance', async () => {
    for (const key of [
      'terms_url',
      'privacy_url',
      'refund_url',
      'terms_version',
      'terms_text',
      'terms_acceptance',
    ]) {
      expect(await check(CreateOrderDto, { ...order, [key]: 'x' })).toEqual([
        `property ${key} should not exist`,
      ]);
      const guestErrors = await check(GuestOrderDto, { ...guest, [key]: 'x' });
      expect(guestErrors).toContain(`property ${key} should not exist`);
    }
  });

  it('POST /orders/guest accepts terms_accepted as a boolean only', async () => {
    const base = await check(GuestOrderDto, guest);
    expect(
      await check(GuestOrderDto, { ...guest, terms_accepted: true }),
    ).toEqual(base);
    expect(
      await check(GuestOrderDto, { ...guest, terms_accepted: 'yes' }),
    ).toEqual([...base, 'terms_accepted must be a boolean value']);
  });
});

describe('controllers and the guest service pass the acceptance on', () => {
  const gate = {
    preLiveCheck: () => undefined,
  } as unknown as StorefrontGateService;

  it('POST /orders: the request meta travels only with terms_accepted: true', async () => {
    const create = jest.fn(() => Promise.resolve({ id: 'o1' }));
    const controller = new OrdersController(
      { create } as unknown as OrdersService,
      gate,
    );
    const dto = { address_id: 'a1', store_id: 's1', terms_accepted: true };
    await controller.create('u1', dto as CreateOrderDto, META);
    expect(create).toHaveBeenCalledWith('u1', dto, { requestMeta: META });

    create.mockClear();
    const bare = { address_id: 'a1', store_id: 's1' } as CreateOrderDto;
    await controller.create('u1', bare, META);
    expect(create).toHaveBeenCalledWith('u1', bare, {});
  });

  it('POST /orders/guest: same rule', async () => {
    const place = jest.fn(() => Promise.resolve({ order: { id: 'o1' } }));
    const controller = new OrdersGuestController(
      { place } as unknown as GuestOrderService,
      gate,
    );
    const dto = { store_id: 's1', terms_accepted: true } as GuestOrderDto;
    await controller.place(dto, META);
    expect(place).toHaveBeenCalledWith(dto, {
      ip: META.ip,
      requestMeta: META,
    });
    place.mockClear();
    const bare = { store_id: 's1' } as GuestOrderDto;
    await controller.place(bare, META);
    expect(place).toHaveBeenCalledWith(bare, { ip: META.ip });
  });

  it('GuestOrderService.place copies the flag and the meta into the order call', async () => {
    const create = jest.fn(
      (
        _userId: string,
        _dto: Record<string, unknown>,
        _opts: Record<string, unknown>,
      ) => Promise.resolve({ id: 'o1' }),
    );
    const service = new GuestOrderService(
      {
        address: {
          findFirst: jest.fn(() => Promise.resolve({ id: 'a1' })),
          create: jest.fn(() => Promise.resolve({ id: 'a1' })),
        },
      } as unknown as PrismaService,
      {
        resolveGuestOrderCustomer: jest.fn(() =>
          Promise.resolve({
            store: { id: 's1' },
            userId: 'u1',
            customerId: 'cust1',
          }),
        ),
      } as unknown as AuthService,
      {
        create,
        releaseStaleOrdersOfCustomer: jest.fn(() => Promise.resolve()),
      } as unknown as OrdersService,
      {
        sign: jest.fn(() => Promise.resolve({ token: 't' })),
      } as unknown as GuestOrderTokenService,
    );
    const dto = {
      store_id: 's1',
      store_slug: 'shop',
      email: 'anna@example.com',
      address: {
        full_name: 'Anna Lind',
        line1: 'Storgatan 1',
        city: 'Stockholm',
        postal_code: '11123',
        country_code: 'SE',
      },
      lines: [{ product_id: 'p1', quantity: 1 }],
    };
    await service.place({ ...dto, terms_accepted: true } as never, {
      ip: META.ip,
      requestMeta: META,
    });
    expect(create.mock.calls[0][1]).toMatchObject({ terms_accepted: true });
    expect(create.mock.calls[0][2]).toMatchObject({ requestMeta: META });

    create.mockClear();
    await service.place(dto as never, { ip: META.ip });
    expect(create.mock.calls[0][1]).not.toHaveProperty('terms_accepted');
    expect(create.mock.calls[0][2]).not.toHaveProperty('requestMeta');

    // false is not passed on either: only the literal true counts.
    create.mockClear();
    await service.place({ ...dto, terms_accepted: false } as never, {});
    expect(create.mock.calls[0][1]).not.toHaveProperty('terms_accepted');
  });
});

describe('who reads the terms acceptance (GET /orders/:id)', () => {
  const ACCEPTED = {
    accepted_at: '2026-12-22T10:15:30.000Z',
    terms_url: 'https://mollstrands.se/kopvillkor',
    privacy_url: 'https://mollstrands.se/integritetspolicy',
    refund_url: null,
    terms_version: '2026-12',
    text: SV,
    locale: 'sv',
    source: 'checkbox',
    hash: 'abc123hash',
    ip: '203.0.113.7',
    user_agent: 'Mozilla/5.0 (X11)',
  };
  const row = (over: Record<string, unknown> = {}) => ({
    id: 'o1',
    order_number: 'MS-1',
    status: 'PENDING',
    total: 299,
    currency: 'SEK',
    customer_id: 'cust1',
    customer: { user_id: 'u-buyer', user: { email: 'b@x', status: 'ACTIVE' } },
    store_id: 's1',
    deleted_at: null,
    deleted_by: null,
    vat_validation: null,
    commission: {
      platform_amount: 30,
      provider_amount: 90,
      creator_amount: 100,
    },
    payouts: [],
    timeline: [{ id: 't1', status: 'PENDING', note: null }],
    address: { id: 'a1' },
    market: null,
    internal_note: null,
    internal_note_updated_at: null,
    internal_note_updated_by: null,
    terms_acceptance: ACCEPTED,
    items: [
      {
        id: 'i1',
        product_id: 'p1',
        variant_id: null,
        custom_product_id: null,
        quantity: 1,
        unit_price: 299,
        total_price: 299,
        provider_base_amount: 90,
        fulfiller_id: 'prov1',
        fulfiller_type: 'PROVIDER',
        custom_field_values: [],
        product: null,
        variant: null,
        custom_product: null,
      },
    ],
    ...over,
  });

  function reader(order: unknown, creatorStore = 's1') {
    const prisma = {
      order: { findUnique: jest.fn(() => Promise.resolve(order)) },
      customer: {
        findUnique: jest.fn(() =>
          Promise.resolve({ id: 'cust1', user: { store_id: 's1' } }),
        ),
      },
      provider: { findUnique: jest.fn(() => Promise.resolve({ id: 'prov1' })) },
      creator: {
        findUnique: jest.fn(() =>
          Promise.resolve({ id: 'cr1', store: { id: creatorStore } }),
        ),
      },
    };
    const service = new OrdersService(
      prisma as unknown as PrismaService,
      {} as PromotionsService,
      {} as ShippingService,
      {} as MailService,
      {} as TaxService,
      {} as MarketsContextService,
      {} as MarketPricingService,
      {} as ConfigService,
      {} as B2bService,
      ...personalizationCoreArgs(prisma as never),
    );
    return { service, prisma };
  }

  const leaks = (value: unknown) => {
    const json = JSON.stringify(value);
    return [
      '203.0.113.7',
      'Mozilla',
      'abc123hash',
      'user_agent',
      '"hash"',
    ].some((needle) => json.includes(needle));
  };

  it('the read opts the omitted column in', async () => {
    const { service, prisma } = reader(row());
    await service.findById('o1', 'admin', UserRole.ADMIN);
    const args = (
      prisma.order.findUnique.mock.calls[0] as unknown as [
        { omit: Record<string, boolean> },
      ]
    )[0];
    expect(args.omit).toMatchObject({ terms_acceptance: false });
  });

  it('ADMIN and the store-owning CREATOR get the full object (IP included)', async () => {
    for (const [userId, role] of [
      ['admin', UserRole.ADMIN],
      ['user-c1', UserRole.CREATOR],
    ] as const) {
      const { service } = reader(row());
      const res = (await service.findById('o1', userId, role)) as {
        terms_acceptance: unknown;
      };
      expect(res.terms_acceptance).toStrictEqual(ACCEPTED);
    }
  });

  it('the buying CUSTOMER and the guest view get the public projection', async () => {
    const { service } = reader(row());
    const res = await service.findById('o1', 'u-buyer', UserRole.CUSTOMER);
    for (const view of [res, forGuest(res)]) {
      expect(leaks(view)).toBe(false);
      expect(
        (view as { terms_acceptance: unknown }).terms_acceptance,
      ).toStrictEqual(publicTermsAcceptance(ACCEPTED));
    }
  });

  it('a PROVIDER gets no key at all', async () => {
    const { service } = reader(row());
    const res = await service.findById('o1', 'user-p1', UserRole.PROVIDER);
    expect(res).not.toHaveProperty('terms_acceptance');
    expect(leaks(res)).toBe(false);
  });

  it('a CREATOR fulfilling a line of a foreign store gets the public projection', async () => {
    const { service } = reader(
      row({
        store_id: 's2',
        items: [
          { ...row().items[0], fulfiller_id: 'cr1', fulfiller_type: 'CREATOR' },
        ],
      }),
    );
    const res = await service.findById('o1', 'user-c1', UserRole.CREATOR);
    expect(leaks(res)).toBe(false);
    expect(
      (res as { terms_acceptance: unknown }).terms_acceptance,
    ).toStrictEqual(publicTermsAcceptance(ACCEPTED));
  });

  it('an order without an acceptance: null for staff, no key for the buyer', async () => {
    const plain = row({ terms_acceptance: null });
    const owner = (await reader(plain).service.findById(
      'o1',
      'user-c1',
      UserRole.CREATOR,
    )) as Record<string, unknown>;
    expect(owner.terms_acceptance).toBeNull();
    const buyer = await reader(plain).service.findById(
      'o1',
      'u-buyer',
      UserRole.CUSTOMER,
    );
    expect(buyer).not.toHaveProperty('terms_acceptance');
    const provider = await reader(plain).service.findById(
      'o1',
      'user-p1',
      UserRole.PROVIDER,
    );
    expect(provider).not.toHaveProperty('terms_acceptance');
  });
});
