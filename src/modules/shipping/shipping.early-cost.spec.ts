import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { ShippingMethodType } from '@prisma/client';
import { ShippingService, type ShippingMoney } from './shipping.service';
import { ShippingController } from './shipping.controller';
import { EarlyShippingCostDto } from './dto/shipping.dto';
import { PrismaService } from '../../prisma/prisma.service';
import { MarketsContextService } from '../markets/markets-context.service';
import { MarketPricingService } from '../markets/market-pricing.service';

// M177 step 2: POST /shipping/early-cost, the "+ shipping" line of a product
// page. Parity: every figure must equal the cheapest DELIVERY method that
// quoteForItems() (the shipping half of POST /orders/quote) offers for a
// cart holding only that product.

const method = (over: Record<string, unknown>) => ({
  id: 'm',
  name: 'Method',
  translations: null,
  type: ShippingMethodType.DELIVERY,
  base_cost: 0,
  per_item_cost: 0,
  free_threshold: null,
  estimated_days_min: 1,
  estimated_days_max: 3,
  is_active: true,
  ...over,
});

const zone = (over: Record<string, unknown>) => ({
  id: 'z',
  countries: ['SE'],
  base_cost: 0,
  per_item_cost: 0,
  free_threshold: null,
  estimated_days_min: 1,
  estimated_days_max: 2,
  hide_others_when_free: false,
  methods: [
    method({
      id: 'postal',
      name: 'Postal',
      base_cost: 49,
      per_item_cost: 20,
      free_threshold: 399,
    }),
    method({ id: 'express', name: 'Express', base_cost: 129 }),
    method({
      id: 'pickup',
      name: 'Pickup',
      type: ShippingMethodType.PICKUP,
    }),
  ],
  ...over,
});

function build(
  opts: {
    zones?: unknown[];
    product?: Record<string, unknown> | null;
    checkoutSettings?: unknown;
  } = {},
) {
  const profile = { id: 'sp1', zones: opts.zones ?? [zone({})] };
  const prisma = {
    product: {
      findMany: jest.fn(() =>
        Promise.resolve(
          opts.product === null
            ? []
            : [
                {
                  id: 'p1',
                  shipping_profile_id: 'sp1',
                  provider_id: null,
                  creator_id: 'c1',
                  ...opts.product,
                },
              ],
        ),
      ),
    },
    customProduct: { findMany: jest.fn(() => Promise.resolve([])) },
    shippingProfile: {
      findMany: jest.fn(() => Promise.resolve([profile])),
      findFirst: jest.fn(() => Promise.resolve(null)),
    },
    store: {
      findUnique: jest.fn(() =>
        Promise.resolve({ checkout_settings: opts.checkoutSettings ?? null }),
      ),
    },
  };
  return {
    service: new ShippingService(prisma as unknown as PrismaService),
    prisma,
  };
}

const SCENARIOS = [
  { item_count: 1, subtotal: 199 },
  { item_count: 2, subtotal: 398 },
  { item_count: 1, subtotal: 398.99 },
  { item_count: 1, subtotal: 399 },
  { item_count: 3, subtotal: 597 },
];
const dto = (over: Partial<EarlyShippingCostDto> = {}): EarlyShippingCostDto =>
  ({
    store_id: 's1',
    product_id: 'p1',
    country_code: 'SE',
    scenarios: SCENARIOS,
    ...over,
  }) as EarlyShippingCostDto;

/** Cheapest DELIVERY method of the checkout quote for the same inputs. */
async function checkoutDelivery(
  service: ShippingService,
  s: { item_count: number; subtotal: number },
  country = 'SE',
): Promise<number | null> {
  const quote = await service.quoteForItems({
    product_ids: ['p1'],
    country_code: country,
    item_count: s.item_count,
    subtotal: s.subtotal,
    lines_prefiltered: true,
  });
  const delivery = quote.methods
    .filter((m) => m.type === ShippingMethodType.DELIVERY)
    .map((m) => m.cost);
  return quote.available && delivery.length ? Math.min(...delivery) : null;
}

describe('ShippingService.earlyCosts (M177 step 2)', () => {
  it('equals the cheapest DELIVERY method of the checkout quote, case by case', async () => {
    const { service } = build();
    const out = await service.earlyCosts(dto());
    // base 49 + 20 per item, free from 399; the 0 kr pickup never wins.
    expect(out.costs).toEqual([69, 89, 69, 0, 0]);
    for (const [i, s] of SCENARIOS.entries()) {
      expect(out.costs[i]).toBe(await checkoutDelivery(service, s));
    }
  });

  it('parity also holds with hide_others_when_free and a lower-case country', async () => {
    const { service } = build({
      zones: [zone({ hide_others_when_free: true, countries: [' se '] })],
    });
    const out = await service.earlyCosts(dto({ country_code: 'se' }));
    expect(out.costs).toEqual([69, 89, 69, 0, 0]);
    for (const [i, s] of SCENARIOS.entries()) {
      expect(out.costs[i]).toBe(await checkoutDelivery(service, s, 'se'));
    }
  });

  it('a zone without method rows: its legacy cost columns', async () => {
    const { service } = build({
      zones: [zone({ methods: [], base_cost: 59, free_threshold: 500 })],
    });
    const out = await service.earlyCosts(dto());
    expect(out.costs).toEqual([59, 59, 59, 59, 0]);
  });

  it('resolves the profile once for all cases', async () => {
    const { service, prisma } = build();
    await service.earlyCosts(dto());
    expect(prisma.product.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.shippingProfile.findMany).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'only a PICKUP method',
      {
        zones: [
          zone({
            methods: [
              method({ id: 'pickup', type: ShippingMethodType.PICKUP }),
            ],
          }),
        ],
      },
    ],
    [
      'every DELIVERY method inactive',
      {
        zones: [
          zone({
            methods: [
              method({ id: 'a', base_cost: 49, is_active: false }),
              method({ id: 'pickup', type: ShippingMethodType.PICKUP }),
            ],
          }),
        ],
      },
    ],
    ['no zone for the country', { zones: [zone({ countries: ['NO'] })] }],
    [
      'two zones of the profile list the country',
      {
        zones: [
          zone({ id: 'z1' }),
          zone({ id: 'z2', countries: ['NO', 'SE'] }),
        ],
      },
    ],
    ['no shipping profile', { product: { shipping_profile_id: null } }],
    [
      'a product that requires no shipping',
      { product: { requires_shipping: false } },
    ],
    ['an unknown product', { product: null }],
  ])('no figure: %s', async (_name, opts) => {
    const { service } = build(opts);
    const out = await service.earlyCosts(dto());
    expect(out.costs).toEqual(SCENARIOS.map(() => null));
  });

  it('market: subtotal to base for the threshold, cost back in the market currency', async () => {
    const RATE = 0.1;
    const money: ShippingMoney = {
      toBase: (a) => Math.round((a / RATE) * 100) / 100,
      fromBase: (a) => Math.round(a * RATE * 100) / 100,
    };
    const { service } = build();
    const out = await service.earlyCosts(
      dto({
        scenarios: [
          { item_count: 1, subtotal: 19.9 },
          { item_count: 1, subtotal: 39.9 },
        ],
      }),
      money,
    );
    expect(out.costs).toEqual([6.9, 0]);
  });
});

describe('POST /shipping/early-cost', () => {
  function controller(checkoutSettings: unknown) {
    const { service, prisma } = build({ checkoutSettings });
    const resolve = jest.fn(() => Promise.resolve(null));
    const ctrl = new ShippingController(
      service,
      { resolve } as unknown as MarketsContextService,
      {} as unknown as MarketPricingService,
    );
    return { ctrl, prisma, resolve };
  }

  it('switch off (the default): every case null, nothing resolved', async () => {
    for (const settings of [null, {}, { show_shipping_early: false }]) {
      const { ctrl, prisma, resolve } = controller(settings);
      await expect(ctrl.earlyCost(dto())).resolves.toEqual({
        costs: SCENARIOS.map(() => null),
      });
      expect(prisma.product.findMany).not.toHaveBeenCalled();
      expect(resolve).not.toHaveBeenCalled();
    }
  });

  it('switch on: priced in the market of the order quote', async () => {
    const { ctrl, resolve } = controller({ show_shipping_early: true });
    await expect(
      ctrl.earlyCost(dto({ market_key: 'se', preview: true })),
    ).resolves.toEqual({ costs: [69, 89, 69, 0, 0] });
    expect(resolve).toHaveBeenCalledWith('s1', 'se', { preview: true });
  });

  it('validates the body: 1 to 24 cases, ISO2 country, sane numbers', () => {
    const errors = (body: Record<string, unknown>) =>
      validateSync(plainToInstance(EarlyShippingCostDto, body), {
        whitelist: true,
        forbidNonWhitelisted: true,
      }).length;
    const ok = {
      store_id: 's1',
      product_id: 'p1',
      country_code: 'SE',
      scenarios: [{ item_count: 1, subtotal: 199 }],
    };
    expect(errors(ok)).toBe(0);
    expect(errors({ ...ok, market_key: 'se', preview: true })).toBe(0);
    expect(errors({ ...ok, scenarios: [] })).toBeGreaterThan(0);
    expect(
      errors({
        ...ok,
        scenarios: Array.from({ length: 25 }, () => ok.scenarios[0]),
      }),
    ).toBeGreaterThan(0);
    expect(
      errors({ ...ok, scenarios: [{ item_count: 0, subtotal: 1 }] }),
    ).toBeGreaterThan(0);
    expect(
      errors({ ...ok, scenarios: [{ item_count: 1, subtotal: -1 }] }),
    ).toBeGreaterThan(0);
    expect(errors({ ...ok, country_code: 'SWE' })).toBeGreaterThan(0);
    expect(errors({ ...ok, extra: 1 })).toBeGreaterThan(0);
  });
});
