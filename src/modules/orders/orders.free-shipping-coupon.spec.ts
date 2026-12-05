import { ConfigService } from '@nestjs/config';
import { StoreType } from '@prisma/client';
import { OrdersService } from './orders.service';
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
import type { CreateOrderDto } from './dto/order.dto';

// M182: the money path of a FREE_SHIPPING coupon, with the real
// PromotionsService and the real tax engine (only the database and the
// shipping quote are doubles). Store: INDEPENDENT, SEK, VAT SE 25 % that
// also applies to shipping. p1 costs 300, p2 100; delivery 49, pickup 0.
// The coupon removes the shipping and its tax, never touches the lines.

const STORE_ID = 's1';
const CREATOR_ID = 'c1';

type Row = Record<string, unknown>;

const product = (id: string, base_price: number): Row => ({
  id,
  creator_id: CREATOR_ID,
  provider_id: null,
  status: 'PUBLISHED',
  base_price,
  tax_class_id: null,
  tax_exempt: false,
  track_inventory: false,
  stock_quantity: null,
});

const PRODUCTS: Record<string, Row> = {
  p1: product('p1', 300),
  p2: product('p2', 100),
};

const METHODS = [
  {
    id: 'std',
    name: 'Standard',
    type: 'STANDARD',
    cost: 49,
    estimated_days: { min: 2, max: 5 },
    free_shipping: false,
  },
  {
    id: 'pickup',
    name: 'Pickup',
    type: 'PICKUP',
    cost: 0,
    estimated_days: null,
    free_shipping: true,
  },
];

const freeShipping = (over: Row = {}): Row => ({
  id: 'fs1',
  coupon_code: 'FRIFRAKT',
  creator_id: CREATOR_ID,
  provider_id: null,
  type: 'FREE_SHIPPING',
  level: 'CREATOR_TO_CUSTOMER',
  value: 0,
  conditions: {},
  status: 'ACTIVE',
  starts_at: new Date(Date.now() - 1000),
  expires_at: null,
  usage_limit: null,
  usage_count: 0,
  ...over,
});

function build(
  promoRow: Row,
  opts: { pricingMode?: 'INCLUSIVE' | 'EXCLUSIVE' } = {},
) {
  const usages: Row[] = [];
  const prisma = {
    store: {
      findUnique: jest.fn(() =>
        Promise.resolve({
          id: STORE_ID,
          slug: 'shop-a',
          store_type: StoreType.INDEPENDENT,
          creator_id: CREATOR_ID,
          currency: 'SEK',
          cod_enabled: true,
          is_active: true,
          tax_pricing_mode: opts.pricingMode ?? 'INCLUSIVE',
          tax_basis: 'SHIPPING',
          tax_country: 'SE',
          oss_registered: false,
          use_platform_tax_rates: true,
          shipping_tax_class_id: null,
          display_prices_incl_tax: true,
          language_config: { primary_locale: 'sv' },
          creator: {
            kustom_enabled: false,
            kustom_merchant_id: null,
            kustom_shared_secret: null,
          },
        }),
      ),
    },
    product: {
      findUnique: jest.fn(({ where }: { where: { id: string } }) =>
        Promise.resolve(PRODUCTS[where.id] ?? null),
      ),
    },
    productVariant: { findUnique: jest.fn(() => Promise.resolve(null)) },
    productMarketPrice: { findMany: jest.fn(() => Promise.resolve([])) },
    platformConfig: {
      findFirst: jest.fn(() =>
        Promise.resolve({
          default_currency: 'SEK',
          commission_value: 15,
          default_tax_pricing_mode: 'INCLUSIVE',
          platform_tax_country: 'SE',
          platform_oss_registered: false,
        }),
      ),
    },
    taxRate: {
      findMany: jest.fn(() =>
        Promise.resolve([
          {
            id: 'r1',
            store_id: null,
            tax_class_id: 'std',
            country: 'SE',
            region: null,
            postcode_pattern: null,
            rate_bp: 2500,
            label: { en: 'VAT' },
            priority: 0,
            applies_to_shipping: true,
            is_active: true,
          },
        ]),
      ),
    },
    taxClass: {
      findMany: jest.fn(() =>
        Promise.resolve([
          {
            id: 'std',
            store_id: null,
            key: 'standard',
            name: { en: 'Standard' },
            is_default: true,
            sort_order: 0,
          },
        ]),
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
      create: jest.fn(({ data }: { data: Row }) =>
        Promise.resolve({
          id: 'o1',
          ...data,
          items: [],
          timeline: [],
          address: {},
        }),
      ),
    },
    orderCommission: { create: jest.fn(() => Promise.resolve({})) },
    productCustomField: { findMany: jest.fn(() => Promise.resolve([])) },
    promotion: {
      findUnique: jest.fn(
        ({ where }: { where: { id?: string; coupon_code?: string } }) =>
          Promise.resolve(
            where.coupon_code === promoRow.coupon_code ||
              where.id === promoRow.id
              ? promoRow
              : null,
          ),
      ),
      // claimRedemption: conditional increment (usage_count < limit).
      updateMany: jest.fn(
        ({ where }: { where: { usage_count: { lt?: number } } }) => {
          const count = Number(promoRow.usage_count);
          if (where.usage_count.lt === undefined)
            return Promise.resolve({ count: 0 });
          if (count >= where.usage_count.lt)
            return Promise.resolve({ count: 0 });
          promoRow.usage_count = count + 1;
          return Promise.resolve({ count: 1 });
        },
      ),
      // recordUsage of an unlimited code.
      update: jest.fn(() => {
        promoRow.usage_count = Number(promoRow.usage_count) + 1;
        return Promise.resolve(promoRow);
      }),
    },
    promotionUsage: {
      create: jest.fn(({ data }: { data: Row }) => {
        usages.push(data);
        return Promise.resolve(data);
      }),
    },
  };
  const markets = { resolve: jest.fn(() => Promise.resolve(null)) };
  const marketPricing = new MarketPricingService(
    prisma as unknown as PrismaService,
  );
  const tax = new TaxService(prisma as unknown as PrismaService);
  const promotions = new PromotionsService(
    prisma as unknown as PrismaService,
    markets as unknown as MarketsContextService,
    marketPricing,
    tax,
  );
  const shipping = {
    quoteForItems: jest.fn(() =>
      Promise.resolve({
        available: true,
        methods: METHODS.map((m) => ({ ...m })),
      }),
    ),
  };
  const storeApps = {
    isEnabled: jest.fn(() => Promise.resolve(false)),
    getSettings: jest.fn(() => Promise.resolve(null)),
  };
  const service = new OrdersService(
    prisma as unknown as PrismaService,
    promotions,
    shipping as unknown as ShippingService,
    {
      dispatchOrderEmail: jest.fn(() => Promise.resolve()),
    } as unknown as MailService,
    tax,
    markets as unknown as MarketsContextService,
    marketPricing,
    {
      get: () => 'https://stores.platform.test',
    } as unknown as ConfigService,
    new B2bService(storeApps as unknown as StoreAppsService),
    ...personalizationCoreArgs(prisma),
  );
  const quote = (
    lines: Row[],
    extra: { couponCode?: string; shippingMethodId?: string } = {},
  ) =>
    service.quoteLines(STORE_ID, lines as never, {
      countryCode: 'SE',
      // The delivery method, unless a test picks another one (the default
      // would be the cheapest, i.e. the free pickup).
      shippingMethodId: 'std',
      ...extra,
    });
  const place = (lines: Row[], dto: Partial<CreateOrderDto> = {}) =>
    service.create(
      'u1',
      {
        address_id: 'a1',
        store_id: STORE_ID,
        payment_method: 'COD',
        shipping_method_id: 'std',
        ...dto,
      } as CreateOrderDto,
      { lines } as never,
    );
  const orderData = (call = 0) =>
    (prisma.order.create.mock.calls[call] as unknown as [{ data: Row }])[0]
      .data;
  return { service, prisma, quote, place, orderData, usages, promoRow };
}

const line = (product_id: string, quantity = 1): Row => ({
  product_id,
  variant_id: null,
  quantity,
});

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (err) {
    const res = (err as { getResponse?: () => unknown }).getResponse?.();
    return (res as { code?: string } | undefined)?.code ?? String(err);
  }
  return 'NO_ERROR';
};

describe('order quote with a FREE_SHIPPING coupon (M182)', () => {
  it('baseline without the coupon: shipping and its tax are charged', async () => {
    const { quote } = build(freeShipping());
    const q = await quote([line('p1')]);
    expect(q).toMatchObject({
      subtotal: 300,
      shipping_cost: 49,
      discount_amount: 0,
      total: 349,
      shipping_tax_amount: 9.8,
      tax_total: 69.8,
      coupon: null,
    });
  });

  it('removes the shipping and its tax, and leaves the lines alone', async () => {
    const { quote } = build(freeShipping());
    const q = await quote([line('p1')], { couponCode: 'FRIFRAKT' });
    expect(q).toMatchObject({
      subtotal: 300,
      shipping_cost: 0,
      discount_amount: 0,
      total: 300,
      shipping_tax_amount: 0,
      // 300 incl. 25 % VAT: the line tax only.
      tax_total: 60,
      tax_amount: 60,
      shipping_method_id: 'std',
    });
    expect(q.items[0]).toMatchObject({ total_price: 300, tax_amount: 60 });
    expect(q.coupon).toMatchObject({
      promotion_id: 'fs1',
      type: 'FREE_SHIPPING',
      free_shipping: true,
      discount_amount: 0,
    });
    // The parts add up to the total (nothing of the shipping is left).
    expect(q.subtotal + q.shipping_cost - q.discount_amount).toBe(q.total);
  });

  it('tax added on top (EXCLUSIVE): no shipping tax remains either', async () => {
    const without = await build(freeShipping(), {
      pricingMode: 'EXCLUSIVE',
    }).quote([line('p1')]);
    expect(without).toMatchObject({
      shipping_cost: 49,
      shipping_tax_amount: 12.25,
      tax_total: 87.25,
      total: 436.25,
    });
    const q = await build(freeShipping(), { pricingMode: 'EXCLUSIVE' }).quote(
      [line('p1')],
      { couponCode: 'FRIFRAKT' },
    );
    expect(q).toMatchObject({
      shipping_cost: 0,
      discount_amount: 0,
      shipping_tax_amount: 0,
      tax_total: 75,
      total: 375,
    });
  });

  it('a pickup method stays the chosen method and stays free', async () => {
    const { quote } = build(freeShipping());
    const q = await quote([line('p1')], {
      couponCode: 'FRIFRAKT',
      shippingMethodId: 'pickup',
    });
    expect(q).toMatchObject({
      shipping_cost: 0,
      total: 300,
      shipping_method_id: 'pickup',
      shipping_method_type: 'PICKUP',
      shipping_tax_amount: 0,
    });
  });

  it('targeted: free with the targeted product in the cart, whole order', async () => {
    const { quote } = build(
      freeShipping({ conditions: { product_ids: ['p1'] } }),
    );
    const q = await quote([line('p2', 2), line('p1')], {
      couponCode: 'FRIFRAKT',
    });
    expect(q).toMatchObject({
      subtotal: 500,
      shipping_cost: 0,
      discount_amount: 0,
      total: 500,
      shipping_tax_amount: 0,
    });
  });

  it('targeted: refused when the targeted product is not in the cart', async () => {
    const { quote } = build(
      freeShipping({ conditions: { product_ids: ['p1'] } }),
    );
    expect(await codeOf(quote([line('p2')], { couponCode: 'FRIFRAKT' }))).toBe(
      'PROMOTION_COUPON_NOT_APPLICABLE',
    );
  });

  it('minimum amount, expiry and an unknown code are refused', async () => {
    expect(
      await codeOf(
        build(freeShipping({ conditions: { min_amount: 500 } })).quote(
          [line('p1')],
          { couponCode: 'FRIFRAKT' },
        ),
      ),
    ).toBe('PROMOTION_COUPON_MIN_AMOUNT');
    expect(
      await codeOf(
        build(freeShipping({ expires_at: new Date(Date.now() - 1000) })).quote(
          [line('p1')],
          { couponCode: 'FRIFRAKT' },
        ),
      ),
    ).toBe('PROMOTION_COUPON_EXPIRED');
    expect(
      await codeOf(
        build(freeShipping()).quote([line('p1')], { couponCode: 'NOPE' }),
      ),
    ).toBe('PROMOTION_COUPON_INVALID');
  });
});

describe('order create with a FREE_SHIPPING coupon (M182)', () => {
  it('stores the order without shipping cost or shipping tax', async () => {
    const { place, orderData } = build(freeShipping());
    await place([line('p1')], { coupon_code: 'FRIFRAKT' });
    expect(orderData()).toMatchObject({
      subtotal: 300,
      shipping_cost: 0,
      discount_amount: 0,
      total: 300,
      shipping_tax_amount: 0,
      tax_amount: 60,
      shipping_method_id: 'std',
    });
  });

  it('the same order without the code pays the shipping', async () => {
    const { place, orderData, usages } = build(freeShipping());
    await place([line('p1')]);
    expect(orderData()).toMatchObject({
      shipping_cost: 49,
      total: 349,
      shipping_tax_amount: 9.8,
    });
    expect(usages).toEqual([]);
  });

  it('an unlimited code is counted once, with a usage row of 0', async () => {
    const { place, usages, promoRow, prisma } = build(freeShipping());
    await place([line('p1')], { coupon_code: 'FRIFRAKT' });
    expect(promoRow.usage_count).toBe(1);
    expect(prisma.promotion.updateMany).not.toHaveBeenCalled();
    expect(usages).toEqual([
      {
        promotion_id: 'fs1',
        order_id: 'o1',
        user_id: 'u1',
        discount_amount: 0,
      },
    ]);
  });

  it('a limited code is claimed once per order and then runs out', async () => {
    const { place, usages, promoRow, prisma, orderData } = build(
      freeShipping({ usage_limit: 1 }),
    );
    await place([line('p1')], { coupon_code: 'FRIFRAKT' });
    // Claimed by the conditional increment only (not counted twice).
    expect(promoRow.usage_count).toBe(1);
    expect(prisma.promotion.update).not.toHaveBeenCalled();
    expect(usages).toHaveLength(1);
    expect(orderData().shipping_cost).toBe(0);

    expect(await codeOf(place([line('p1')], { coupon_code: 'FRIFRAKT' }))).toBe(
      'PROMOTION_COUPON_USAGE_LIMIT_REACHED',
    );
    expect(prisma.order.create).toHaveBeenCalledTimes(1);
    expect(promoRow.usage_count).toBe(1);
  });

  it('shipping already free (pickup): the code is not spent', async () => {
    const { place, usages, promoRow, prisma, orderData } = build(
      freeShipping({ usage_limit: 1 }),
    );
    await place([line('p1')], {
      coupon_code: 'FRIFRAKT',
      shipping_method_id: 'pickup',
    });
    expect(orderData()).toMatchObject({ shipping_cost: 0, total: 300 });
    expect(promoRow.usage_count).toBe(0);
    expect(prisma.promotion.updateMany).not.toHaveBeenCalled();
    expect(prisma.promotion.update).not.toHaveBeenCalled();
    expect(usages).toEqual([]);

    // The single slot is still there for an order that pays shipping.
    await place([line('p1')], { coupon_code: 'FRIFRAKT' });
    expect(promoRow.usage_count).toBe(1);
    expect(usages).toHaveLength(1);
  });

  it('a lower-case code finds the stored upper-case code', async () => {
    const { place, orderData, usages } = build(freeShipping());
    await place([line('p1')], { coupon_code: 'frifrakt' });
    expect(orderData()).toMatchObject({ shipping_cost: 0, total: 300 });
    expect(usages).toHaveLength(1);
  });
});
