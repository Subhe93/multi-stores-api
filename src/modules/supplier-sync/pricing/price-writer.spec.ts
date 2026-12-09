/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return -- recorded statements are untyped */
/*
 * The price writer (plans/namez-business/PHASE3-DESIGN.md, sections 6, 7.2
 * and 7.4): one model, one transaction; every count is checked; the zero
 * guard; the marks; the outcome of each kind of failure.
 *
 * The plans are made by the real pure pricing function from typed inputs
 * (hand table: base x 2 x 11.05, up to 1 kr), then executed against a
 * recording client. The ledger port is the real one, so the statements it
 * sends are counted and looked at too.
 */
import { Prisma } from '@prisma/client';
import {
  ApplyLockTimeoutError,
  ApplyRunLostError,
  type ApplyTxRunner,
} from '../apply/apply.types';
import { appliedHash } from '../apply/hash';
import { fakeRunner, keysOf, SCOPE } from '../apply/writer-fakes.mockspec';
import { LedgerPriceWriter } from './ledger-price.resolver';
import { priceModel } from './price-planner';
import { ModelPriceWriter } from './price-writer';
import {
  fakePrisma,
  rawOf,
  ruleSet,
  shopState,
  stringsOf,
  tablesOf,
  variantInput,
  type Handlers,
} from './pricing-fakes.mockspec';
import {
  REPRICE_LEVELS_IN_BUDGET,
  REPRICE_STATEMENT_BUDGET,
  REPRICE_STATEMENT_CAP,
} from './pricing.constants';
import type {
  ModelPricePlan,
  ModelPriceState,
  PricedVariantInput,
  PriceWriteContext,
  ShopPriceState,
} from './pricing.types';
import { chooseRules } from './rule-set';

const CTX: PriceWriteContext = { currency: 'SEK', rule_version: 3 };
const RULES = chooseRules(ruleSet(), 'SEK', 'roly')!;

function planOf(
  variants: PricedVariantInput[],
  shop: ShopPriceState,
  over: {
    state?: ModelPriceState | null;
    approve_held?: boolean;
    manual_prices?: 'keep' | 'overwrite';
  } = {},
): ModelPricePlan {
  return priceModel({
    supplier_code: 'M1',
    variants,
    shop,
    rules: RULES,
    policy: {
      ...ruleSet().policy,
      manual_prices: over.manual_prices ?? 'keep',
    },
    rule_version: 3,
    state: over.state ?? null,
    applied_status: shop.status,
    approve_held: over.approve_held ?? false,
  });
}

const priced = (
  amount: string,
  base: string,
  pending: PricedVariantInput['last']['pending'] = null,
): PricedVariantInput['last'] => ({
  sale_amount: amount,
  sale_base: base,
  sale_state: 'PRICED',
  sale_rule_version: 3,
  pending,
});

/** S, M (3.40), XXL (3.90), 3XL (4.40), 4XL without a price; never priced. */
const FIRST = () => [
  variantInput('S', '3.40'),
  variantInput('M', '3.40'),
  variantInput('XXL', '3.90'),
  variantInput('3XL', '4.40'),
  variantInput('4XL', null),
];
const FIRST_SHOP = (over: Partial<ShopPriceState> = {}) =>
  shopState(
    '0.00',
    ['S', 'M', 'XXL', '3XL', '4XL'].map((sku) => ({ sku, adjustment: '0.00' })),
    over,
  );

/** The answers of a database in which every row is where the plan left it. */
function world(over: Handlers = {}): Handlers {
  return {
    'product.updateMany': () => ({ count: 1 }),
    'product.findFirst': () => ({ id: 'prod-1' }),
    'productVariant.updateMany': (args: {
      where: { id: { in: string[] } };
    }) => ({
      count: args.where.id.in.length,
    }),
    'supplierModel.updateMany': () => ({ count: 1 }),
    // The ledger rows of the variants: as many as the statement names.
    '$raw.$executeRaw': (args: unknown[]) => {
      const rows = args
        .slice(1)
        .map((v) => (v as { sql?: unknown } | null)?.sql)
        .find(
          (sql): sql is string => typeof sql === 'string' && /^\(/.test(sql),
        );
      return rows ? rows.split('),(').length : 0;
    },
    ...over,
  };
}

function setup(handlers: Handlers = world(), fail?: () => Error) {
  const db = fakePrisma(handlers);
  const runner = fakeRunner(db.tx, fail);
  const writer = new ModelPriceWriter(
    db.prisma,
    runner as ApplyTxRunner,
    new LedgerPriceWriter(),
  );
  const names = () => db.calls.map((c) => `${c.model}.${c.method}`);
  return { db, runner, writer, names };
}

describe('ModelPriceWriter.execute', () => {
  it('first pricing of a draft: base price, one statement per price level, the hide, the ledger, the model', async () => {
    const plan = planOf(FIRST(), FIRST_SHOP());
    expect(plan.action).toBe('PRICE');
    expect(plan.base_price).toBe('76.00');
    const { db, runner, writer, names } = setup();

    const res = await writer.execute(SCOPE, plan, CTX);

    expect(res).toEqual({
      outcome: 'written',
      statements: 8,
      ms: expect.any(Number),
      public_change: false,
      index_change: false,
      zero_guard: false,
    });
    expect(runner.runs).toBe(1);
    expect(names()).toEqual([
      'product.updateMany',
      'productVariant.updateMany',
      'productVariant.updateMany',
      'productVariant.updateMany',
      'productVariant.updateMany',
      '$raw.$executeRaw',
      '$raw.$executeRaw',
      'supplierModel.updateMany',
    ]);

    // The product: by id AND by the creator of the run's store, and only
    // while it still has the base price the plan was read from.
    expect(db.of('product', 'updateMany')[0].args).toEqual({
      where: { id: 'prod-1', creator_id: SCOPE.creator_id, base_price: '0.00' },
      data: { base_price: '76.00' },
    });
    // One statement per distinct pair of old and new adjustment, bounded by
    // the product and by the adjustment the plan was read from.
    const variantWrites = db.of('productVariant', 'updateMany');
    expect(variantWrites.map((c) => c.args)).toEqual([
      {
        where: {
          product_id: 'prod-1',
          id: { in: ['var-XXL'] },
          price_adjustment: '0.00',
        },
        data: { price_adjustment: '11.00' },
      },
      {
        where: {
          product_id: 'prod-1',
          id: { in: ['var-3XL'] },
          price_adjustment: '0.00',
        },
        data: { price_adjustment: '22.00' },
      },
      // The unpriced variant is re-based: its stored absolute price (0)
      // does not move, and it is switched off below.
      {
        where: {
          product_id: 'prod-1',
          id: { in: ['var-4XL'] },
          price_adjustment: '0.00',
        },
        data: { price_adjustment: '-76.00' },
      },
      {
        where: {
          product_id: 'prod-1',
          id: { in: ['var-4XL'] },
          is_active: true,
        },
        data: { is_active: false },
      },
    ]);

    // The ledger rows of the five variants, one set-based statement.
    const [sales, settle] = db.of('$raw').map(rawOf);
    expect(tablesOf(sales.text)).toEqual(['SupplierVariant']);
    expect(sales.values).toEqual(
      expect.arrayContaining(['S', 'M', 'XXL', '3XL', '4XL', '76.00', '98.00']),
    );
    expect(tablesOf(settle.text)).toEqual(['SupplierPendingPrice']);

    // The model: outcome and state of this run.
    expect(db.of('supplierModel', 'updateMany')[0].args).toEqual({
      where: {
        connection_id: SCOPE.connection_id,
        store_id: SCOPE.store_id,
        supplier_code: 'M1',
      },
      data: {
        price_run_id: SCOPE.run_id,
        price_action: 'PRICE',
        price_state: {
          v: 1,
          rule_version: 3,
          base_price: '76.00',
          manual: null,
          zero_guard: null,
        },
      },
    });
  });

  it('writes only the price columns, the active flag and the status of shop rows', async () => {
    const { db, writer } = setup();
    await writer.execute(SCOPE, planOf(FIRST(), FIRST_SHOP()), CTX);
    const shopCalls = db.calls.filter(
      (c) => !c.model.startsWith('supplier') && c.model !== '$raw',
    );
    expect(new Set(shopCalls.map((c) => c.model))).toEqual(
      new Set(['product', 'productVariant']),
    );
    for (const c of shopCalls) {
      const allowed =
        c.model === 'product'
          ? ['base_price', 'status']
          : ['price_adjustment', 'is_active'];
      for (const key of Object.keys((c.args.data ?? {}) as object)) {
        expect(allowed).toContain(key);
      }
    }
    // No stock-keeping code and no cost anywhere in a statement.
    const keys = keysOf(db.calls.map((c) => c.args));
    for (const banned of ['sku', 'cost_price', 'compare_at_price']) {
      expect(keys.has(banned)).toBe(false);
    }
  });

  it('a second execution of the same rows has nothing to write: the plan is refused before a transaction', async () => {
    const shop = shopState('76.00', [
      { sku: 'S', adjustment: '0.00' },
      { sku: 'XXL', adjustment: '11.00' },
    ]);
    const plan = planOf(
      [
        variantInput('S', '3.40', { last: priced('76.00', '3.4') }),
        variantInput('XXL', '3.90', { last: priced('87.00', '3.9') }),
      ],
      shop,
      {
        state: {
          v: 1,
          rule_version: 3,
          base_price: '76.00',
          manual: null,
          zero_guard: null,
        },
      },
    );
    expect(plan.action).toBe('UNCHANGED');
    expect(plan.writes).toBe(false);
    const { db, runner, writer } = setup();
    expect(await writer.execute(SCOPE, plan, CTX)).toEqual({
      outcome: 'failed',
      code: 'PricePlanError:not_writable',
    });
    expect(runner.runs).toBe(0);
    expect(db.calls).toHaveLength(0);
  });

  it('a price change on a published product: public, not an index change; unchanged levels are not written', async () => {
    const shop = shopState(
      '76.00',
      [
        { sku: 'S', adjustment: '0.00' },
        { sku: 'XXL', adjustment: '11.00' },
      ],
      { status: 'PUBLISHED' },
    );
    // XXL: 3.90 -> 4.20 (+7.7 %, under the hold limit) = 92.82 -> 93.
    const plan = planOf(
      [
        variantInput('S', '3.40', { last: priced('76.00', '3.4') }),
        variantInput('XXL', '4.20', { last: priced('87.00', '3.9') }),
      ],
      shop,
    );
    const { db, writer, names } = setup();
    const res = await writer.execute(SCOPE, plan, CTX);
    expect(res).toMatchObject({
      outcome: 'written',
      public_change: true,
      index_change: false,
      zero_guard: false,
    });
    // The base price stays: the product is only proven to be the store's.
    expect(names()).toEqual([
      'product.findFirst',
      'productVariant.updateMany',
      '$raw.$executeRaw',
      '$raw.$executeRaw',
      'supplierModel.updateMany',
    ]);
    expect(db.of('product', 'findFirst')[0].args).toEqual({
      where: {
        id: 'prod-1',
        creator_id: SCOPE.creator_id,
        base_price: '76.00',
      },
      select: { id: true },
    });
    expect(db.of('productVariant')[0].args).toEqual({
      where: {
        product_id: 'prod-1',
        id: { in: ['var-XXL'] },
        price_adjustment: '11.00',
      },
      data: { price_adjustment: '17.00' },
    });
  });

  it('an owner save between the read and the write is never overwritten: rows_moved, nothing kept', async () => {
    // The owner typed a new base price: the product no longer holds 0.00.
    const base = setup(
      world({
        'product.updateMany': (args: { where: { base_price?: string } }) => ({
          count: args.where.base_price === '0.00' ? 0 : 1,
        }),
      }),
    );
    expect(
      await base.writer.execute(SCOPE, planOf(FIRST(), FIRST_SHOP()), CTX),
    ).toEqual({ outcome: 'rows_moved' });
    // The owner typed a price on one variant: its adjustment is no longer
    // the one the plan was read from (same row count as before the save).
    const variant = setup(
      world({
        'productVariant.updateMany': (args: {
          where: { id: { in: string[] }; price_adjustment?: string };
        }) => ({
          count: args.where.id.in.includes('var-3XL')
            ? 0
            : args.where.id.in.length,
        }),
      }),
    );
    expect(
      await variant.writer.execute(SCOPE, planOf(FIRST(), FIRST_SHOP()), CTX),
    ).toEqual({ outcome: 'rows_moved' });
  });

  it('an owner-added variant keeps its absolute price when the base moves (re-based, bound to its old value)', async () => {
    // Stored: base 80, the supplier variant at 80, an owner variant at +10
    // (90 kr) that no ledger row points at. The rule now gives 76.
    const shop = shopState('80.00', [{ sku: 'S', adjustment: '0.00' }], {
      status: 'PUBLISHED',
    });
    shop.variants.push({
      id: 'var-OWN',
      price_adjustment: '10.00',
      is_active: true,
    });
    const plan = planOf(
      [variantInput('S', '3.40', { last: priced('80.00', '3.4') })],
      shop,
    );
    expect(plan.base_price).toBe('76.00');
    expect(plan.rebased).toEqual([
      {
        variant_id: 'var-OWN',
        adjustment_before: '10.00',
        price_adjustment: '14.00',
      },
    ]);
    const { db, writer } = setup();
    expect(await writer.execute(SCOPE, plan, CTX)).toMatchObject({
      outcome: 'written',
    });
    expect(db.of('productVariant', 'updateMany').map((c) => c.args)).toEqual([
      {
        where: {
          product_id: 'prod-1',
          id: { in: ['var-OWN'] },
          price_adjustment: '10.00',
        },
        data: { price_adjustment: '14.00' },
      },
    ]);
    // 76 + 14 = 90: the owner's price did not move.
  });

  it.each([
    [
      "the product is gone or not the store's (base price write)",
      'product.updateMany',
      { count: 0 },
      FIRST_SHOP(),
    ],
    [
      'a variant row is gone',
      'productVariant.updateMany',
      { count: 0 },
      FIRST_SHOP(),
    ],
    [
      'the ledger row of the model is gone',
      'supplierModel.updateMany',
      { count: 0 },
      FIRST_SHOP(),
    ],
    ['a ledger row of a variant is gone', '$raw.$executeRaw', 4, FIRST_SHOP()],
  ])(
    'rows moved (%s): nothing is kept, the outcome says so',
    async (_name, key, answer, shop) => {
      const { writer } = setup(world({ [key]: () => answer }));
      expect(await writer.execute(SCOPE, planOf(FIRST(), shop), CTX)).toEqual({
        outcome: 'rows_moved',
      });
    },
  );

  it("rows moved when the product cannot be proven the store's (no base price write)", async () => {
    const shop = shopState('76.00', [
      { sku: 'S', adjustment: '0.00' },
      { sku: 'XXL', adjustment: '0.00' },
    ]);
    const plan = planOf(
      [
        variantInput('S', '3.40', { last: priced('76.00', '3.4') }),
        variantInput('XXL', '3.90'),
      ],
      shop,
    );
    const { db, writer } = setup(world({ 'product.findFirst': () => null }));
    expect(await writer.execute(SCOPE, plan, CTX)).toEqual({
      outcome: 'rows_moved',
    });
    // Not one variant statement was sent.
    expect(db.of('productVariant')).toHaveLength(0);
  });

  it('a variant the owner switched in between is not counted as switched by the sync', async () => {
    const { writer } = setup(
      world({
        'productVariant.updateMany': (args: {
          where: { id: { in: string[] }; is_active?: boolean };
        }) => ({
          count: args.where.is_active === true ? 0 : args.where.id.in.length,
        }),
      }),
    );
    expect(
      await writer.execute(SCOPE, planOf(FIRST(), FIRST_SHOP()), CTX),
    ).toEqual({ outcome: 'rows_moved' });
  });

  it('a lock timeout is an outcome; a lost run is thrown; anything else fails with a class name only', async () => {
    const plan = planOf(FIRST(), FIRST_SHOP());
    expect(
      await setup(world(), () => new ApplyLockTimeoutError()).writer.execute(
        SCOPE,
        plan,
        CTX,
      ),
    ).toEqual({ outcome: 'lock_timeout' });

    await expect(
      setup(world(), () => new ApplyRunLostError()).writer.execute(
        SCOPE,
        plan,
        CTX,
      ),
    ).rejects.toBeInstanceOf(ApplyRunLostError);

    const secret = new Error('row 3.4000 of prod-1 exploded');
    expect(
      await setup(
        world({
          'productVariant.updateMany': () => {
            throw secret;
          },
        }),
      ).writer.execute(SCOPE, plan, CTX),
    ).toEqual({ outcome: 'failed', code: 'Error' });

    const known = new Prisma.PrismaClientKnownRequestError('boom 76.00', {
      code: 'P2010',
      clientVersion: 'x',
    });
    expect(
      await setup(
        world({
          'product.updateMany': () => {
            throw known;
          },
        }),
      ).writer.execute(SCOPE, plan, CTX),
    ).toEqual({
      outcome: 'failed',
      code: 'PrismaClientKnownRequestError:P2010',
    });

    // A statement timeout inside the transaction is a lock timeout too.
    const waited = new Prisma.PrismaClientKnownRequestError('x', {
      code: 'P2034',
      clientVersion: 'x',
    });
    expect(
      await setup(
        world({
          'product.updateMany': () => {
            throw waited;
          },
        }),
      ).writer.execute(SCOPE, plan, CTX),
    ).toEqual({ outcome: 'lock_timeout' });
  });

  it("zero guard: a published product without a price goes back to draft, and the import's applied state follows", async () => {
    const shop = shopState(
      '0.00',
      [
        { sku: 'A', adjustment: '0.00' },
        { sku: 'B', adjustment: '0.00' },
      ],
      { status: 'PUBLISHED' },
    );
    const plan = planOf(
      [variantInput('A', null), variantInput('B', null)],
      shop,
    );
    expect(plan.zero_guard).toBe(true);
    const applied = {
      v: 1,
      product: {
        text_lang: 'sv-SE',
        fields: { title: 'h' },
        status: 'PUBLISHED',
        status_before_archive: null,
        archived: null,
        option_names: { color: 'Färg', size: 'Storlek' },
        option_values: { color: { '01': 'Vit' }, size: { S: 'S' } },
        links: ['col-1'],
        links_dropped: [],
        image_mode: 'none',
        no_active_runs: [],
        translated: false,
      },
    };
    const { db, writer } = setup(
      world({ 'supplierModel.findUnique': () => ({ applied }) }),
    );
    const res = await writer.execute(SCOPE, plan, CTX);
    expect(res).toMatchObject({
      outcome: 'written',
      zero_guard: true,
      public_change: true,
      index_change: true,
    });

    // Only a PUBLISHED product is taken back, and no price is written.
    expect(db.of('product', 'updateMany')[0].args).toEqual({
      where: {
        id: 'prod-1',
        creator_id: SCOPE.creator_id,
        base_price: '0.00',
        status: 'PUBLISHED',
      },
      data: { status: 'DRAFT' },
    });
    const data = db.of('supplierModel', 'updateMany')[0].args.data;
    const expected = {
      ...applied,
      excluded: null,
      product: { ...applied.product, status: 'DRAFT' },
    };
    expect(data.applied).toEqual(expected);
    expect(data.applied_hash).toBe(appliedHash(expected as never));
    expect(data.price_state.zero_guard).toEqual({
      at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      run_id: SCOPE.run_id,
      status_before: 'PUBLISHED',
    });
    // Never a zero price written (the where clauses name the base price the
    // plan was read from; only the written values matter here).
    expect(
      stringsOf(
        db.calls.map((c) =>
          c.model === '$raw' ? c.args : (c.args as { data?: unknown }).data,
        ),
      ),
    ).not.toContain('0.00');
  });

  it('zero guard: the product is no longer published at the write -> rows moved', async () => {
    const shop = shopState('0.00', [{ sku: 'A', adjustment: '0.00' }], {
      status: 'PUBLISHED',
    });
    const plan = planOf([variantInput('A', null)], shop);
    const { writer } = setup(
      world({ 'product.updateMany': () => ({ count: 0 }) }),
    );
    expect(await writer.execute(SCOPE, plan, CTX)).toEqual({
      outcome: 'rows_moved',
    });
  });

  it('zero guard: an applied state that already says DRAFT (the owner published by hand) is left as it is', async () => {
    const shop = shopState('0.00', [{ sku: 'A', adjustment: '0.00' }], {
      status: 'PUBLISHED',
    });
    const plan = planOf([variantInput('A', null)], shop);
    const { db, writer } = setup(
      world({
        'supplierModel.findUnique': () => ({
          applied: { v: 1, product: { status: 'DRAFT', text_lang: 'sv-SE' } },
        }),
      }),
    );
    await writer.execute(SCOPE, plan, CTX);
    const data = db.of('supplierModel', 'updateMany')[0].args.data;
    expect(data.applied).toBeUndefined();
    expect(data.applied_hash).toBeUndefined();
  });

  it('a held variant: its price stays, one row goes to the pending list, nothing is settled for it', async () => {
    const shop = shopState('76.00', [
      { sku: 'S', adjustment: '0.00' },
      { sku: 'XXL', adjustment: '11.00' },
    ]);
    // S: 3.40 -> 5.10 is +50 %.
    const plan = planOf(
      [
        variantInput('S', '5.10', { last: priced('76.00', '3.4') }),
        variantInput('XXL', '3.90', { last: priced('87.00', '3.9') }),
      ],
      shop,
      {
        state: {
          v: 1,
          rule_version: 3,
          base_price: '76.00',
          manual: null,
          zero_guard: null,
        },
      },
    );
    expect(plan.variants[0].state).toBe('HELD');
    const { db, writer, names } = setup();
    const res = await writer.execute(SCOPE, plan, CTX);
    expect(res.outcome).toBe('written');
    // No shop row moves.
    expect(names()).toEqual([
      '$raw.$executeRaw',
      '$raw.$executeRaw',
      'supplierModel.updateMany',
    ]);
    const [sales, pending] = db.of('$raw').map(rawOf);
    expect(tablesOf(sales.text)).toEqual(['SupplierVariant']);
    expect(sales.values).toEqual(
      expect.arrayContaining(['S', 'HELD', '76.00']),
    );
    expect(pending.text).toContain('INSERT INTO "SupplierPendingPrice"');
    // 5.10 x 22.1 = 112.71 -> 113; (113 - 76) / 76 = 48.68 %.
    expect(pending.values).toEqual(
      expect.arrayContaining(['S', 'M1', 'SEK', '76.00', '113.00', '48.68']),
    );
    // The new supplier base is not in any value this file handed over.
    expect(pending.values).not.toContain('5.1');
    expect(pending.values).not.toContain('5.10');
  });

  it('an approved change is written and its row settled as applied', async () => {
    const shop = shopState('76.00', [{ sku: 'S', adjustment: '0.00' }]);
    const plan = planOf(
      [
        variantInput('S', '5.10', {
          last: {
            ...priced('76.00', '3.4', { status: 'APPROVED', base: '5.1000' }),
            sale_state: 'HELD',
          },
        }),
      ],
      shop,
      {
        state: {
          v: 1,
          rule_version: 3,
          base_price: '76.00',
          manual: null,
          zero_guard: null,
        },
      },
    );
    expect(plan.variants[0].target).toBe('113.00');
    const { db, writer } = setup();
    expect((await writer.execute(SCOPE, plan, CTX)).outcome).toBe('written');
    expect(db.of('product', 'updateMany')[0].args.data).toEqual({
      base_price: '113.00',
    });
    const settle = rawOf(db.of('$raw')[1]);
    expect(tablesOf(settle.text)).toEqual(['SupplierPendingPrice']);
    expect(settle.text).toContain(
      `CASE WHEN (p."status" = 'APPROVED' AND p."supplier_sku" IN (?)) THEN 'APPLIED'`,
    );
    expect(settle.values).toEqual(expect.arrayContaining(['S', 'SEK']));
  });

  it('a hidden variant whose price came back is switched on again, only while it is still off', async () => {
    const shop = shopState('76.00', [
      { sku: 'S', adjustment: '0.00' },
      { sku: 'XXL', adjustment: '11.00', active: false },
    ]);
    const plan = planOf(
      [
        variantInput('S', '3.40', { last: priced('76.00', '3.4') }),
        variantInput('XXL', '3.90', {
          sync_deactivated: true,
          last: {
            sale_amount: '87.00',
            sale_base: null,
            sale_state: 'UNPRICED',
            sale_rule_version: 3,
            pending: null,
          },
        }),
      ],
      shop,
    );
    const { db, writer } = setup();
    expect((await writer.execute(SCOPE, plan, CTX)).outcome).toBe('written');
    expect(db.of('productVariant').map((c) => c.args)).toEqual([
      {
        where: {
          product_id: 'prod-1',
          id: { in: ['var-XXL'] },
          is_active: false,
        },
        data: { is_active: true },
      },
    ]);
  });

  it('refuses a plan it cannot stand behind, before any transaction, without naming a value', async () => {
    const good = () => planOf(FIRST(), FIRST_SHOP());
    const cases: [string, (p: ModelPricePlan) => void, PriceWriteContext?][] = [
      // Never a new zero price.
      ['amount', (p) => (p.base_price = '0.00')],
      ['amount', (p) => (p.base_price = '76')],
      ['amount', (p) => (p.base_price = null)],
      [
        'adjustment_mismatch',
        (p) => (p.variants[2].price_adjustment = '12.00'),
      ],
      ['amount', (p) => (p.variants[2].price_adjustment = '11')],
      ['target', (p) => (p.variants[0].target = '0.00')],
      ['target', (p) => (p.variants[0].target = null)],
      ['target', (p) => (p.variants[0].target = '-5.00')],
      ['target_without_price', (p) => (p.variants[4].target = '1.00')],
      // An unpriced variant is never switched on.
      ['activate_unpriced', (p) => (p.variants[4].set_active = true)],
      ['write_without_variant', (p) => (p.variants[2].variant_id = null)],
      [
        'variant_twice',
        (p) => (p.variants[3].variant_id = p.variants[2].variant_id),
      ],
      ['item_code', (p) => (p.variants[1].supplier_sku = 'S')],
      [
        'ledger_item_code',
        (p) => (p.variants[0].ledger!.supplier_sku = 'OTHER'),
      ],
      ['ledger_state', (p) => (p.variants[0].ledger!.sale_state = 'HELD')],
      [
        'held_state',
        (p) =>
          (p.variants[0].held = {
            old_amount: '1.00',
            new_amount: '2.00',
            change_pct: '100.00',
          }),
      ],
      ['write_without_product', (p) => (p.product_id = null)],
      // The values the plan was read from are required to bind the writes.
      ['snapshot', (p) => (p.base_price_before = null)],
      ['snapshot', (p) => (p.variants[2].adjustment_before = null)],
      ['snapshot', (p) => (p.variants[4].active_before = false)],
      [
        'rebase_without_base',
        (p) => {
          p.base_price_changed = false;
          p.rebased = [
            {
              variant_id: 'var-OWN',
              adjustment_before: '0.00',
              price_adjustment: '1.00',
            },
          ];
        },
      ],
      ['action', (p) => (p.action = 'ERROR' as never)],
      ['currency', () => undefined, { currency: 'kr', rule_version: 3 }],
      ['rule_version', () => undefined, { currency: 'SEK', rule_version: 0 }],
    ];
    for (const [reason, tamper, ctx] of cases) {
      const plan = good();
      tamper(plan);
      const { db, runner, writer } = setup();
      const res = await writer.execute(SCOPE, plan, ctx ?? CTX);
      expect(res).toEqual({
        outcome: 'failed',
        code: `PricePlanError:${reason}`,
      });
      expect(runner.runs).toBe(0);
      expect(db.calls).toHaveLength(0);
    }
  });

  it('a refusal of the ledger port fails the model with a fixed word', async () => {
    const plan = planOf(FIRST(), FIRST_SHOP());
    plan.variants[0].ledger!.sale_base = '3.400001';
    const { writer } = setup();
    expect(await writer.execute(SCOPE, plan, CTX)).toEqual({
      outcome: 'failed',
      code: 'PriceLedgerError:amount',
    });
  });

  it(`a 400-variant model with ${REPRICE_LEVELS_IN_BUDGET} price levels: one transaction, inside the statement budget`, async () => {
    // Eight bases 3.00 .. 3.70 -> 67, 69, 71, 74, 76, 78, 80, 82 kr.
    const skus = Array.from(
      { length: 400 },
      (_x, i) => `V${String(i).padStart(3, '0')}`,
    );
    const variants = skus.map((sku, i) =>
      variantInput(sku, `3.${i % REPRICE_LEVELS_IN_BUDGET}0`),
    );
    const shop = shopState(
      '0.00',
      skus.map((sku) => ({ sku, adjustment: '0.00' })),
    );
    const plan = planOf(variants, shop);
    expect(plan.base_price).toBe('67.00');
    expect(new Set(plan.variants.map((v) => v.target)).size).toBe(
      REPRICE_LEVELS_IN_BUDGET,
    );
    const { db, runner, writer } = setup();
    const res = await writer.execute(SCOPE, plan, CTX);
    expect(runner.runs).toBe(1);
    expect(res.outcome).toBe('written');
    if (res.outcome !== 'written') return;
    // Product, seven changed levels (the cheapest keeps adjustment 0), the
    // ledger rows, the model.
    expect(res.statements).toBe(10);
    expect(res.statements).toBeLessThanOrEqual(REPRICE_STATEMENT_BUDGET);
    expect(db.of('productVariant')).toHaveLength(7);
    expect(
      db
        .of('productVariant')
        .reduce((n, c) => n + (c.args.where.id.in as string[]).length, 0),
    ).toBe(350);
  });

  it('a model with more price levels than the statement cap allows is not written piecemeal', async () => {
    const count = REPRICE_STATEMENT_CAP + 2;
    const skus = Array.from({ length: count }, (_x, i) => `V${i}`);
    const variants = skus.map((sku, i) => variantInput(sku, `${i + 1}.00`));
    const shop = shopState(
      '0.00',
      skus.map((sku) => ({ sku, adjustment: '0.00' })),
    );
    const { db, runner, writer } = setup();
    expect(await writer.execute(SCOPE, planOf(variants, shop), CTX)).toEqual({
      outcome: 'failed',
      code: 'PricePlanError:statement_cap',
    });
    expect(runner.runs).toBe(0);
    expect(db.calls).toHaveLength(0);
  });

  it('a manual model that the zero guard writes is marked manual', async () => {
    // The owner typed 99 on a priced model, then every price row vanished
    // and ... the product stays published with its typed price: no guard.
    // The guard case: stored prices of zero on a manual, published model.
    const shop = shopState('0.00', [{ sku: 'S', adjustment: '0.00' }], {
      status: 'PUBLISHED',
    });
    const plan = planOf(
      [variantInput('S', '3.40', { last: priced('76.00', '3.4') })],
      shop,
      {
        state: {
          v: 1,
          rule_version: 3,
          base_price: '76.00',
          manual: null,
          zero_guard: null,
        },
      },
    );
    expect(plan.variants[0].state).toBe('MANUAL');
    expect(plan.zero_guard).toBe(true);
    const { db, writer } = setup();
    expect((await writer.execute(SCOPE, plan, CTX)).outcome).toBe('written');
    const state = db.of('supplierModel', 'updateMany')[0].args.data.price_state;
    expect(state.manual).toEqual({
      at: expect.any(String),
      run_id: SCOPE.run_id,
    });
    expect(state.zero_guard.status_before).toBe('PUBLISHED');
    // The owner's price is not overwritten: only the status moves.
    expect(db.of('product', 'updateMany')[0].args.data).toEqual({
      status: 'DRAFT',
    });
    expect(db.of('productVariant')).toHaveLength(0);
  });
});

describe('ModelPriceWriter.markOutcomes', () => {
  it("one statement per action on the app's own table, with the claim; an action this run recorded stays", async () => {
    const { db, writer } = setup(world({ '$raw.$executeRaw': () => 2 }));
    await writer.markOutcomes(SCOPE, [
      { supplier_code: 'M1', action: 'UNCHANGED' },
      { supplier_code: 'M2', action: 'UNCHANGED' },
      { supplier_code: 'M2', action: 'UNCHANGED' },
      { supplier_code: 'M3', action: 'ERROR' },
      { supplier_code: 'M4', action: 'NOPE' as never },
    ]);
    const statements = db.of('$raw').map(rawOf);
    expect(statements).toHaveLength(2);
    const [unchanged, error] = statements;
    expect(tablesOf(unchanged.text)).toEqual([
      'SupplierModel',
      'SupplierSyncRun',
    ]);
    expect(unchanged.text).toContain(`r."status" = 'RUNNING'`);
    expect(unchanged.text).toContain('r."claimed_by" = ?');
    expect(unchanged.text).toContain('AND m."price_run_id" IS DISTINCT FROM ?');
    expect(unchanged.values).toEqual(
      expect.arrayContaining(['UNCHANGED', 'M1', 'M2', SCOPE.owner]),
    );
    expect(unchanged.values.filter((v) => v === 'M2')).toHaveLength(1);
    // A failure replaces whatever the run recorded before.
    expect(error.text).not.toContain('IS DISTINCT FROM');
    expect(error.values).toEqual(expect.arrayContaining(['ERROR', 'M3']));
    // Only the outcome columns.
    expect(unchanged.text).toContain(
      'SET "price_run_id" = ?, "price_action" = ?, "updated_at" = ?',
    );
  });

  it('a model found manual for the first time gets its mark; a recorded mark keeps its time', async () => {
    const old = { at: '2026-11-01T00:00:00.000Z', run_id: 'older' };
    const { db, runner, writer } = setup(
      world({
        '$raw.$executeRaw': () => 2,
        'supplierModel.findMany': () => [
          {
            supplier_code: 'M1',
            price_state: {
              v: 1,
              rule_version: 3,
              base_price: '76.00',
              manual: null,
              zero_guard: null,
            },
          },
          {
            supplier_code: 'M2',
            price_state: {
              v: 1,
              rule_version: 3,
              base_price: '80.00',
              manual: old,
              zero_guard: null,
            },
          },
        ],
      }),
    );
    await writer.markOutcomes(SCOPE, [
      { supplier_code: 'M1', action: 'MANUAL' },
      { supplier_code: 'M2', action: 'MANUAL' },
    ]);
    // Inside one transaction with the claim check.
    expect(runner.runs).toBe(1);
    const updates = db.of('supplierModel', 'updateMany');
    expect(updates).toHaveLength(1);
    expect(updates[0].args.where).toEqual({
      connection_id: SCOPE.connection_id,
      store_id: SCOPE.store_id,
      supplier_code: 'M1',
    });
    expect(updates[0].args.data).toEqual({
      price_state: {
        v: 1,
        rule_version: 3,
        base_price: '76.00',
        manual: { at: expect.any(String), run_id: SCOPE.run_id },
        zero_guard: null,
      },
    });
  });

  it('a runner that lost the run marks nothing and does not fail the batch; a real error does', async () => {
    const lost = setup(
      world({ '$raw.$executeRaw': () => 0 }),
      () => new ApplyRunLostError(),
    );
    await expect(
      lost.writer.markOutcomes(SCOPE, [
        { supplier_code: 'M1', action: 'MANUAL' },
      ]),
    ).resolves.toBeUndefined();
    expect(lost.db.of('supplierModel')).toHaveLength(0);

    const broken = setup(
      world({ '$raw.$executeRaw': () => 0 }),
      () => new Error('down'),
    );
    await expect(
      broken.writer.markOutcomes(SCOPE, [
        { supplier_code: 'M1', action: 'MANUAL' },
      ]),
    ).rejects.toThrow('down');
  });

  it('nothing to mark: nothing is sent', async () => {
    const { db, runner, writer } = setup();
    await writer.markOutcomes(SCOPE, []);
    expect(db.calls).toHaveLength(0);
    expect(runner.runs).toBe(0);
  });
});
