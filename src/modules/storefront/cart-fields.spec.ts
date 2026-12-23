import { NotFoundException } from '@nestjs/common';
import { StoreStatus } from '@prisma/client';
import { StorefrontService, pickSlug } from './storefront.service';
import type { PrismaService } from '../../prisma/prisma.service';
import type { StoreAppsService } from '../store-apps/store-apps.service';
import type { MarketsContextService } from '../markets/markets-context.service';
import type { MarketPricingService } from '../markets/market-pricing.service';
import type { TaxService } from '../taxes/tax.service';

// QShot hand-off: POST /storefront/:slug/cart-fields gives the cart the
// field definitions of lines that arrived without required values.

const F_LOGO = '11111111-1111-4111-8111-111111111111';
const F_NAME = '22222222-2222-4222-8222-222222222222';

const field = (id: string, name: string, type: string, sort: number) => ({
  id,
  product_id: 'p1',
  name,
  type,
  is_required: true,
  options: null,
  validation_rules: null,
  linked_validation: null,
  sort_order: sort,
  translations: [{ locale: 'en', label: name, placeholder: null }],
});

const own = {
  id: 'p1',
  variant_option_config: null,
  translations: [
    { locale: 'sv', slug: 'kort' },
    { locale: 'en', slug: 'card' },
  ],
  custom_fields: [
    field(F_LOGO, 'logo', 'FILE', 0),
    field(F_NAME, 'name', 'TEXT', 1),
  ],
};

const custom = {
  id: 'cp1',
  translations: [{ locale: 'sv', slug: 'mitt-kort' }],
  field_values: [{ custom_field_id: F_NAME, value: 'ACME', file_url: null }],
  product: { custom_fields: own.custom_fields },
};

function build(status: StoreStatus | null) {
  const prisma = {
    store: {
      findUnique: jest.fn(() =>
        Promise.resolve(
          status === null
            ? null
            : {
                id: 's1',
                slug: 'qshot',
                status,
                creator: { id: 'c1' },
                language_config: { primary_locale: 'sv' },
              },
        ),
      ),
    },
    product: {
      findMany: jest.fn(
        ({
          where,
        }: {
          where: { id: { in: string[] }; creator_id: string; status: string };
        }) =>
          Promise.resolve(
            where.creator_id === 'c1' && where.status === 'PUBLISHED'
              ? [own].filter((p) => where.id.in.includes(p.id))
              : [],
          ),
      ),
    },
    customProduct: {
      findMany: jest.fn(
        ({
          where,
        }: {
          where: { id: { in: string[] }; creator_id: string; status: string };
        }) =>
          Promise.resolve(
            where.creator_id === 'c1' && where.status === 'PUBLISHED'
              ? [custom].filter((c) => where.id.in.includes(c.id))
              : [],
          ),
      ),
    },
  };
  const service = new StorefrontService(
    prisma as unknown as PrismaService,
    {} as StoreAppsService,
    {} as MarketsContextService,
    {} as MarketPricingService,
    {} as TaxService,
  );
  return { service, prisma };
}

describe('StorefrontService.getCartFields', () => {
  it('answers own published products with their fields; foreign / unpublished lines are null', async () => {
    const { service, prisma } = build(StoreStatus.LIVE);
    const res = await service.getCartFields('qshot', {
      locale: 'en',
      lines: [{ product_id: 'p1' }, { product_id: 'foreign' }, {}],
    });
    expect(res.items[1]).toBeNull();
    expect(res.items[2]).toBeNull();
    expect(res.items[0]).toMatchObject({
      product_id: 'p1',
      custom_product_id: null,
      slug: 'card',
      personalization_enabled: false,
      field_values: [],
    });
    expect(res.items[0]!.custom_fields.map((f) => f.id)).toEqual([
      F_LOGO,
      F_NAME,
    ]);
    const where = (
      prisma.product.findMany.mock.calls[0] as unknown as [
        { where: Record<string, unknown> },
      ]
    )[0].where;
    expect(where).toMatchObject({ creator_id: 'c1', status: 'PUBLISHED' });
    expect(prisma.customProduct.findMany).not.toHaveBeenCalled();
  });

  it('a custom product hides creator-filled fields and returns their values', async () => {
    const { service } = build(StoreStatus.LIVE);
    const res = await service.getCartFields('qshot', {
      lines: [{ custom_product_id: 'cp1', product_id: 'p1' }],
    });
    expect(res.items[0]).toMatchObject({
      product_id: null,
      custom_product_id: 'cp1',
      slug: 'mitt-kort',
      personalization_enabled: false,
      field_values: [
        { custom_field_id: F_NAME, value: 'ACME', file_url: null },
      ],
    });
    expect(res.items[0]!.custom_fields.map((f) => f.id)).toEqual([F_LOGO]);
  });

  it('a closed store answers nulls without reading products', async () => {
    const { service, prisma } = build(StoreStatus.DRAFT);
    const res = await service.getCartFields('qshot', {
      lines: [{ product_id: 'p1' }],
    });
    expect(res.items).toEqual([null]);
    expect(prisma.product.findMany).not.toHaveBeenCalled();
  });

  it('an unknown store is a 404', async () => {
    const { service } = build(null);
    await expect(
      service.getCartFields('x', { lines: [] }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('caps the lines at 20', async () => {
    const { service } = build(StoreStatus.LIVE);
    const res = await service.getCartFields('qshot', {
      lines: Array.from({ length: 30 }, () => ({ product_id: 'p1' })),
    });
    expect(res.items).toHaveLength(20);
  });
});

describe('pickSlug', () => {
  const rows = [
    { locale: 'sv', slug: 'kort' },
    { locale: 'en', slug: 'card' },
    { locale: 'de', slug: null },
  ];
  it('locale, base locale, primary, en, first', () => {
    expect(pickSlug(rows, 'en', 'sv')).toBe('card');
    expect(pickSlug(rows, 'en-GB', 'sv')).toBe('card');
    expect(pickSlug(rows, 'de', 'sv')).toBe('kort');
    expect(pickSlug(rows, 'fr', null)).toBe('card');
    expect(pickSlug([{ locale: 'ar', slug: 'x' }], 'fr', null)).toBe('x');
    expect(pickSlug([], 'fr', null)).toBeNull();
  });
});
