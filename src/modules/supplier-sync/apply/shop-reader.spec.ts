/* eslint-disable @typescript-eslint/no-unsafe-member-access -- recorded statements are untyped */
/*
 * The batch read of shop state without a database (PHASE2-DESIGN.md,
 * section 5.1): statement count, scoping by the run's creator, which product
 * answers for which model, and that no private column is selected.
 */
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import { NO_MODEL_PRICE } from './apply.types';
import { NoPriceResolver } from './no-price.resolver';
import { ShopReader } from './shop-reader';
import {
  fakeClient,
  keysOf,
  SCOPE,
  type Handlers,
} from './writer-fakes.mockspec';

const product = (id: string, external_ref: string | null, over = {}) => ({
  id,
  external_ref,
  status: 'DRAFT',
  brand: 'Roly',
  mpn: null,
  base_price: new Prisma.Decimal('0'),
  variant_option_config: [],
  primary_creator_category_id: null,
  ...over,
});

function setup(
  products: ReturnType<typeof product>[],
  handlers: Handlers = {},
) {
  const db = fakeClient({ 'product.findMany': () => products, ...handlers });
  return { db, reader: new ShopReader(db.tx as unknown as PrismaService) };
}

describe('ShopReader.read', () => {
  it('sends nothing for an empty batch', async () => {
    const { db, reader } = setup([]);
    const state = await reader.read(SCOPE, []);
    expect(state.statements).toBe(0);
    expect(state.by_code.size).toBe(0);
    expect(db.calls).toHaveLength(0);
  });

  it('costs one statement when no model has a product', async () => {
    const { db, reader } = setup([]);
    const state = await reader.read(SCOPE, [
      { supplier_code: 'A1', product_id: null },
    ]);
    expect(state.statements).toBe(1);
    expect(db.calls).toHaveLength(1);
    expect(state.by_code.size).toBe(0);
  });

  it('reads a batch in four statements, all bounded by the creator’s products', async () => {
    const { db, reader } = setup(
      [
        product('p1', 'sup:roly:model:A1', { status: 'PUBLISHED' }),
        product('p2', 'sup:roly:model:A2'),
      ],
      {
        'productTranslation.findMany': () => [
          {
            product_id: 'p1',
            locale: 'sv',
            title: 'T',
            description: 'D',
            slug: 't-a1',
          },
        ],
        'productVariant.findMany': () => [
          {
            id: 'v1',
            product_id: 'p1',
            external_ref: 'sup:roly:variant:A1-1',
            options: { Storlek: 'S' },
            is_active: true,
            price_adjustment: new Prisma.Decimal('0'),
          },
          {
            id: 'v2',
            product_id: 'p2',
            external_ref: null,
            options: {},
            is_active: false,
            price_adjustment: new Prisma.Decimal('1.50'),
          },
        ],
        'productCreatorCategory.findMany': () => [
          { product_id: 'p1', creator_category_id: 'c1' },
          { product_id: 'p1', creator_category_id: 'c2' },
        ],
      },
    );
    const state = await reader.read(SCOPE, [
      { supplier_code: 'A1', product_id: 'p1' },
      { supplier_code: 'A2', product_id: null },
      { supplier_code: 'A3', product_id: 'gone' },
    ]);

    expect(state.statements).toBe(4);
    expect(db.calls.map((c) => `${c.model}.${c.method}`)).toEqual([
      'product.findMany',
      'productTranslation.findMany',
      'productVariant.findMany',
      'productCreatorCategory.findMany',
    ]);
    expect(db.calls[0].args.where).toEqual({
      creator_id: SCOPE.creator_id,
      OR: [
        {
          external_ref: {
            in: ['sup:roly:model:A1', 'sup:roly:model:A2', 'sup:roly:model:A3'],
          },
        },
        { id: { in: ['p1', 'gone'] } },
      ],
    });
    expect(db.calls[1].args.where).toEqual({
      product_id: { in: ['p1', 'p2'] },
      locale: 'sv',
    });
    for (const call of db.calls.slice(2)) {
      expect(call.args.where).toEqual({ product_id: { in: ['p1', 'p2'] } });
    }

    expect([...state.by_code.keys()].sort()).toEqual(['A1', 'A2']);
    expect(state.by_code.get('A1')).toEqual({
      id: 'p1',
      external_ref: 'sup:roly:model:A1',
      status: 'PUBLISHED',
      brand: 'Roly',
      mpn: null,
      base_price: '0',
      variant_option_config: [],
      primary_creator_category_id: null,
      translation: { locale: 'sv', title: 'T', description: 'D', slug: 't-a1' },
      variants: [
        {
          id: 'v1',
          external_ref: 'sup:roly:variant:A1-1',
          options: { Storlek: 'S' },
          is_active: true,
          price_adjustment: '0',
        },
      ],
      link_ids: ['c1', 'c2'],
      images: [],
    });
    // A2: found by its reference although the ledger names no product
    // (adoption). A3: the ledger's product is gone (deleted by the owner).
    expect(state.by_code.get('A2')?.id).toBe('p2');
    expect(state.by_code.get('A2')?.translation).toBeNull();
    expect(state.by_code.get('A2')?.variants[0].price_adjustment).toBe('1.5');
    expect(state.by_code.has('A3')).toBe(false);
  });

  it('reads images only when asked, as a fifth statement', async () => {
    const { db, reader } = setup([product('p1', 'sup:roly:model:A1')], {
      'productImage.findMany': () => [
        {
          id: 'i1',
          product_id: 'p1',
          url: 'https://media.example/a.jpg',
          variant_id: null,
          sort_order: 0,
        },
      ],
    });
    const state = await reader.read(
      SCOPE,
      [{ supplier_code: 'A1', product_id: 'p1' }],
      { images: true },
    );
    expect(state.statements).toBe(5);
    expect(db.of('productImage', 'findMany')[0].args.where).toEqual({
      product_id: { in: ['p1'] },
    });
    expect(state.by_code.get('A1')?.images).toEqual([
      {
        id: 'i1',
        url: 'https://media.example/a.jpg',
        variant_id: null,
        sort_order: 0,
      },
    ]);
  });

  it('answers with the ledger’s product when nothing carries the reference', async () => {
    const { reader } = setup([product('p9', null)]);
    const state = await reader.read(SCOPE, [
      { supplier_code: 'A1', product_id: 'p9' },
    ]);
    expect(state.by_code.get('A1')?.id).toBe('p9');
  });

  it('prefers the product that carries the reference over the ledger’s id', async () => {
    const { reader } = setup([
      product('p-old', null),
      product('p-ref', 'sup:roly:model:A1'),
    ]);
    const state = await reader.read(SCOPE, [
      { supplier_code: 'A1', product_id: 'p-old' },
    ]);
    expect(state.by_code.get('A1')?.id).toBe('p-ref');
  });

  it('never hands a model the product of another model', async () => {
    const { reader } = setup([
      product('p1', 'sup:roly:model:A1'),
      product('p7', 'sup:roly:model:ZZ'),
    ]);
    const state = await reader.read(SCOPE, [
      { supplier_code: 'A1', product_id: 'p1' },
      // Both ledger rows point at products that belong to other models.
      { supplier_code: 'A2', product_id: 'p1' },
      { supplier_code: 'A3', product_id: 'p7' },
    ]);
    expect([...state.by_code.keys()]).toEqual(['A1']);
  });

  it('selects no private column and sends no write', async () => {
    const { db, reader } = setup([product('p1', 'sup:roly:model:A1')]);
    await reader.read(SCOPE, [{ supplier_code: 'A1', product_id: 'p1' }], {
      images: true,
    });
    const selected = new Set<string>();
    for (const call of db.calls) {
      expect(call.method).toBe('findMany');
      expect(call.args.select).toBeDefined();
      keysOf(call.args.select, selected);
    }
    for (const banned of ['sku', 'cost_price', 'compare_at_price', 'gtin']) {
      expect(selected.has(banned)).toBe(false);
    }
  });
});

describe('NoPriceResolver', () => {
  it('answers an empty map and reads nothing', async () => {
    const resolver = new NoPriceResolver();
    const prices = await resolver.resolve();
    expect(prices.size).toBe(0);
    expect(prices.get('A1') ?? NO_MODEL_PRICE).toMatchObject({
      priced: false,
      base_price: '0',
    });
  });
});
