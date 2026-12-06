import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ConfigService } from '@nestjs/config';
import { StoreType } from '@prisma/client';
import { OrdersService } from './orders.service';
import { OrdersController } from './orders.controller';
import { OrdersGuestController } from './orders-guest.controller';
import { CreateOrderDto } from './dto/order.dto';
import { GuestOrderDto } from './dto/guest-order.dto';
import type { GuestOrderService } from './guest-order.service';
import { PrismaService } from '../../prisma/prisma.service';
import { personalizationCoreArgs } from '../personalization/__fixtures__/personalization-service.factory';
import { PromotionsService } from '../promotions/promotions.service';
import { ShippingService } from '../shipping/shipping.service';
import { MailService } from '../mail/mail.service';
import { TaxService } from '../taxes/tax.service';
import { MarketsContextService } from '../markets/markets-context.service';
import { MarketPricingService } from '../markets/market-pricing.service';
import { B2bService } from '../b2b/b2b.service';
import { StoreAppsService } from '../store-apps/store-apps.service';
import type { StorefrontGateService } from '../storefront/storefront-gate.service';
import { KustomCheckoutController } from '../payments/kustom/kustom-checkout.controller';
import { CreateKustomCheckoutSessionDto } from '../payments/kustom/dto/kustom-checkout.dto';
import type { KustomCheckoutService } from '../payments/kustom/kustom-checkout.service';
import type { AbAttributionPort } from '../../common/ports/ab-attribution.port';

// A/B experiments (M181) on the order path. The optional `ab` body field of
// a checkout names the visitor and the experiments it saw. It may decide
// which variant an order is reported under, and NOTHING else: these specs
// pin that the priced order (lines, totals, tax, commission, payment state)
// is byte for byte the same with and without it, and that the hook can
// neither delay nor fail the HTTP answer.

const STORE_ID = 's1';
const CREATOR_ID = 'c1';
const AB = {
  vid: 'abcdefghijklmnopqrstuv',
  experiments: ['e0000000-0000-4000-8000-000000000001'],
};

const settle = async () => {
  for (let i = 0; i < 5; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

function portMock(impl?: () => Promise<void>) {
  const fn = () => jest.fn(impl ?? (() => Promise.resolve()));
  return {
    attributeOrder: fn(),
    attributeSession: fn(),
    linkSessionOrder: fn(),
    onOrderPaid: fn(),
  };
}

function buildCreate(port?: ReturnType<typeof portMock>) {
  const product = {
    id: 'p1',
    creator_id: CREATOR_ID,
    provider_id: null,
    status: 'PUBLISHED',
    base_price: 299,
    tax_class_id: null,
    tax_exempt: false,
    track_inventory: false,
    stock_quantity: null,
  };
  const prisma = {
    store: {
      findUnique: jest.fn(() =>
        Promise.resolve({
          id: STORE_ID,
          slug: 'demo',
          store_type: StoreType.INDEPENDENT,
          creator_id: CREATOR_ID,
          currency: 'SEK',
          cod_enabled: true,
          is_active: true,
          language_config: { primary_locale: 'sv' },
          creator: {
            kustom_enabled: false,
            kustom_merchant_id: null,
            kustom_shared_secret: null,
          },
        }),
      ),
    },
    product: { findUnique: jest.fn(() => Promise.resolve(product)) },
    productVariant: { findUnique: jest.fn(() => Promise.resolve(null)) },
    productMarketPrice: { findMany: jest.fn(() => Promise.resolve([])) },
    platformConfig: {
      findFirst: jest.fn(() =>
        Promise.resolve({ default_currency: 'EUR', commission_value: 15 }),
      ),
    },
    customer: {
      findUnique: jest.fn(() =>
        Promise.resolve({ id: 'cust1', user_id: 'u1' }),
      ),
    },
    address: {
      findUnique: jest.fn(() =>
        Promise.resolve({
          id: 'a1',
          country_code: 'SE',
          state: null,
          postal_code: '11123',
        }),
      ),
    },
    order: {
      create: jest.fn(({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({
          id: 'o1',
          ...data,
          items: [],
          timeline: [],
          address: {},
        }),
      ),
    },
    orderCommission: {
      create: jest.fn((_args: Record<string, unknown>) => Promise.resolve({})),
    },
    productCustomField: { findMany: jest.fn(() => Promise.resolve([])) },
  };
  const shipping = {
    quoteForItems: jest.fn(() =>
      Promise.resolve({
        available: true,
        methods: [
          {
            id: 'std',
            name: 'Standard',
            type: 'STANDARD',
            cost: 49,
            estimated_days: { min: 2, max: 5 },
            free_shipping: false,
          },
        ],
      }),
    ),
  };
  const tax = {
    contextFor: jest.fn(() => Promise.resolve({ pricingMode: 'INCLUSIVE' })),
    loadTaxData: jest.fn(() => Promise.resolve({})),
    computeTaxes: jest.fn(
      (input: {
        lines: { amount: number }[];
        shipping_cost: number;
        discount_amount: number;
      }) => {
        const total =
          input.lines.reduce((s, l) => s + l.amount, 0) +
          input.shipping_cost -
          input.discount_amount;
        // 25 % included in the price.
        const taxTotal = Math.round((total - total / 1.25) * 100) / 100;
        return {
          items: input.lines.map((l) => ({
            tax_rate_bp: 2500,
            tax_amount: Math.round((l.amount - l.amount / 1.25) * 100) / 100,
            tax_class_key: 'standard',
          })),
          headline_rate_bp: 2500,
          tax_total: taxTotal,
          tax_lines: [{ rate_bp: 2500, amount: taxTotal }],
          tax_pricing_mode: 'INCLUSIVE',
          tax_basis_country: 'SE',
          shipping_tax_amount: 9.8,
          shipping_tax_rate_bp: 2500,
          total,
          display_mode: 'incl',
          net_items: total - taxTotal,
          net_shipping: 39.2,
          net_total: total - taxTotal,
        };
      },
    ),
  };
  const storeApps = {
    isEnabled: jest.fn(() => Promise.resolve(false)),
    getSettings: jest.fn(() => Promise.resolve(null)),
  };
  const mail = { dispatchOrderEmail: jest.fn(() => Promise.resolve()) };
  const service = new OrdersService(
    prisma as unknown as PrismaService,
    { validateCoupon: jest.fn() } as unknown as PromotionsService,
    shipping as unknown as ShippingService,
    mail as unknown as MailService,
    tax as unknown as TaxService,
    {
      resolve: jest.fn(() => Promise.resolve(null)),
    } as unknown as MarketsContextService,
    new MarketPricingService(prisma as unknown as PrismaService),
    { get: () => 'https://stores.platform.test' } as unknown as ConfigService,
    new B2bService(storeApps as unknown as StoreAppsService),
    ...personalizationCoreArgs(prisma),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    port as unknown as AbAttributionPort | undefined,
  );
  return { service, prisma, tax, shipping };
}

const lines = [{ product_id: 'p1', variant_id: null, quantity: 2 }];

/** Everything the creation wrote and priced, for one checkout body. */
async function place(
  body: Record<string, unknown>,
  port?: ReturnType<typeof portMock>,
) {
  const { service, prisma, tax, shipping } = buildCreate(port);
  const answer = await service.create(
    'u1',
    {
      address_id: 'a1',
      store_id: STORE_ID,
      ...body,
    } as unknown as CreateOrderDto,
    { lines },
  );
  // The only two values that differ between ANY two orders: the random
  // order number and the creation time.
  const stable = <T extends Record<string, unknown>>(row: T): T => ({
    ...row,
    order_number: 'ORD',
    created_at: 'now',
  });
  return {
    answer: stable(answer as Record<string, unknown>),
    orderData: stable(
      (
        prisma.order.create.mock.calls[0] as unknown as [
          { data: Record<string, unknown> },
        ]
      )[0].data,
    ),
    commission: prisma.orderCommission.create.mock.calls,
    taxInput: tax.computeTaxes.mock.calls,
    shippingInput: shipping.quoteForItems.mock.calls,
  };
}

describe('order creation is identical with and without an experiment', () => {
  for (const method of ['STRIPE', 'COD'] as const) {
    it(`${method}: same order row, totals, tax and commission`, async () => {
      const plain = await place({ payment_method: method });
      const port = portMock();
      const withAb = await place({ payment_method: method, ab: AB }, port);
      const forged = await place(
        {
          payment_method: method,
          ab: { ...AB, variant: 'B', total: 1, discount: 100, price: 0 },
        },
        port,
      );

      for (const other of [withAb, forged]) {
        expect(other.orderData).toEqual(plain.orderData);
        expect(other.commission).toEqual(plain.commission);
        expect(other.taxInput).toEqual(plain.taxInput);
        expect(other.shippingInput).toEqual(plain.shippingInput);
        expect(other.answer).toEqual(plain.answer);
      }
      // The pinned numbers themselves: 2 x 299 + 49 shipping, 25 % included.
      expect(Number(withAb.orderData.total)).toBe(647);
      expect(Number(withAb.orderData.shipping_cost)).toBe(49);
      expect(Number(withAb.orderData.tax_amount)).toBe(129.4);
      expect(withAb.orderData.currency).toBe('SEK');
      expect(withAb.orderData.payment_method).toBe(method);
      // Nothing of the field reaches the stored order.
      expect(JSON.stringify(withAb.orderData)).not.toContain(AB.vid);
      expect(JSON.stringify(forged.orderData)).not.toContain('experiments');
      expect('ab' in withAb.orderData).toBe(false);
      // The service itself never calls the hooks at creation: the controller
      // does, after the order exists.
      expect(port.attributeOrder).not.toHaveBeenCalled();
      expect(port.onOrderPaid).not.toHaveBeenCalled();
    });
  }
});

describe('the `ab` body field of the three checkout bodies', () => {
  const opts = { whitelist: true, forbidNonWhitelisted: true };
  async function abErrors(
    dto: new () => object,
    ab: unknown,
  ): Promise<string[]> {
    const errors = await validate(plainToInstance(dto, { ab }), opts);
    return errors.filter((e) => e.property === 'ab').map((e) => e.property);
  }

  const bodies: Array<new () => { ab?: unknown }> = [
    CreateOrderDto,
    GuestOrderDto,
    CreateKustomCheckoutSessionDto,
  ];
  for (const dto of bodies) {
    it(`${dto.name}: optional, any object passes (it is cleaned later), a non-object is dropped`, async () => {
      expect(await abErrors(dto, undefined)).toEqual([]);
      expect(await abErrors(dto, AB)).toEqual([]);
      // Unknown or malformed content never blocks a checkout.
      expect(await abErrors(dto, {})).toEqual([]);
      expect(
        await abErrors(dto, { vid: 7, experiments: 'x', variant: 'B' }),
      ).toEqual([]);
      // An analytics field can never fail a checkout: a value that is not
      // a plain object is removed before validation.
      for (const bad of ['B', 12, true, ['x'], null]) {
        expect(await abErrors(dto, bad)).toEqual([]);
        expect(plainToInstance(dto, { ab: bad } as object).ab).toBeUndefined();
      }
      expect(plainToInstance(dto, { ab: AB } as object).ab).toEqual(AB);
    });
  }

  it('CreateOrderDto: a body without the field validates exactly as before', async () => {
    const base = { address_id: 'a1', store_id: STORE_ID };
    expect(await validate(plainToInstance(CreateOrderDto, base), opts)).toEqual(
      [],
    );
    expect(
      await validate(
        plainToInstance(CreateOrderDto, { ...base, ab: AB }),
        opts,
      ),
    ).toEqual([]);
  });
});

describe('controllers: the hook fires after creation and never touches the answer', () => {
  const gate = {
    preLiveCheck: () => undefined,
  } as unknown as StorefrontGateService;
  const meta = { ip: '203.0.113.7', userAgent: 'Mozilla/5.0' };

  it('POST /orders: same promise back, same service arguments, hook called with the new order id', async () => {
    const order = { id: 'o1', total: 647 };
    const create = jest.fn((..._args: unknown[]) => Promise.resolve(order));
    const port = portMock();
    const withPort = new OrdersController(
      { create } as unknown as OrdersService,
      gate,
      port as unknown as AbAttributionPort,
    );
    const without = new OrdersController(
      { create } as unknown as OrdersService,
      gate,
    );
    const dto = {
      address_id: 'a1',
      store_id: STORE_ID,
      ab: AB,
    } as CreateOrderDto;

    const promise = withPort.create('u1', dto, meta);
    // The very promise of the service, not a wrapper.
    expect(promise).toBe(create.mock.results[0].value);
    await expect(promise).resolves.toBe(order);
    await expect(without.create('u1', dto, meta)).resolves.toBe(order);
    // Both controllers called the service with the same arguments.
    expect(create.mock.calls[1]).toEqual(create.mock.calls[0]);
    expect(create.mock.calls[0]).toEqual(['u1', dto, {}]);
    await settle();
    expect(port.attributeOrder).toHaveBeenCalledTimes(1);
    expect(port.attributeOrder).toHaveBeenCalledWith('o1', AB);
  });

  it('POST /orders: no `ab` field, no hook', async () => {
    const create = jest.fn((..._args: unknown[]) =>
      Promise.resolve({ id: 'o1' }),
    );
    const port = portMock();
    const controller = new OrdersController(
      { create } as unknown as OrdersService,
      gate,
      port as unknown as AbAttributionPort,
    );
    await controller.create(
      'u1',
      { address_id: 'a1', store_id: STORE_ID } as CreateOrderDto,
      meta,
    );
    await settle();
    expect(port.attributeOrder).not.toHaveBeenCalled();
  });

  it('POST /orders: a failed creation fails exactly as before and attributes nothing', async () => {
    const failure = new Error('out of stock');
    const create = jest.fn((..._args: unknown[]) => Promise.reject(failure));
    const port = portMock();
    const controller = new OrdersController(
      { create } as unknown as OrdersService,
      gate,
      port as unknown as AbAttributionPort,
    );
    await expect(
      controller.create(
        'u1',
        { address_id: 'a1', store_id: STORE_ID, ab: AB } as CreateOrderDto,
        meta,
      ),
    ).rejects.toBe(failure);
    await settle();
    expect(port.attributeOrder).not.toHaveBeenCalled();
  });

  it('POST /orders: a rejecting, throwing or hanging hook changes nothing', async () => {
    const order = { id: 'o1', total: 647 };
    for (const impl of [
      () => Promise.reject(new Error('down')),
      () => {
        throw new Error('sync failure');
      },
      () => new Promise<void>(() => undefined),
    ]) {
      const port = portMock(impl);
      const controller = new OrdersController(
        {
          create: jest.fn(() => Promise.resolve(order)),
        } as unknown as OrdersService,
        gate,
        port as unknown as AbAttributionPort,
      );
      await expect(
        controller.create(
          'u1',
          { address_id: 'a1', store_id: STORE_ID, ab: AB } as CreateOrderDto,
          meta,
        ),
      ).resolves.toBe(order);
      await settle();
      expect(port.attributeOrder).toHaveBeenCalledTimes(1);
    }
  });

  it('POST /orders/guest: hook called with the id of the placed order', async () => {
    const placed = { order: { id: 'o7', total: 647 }, token: 't' };
    const place = jest.fn((..._args: unknown[]) => Promise.resolve(placed));
    const port = portMock();
    const controller = new OrdersGuestController(
      { place } as unknown as GuestOrderService,
      gate,
      port as unknown as AbAttributionPort,
    );
    const bare = new OrdersGuestController(
      { place } as unknown as GuestOrderService,
      gate,
    );
    const dto = { store_id: STORE_ID, ab: AB } as unknown as GuestOrderDto;
    const promise = controller.place(dto, meta);
    expect(promise).toBe(place.mock.results[0].value);
    await expect(promise).resolves.toBe(placed);
    await expect(bare.place(dto, meta)).resolves.toBe(placed);
    expect(place.mock.calls[1]).toEqual(place.mock.calls[0]);
    await settle();
    expect(port.attributeOrder).toHaveBeenCalledTimes(1);
    expect(port.attributeOrder).toHaveBeenCalledWith('o7', AB);

    port.attributeOrder.mockClear();
    await controller.place(
      { store_id: STORE_ID } as unknown as GuestOrderDto,
      meta,
    );
    await settle();
    expect(port.attributeOrder).not.toHaveBeenCalled();
  });

  it('POST /payments/kustom/checkout/session: hook called with the session id; the answer is untouched', async () => {
    const session = { session_id: 'ks1', html_snippet: '<div/>', total: 647 };
    const createSession = jest.fn((..._args: unknown[]) =>
      Promise.resolve(session),
    );
    const port = portMock();
    const controller = new KustomCheckoutController(
      { createSession } as unknown as KustomCheckoutService,
      port as unknown as AbAttributionPort,
    );
    const bare = new KustomCheckoutController({
      createSession,
    } as unknown as KustomCheckoutService);
    const req = { headers: {}, ip: '203.0.113.7' } as never;
    const dto = {
      store_id: STORE_ID,
      ab: AB,
    } as unknown as CreateKustomCheckoutSessionDto;

    const promise = controller.createSession(req, dto);
    expect(promise).toBe(createSession.mock.results[0].value);
    await expect(promise).resolves.toBe(session);
    await expect(bare.createSession(req, dto)).resolves.toBe(session);
    expect(createSession.mock.calls[1]).toEqual(createSession.mock.calls[0]);
    await settle();
    expect(port.attributeSession).toHaveBeenCalledTimes(1);
    expect(port.attributeSession).toHaveBeenCalledWith('ks1', AB);
    expect(port.attributeOrder).not.toHaveBeenCalled();
  });
});
