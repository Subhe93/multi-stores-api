import { ShippingMethodType } from '@prisma/client';
import {
  ShippingService,
  shippingProfileSource,
  type DeliveryRateProduct,
  type ShippingMoney,
} from './shipping.service';
import { cheapestDeliveryRate } from './product-delivery-rate';
import { PrismaService } from '../../prisma/prisma.service';

// deliveryRatesForProducts(): the batched form of what the product page
// publishes. Golden rule of this file: for every product and country the
// batch equals estimate() + cheapestDeliveryRate(), the exact code path of
// the storefront shipping-rates read.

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
  methods: [] as unknown[],
  ...over,
});

interface ProfileRow {
  id: string;
  creator_id: string | null;
  provider_id: string | null;
  is_default: boolean;
  created_at: Date;
  zones: unknown[];
}

const PROFILES: ProfileRow[] = [
  {
    // Creator default: paid postal with a threshold, dearer express, pickup.
    id: 'sp-creator',
    creator_id: 'c1',
    provider_id: null,
    is_default: true,
    created_at: new Date('2026-01-01'),
    zones: [
      zone({
        id: 'z-se',
        countries: ['se '],
        methods: [
          method({ id: 'pickup', name: 'Pickup', type: 'PICKUP' }),
          method({
            id: 'postal',
            name: 'Postal',
            translations: { sv: 'Brev' },
            base_cost: 49,
            per_item_cost: 10,
            free_threshold: 399,
            estimated_days_min: 3,
            estimated_days_max: 7,
          }),
          method({ id: 'express', name: 'Express', base_cost: 129 }),
        ],
      }),
      // Legacy zone without method rows.
      zone({
        id: 'z-no',
        countries: ['NO'],
        base_cost: 89,
        estimated_days_min: 4,
        estimated_days_max: 9,
      }),
      // Pickup only.
      zone({
        id: 'z-dk',
        countries: ['DK'],
        methods: [method({ id: 'dk-pickup', type: 'PICKUP' })],
      }),
      // Every method switched off.
      zone({
        id: 'z-fi',
        countries: ['FI'],
        methods: [method({ id: 'fi-off', is_active: false })],
      }),
    ],
  },
  {
    // A second, later default of the same creator: never picked.
    id: 'sp-creator-late',
    creator_id: 'c1',
    provider_id: null,
    is_default: true,
    created_at: new Date('2026-06-01'),
    zones: [zone({ base_cost: 999 })],
  },
  {
    id: 'sp-provider',
    creator_id: null,
    provider_id: 'prov1',
    is_default: true,
    created_at: new Date('2026-01-01'),
    zones: [
      zone({
        id: 'z-prov',
        countries: ['SE', 'NO'],
        hide_others_when_free: true,
        methods: [
          method({ id: 'p-cheap', name: 'Economy', base_cost: 19 }),
          method({
            id: 'p-free',
            name: 'Tracked',
            base_cost: 59,
            free_threshold: 200,
          }),
        ],
      }),
    ],
  },
  {
    id: 'sp-own',
    creator_id: 'c1',
    provider_id: null,
    is_default: false,
    created_at: new Date('2026-02-01'),
    zones: [
      zone({
        id: 'z-own',
        methods: [
          method({ id: 'own-a', name: 'A', base_cost: 30 }),
          // Same cost: the first one wins.
          method({ id: 'own-b', name: 'B', base_cost: 30 }),
        ],
      }),
    ],
  },
];

const PRODUCTS: (DeliveryRateProduct & { creator_id: string | null })[] = [
  {
    id: 'cheap',
    subtotal: 199,
    shipping_profile_id: null,
    provider_id: null,
    creator_id: 'c1',
  },
  {
    id: 'at-threshold',
    subtotal: 399,
    shipping_profile_id: null,
    provider_id: null,
    creator_id: 'c1',
  },
  {
    id: 'same-price',
    subtotal: 199,
    shipping_profile_id: null,
    provider_id: null,
    creator_id: 'c1',
  },
  {
    id: 'prov-low',
    subtotal: 100,
    shipping_profile_id: null,
    provider_id: 'prov1',
    creator_id: 'c1',
  },
  {
    id: 'prov-high',
    subtotal: 250,
    shipping_profile_id: null,
    provider_id: 'prov1',
    creator_id: 'c1',
  },
  {
    id: 'own',
    subtotal: 50,
    shipping_profile_id: 'sp-own',
    provider_id: null,
    creator_id: 'c1',
  },
  // Provider without a default profile: never the creator's.
  {
    id: 'prov-none',
    subtotal: 50,
    shipping_profile_id: null,
    provider_id: 'prov2',
    creator_id: 'c1',
  },
  {
    id: 'orphan',
    subtotal: 50,
    shipping_profile_id: null,
    provider_id: null,
    creator_id: null,
  },
  // Profile id that no longer exists.
  {
    id: 'gone',
    subtotal: 50,
    shipping_profile_id: 'sp-gone',
    provider_id: null,
    creator_id: 'c1',
  },
  {
    id: 'service',
    subtotal: 50,
    shipping_profile_id: null,
    provider_id: null,
    creator_id: 'c1',
    requires_shipping: false,
  },
];

const COUNTRIES = ['SE', 'NO', 'DK', 'FI', 'DE'];

function build(products = PRODUCTS, profiles = PROFILES) {
  type Where = {
    id?: { in: string[] } | string;
    creator_id?: { in: string[] } | string;
    provider_id?: { in: string[] } | string;
    is_default?: boolean;
  };
  const matches = (value: string | null, cond?: { in: string[] } | string) =>
    cond === undefined ||
    (typeof cond === 'string' ? value === cond : cond.in.includes(value ?? ''));
  const pick = (where: Where) =>
    profiles
      .filter(
        (r) =>
          matches(r.id, where.id) &&
          matches(r.creator_id, where.creator_id) &&
          matches(r.provider_id, where.provider_id) &&
          (where.is_default === undefined || r.is_default === where.is_default),
      )
      .sort((a, b) => a.created_at.getTime() - b.created_at.getTime());
  const prisma = {
    product: {
      findMany: jest.fn(({ where }: { where: { id: { in: string[] } } }) =>
        Promise.resolve(products.filter((p) => where.id.in.includes(p.id))),
      ),
    },
    customProduct: { findMany: jest.fn(() => Promise.resolve([])) },
    shippingProfile: {
      findMany: jest.fn(({ where }: { where: Where }) =>
        Promise.resolve(pick(where)),
      ),
      findFirst: jest.fn(({ where }: { where: Where }) =>
        Promise.resolve(pick(where)[0] ?? null),
      ),
    },
  };
  return {
    service: new ShippingService(prisma as unknown as PrismaService),
    prisma,
  };
}

/** The storefront shipping-rates read, product by product (the old loop). */
async function pageRates(
  service: ShippingService,
  product: DeliveryRateProduct,
  countries: string[],
  money: ShippingMoney | null,
) {
  const rates: unknown[] = [];
  for (const country of countries) {
    const quote = await service.estimate(
      {
        product_ids: [product.id],
        country_code: country,
        item_count: 1,
        subtotal: product.subtotal,
        store_id: 's1',
      } as never,
      money,
    );
    const outcome = cheapestDeliveryRate(quote, country);
    if (outcome.kind === 'no_shipping') {
      return { requires_shipping: false, rates: [] };
    }
    if (outcome.kind === 'rate') rates.push(outcome.rate);
  }
  return { requires_shipping: true, rates };
}

const EUR: ShippingMoney = {
  toBase: (a) => Math.round(a * 10 * 100) / 100,
  fromBase: (a) => Math.round((a / 10) * 100) / 100,
};

describe('ShippingService.deliveryRatesForProducts', () => {
  it.each([
    ['base currency', null, 1],
    ['market currency', EUR, 0.1],
  ] as const)(
    'equals the product page computation for every product and country (%s)',
    async (_label, money, factor) => {
      const products = PRODUCTS.map((p) => ({
        ...p,
        subtotal: Math.round(p.subtotal * factor * 100) / 100,
      }));
      const { service } = build(products);
      const batch = await service.deliveryRatesForProducts({
        products,
        countries: COUNTRIES,
        money,
      });
      expect([...batch.keys()]).toEqual(products.map((p) => p.id));
      for (const p of products) {
        const got = batch.get(p.id)!;
        expect({
          requires_shipping: got.requires_shipping,
          // The page read has no service name.
          rates: got.rates.map(({ service: _service, ...rate }) => rate),
        }).toEqual(await pageRates(service, p, COUNTRIES, money));
      }
    },
  );

  it('prices the documented cases', async () => {
    const { service } = build();
    const batch = await service.deliveryRatesForProducts({
      products: PRODUCTS,
      countries: COUNTRIES,
      locale: 'sv-SE',
    });
    const of = (id: string) => batch.get(id)!;
    // Cheapest DELIVERY (the free pickup never wins), name in the locale;
    // legacy zone as "Standard shipping"; pickup-only, all-off and
    // zone-less countries are absent.
    expect(of('cheap')).toEqual({
      requires_shipping: true,
      rates: [
        { country: 'SE', cost: 59, min_days: 3, max_days: 7, service: 'Brev' },
        {
          country: 'NO',
          cost: 89,
          min_days: 4,
          max_days: 9,
          service: 'Standard shipping',
        },
      ],
    });
    // One unit at the free threshold ships free.
    expect(of('at-threshold').rates[0]).toMatchObject({
      country: 'SE',
      cost: 0,
    });
    // hide_others_when_free: only the free method is left.
    expect(of('prov-low').rates[0]).toMatchObject({
      cost: 19,
      service: 'Economy',
    });
    expect(of('prov-high').rates[0]).toMatchObject({
      cost: 0,
      service: 'Tracked',
    });
    // A tie keeps the configured order.
    expect(of('own').rates).toEqual([
      { country: 'SE', cost: 30, min_days: 1, max_days: 3, service: 'A' },
    ]);
    // No profile at all: the implicit free rate without days or service.
    for (const id of ['prov-none', 'orphan', 'gone']) {
      expect(of(id).rates).toEqual(
        COUNTRIES.map((country) => ({
          country,
          cost: 0,
          min_days: null,
          max_days: null,
          service: null,
        })),
      );
    }
    expect(of('service')).toEqual({ requires_shipping: false, rates: [] });
  });

  it('issues at most 3 queries for 300 products and 20 countries, none per product', async () => {
    const products = Array.from({ length: 300 }, (_, i) => ({
      ...PRODUCTS[i % PRODUCTS.length],
      id: `p${i}`,
    }));
    const { service, prisma } = build(products);
    const quoteZone = jest.spyOn(
      service as unknown as { quoteZone: () => unknown },
      'quoteZone',
    );
    const countries = [
      ...COUNTRIES,
      ...'ABCDEFGHIJKLMNO'.split('').map((c) => `X${c}`),
    ];
    const batch = await service.deliveryRatesForProducts({
      products,
      countries,
    });
    expect(batch.size).toBe(300);
    expect(prisma.shippingProfile.findMany).toHaveBeenCalledTimes(3);
    expect(prisma.shippingProfile.findFirst).not.toHaveBeenCalled();
    expect(prisma.product.findMany).not.toHaveBeenCalled();
    // Memoised per (profile, country, subtotal): 10 distinct products, of
    // which 2 share profile and price; only zone hits reach quoteZone.
    expect(quoteZone.mock.calls.length).toBeLessThanOrEqual(
      9 * countries.length,
    );
    expect(quoteZone.mock.calls.length).toBeLessThan(30);
  });

  it('no product needs a default profile: one query; nothing shippable: none', async () => {
    const own = build();
    await own.service.deliveryRatesForProducts({
      products: [PRODUCTS[5]],
      countries: ['SE'],
    });
    expect(own.prisma.shippingProfile.findMany).toHaveBeenCalledTimes(1);
    const none = build();
    const out = await none.service.deliveryRatesForProducts({
      products: [PRODUCTS[9]],
      countries: ['SE'],
    });
    expect(out.get('service')).toEqual({ requires_shipping: false, rates: [] });
    expect(none.prisma.shippingProfile.findMany).not.toHaveBeenCalled();
  });
});

describe('shippingProfileSource', () => {
  it('own profile, else provider default, else creator default', () => {
    expect(
      shippingProfileSource({
        shipping_profile_id: 'sp',
        provider_id: 'p',
        creator_id: 'c',
      }),
    ).toEqual({ kind: 'own', profileId: 'sp' });
    expect(
      shippingProfileSource({
        shipping_profile_id: null,
        provider_id: 'p',
        creator_id: 'c',
      }),
    ).toEqual({ kind: 'provider', ownerId: 'p' });
    expect(
      shippingProfileSource({
        shipping_profile_id: null,
        provider_id: null,
        creator_id: 'c',
      }),
    ).toEqual({ kind: 'creator', ownerId: 'c' });
    expect(
      shippingProfileSource({
        shipping_profile_id: null,
        provider_id: null,
        creator_id: null,
      }),
    ).toBeNull();
  });
});
