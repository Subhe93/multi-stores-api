/* eslint-disable @typescript-eslint/no-unsafe-member-access -- recorded statements are untyped */
/*
 * The shop price reader of a REPRICE batch (plans/namez-business/
 * PHASE3-DESIGN.md, section 7.3): two statements, both bounded by the
 * creator of the run's store; a product is priced for one model only.
 */
import { Prisma } from '@prisma/client';
import { SCOPE } from '../apply/writer-fakes.mockspec';
import { fakePrisma } from './pricing-fakes.mockspec';
import { PrismaShopPriceReader } from './shop-price.reader';

const D = (text: string) => new Prisma.Decimal(text);

const product = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  external_ref: `sup:roly:model:${id.toUpperCase()}`,
  base_price: D('76'),
  status: 'PUBLISHED',
  ...over,
});

describe('PrismaShopPriceReader', () => {
  it('two statements: the products by id and creator, then their variants', async () => {
    const db = fakePrisma({
      'product.findMany': () => [product('m1'), product('m2')],
      'productVariant.findMany': () => [
        {
          id: 'v1',
          product_id: 'm1',
          price_adjustment: D('0'),
          is_active: true,
        },
        {
          id: 'v2',
          product_id: 'm1',
          price_adjustment: D('-6.5'),
          is_active: false,
        },
        {
          id: 'v3',
          product_id: 'm2',
          price_adjustment: D('11'),
          is_active: true,
        },
      ],
    });
    const out = await new PrismaShopPriceReader(db.prisma).read(SCOPE, [
      { supplier_code: 'M1', product_id: 'm1' },
      { supplier_code: 'M2', product_id: 'm2' },
      { supplier_code: 'M3', product_id: null },
      { supplier_code: 'M4', product_id: 'gone' },
    ]);
    expect(out.statements).toBe(2);
    expect(db.calls.map((c) => `${c.model}.${c.method}`)).toEqual([
      'product.findMany',
      'productVariant.findMany',
    ]);
    expect(db.calls[0].args).toEqual({
      where: { id: { in: ['m1', 'm2', 'gone'] }, creator_id: SCOPE.creator_id },
      select: { id: true, external_ref: true, base_price: true, status: true },
    });
    // The variants are bounded by the ids the first read returned.
    expect(db.calls[1].args).toEqual({
      where: { product_id: { in: ['m1', 'm2'] } },
      select: {
        id: true,
        product_id: true,
        price_adjustment: true,
        is_active: true,
      },
      orderBy: { id: 'asc' },
    });
    expect([...out.by_code.keys()]).toEqual(['M1', 'M2']);
    // Decimal text with two places, the sign kept.
    expect(out.by_code.get('M1')).toEqual({
      product_id: 'm1',
      base_price: '76.00',
      status: 'PUBLISHED',
      variants: [
        { id: 'v1', price_adjustment: '0.00', is_active: true },
        { id: 'v2', price_adjustment: '-6.50', is_active: false },
      ],
    });
  });

  it('selects no cost, no stock-keeping code and writes nothing', async () => {
    const db = fakePrisma({
      'product.findMany': () => [product('m1')],
    });
    await new PrismaShopPriceReader(db.prisma).read(SCOPE, [
      { supplier_code: 'M1', product_id: 'm1' },
    ]);
    expect(db.calls).toHaveLength(2);
    for (const c of db.calls) {
      expect(c.method).toBe('findMany');
      const keys = Object.keys(c.args.select as object);
      for (const banned of ['sku', 'cost_price', 'compare_at_price']) {
        expect(keys).not.toContain(banned);
      }
    }
  });

  it('an empty batch costs nothing; a batch whose products are gone costs one statement', async () => {
    const none = fakePrisma();
    const a = await new PrismaShopPriceReader(none.prisma).read(SCOPE, [
      { supplier_code: 'M1', product_id: null },
    ]);
    expect(a).toEqual({ by_code: new Map(), statements: 0 });
    expect(none.calls).toHaveLength(0);

    const gone = fakePrisma({ 'product.findMany': () => [] });
    const b = await new PrismaShopPriceReader(gone.prisma).read(SCOPE, [
      { supplier_code: 'M1', product_id: 'm1' },
    ]);
    expect(b).toEqual({ by_code: new Map(), statements: 1 });
  });

  it("never prices a product that carries another model's reference, and never one product for two models", async () => {
    const db = fakePrisma({
      'product.findMany': () => [
        // Carries the reference of M9, but the ledger names it for M1.
        product('p-other', { external_ref: 'sup:roly:model:M9' }),
        // Carries no model reference at all: the ledger's word is taken.
        product('p-plain', { external_ref: null }),
        product('p-own', { external_ref: 'sup:roly:model:M3' }),
        product('p-shared', { external_ref: null }),
        // A reference of another connector is not a model of this one.
        product('p-foreign', { external_ref: 'sup:other:model:M7' }),
      ],
      'productVariant.findMany': () => [],
    });
    const out = await new PrismaShopPriceReader(db.prisma).read(SCOPE, [
      { supplier_code: 'M1', product_id: 'p-other' },
      { supplier_code: 'M2', product_id: 'p-plain' },
      { supplier_code: 'M3', product_id: 'p-own' },
      { supplier_code: 'M5', product_id: 'p-shared' },
      { supplier_code: 'M4', product_id: 'p-shared' },
      { supplier_code: 'M7', product_id: 'p-foreign' },
    ]);
    expect([...out.by_code.keys()].sort()).toEqual(['M2', 'M3', 'M4', 'M7']);
    // The first model in key order gets the shared product.
    expect(out.by_code.get('M4')?.product_id).toBe('p-shared');
    expect(out.by_code.has('M5')).toBe(false);
  });

  it('an unknown status word is read as a draft (never as published)', async () => {
    const db = fakePrisma({
      'product.findMany': () => [product('m1', { status: 'WEIRD' })],
      'productVariant.findMany': () => [],
    });
    const out = await new PrismaShopPriceReader(db.prisma).read(SCOPE, [
      { supplier_code: 'M1', product_id: 'm1' },
    ]);
    expect(out.by_code.get('M1')?.status).toBe('DRAFT');
  });
});
