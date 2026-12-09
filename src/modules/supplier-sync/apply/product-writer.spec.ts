/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return -- recorded statements are untyped */
/*
 * The product writer without a database (plans/namez-business/
 * PHASE2-DESIGN.md, sections 5, 6 and 15.3): which statements one model
 * costs, how each is bounded, what is never written, and what a failure
 * answers. The SQL itself, the timeouts and the locks are proven by the DB
 * specs (apply.writer.db.spec.ts, apply.locks.db.spec.ts,
 * apply.budget.db.spec.ts).
 */
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import {
  ApplyLockTimeoutError,
  ApplyRunLostError,
  type ModelWriteResult,
} from './apply.types';
import { ProductWriter } from './product-writer';
import { TX_PREAMBLE_STATEMENTS } from './tx';
import {
  basePlan,
  COLOR,
  createPlan,
  fakeClient,
  fakeRunner,
  keysOf,
  SCOPE,
  shopProduct,
  SIZE,
  type Handlers,
} from './writer-fakes.mockspec';

const NEVER_WRITTEN = [
  'sku',
  'cost_price',
  'compare_at_price',
  'stock_quantity',
  'gtin',
  'weight',
];

function setup(handlers: Handlers = {}, fail?: () => Error) {
  const db = fakeClient({
    // Every collection asked for belongs to the creator, unless a test says no.
    'creatorCategory.findMany': (args) =>
      (args.where.id.in as string[]).map((id) => ({ id })),
    ...handlers,
  });
  const runner = fakeRunner(db.tx, fail);
  const writer = new ProductWriter(db.tx as unknown as PrismaService, runner);
  return { db, runner, writer };
}

const failed = (r: ModelWriteResult) => {
  if (r.ok) throw new Error('expected a failure');
  return r;
};
const passed = (r: ModelWriteResult) => {
  if (!r.ok) throw new Error(`expected success, got ${r.error_name}`);
  return r;
};

/** Values of the set-based ledger statement, as [sku, variant id, mark] rows. */
function ledgerRows(db: ReturnType<typeof fakeClient>) {
  const raw = db.of('$raw', '$executeRaw');
  expect(raw).toHaveLength(1);
  const [strings, ...values] = raw[0].args as [string[], ...unknown[]];
  const sqlText = strings.join('?');
  const joined = values.find(
    (v) => typeof v === 'object' && v !== null && 'values' in v,
  ) as Prisma.Sql;
  const flat = joined.values;
  const rows: unknown[][] = [];
  for (let i = 0; i < flat.length; i += 3) rows.push(flat.slice(i, i + 3));
  return { sqlText, rows, values };
}

describe('ProductWriter.execute: first import', () => {
  it('writes product, text, variants, links and the ledger in one transaction of 11 statements', async () => {
    const { db, runner, writer } = setup();
    const res = passed(await writer.execute(SCOPE, createPlan(3), null));

    expect(runner.runs).toBe(1);
    expect(res.action).toBe('CREATE');
    expect(res.was_listed).toBe(false);
    expect(res.is_listed).toBe(false);
    expect(res.public_changed).toBe(false);
    expect(res.issues).toEqual([]);
    // collection check 1, slug check 2, product 1, text 1, variants 1,
    // links 1, ledger variants 1, ledger model 1; plus the runner's own two.
    expect(db.calls.map((c) => `${c.model}.${c.method}`)).toEqual([
      'creatorCategory.findMany',
      'productTranslation.findFirst',
      'customProductTranslation.findFirst',
      'product.create',
      'productTranslation.create',
      'productVariant.createMany',
      'productCreatorCategory.createMany',
      '$raw.$executeRaw',
      'supplierModel.updateMany',
    ]);
    expect(res.statements).toBe(9 + TX_PREAMBLE_STATEMENTS);

    const product = db.of('product', 'create')[0].args.data;
    expect(Object.keys(product).sort()).toEqual(
      [
        'id',
        'creator_id',
        'external_ref',
        'category_id',
        'product_type',
        'base_price',
        'track_inventory',
        'brand',
        'mpn',
        'variant_option_config',
        'status',
        'primary_creator_category_id',
      ].sort(),
    );
    expect(product).toMatchObject({
      id: res.product_id,
      creator_id: SCOPE.creator_id,
      external_ref: 'sup:roly:model:CA6554',
      category_id: 'platform-cat',
      product_type: 'TRADITIONAL',
      base_price: '0',
      track_inventory: true,
      brand: 'Roly',
      mpn: 'CA6554',
      status: 'DRAFT',
      primary_creator_category_id: 'col-1',
    });

    const text = db.of('productTranslation', 'create')[0].args.data;
    expect(text).toEqual({
      product_id: res.product_id,
      locale: 'sv',
      title: 'Beagle T-shirt',
      description: '<p>Text</p>',
      slug: 'beagle-ca6554',
    });

    const variants = db.of('productVariant', 'createMany')[0].args.data;
    expect(variants).toHaveLength(3);
    for (const v of variants) {
      expect(Object.keys(v).sort()).toEqual(
        [
          'id',
          'product_id',
          'external_ref',
          'options',
          'price_adjustment',
          'is_active',
        ].sort(),
      );
      expect(v.product_id).toBe(res.product_id);
    }
    expect(variants.map((v: any) => v.is_active)).toEqual([true, false, true]);

    expect(db.of('productCreatorCategory', 'createMany')[0].args).toEqual({
      data: [
        { product_id: res.product_id, creator_category_id: 'col-1' },
        { product_id: res.product_id, creator_category_id: 'col-2' },
      ],
      skipDuplicates: true,
    });
  });

  it('stores the new ids on the ledger rows in the same transaction', async () => {
    const { db, writer } = setup();
    const res = passed(await writer.execute(SCOPE, createPlan(3), null));
    const variants = db.of('productVariant', 'createMany')[0].args.data;

    const { sqlText, rows, values } = ledgerRows(db);
    expect(sqlText).toContain('UPDATE "SupplierVariant"');
    // The only table a raw statement names is the import's own.
    expect(sqlText.match(/"[A-Z][A-Za-z]+"/g)).toEqual(['"SupplierVariant"']);
    expect(values).toContain(SCOPE.connection_id);
    expect(rows).toEqual([
      ['CA6554-01-0', variants[0].id, false],
      ['CA6554-01-1', variants[1].id, true],
      ['CA6554-01-2', variants[2].id, false],
    ]);

    const model = db.of('supplierModel', 'updateMany')[0].args;
    expect(model.where).toEqual({
      connection_id: SCOPE.connection_id,
      supplier_code: 'CA6554',
    });
    expect(model.data).toMatchObject({
      product_id: res.product_id,
      last_apply_run_id: SCOPE.run_id,
      last_apply_action: 'CREATE',
      applied: { v: 1, product: null },
      applied_hash: 'h'.repeat(64),
    });
    expect(model.data.applied_at).toBeInstanceOf(Date);
    expect(model.data).not.toHaveProperty('locks');
    expect(model.data).not.toHaveProperty('state');
  });

  it('never names a stock-keeping code, a cost or a stock value', async () => {
    const { db, writer } = setup();
    passed(await writer.execute(SCOPE, createPlan(5), null));
    const keys = new Set<string>();
    for (const call of db.calls) {
      if (call.model !== '$raw') keysOf(call.args, keys);
    }
    for (const banned of NEVER_WRITTEN) expect(keys.has(banned)).toBe(false);
    expect(db.of('product', 'deleteMany')).toHaveLength(0);
    expect(db.of('productVariant', 'deleteMany')).toHaveLength(0);
    expect(db.of('productVariant', 'delete')).toHaveLength(0);
  });

  it('costs the same number of statements for 400 variants', async () => {
    const small = setup();
    const a = passed(await small.writer.execute(SCOPE, createPlan(1), null));
    const big = setup();
    const b = passed(await big.writer.execute(SCOPE, createPlan(400), null));
    expect(b.statements).toBe(a.statements);
    expect(big.db.of('productVariant', 'createMany')[0].args.data).toHaveLength(
      400,
    );
    expect(ledgerRows(big.db).rows).toHaveLength(400);
  });

  it('numbers the slug when it is taken, and says so', async () => {
    const { db, writer } = setup({
      'productTranslation.findFirst': (_a, nth) =>
        nth === 0 ? { id: 'other' } : null,
    });
    const res = passed(await writer.execute(SCOPE, createPlan(1), null));
    expect(db.of('productTranslation', 'create')[0].args.data.slug).toBe(
      'beagle-ca6554-2',
    );
    expect(res.issues).toEqual([
      expect.objectContaining({
        code: 'SLUG_COLLISION',
        ref: 'CA6554',
        level: 'INFO',
      }),
    ]);
    // The slug lookup is scoped to the run's creator.
    expect(
      db.of('productTranslation', 'findFirst')[0].args.where.product.creator_id,
    ).toBe(SCOPE.creator_id);
  });

  it('removes what PostgreSQL refuses from every text', async () => {
    const plan = createPlan(1);
    plan.text!.create!.title = 'Bea\u0000gle \ud800T-shirt';
    plan.text!.create!.description = '<p>a\u0000b</p>';
    plan.product!.create!.brand = 'Ro\u0000ly';
    plan.variants.create[0].options = { [COLOR]: 'Whi\u0000te', [SIZE]: 'S' };
    const { db, writer } = setup();
    passed(await writer.execute(SCOPE, plan, null));
    expect(db.of('productTranslation', 'create')[0].args.data).toMatchObject({
      title: 'Beagle T-shirt',
      description: '<p>ab</p>',
    });
    expect(db.of('product', 'create')[0].args.data.brand).toBe('Roly');
    expect(
      db.of('productVariant', 'createMany')[0].args.data[0].options[COLOR],
    ).toBe('White');
  });
});

describe('ProductWriter.execute: refusals (nothing is sent)', () => {
  const cases: [string, () => Parameters<ProductWriter['execute']>, string][] =
    [
      [
        'a plan that is not to be written',
        () => [SCOPE, basePlan({ write: false }), shopProduct()],
        'ApplyPlanError:not_writable',
      ],
      [
        'a product that is not the one the batch read',
        () => [SCOPE, basePlan(), shopProduct({ id: 'prod-other' })],
        'ApplyOwnershipError',
      ],
      [
        'a product without a batch entry',
        () => [SCOPE, basePlan(), null],
        'ApplyOwnershipError',
      ],
      [
        'a variant the batch did not read',
        () => [
          SCOPE,
          basePlan({
            variants: {
              create: [],
              activate: [],
              deactivate: [{ variant_id: 'var-x', supplier_sku: 'S' }],
              relink: [],
            },
          }),
          shopProduct(),
        ],
        'ApplyOwnershipError',
      ],
      [
        'a ledger repair naming a variant the batch did not read',
        () => [
          SCOPE,
          basePlan({
            variants: {
              create: [],
              activate: [],
              deactivate: [],
              relink: [{ variant_id: 'var-x', supplier_sku: 'S' }],
            },
          }),
          shopProduct(),
        ],
        'ApplyOwnershipError',
      ],
      [
        'an image the batch did not read',
        () => [
          SCOPE,
          basePlan({ images: { create: [], remove_ids: ['img-x'] } }),
          shopProduct(),
        ],
        'ApplyOwnershipError',
      ],
      [
        'a collection that does not exist yet',
        () => [
          SCOPE,
          basePlan({
            links: { add: ['pending:sup:roly:auto:brands'], remove: [] },
          }),
          shopProduct(),
        ],
        'ApplyPlanError:collection_id',
      ],
      [
        'a publish (no model is ready in this phase)',
        () => [
          SCOPE,
          basePlan({
            publish: true,
            product: { set: { status: 'PUBLISHED' } },
          }),
          shopProduct(),
        ],
        'ApplyPlanError:publish_not_supported',
      ],
      [
        'a status going live outside a restore',
        () => [
          SCOPE,
          basePlan({ product: { set: { status: 'PUBLISHED' } } }),
          shopProduct(),
        ],
        'ApplyPlanError:publish_not_supported',
      ],
      [
        'a create over an existing product',
        () => [SCOPE, createPlan(1), shopProduct()],
        'ApplyPlanError:create_over_existing',
      ],
      [
        'a shop write without a product',
        () => [
          SCOPE,
          basePlan({
            action: 'SKIP',
            product_id: null,
            links: { add: ['col-1'], remove: [] },
          }),
          null,
        ],
        'ApplyPlanError:write_without_product',
      ],
      [
        'more variants than the cap',
        () => [SCOPE, createPlan(501), null],
        'ApplyPlanError:too_many_variants',
      ],
      [
        'a reference of another connector',
        () => {
          const plan = createPlan(1);
          plan.product!.create!.external_ref = 'woo:shop:product:1';
          return [SCOPE, plan, null];
        },
        'ApplyPlanError:model_reference',
      ],
      [
        'a variant reference that is not the item code',
        () => {
          const plan = createPlan(1);
          plan.variants.create[0].external_ref = 'sup:roly:variant:OTHER';
          return [SCOPE, plan, null];
        },
        'ApplyPlanError:variant_reference',
      ],
      [
        'an amount that is not a plain decimal',
        () => {
          const plan = createPlan(1);
          plan.product!.create!.base_price = 'NaN';
          return [SCOPE, plan, null];
        },
        'ApplyPlanError:amount',
      ],
      [
        'an image address that is not https',
        () => [
          SCOPE,
          basePlan({
            images: {
              create: [
                {
                  url: 'http://x.example/a.jpg',
                  sort_order: 0,
                  is_featured: true,
                },
              ],
              remove_ids: [],
            },
          }),
          shopProduct(),
        ],
        'ApplyPlanError:image_url',
      ],
    ];

  it.each(cases)('refuses %s', async (_name, build, errorName) => {
    const { db, runner, writer } = setup();
    const res = failed(await writer.execute(...build()));
    expect(res.code).toBe('WRITE_FAILED');
    expect(res.error_name).toBe(errorName);
    expect(runner.runs).toBe(0);
    expect(db.calls).toHaveLength(0);
  });

  it('refuses a collection that is not the creator’s, inside the transaction', async () => {
    const { db, writer } = setup({
      'creatorCategory.findMany': () => [{ id: 'col-1' }],
    });
    const res = failed(await writer.execute(SCOPE, createPlan(1), null));
    expect(res.error_name).toBe('ApplyOwnershipError');
    expect(db.of('creatorCategory', 'findMany')[0].args.where).toEqual({
      creator_id: SCOPE.creator_id,
      id: { in: ['col-1', 'col-2'] },
    });
    expect(db.of('product')).toHaveLength(0);
  });
});

describe('ProductWriter.execute: failures', () => {
  it('answers WRITE_LOCK_TIMEOUT for a lock timeout and never retries', async () => {
    const { runner, writer } = setup({}, () => new ApplyLockTimeoutError());
    const res = failed(await writer.execute(SCOPE, createPlan(1), null));
    expect(res.code).toBe('WRITE_LOCK_TIMEOUT');
    expect(res.error_name).toBe('ApplyLockTimeoutError');
    expect(runner.runs).toBe(1);
  });

  it('throws only when the run was lost', async () => {
    const { writer } = setup({}, () => new ApplyRunLostError());
    await expect(writer.execute(SCOPE, createPlan(1), null)).rejects.toThrow(
      ApplyRunLostError,
    );
  });

  it('answers WRITE_FAILED with the class and code of the error, never its message', async () => {
    const boom = new Prisma.PrismaClientKnownRequestError(
      'Unique constraint failed on secret-row-data',
      { code: 'P2002', clientVersion: 'x' },
    );
    const { writer } = setup({
      'product.create': () => {
        throw boom;
      },
    });
    const res = failed(await writer.execute(SCOPE, createPlan(1), null));
    expect(res.code).toBe('WRITE_FAILED');
    expect(res.error_name).toBe('PrismaClientKnownRequestError:P2002');
    expect(JSON.stringify(res)).not.toContain('secret-row-data');
  });

  it('reads a database lock code inside the transaction as a lock timeout', async () => {
    const { writer } = setup({
      'product.create': () => {
        throw new Prisma.PrismaClientUnknownRequestError(
          'Error occurred during query execution: ConnectorError(PostgresError { code: "55P03", message: "canceling statement due to lock timeout" })',
          { clientVersion: 'x' },
        );
      },
    });
    const res = failed(await writer.execute(SCOPE, createPlan(1), null));
    expect(res.code).toBe('WRITE_LOCK_TIMEOUT');
  });
});

describe('ProductWriter.execute: a later run', () => {
  it('switches variants on and off, bounded by the product, and marks the ledger', async () => {
    const { db, writer } = setup();
    const plan = basePlan({
      variants: {
        create: [
          {
            supplier_sku: 'CA6554-03-0',
            external_ref: 'sup:roly:variant:CA6554-03-0',
            options: { [COLOR]: 'Red', [SIZE]: 'S' },
            price_adjustment: '0',
            is_active: true,
            sync_deactivated: false,
            recreated: true,
          },
        ],
        activate: [{ variant_id: 'var-2', supplier_sku: 'CA6554-02-0' }],
        deactivate: [{ variant_id: 'var-1', supplier_sku: 'CA6554-01-0' }],
        relink: [],
      },
    });
    const res = passed(await writer.execute(SCOPE, plan, shopProduct()));
    expect(res.product_id).toBe('prod-1');

    const updates = db.of('productVariant', 'updateMany').map((c) => c.args);
    expect(updates).toEqual([
      {
        where: { product_id: 'prod-1', id: { in: ['var-2'] } },
        data: { is_active: true },
      },
      {
        where: { product_id: 'prod-1', id: { in: ['var-1'] } },
        data: { is_active: false },
      },
    ]);
    const created = db.of('productVariant', 'createMany')[0].args.data[0];
    expect(created.product_id).toBe('prod-1');
    expect(ledgerRows(db).rows).toEqual([
      ['CA6554-03-0', created.id, false],
      ['CA6554-02-0', 'var-2', false],
      ['CA6554-01-0', 'var-1', true],
    ]);
    // No product row and no text were touched.
    expect(db.of('product')).toHaveLength(0);
    expect(db.of('productTranslation')).toHaveLength(0);
    expect(db.of('supplierModel', 'updateMany')[0].args.data).toMatchObject({
      product_id: 'prod-1',
      last_apply_action: 'UPDATE',
    });
  });

  it('repairs a ledger link without touching the mark or the shop', async () => {
    const { db, writer } = setup();
    const plan = basePlan({
      variants: {
        create: [],
        activate: [],
        deactivate: [],
        relink: [{ variant_id: 'var-1', supplier_sku: 'CA6554-01-0' }],
      },
    });
    const res = passed(await writer.execute(SCOPE, plan, shopProduct()));
    expect(ledgerRows(db).rows).toEqual([['CA6554-01-0', 'var-1', null]]);
    expect(ledgerRows(db).sqlText).toContain('COALESCE(');
    expect(db.of('productVariant')).toHaveLength(0);
    expect(res.public_changed).toBe(false);
    expect(
      db.of('supplierModel', 'updateMany')[0].args.data,
    ).not.toHaveProperty('applied_at');
  });

  it('rewrites a managed column only while it is the value the plan was made from', async () => {
    const { db, writer } = setup();
    const shop = shopProduct({ brand: 'Roly', mpn: null });
    const config = [{ name: COLOR, style: 'color', values: ['White', 'Red'] }];
    const plan = basePlan({
      product: { set: { brand: 'Stamina', mpn: 'CA6554' } },
      text: { set: { title: 'New title', description: '<p>New</p>' } },
      option_config: config,
    });
    passed(await writer.execute(SCOPE, plan, shop));
    expect(db.of('product', 'updateMany')[0].args).toEqual({
      where: {
        id: 'prod-1',
        creator_id: SCOPE.creator_id,
        brand: 'Roly',
        mpn: null,
        variant_option_config: { equals: shop.variant_option_config },
      },
      data: { brand: 'Stamina', mpn: 'CA6554', variant_option_config: config },
    });
    expect(db.of('productTranslation', 'updateMany')[0].args).toEqual({
      where: {
        product_id: 'prod-1',
        locale: 'sv',
        title: 'Beagle T-shirt',
        description: '<p>Text</p>',
      },
      data: { title: 'New title', description: '<p>New</p>' },
    });
  });

  it.each([
    ['product.updateMany', 'ApplyStaleError:product'],
    ['productTranslation.updateMany', 'ApplyStaleError:text'],
    ['supplierModel.updateMany', 'ApplyStaleError:ledger_model'],
  ])(
    'fails the model when %s matches no row (the owner was faster)',
    async (statement, errorName) => {
      const { writer } = setup({ [statement]: () => ({ count: 0 }) });
      const plan = basePlan({
        product: { set: { brand: 'Stamina' } },
        text: { set: { title: 'New title' } },
      });
      const res = failed(await writer.execute(SCOPE, plan, shopProduct()));
      expect(res.code).toBe('WRITE_FAILED');
      expect(res.error_name).toBe(errorName);
    },
  );

  it('archives: the status is written against the status read, and the listing is told', async () => {
    const { db, writer } = setup();
    const plan = basePlan({
      action: 'ARCHIVE',
      product: { set: { status: 'ARCHIVED' } },
      ledger: { state: 'ARCHIVED' },
    });
    const res = passed(
      await writer.execute(SCOPE, plan, shopProduct({ status: 'PUBLISHED' })),
    );
    expect(db.of('product', 'updateMany')[0].args).toEqual({
      where: {
        id: 'prod-1',
        creator_id: SCOPE.creator_id,
        status: 'PUBLISHED',
      },
      data: { status: 'ARCHIVED' },
    });
    expect(res).toMatchObject({
      was_listed: true,
      is_listed: false,
      public_changed: true,
    });
    expect(db.of('supplierModel', 'updateMany')[0].args.data).toMatchObject({
      state: 'ARCHIVED',
      last_apply_action: 'ARCHIVE',
    });
  });

  it('restores the status the product had, also a published one', async () => {
    const { writer } = setup();
    const plan = basePlan({
      action: 'RESTORE',
      product: { set: { status: 'PUBLISHED' } },
      ledger: { state: 'ACTIVE' },
    });
    const res = passed(
      await writer.execute(SCOPE, plan, shopProduct({ status: 'ARCHIVED' })),
    );
    expect(res).toMatchObject({
      was_listed: false,
      is_listed: true,
      public_changed: true,
    });
  });

  it('adds and removes links of this product only', async () => {
    const { db, writer } = setup();
    const plan = basePlan({ links: { add: ['col-2'], remove: ['col-1'] } });
    passed(await writer.execute(SCOPE, plan, shopProduct()));
    expect(db.of('productCreatorCategory', 'deleteMany')[0].args).toEqual({
      where: { product_id: 'prod-1', creator_category_id: { in: ['col-1'] } },
    });
    expect(db.of('productCreatorCategory', 'createMany')[0].args.data).toEqual([
      { product_id: 'prod-1', creator_category_id: 'col-2' },
    ]);
  });

  it('records a new lock with its time and run, and keeps the ones it knew', async () => {
    const { db, writer } = setup({
      'supplierModel.findUnique': () => ({
        locks: {
          description: { at: '2026-12-01T00:00:00.000Z', run_id: 'old' },
          brand: { at: '2026-12-01T00:00:00.000Z', run_id: 'old' },
        },
      }),
    });
    const plan = basePlan({
      locks_new: ['title', 'description'],
      ledger: { locks_clear: ['brand'] },
    });
    passed(await writer.execute(SCOPE, plan, shopProduct()));
    const locks = db.of('supplierModel', 'updateMany')[0].args.data.locks;
    expect(Object.keys(locks).sort()).toEqual(['description', 'title']);
    expect(locks.description).toEqual({
      at: '2026-12-01T00:00:00.000Z',
      run_id: 'old',
    });
    expect(locks.title.run_id).toBe(SCOPE.run_id);
    expect(new Date(locks.title.at).toISOString()).toBe(locks.title.at);
  });

  it('writes an exclusion to the ledger only', async () => {
    const { db, writer } = setup();
    const plan = basePlan({
      action: 'SKIP',
      skip_reason: 'PRODUCT_DELETED_BY_OWNER',
      product_id: null,
      ledger: {
        state: 'EXCLUDED',
        applied: {
          v: 1,
          excluded: { reason: 'product_deleted', run_id: SCOPE.run_id },
          product: null,
        },
      },
    });
    const res = passed(await writer.execute(SCOPE, plan, null));
    expect(db.calls.map((c) => `${c.model}.${c.method}`)).toEqual([
      'supplierModel.updateMany',
    ]);
    const data = db.calls[0].args.data;
    expect(data).toMatchObject({
      state: 'EXCLUDED',
      last_apply_action: 'SKIP',
    });
    // The id of the deleted product stays: "import again" clears it.
    expect(data).not.toHaveProperty('product_id');
    expect(res.product_id).toBeNull();
    expect(res.public_changed).toBe(false);
  });
});

describe('ProductWriter.markOutcomes', () => {
  /** The statement as text with `?` for every value, and its flat values. */
  const statement = (call: { args: any }) => {
    const [strings, ...values] = call.args as [string[], ...unknown[]];
    const sql = Prisma.sql(strings, ...values);
    return { text: sql.sql.replace(/\s+/g, ' ').trim(), values: sql.values };
  };

  it('sends one statement per action on the ledger only, tied to the claim', async () => {
    const { db, writer } = setup();
    await writer.markOutcomes(SCOPE, [
      { supplier_code: 'A', action: 'UNCHANGED' },
      { supplier_code: 'B', action: 'UNCHANGED' },
      { supplier_code: 'B', action: 'UNCHANGED' },
      { supplier_code: 'C', action: 'ERROR' },
    ]);
    expect(db.calls.map((c) => `${c.model}.${c.method}`)).toEqual([
      '$raw.$executeRaw',
      '$raw.$executeRaw',
    ]);

    const unchanged = statement(db.calls[0]);
    // Only the import's own tables are named.
    expect(
      unchanged.text.match(/"Supplier[A-Za-z]+"|"[A-Z][a-z]+[A-Z][A-Za-z]+"/g),
    ).toEqual(['"SupplierModel"', '"SupplierSyncRun"']);
    expect(unchanged.text).toContain('UPDATE "SupplierModel" AS m');
    expect(unchanged.text).toContain('m."supplier_code" IN (?,?)');
    // The claim, in the same statement.
    expect(unchanged.text).toContain(
      `EXISTS ( SELECT 1 FROM "SupplierSyncRun" AS r WHERE r."id" = ? AND r."connection_id" = ? AND r."status" = 'RUNNING' AND r."claimed_by" = ?)`,
    );
    // An action this run recorded stays.
    expect(unchanged.text).toContain(
      'AND m."last_apply_run_id" IS DISTINCT FROM ?',
    );
    expect(unchanged.values[0]).toBe(SCOPE.run_id);
    expect(unchanged.values[1]).toBe('UNCHANGED');
    expect(unchanged.values[2]).toBeInstanceOf(Date);
    expect(unchanged.values.slice(3)).toEqual([
      SCOPE.connection_id,
      'A',
      'B',
      SCOPE.run_id,
      SCOPE.connection_id,
      SCOPE.owner,
      SCOPE.run_id,
    ]);

    // A failure replaces whatever was recorded.
    const error = statement(db.calls[1]);
    expect(error.text).not.toContain('IS DISTINCT FROM');
    expect(error.values[1]).toBe('ERROR');
    expect(error.values.slice(3)).toEqual([
      SCOPE.connection_id,
      'C',
      SCOPE.run_id,
      SCOPE.connection_id,
      SCOPE.owner,
    ]);
  });

  it('sends nothing for an empty list or an unknown action', async () => {
    const { db, writer } = setup();
    await writer.markOutcomes(SCOPE, []);
    await writer.markOutcomes(SCOPE, [
      { supplier_code: 'A', action: 'DROP' as never },
    ]);
    expect(db.calls).toHaveLength(0);
  });
});

describe('ProductWriter.renameOptionValues', () => {
  const stored = [
    {
      name: COLOR,
      style: 'color',
      values: ['White', 'Navy/White', 'Black'],
      colorMap: { White: '#ffffff', Black: '#000000' },
      dualColorMap: { 'Navy/White': ['#1b2a49', '#ffffff'] },
      imageMap: { White: 'https://x.example/w.jpg' },
      swatchMap: { Black: 'https://x.example/b.png' },
      valueMeta: { White: { note: 'kept' } },
      card: { owner: 'dashboard' },
    },
    { name: SIZE, style: 'text', values: ['S', 'M'] },
  ];
  const variantRows = [
    { id: 'v1', options: { [COLOR]: 'White', [SIZE]: 'S' } },
    { id: 'v2', options: { [COLOR]: 'White', [SIZE]: 'M' } },
    { id: 'v3', options: { [COLOR]: 'Black', [SIZE]: 'S' } },
    { id: 'v4', options: { [SIZE]: 'S' } },
  ];
  const handlers: Handlers = {
    'product.findFirst': () => ({
      id: 'prod-1',
      variant_option_config: stored,
    }),
    'productVariant.findMany': () => variantRows,
  };

  it('renames the keys in the config and in the variants that carry them', async () => {
    const { db, writer } = setup(handlers);
    const res = await writer.renameOptionValues(db.tx, SCOPE, 'prod-1', {
      option: COLOR,
      map: { White: 'Vit', Black: 'Svart' },
    });
    expect(res).toEqual({ variants: 3 });
    expect(db.of('product', 'findFirst')[0].args.where).toEqual({
      id: 'prod-1',
      creator_id: SCOPE.creator_id,
    });
    const update = db.of('product', 'updateMany')[0].args;
    expect(update.where).toEqual({
      id: 'prod-1',
      creator_id: SCOPE.creator_id,
    });
    expect(update.data.variant_option_config).toEqual([
      {
        name: COLOR,
        style: 'color',
        values: ['Vit', 'Navy/White', 'Svart'],
        colorMap: { Vit: '#ffffff', Svart: '#000000' },
        dualColorMap: { 'Navy/White': ['#1b2a49', '#ffffff'] },
        imageMap: { Vit: 'https://x.example/w.jpg' },
        swatchMap: { Svart: 'https://x.example/b.png' },
        valueMeta: { Vit: { note: 'kept' } },
        card: { owner: 'dashboard' },
      },
      stored[1],
    ]);
    expect(db.of('productVariant', 'updateMany').map((c) => c.args)).toEqual([
      {
        where: { id: 'v1', product_id: 'prod-1' },
        data: { options: { [COLOR]: 'Vit', [SIZE]: 'S' } },
      },
      {
        where: { id: 'v2', product_id: 'prod-1' },
        data: { options: { [COLOR]: 'Vit', [SIZE]: 'M' } },
      },
      {
        where: { id: 'v3', product_id: 'prod-1' },
        data: { options: { [COLOR]: 'Svart', [SIZE]: 'S' } },
      },
    ]);
  });

  it('renames the option itself and keeps the order of the keys', async () => {
    const { db, writer } = setup(handlers);
    const res = await writer.renameOptionValues(db.tx, SCOPE, 'prod-1', {
      option: COLOR,
      option_to: 'Colour',
      map: {},
    });
    expect(res).toEqual({ variants: 3 });
    expect(
      db.of('product', 'updateMany')[0].args.data.variant_option_config[0].name,
    ).toBe('Colour');
    const first = db.of('productVariant', 'updateMany')[0].args.data.options;
    expect(Object.keys(first)).toEqual(['Colour', SIZE]);
  });

  it('refuses a product that is not the creator’s', async () => {
    const { db, writer } = setup();
    await expect(
      writer.renameOptionValues(db.tx, SCOPE, 'prod-x', {
        option: COLOR,
        map: { White: 'Vit' },
      }),
    ).rejects.toThrow('was not read under');
    expect(db.calls).toHaveLength(1);
  });

  it('refuses a rename that would merge two values', async () => {
    const { db, writer } = setup(handlers);
    await expect(
      writer.renameOptionValues(db.tx, SCOPE, 'prod-1', {
        option: COLOR,
        map: { White: 'Black' },
      }),
    ).rejects.toThrow('rename_value_collision');
    expect(db.of('product', 'updateMany')).toHaveLength(0);
    expect(db.of('productVariant', 'updateMany')).toHaveLength(0);
  });

  it('writes nothing when nothing changes', async () => {
    const { db, writer } = setup(handlers);
    const res = await writer.renameOptionValues(db.tx, SCOPE, 'prod-1', {
      option: COLOR,
      map: { White: 'White' },
    });
    expect(res).toEqual({ variants: 0 });
    expect(db.calls.map((c) => c.method)).toEqual(['findFirst']);
  });

  it('inside execute: fails the model when the stored config is not the one planned from', async () => {
    const { db, writer } = setup(handlers);
    const plan = basePlan({
      option_renames: [{ option: COLOR, map: { White: 'Vit' } }],
    });
    // The batch read another config than the one stored now.
    const res = failed(await writer.execute(SCOPE, plan, shopProduct()));
    expect(res.error_name).toBe('ApplyStaleError:option_config');
    expect(db.of('product', 'updateMany')).toHaveLength(0);
  });

  it('inside execute: renames first, then writes the merged config without a second comparison', async () => {
    const { db, writer } = setup(handlers);
    const merged = [{ name: COLOR, style: 'color', values: ['Vit', 'Svart'] }];
    const plan = basePlan({
      option_renames: [{ option: COLOR, map: { White: 'Vit' } }],
      option_config: merged,
    });
    passed(
      await writer.execute(
        SCOPE,
        plan,
        shopProduct({ variant_option_config: stored }),
      ),
    );
    const updates = db.of('product', 'updateMany').map((c) => c.args);
    expect(updates).toHaveLength(2);
    expect(updates[1]).toEqual({
      where: { id: 'prod-1', creator_id: SCOPE.creator_id },
      data: { variant_option_config: merged },
    });
  });
});
