import 'reflect-metadata';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { PromotionsService, normalizeCouponCode } from './promotions.service';
import { CreatePromotionDto, UpdatePromotionDto } from './dto/promotion.dto';
import { MarketPricingService } from '../markets/market-pricing.service';
import { TaxService } from '../taxes/tax.service';

// M182: a FREE_SHIPPING promotion that carries a coupon code. It is created
// and edited with its code, and validates under the same rules as any coupon
// (store scope, dates, usage limit, minimums, product targeting) with no
// line discount and free_shipping: true.

type Row = Record<string, unknown>;

const freeShipping = (over: Row = {}): Row => ({
  id: 'fs1',
  coupon_code: 'FRIFRAKT',
  creator_id: 'c1',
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

function build(rows: Row[] = [], storeType = 'INDEPENDENT') {
  const byCode = (code: string) =>
    rows.find((r) => r.coupon_code === code) ?? null;
  const byId = (id: string) => rows.find((r) => r.id === id) ?? null;
  const prisma = {
    promotion: {
      findUnique: jest.fn(
        ({ where }: { where: { id?: string; coupon_code?: string } }) =>
          Promise.resolve(
            where.coupon_code !== undefined
              ? byCode(where.coupon_code)
              : byId(where.id ?? ''),
          ),
      ),
      create: jest.fn(({ data }: { data: Row }) =>
        Promise.resolve({ id: 'new1', translations: [], ...data }),
      ),
      update: jest.fn(({ where, data }: { where: { id: string }; data: Row }) =>
        Promise.resolve({ ...byId(where.id), ...data, translations: [] }),
      ),
      updateMany: jest.fn(
        ({
          where,
        }: {
          where: { id: string; usage_count: { lt?: number; gt?: number } };
        }) => {
          const row = byId(where.id);
          if (!row) return Promise.resolve({ count: 0 });
          const count = Number(row.usage_count);
          if (where.usage_count.lt !== undefined) {
            if (count >= where.usage_count.lt)
              return Promise.resolve({ count: 0 });
            row.usage_count = count + 1;
          } else {
            if (count <= 0) return Promise.resolve({ count: 0 });
            row.usage_count = count - 1;
          }
          return Promise.resolve({ count: 1 });
        },
      ),
    },
    promotionUsage: { create: jest.fn(() => Promise.resolve({})) },
    promotionTranslation: {
      deleteMany: jest.fn(() => Promise.resolve({ count: 0 })),
    },
    creator: {
      findUnique: jest.fn(() => Promise.resolve({ id: 'c1', user_id: 'u1' })),
    },
    store: {
      findUnique: jest.fn(
        ({ where }: { where: { id?: string; creator_id?: string } }) =>
          Promise.resolve(
            where.id === 's1' || where.creator_id === 'c1'
              ? { id: 's1', creator_id: 'c1', store_type: storeType }
              : { id: where.id, creator_id: 'c2', store_type: 'INDEPENDENT' },
          ),
      ),
    },
  };
  const service = new PromotionsService(
    prisma as never,
    { resolve: () => Promise.resolve(null) } as never,
    new MarketPricingService({} as never),
    new TaxService(prisma as never),
  );
  return { service, prisma };
}

const createDto = (over: Row = {}) =>
  ({
    type: 'FREE_SHIPPING',
    level: 'CREATOR_TO_CUSTOMER',
    value: 0,
    coupon_code: 'FRIFRAKT',
    starts_at: '2026-01-01T00:00:00.000Z',
    ...over,
  }) as unknown as CreatePromotionDto;

const cart = (over: Row = {}) => ({
  coupon_code: 'FRIFRAKT',
  store_id: 's1',
  subtotal: 300,
  item_count: 1,
  product_ids: ['p1'],
  line_totals: [{ product_id: 'p1', amount: 300 }],
  ...over,
});

const errorCode = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (err) {
    if (err instanceof BadRequestException || err instanceof ConflictException)
      return (err.getResponse() as { code: string }).code;
    throw err;
  }
  return 'NO_ERROR';
};

describe('normalizeCouponCode', () => {
  it('removes whitespace and upper-cases', () => {
    expect(normalizeCouponCode('  fri frakt\t')).toBe('FRIFRAKT');
    expect(normalizeCouponCode('Sommar26')).toBe('SOMMAR26');
  });

  it('blank or missing is no code', () => {
    expect(normalizeCouponCode('')).toBeNull();
    expect(normalizeCouponCode('   ')).toBeNull();
    expect(normalizeCouponCode(undefined)).toBeNull();
    expect(normalizeCouponCode(null)).toBeNull();
  });
});

describe('promotion DTOs (M182)', () => {
  it('create accepts FREE_SHIPPING with value 0 and a code', async () => {
    const dto = plainToInstance(CreatePromotionDto, createDto());
    expect(
      await validate(dto, { whitelist: true, forbidNonWhitelisted: true }),
    ).toEqual([]);
  });

  it('update accepts coupon_code', async () => {
    const dto = plainToInstance(UpdatePromotionDto, {
      coupon_code: 'FRIFRAKT',
    });
    expect(
      await validate(dto, { whitelist: true, forbidNonWhitelisted: true }),
    ).toEqual([]);
  });
});

describe('PromotionsService.create (M182)', () => {
  it('stores a FREE_SHIPPING promotion with its normalised code', async () => {
    const { service, prisma } = build();
    await service.create(
      'u1',
      UserRole.CREATOR,
      createDto({ coupon_code: ' fri frakt ' }),
    );
    expect(prisma.promotion.create.mock.calls[0][0].data).toMatchObject({
      type: 'FREE_SHIPPING',
      value: 0,
      coupon_code: 'FRIFRAKT',
      creator_id: 'c1',
    });
  });

  it.each([undefined, '', '   '])(
    'refuses a customer FREE_SHIPPING promotion without a code (%p)',
    async (code) => {
      const { service, prisma } = build();
      expect(
        await errorCode(
          service.create(
            'u1',
            UserRole.CREATOR,
            createDto({ coupon_code: code }),
          ),
        ),
      ).toBe('PROMOTION_FREE_SHIPPING_CODE_REQUIRED');
      expect(prisma.promotion.create).not.toHaveBeenCalled();
    },
  );

  it('a blank code on another type is stored as no code', async () => {
    const { service, prisma } = build();
    await service.create(
      'u1',
      UserRole.CREATOR,
      createDto({ type: 'PERCENTAGE', value: 10, coupon_code: ' ' }),
    );
    expect(prisma.promotion.create.mock.calls[0][0].data).not.toHaveProperty(
      'coupon_code',
    );
  });

  it('normalises a COUPON code the same way', async () => {
    const { service, prisma } = build();
    await service.create(
      'u1',
      UserRole.CREATOR,
      createDto({ type: 'COUPON', value: 10, coupon_code: 'sale 10' }),
    );
    expect(prisma.promotion.create.mock.calls[0][0].data.coupon_code).toBe(
      'SALE10',
    );
  });

  it('answers 409 PROMOTION_COUPON_CODE_TAKEN for a code in use', async () => {
    const { service, prisma } = build();
    prisma.promotion.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
      }),
    );
    expect(
      await errorCode(service.create('u1', UserRole.CREATOR, createDto())),
    ).toBe('PROMOTION_COUPON_CODE_TAKEN');
  });
});

describe('PromotionsService.update (M182)', () => {
  it('a FREE_SHIPPING row stored without a code stays editable', async () => {
    const { service, prisma } = build([freeShipping({ coupon_code: null })]);
    await service.update(
      'fs1',
      { status: 'PAUSED' } as unknown as UpdatePromotionDto,
      'u1',
      UserRole.CREATOR,
    );
    const data = prisma.promotion.update.mock.calls[0][0].data;
    expect(data).toEqual({ status: 'PAUSED' });
  });

  it('gives a codeless FREE_SHIPPING row its (normalised) code', async () => {
    const { service, prisma } = build([freeShipping({ coupon_code: null })]);
    await service.update(
      'fs1',
      { coupon_code: ' fri frakt ' },
      'u1',
      UserRole.CREATOR,
    );
    expect(prisma.promotion.update.mock.calls[0][0].data).toEqual({
      coupon_code: 'FRIFRAKT',
    });
  });

  it('a blank code leaves the stored code as it is', async () => {
    const { service, prisma } = build([freeShipping()]);
    await service.update('fs1', { coupon_code: '' }, 'u1', UserRole.CREATOR);
    expect(prisma.promotion.update.mock.calls[0][0].data).toEqual({});
  });

  it('refuses a code another promotion uses, before writing anything', async () => {
    const { service, prisma } = build([
      freeShipping({ coupon_code: null }),
      freeShipping({ id: 'other', coupon_code: 'TAKEN' }),
    ]);
    expect(
      await errorCode(
        service.update(
          'fs1',
          { coupon_code: 'taken', translations: [] },
          'u1',
          UserRole.CREATOR,
        ),
      ),
    ).toBe('PROMOTION_COUPON_CODE_TAKEN');
    expect(prisma.promotionTranslation.deleteMany).not.toHaveBeenCalled();
    expect(prisma.promotion.update).not.toHaveBeenCalled();
  });
});

describe('validateCoupon: FREE_SHIPPING coupon (M182)', () => {
  it('frees the shipping with no line discount', async () => {
    const { service } = build([freeShipping()]);
    await expect(service.validateCoupon(cart())).resolves.toEqual({
      valid: true,
      promotion_id: 'fs1',
      type: 'FREE_SHIPPING',
      value: 0,
      discount_kind: null,
      discount_amount: 0,
      free_shipping: true,
      targeted: false,
      product_ids: [],
      translations: [],
    });
  });

  it('a stored value never becomes a line discount', async () => {
    const { service } = build([freeShipping({ value: 49 })]);
    const r = await service.validateCoupon(cart());
    expect(r.discount_amount).toBe(0);
    expect(r.free_shipping).toBe(true);
  });

  it('targeted: applies when a targeted product is in the cart', async () => {
    const { service } = build([
      freeShipping({ conditions: { product_ids: ['p1'] } }),
    ]);
    const r = await service.validateCoupon(
      cart({
        subtotal: 400,
        item_count: 2,
        product_ids: ['p9', 'p1'],
        line_totals: [
          { product_id: 'p9', amount: 100 },
          { product_id: 'p1', amount: 300 },
        ],
      }),
    );
    expect(r).toMatchObject({
      free_shipping: true,
      discount_amount: 0,
      targeted: true,
      product_ids: ['p1'],
    });
  });

  it('targeted: refused when no targeted product is in the cart', async () => {
    const { service } = build([
      freeShipping({ conditions: { product_ids: ['p1'] } }),
    ]);
    expect(
      await errorCode(
        service.validateCoupon(
          cart({
            product_ids: ['p9'],
            line_totals: [{ product_id: 'p9', amount: 300 }],
          }),
        ),
      ),
    ).toBe('PROMOTION_COUPON_NOT_APPLICABLE');
  });

  it('minimum amount and quantity are enforced', async () => {
    const { service } = build([
      freeShipping({ conditions: { min_amount: 500, min_quantity: 3 } }),
    ]);
    expect(await errorCode(service.validateCoupon(cart()))).toBe(
      'PROMOTION_COUPON_MIN_AMOUNT',
    );
    expect(
      await errorCode(service.validateCoupon(cart({ subtotal: 600 }))),
    ).toBe('PROMOTION_COUPON_MIN_QUANTITY');
    await expect(
      service.validateCoupon(cart({ subtotal: 600, item_count: 3 })),
    ).resolves.toMatchObject({ free_shipping: true });
  });

  it('expired, not started, paused and exhausted codes are refused', async () => {
    const past = new Date(Date.now() - 60_000);
    const future = new Date(Date.now() + 60_000);
    const cases: [Row, string][] = [
      [{ expires_at: past }, 'PROMOTION_COUPON_EXPIRED'],
      [{ starts_at: future }, 'PROMOTION_COUPON_NOT_YET_VALID'],
      [{ status: 'PAUSED' }, 'PROMOTION_COUPON_NOT_ACTIVE'],
      [
        { usage_limit: 2, usage_count: 2 },
        'PROMOTION_COUPON_USAGE_LIMIT_REACHED',
      ],
    ];
    for (const [over, code] of cases) {
      const { service } = build([freeShipping(over)]);
      expect(await errorCode(service.validateCoupon(cart()))).toBe(code);
    }
  });

  it('is refused on a store of another creator', async () => {
    const { service } = build([freeShipping()]);
    expect(
      await errorCode(service.validateCoupon(cart({ store_id: 's2' }))),
    ).toBe('PROMOTION_COUPON_INVALID');
  });

  it('the cart endpoint returns the same result', async () => {
    const { service } = build([freeShipping()]);
    await expect(
      service.validateCouponForCart(cart() as never),
    ).resolves.toMatchObject({
      valid: true,
      free_shipping: true,
      discount_amount: 0,
    });
  });

  it('the link banner preview reports free shipping and no amount', async () => {
    const { service } = build([
      freeShipping({ conditions: { product_ids: ['p1'] } }),
    ]);
    const on = await service.previewCoupon({
      coupon_code: 'FRIFRAKT',
      store_id: 's1',
      product_id: 'p1',
      line_amount: 300,
    });
    expect(on).toMatchObject({
      code: 'FRIFRAKT',
      free_shipping: true,
      applies: true,
      discount_kind: null,
      percent: null,
      amount: null,
      discount_amount: null,
    });
    const off = await service.previewCoupon({
      coupon_code: 'FRIFRAKT',
      store_id: 's1',
      product_id: 'p9',
    });
    expect(off).toMatchObject({ free_shipping: true, applies: false });
  });
});

describe('redemption of a FREE_SHIPPING coupon (M182)', () => {
  it('a limited code is claimed atomically and runs out', async () => {
    const row = freeShipping({ usage_limit: 1 });
    const { service } = build([row]);
    await expect(service.claimRedemption('fs1')).resolves.toBe('reserved');
    expect(row.usage_count).toBe(1);
    await expect(service.claimRedemption('fs1')).resolves.toBe('exhausted');
    expect(await errorCode(service.validateCoupon(cart()))).toBe(
      'PROMOTION_COUPON_USAGE_LIMIT_REACHED',
    );
    await service.releaseRedemption('fs1');
    expect(row.usage_count).toBe(0);
  });

  it('records the usage with a zero discount and counts an unlimited code', async () => {
    const { service, prisma } = build([freeShipping()]);
    await expect(service.claimRedemption('fs1')).resolves.toBe('unlimited');
    await service.recordUsage('fs1', 'o1', 'u1', 0, false);
    expect(prisma.promotionUsage.create).toHaveBeenCalledWith({
      data: {
        promotion_id: 'fs1',
        order_id: 'o1',
        user_id: 'u1',
        discount_amount: 0,
      },
    });
    expect(prisma.promotion.update).toHaveBeenCalledWith({
      where: { id: 'fs1' },
      data: { usage_count: { increment: 1 } },
    });
  });
});

describe('creator free-shipping codes are INDEPENDENT-store only (M182)', () => {
  it('create is refused on a MARKETPLACE store', async () => {
    const { service, prisma } = build([], 'MARKETPLACE');
    expect(
      await errorCode(service.create('u1', UserRole.CREATOR, createDto())),
    ).toBe('PROMOTION_FREE_SHIPPING_INDEPENDENT_ONLY');
    expect(prisma.promotion.create).not.toHaveBeenCalled();
  });

  it('other coupon types are still created on a MARKETPLACE store', async () => {
    const { service, prisma } = build([], 'MARKETPLACE');
    await service.create(
      'u1',
      UserRole.CREATOR,
      createDto({ type: 'COUPON', value: 10, coupon_code: 'SALE10' }),
    );
    expect(prisma.promotion.create).toHaveBeenCalledTimes(1);
  });

  it('a stored row cannot be given a code on a MARKETPLACE store', async () => {
    const { service, prisma } = build(
      [freeShipping({ coupon_code: null })],
      'MARKETPLACE',
    );
    expect(
      await errorCode(
        service.update(
          'fs1',
          { coupon_code: 'FRIFRAKT' },
          'u1',
          UserRole.CREATOR,
        ),
      ),
    ).toBe('PROMOTION_FREE_SHIPPING_INDEPENDENT_ONLY');
    expect(prisma.promotion.update).not.toHaveBeenCalled();
    // It can still be paused.
    await service.update(
      'fs1',
      { status: 'PAUSED' } as unknown as UpdatePromotionDto,
      'u1',
      UserRole.CREATOR,
    );
    expect(prisma.promotion.update).toHaveBeenCalledTimes(1);
  });

  it('an already stored code does not apply on a MARKETPLACE store', async () => {
    const { service } = build([freeShipping()], 'MARKETPLACE');
    expect(await errorCode(service.validateCoupon(cart()))).toBe(
      'PROMOTION_COUPON_INVALID',
    );
    expect(
      await errorCode(
        service.previewCoupon({
          coupon_code: 'FRIFRAKT',
          store_id: 's1',
          product_id: 'p1',
        }),
      ),
    ).toBe('PROMOTION_COUPON_INVALID');
  });

  it('a discount coupon of the creator still applies there', async () => {
    const { service } = build(
      [freeShipping({ type: 'COUPON', value: 10 })],
      'MARKETPLACE',
    );
    await expect(
      service.validateCoupon(cart({ line_totals: undefined })),
    ).resolves.toMatchObject({ valid: true, free_shipping: false });
  });
});

describe('coupon lookup is case-insensitive for stored upper-case codes', () => {
  it.each(['frifrakt', 'FriFrakt', ' fri frakt '])(
    'finds %p',
    async (typed) => {
      const { service } = build([freeShipping()]);
      await expect(
        service.validateCoupon(cart({ coupon_code: typed })),
      ).resolves.toMatchObject({ promotion_id: 'fs1', free_shipping: true });
    },
  );

  it('a legacy mixed-case code still matches exactly as typed', async () => {
    const { service } = build([freeShipping({ coupon_code: 'Sommar' })]);
    await expect(
      service.validateCoupon(cart({ coupon_code: 'Sommar' })),
    ).resolves.toMatchObject({ promotion_id: 'fs1' });
  });

  it('an unknown code stays invalid', async () => {
    const { service } = build([freeShipping()]);
    expect(
      await errorCode(service.validateCoupon(cart({ coupon_code: 'nope' }))),
    ).toBe('PROMOTION_COUPON_INVALID');
  });
});

// M182b: the owner's name and description per locale travel with the three
// answers that already require the code, so the storefront can show them.
describe('coupon translations in the code-gated answers (M182b)', () => {
  // Stored out of order, with the columns the answer must not carry.
  const rows = [
    {
      id: 't2',
      promotion_id: 'fs1',
      locale: 'sv',
      title: 'Fri frakt',
      description: null,
    },
    {
      id: 't1',
      promotion_id: 'fs1',
      locale: 'en',
      title: 'Free delivery',
      description: 'On every order this week',
    },
  ];
  const expected = [
    {
      locale: 'en',
      title: 'Free delivery',
      description: 'On every order this week',
    },
    { locale: 'sv', title: 'Fri frakt', description: null },
  ];
  const previewDto = {
    coupon_code: 'FRIFRAKT',
    store_id: 's1',
    product_id: 'p1',
  };

  it('validateCoupon returns every row, by locale, null description kept', async () => {
    const { service } = build([freeShipping({ translations: rows })]);
    const r = await service.validateCoupon(cart());
    expect(r.translations).toEqual(expected);
    expect(r.translations[1].description).toBeNull();
  });

  it('the cart endpoint returns the same rows', async () => {
    const { service } = build([freeShipping({ translations: rows })]);
    const r = await service.validateCouponForCart(cart() as never);
    expect(r.translations).toEqual(expected);
  });

  it('the cart endpoint keeps them on a foreign-currency market', async () => {
    const { service } = build([
      freeShipping({ type: 'COUPON', value: 10, translations: rows }),
    ]);
    const market = { currency: 'EUR', storeCurrency: 'SEK', rate: 0.1 };
    (
      service as unknown as { marketsContext: { resolve: unknown } }
    ).marketsContext.resolve = () => Promise.resolve(market);
    const pricing = (
      service as unknown as {
        marketPricing: { toBaseMoney: unknown; convertMoney: unknown };
      }
    ).marketPricing;
    pricing.toBaseMoney = (_m: unknown, amount: number) => amount * 10;
    pricing.convertMoney = (_m: unknown, amount: number) => amount / 10;
    const r = await service.validateCouponForCart({
      ...cart({ line_totals: undefined }),
      market: 'eu',
    } as never);
    expect(r.discount_amount).toBe(30);
    expect(r.translations).toEqual(expected);
  });

  it('the coupon preview returns the same rows', async () => {
    const { service } = build([freeShipping({ translations: rows })]);
    const r = await service.previewCoupon(previewDto);
    expect(r.translations).toEqual(expected);
  });

  it('a coupon without rows answers an empty array', async () => {
    for (const over of [{ translations: [] }, {}]) {
      const { service } = build([freeShipping(over)]);
      expect((await service.validateCoupon(cart())).translations).toEqual([]);
      expect(
        (await service.validateCouponForCart(cart() as never)).translations,
      ).toEqual([]);
      expect((await service.previewCoupon(previewDto)).translations).toEqual(
        [],
      );
    }
  });

  it('loads the rows in the coupon lookup itself, one query', async () => {
    const { service, prisma } = build([freeShipping({ translations: rows })]);
    await service.validateCoupon(cart());
    expect(prisma.promotion.findUnique).toHaveBeenCalledTimes(1);
    expect(prisma.promotion.findUnique).toHaveBeenCalledWith({
      where: { coupon_code: 'FRIFRAKT' },
      include: {
        translations: {
          select: { locale: true, title: true, description: true },
        },
      },
    });
  });

  it('a lower-case code finds the rows through the normalised lookup', async () => {
    const { service, prisma } = build([freeShipping({ translations: rows })]);
    const r = await service.validateCoupon(cart({ coupon_code: 'frifrakt' }));
    expect(r.translations).toEqual(expected);
    expect(prisma.promotion.findUnique).toHaveBeenCalledTimes(2);
    expect(prisma.promotion.findUnique).toHaveBeenLastCalledWith({
      where: { coupon_code: 'FRIFRAKT' },
      include: {
        translations: {
          select: { locale: true, title: true, description: true },
        },
      },
    });
  });
});
