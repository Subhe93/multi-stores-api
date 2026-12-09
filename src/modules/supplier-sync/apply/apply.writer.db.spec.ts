/* eslint-disable @typescript-eslint/no-unsafe-member-access -- row JSON is untyped in tests */
/*
 * The product writer and the shop reader on a real database (plans/
 * namez-business/PHASE2-DESIGN.md, test T-D2, writer half; also the rows of
 * a first import, the stale-value rule and the claim check).
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database (listing-index/testing/loadtest-db.mockspec.ts). It writes only
 * rows of its own namespace and removes them again. The plans are written by
 * hand; the planner has its own specs and the whole pilot is proven by
 * apply.pilot.db.spec.ts.
 */
import { listingDbSpecsEnabled } from '../listing-index/testing/loadtest-db.mockspec';
import { ApplyRunLostError, type ModelWriteResult } from './apply.types';
import {
  COLOR,
  openWriterDb,
  realStatements,
  shopWrites,
  SIZE,
  type WriterDb,
} from './writer-db.mockspec';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(300_000);

const passed = (r: ModelWriteResult) => {
  if (!r.ok) throw new Error(`expected success, got ${r.error_name}`);
  return r;
};
const failed = (r: ModelWriteResult) => {
  if (r.ok) throw new Error('expected a failure');
  return r;
};

describeDb('product writer on the database (T-D2, writer half)', () => {
  let db: WriterDb;
  const MODELS: [string, number][] = [
    ['M1', 1],
    ['M2', 12],
    ['M3', 60],
  ];
  const productIds = new Map<string, string>();
  let bystanderBefore: string;

  const readKeys = () =>
    MODELS.map(([code]) => ({
      supplier_code: code,
      product_id: productIds.get(code) ?? null,
    }));

  beforeAll(async () => {
    db = await openWriterDb('nb-p2w');
    bystanderBefore = await db.bystanderDigest();
  });

  afterAll(async () => {
    if (!db) return;
    await db.cleanup();
    await db.close();
  });

  it('first import: writes the rows of three models, one transaction each', async () => {
    for (const [code, count] of MODELS) {
      const plan = await db.seedModel(code, count);
      db.log.take();
      const res = passed(await db.writer.execute(db.scope, plan, null));
      const log = db.log.take();
      // The count the writer reports is the count the database saw.
      expect(realStatements(log)).toHaveLength(res.statements);
      expect(res.action).toBe('CREATE');
      expect(res.is_listed).toBe(false);
      expect(res.public_changed).toBe(false);
      productIds.set(code, res.product_id!);
    }

    const products = await db.prisma.product.findMany({
      where: { creator_id: db.scope.creator_id },
      select: {
        id: true,
        external_ref: true,
        status: true,
        product_type: true,
        category_id: true,
        track_inventory: true,
        brand: true,
        mpn: true,
        sku: true,
        cost_price: true,
        compare_at_price: true,
        stock_quantity: true,
        gtin: true,
        base_price: true,
        primary_creator_category_id: true,
        translations: { select: { locale: true, title: true, slug: true } },
        creator_categories: { select: { creator_category_id: true } },
        _count: { select: { variants: true, images: true } },
      },
      orderBy: { external_ref: 'asc' },
    });
    expect(products.map((p) => p.external_ref)).toEqual([
      'sup:roly:model:M1',
      'sup:roly:model:M2',
      'sup:roly:model:M3',
    ]);
    for (const [i, p] of products.entries()) {
      const [code, count] = MODELS[i];
      expect(p.id).toBe(productIds.get(code));
      expect(p.status).toBe('DRAFT');
      expect(p.product_type).toBe('TRADITIONAL');
      expect(p.category_id).toBe(db.categoryId);
      expect(p.track_inventory).toBe(true);
      expect(p.brand).toBe('Roly');
      expect(p.mpn).toBe(code);
      expect(p.base_price.toString()).toBe('0');
      // Never written: column defaults.
      expect(p.sku).toBeNull();
      expect(p.cost_price).toBeNull();
      expect(p.compare_at_price).toBeNull();
      expect(p.stock_quantity).toBeNull();
      expect(p.gtin).toBeNull();
      expect(p.primary_creator_category_id).toBe(db.collections[0]);
      expect(p.translations).toEqual([
        {
          locale: 'sv',
          title: `Model ${code}`,
          // The bystander's product has the slug `model-m1` too: slugs are
          // unique per creator, so no number is added here.
          slug: `model-${code.toLowerCase()}`,
        },
      ]);
      expect(
        p.creator_categories.map((l) => l.creator_category_id).sort(),
      ).toEqual([...db.collections].sort());
      expect(p._count).toEqual({ variants: count, images: 0 });
    }

    const variants = await db.prisma.productVariant.findMany({
      where: { product_id: { in: [...productIds.values()] } },
      select: {
        external_ref: true,
        sku: true,
        compare_at_price: true,
        stock_quantity: true,
        is_active: true,
        price_adjustment: true,
      },
    });
    expect(variants).toHaveLength(73);
    expect(variants.filter((v) => v.sku !== null)).toHaveLength(0);
    expect(variants.filter((v) => v.compare_at_price !== null)).toHaveLength(0);
    expect(variants.filter((v) => v.stock_quantity !== null)).toHaveLength(0);
    expect(variants.every((v) => v.is_active)).toBe(true);
    expect(variants.every((v) => v.price_adjustment.toString() === '0')).toBe(
      true,
    );
    expect(
      variants.every((v) => v.external_ref?.startsWith('sup:roly:variant:M')),
    ).toBe(true);
  });

  it('first import: the ledger rows carry the ids, written in the same transaction', async () => {
    const models = await db.prisma.supplierModel.findMany({
      where: { connection_id: db.scope.connection_id },
      select: {
        supplier_code: true,
        product_id: true,
        applied: true,
        applied_hash: true,
        applied_at: true,
        locks: true,
        last_apply_run_id: true,
        last_apply_action: true,
      },
      orderBy: { supplier_code: 'asc' },
    });
    expect(models).toHaveLength(3);
    for (const m of models) {
      expect(m.product_id).toBe(productIds.get(m.supplier_code));
      expect(m.applied).toEqual({ v: 1, product: null });
      expect(m.applied_hash).toBe('c'.repeat(64));
      expect(m.applied_at).toBeInstanceOf(Date);
      expect(m.locks).toBeNull();
      expect(m.last_apply_run_id).toBe(db.scope.run_id);
      expect(m.last_apply_action).toBe('CREATE');
    }
    const ledger = await db.prisma.supplierVariant.findMany({
      where: { connection_id: db.scope.connection_id },
      select: { supplier_sku: true, variant_id: true, sync_deactivated: true },
    });
    const shop = await db.prisma.productVariant.findMany({
      where: { product_id: { in: [...productIds.values()] } },
      select: { id: true, external_ref: true },
    });
    const byRef = new Map(shop.map((v) => [v.external_ref, v.id]));
    expect(ledger).toHaveLength(73);
    for (const row of ledger) {
      expect(row.variant_id).toBe(
        byRef.get(`sup:roly:variant:${row.supplier_sku}`),
      );
      expect(row.sync_deactivated).toBe(false);
    }
  });

  it('second run: four reads, no statement on a shop table, no row version moved', async () => {
    const stamps = async () =>
      (
        await db.prisma.$queryRawUnsafe<{ id: string; v: string; u: Date }[]>(
          `SELECT id, xmin::text AS v, updated_at AS u FROM "Product" WHERE creator_id = $1 ORDER BY id`,
          db.scope.creator_id,
        )
      ).map((r) => `${r.id}:${r.v}:${r.u.toISOString()}`);
    const variantStamp = async () =>
      (
        await db.prisma.$queryRawUnsafe<{ n: bigint; v: string | null }[]>(
          `SELECT count(*) AS n, max(xmin::text::bigint)::text AS v FROM "ProductVariant" WHERE product_id = ANY($1::text[])`,
          [...productIds.values()],
        )
      ).map((r) => `${r.n}:${r.v}`);
    const before = [await stamps(), await variantStamp()];

    db.log.take();
    const state = await db.reader.read(db.scope, readKeys());
    // What an unchanged batch does after planning: mark the outcomes.
    await db.writer.markOutcomes(
      db.scope,
      MODELS.map(([code]) => ({ supplier_code: code, action: 'UNCHANGED' })),
    );
    const log = realStatements(db.log.take());

    expect(state.statements).toBe(4);
    expect(log).toHaveLength(5);
    expect(shopWrites(log)).toEqual([]);
    expect([await stamps(), await variantStamp()]).toEqual(before);

    // The reader hands back what the writer wrote.
    for (const [code, count] of MODELS) {
      const p = state.by_code.get(code)!;
      expect(p.id).toBe(productIds.get(code));
      expect(p.status).toBe('DRAFT');
      expect(p.translation?.title).toBe(`Model ${code}`);
      expect(p.variants).toHaveLength(count);
      expect(p.link_ids.sort()).toEqual([...db.collections].sort());
      // The reader orders variants by id, not by creation: the first one
      // the plan created is looked up by its reference.
      const firstRef = `sup:roly:variant:${code}-0000`;
      expect(
        p.variants.find((v) => v.external_ref === firstRef)?.options,
      ).toEqual({ [COLOR]: 'Colour 1', [SIZE]: 'XS' });
    }

    // Same run: the recorded CREATE stays (a resumed run counts exactly).
    const sameRun = await db.prisma.supplierModel.findMany({
      where: { connection_id: db.scope.connection_id },
      select: { last_apply_action: true },
    });
    expect(sameRun.map((m) => m.last_apply_action)).toEqual([
      'CREATE',
      'CREATE',
      'CREATE',
    ]);
  });

  it('second run under a new run id: every model is recorded UNCHANGED', async () => {
    // One active run per connection (the partial unique index): the run of
    // the fixture ends before the next one starts, as it does in production.
    await db.prisma.supplierSyncRun.update({
      where: { id: db.scope.run_id },
      data: { status: 'SUCCEEDED', claimed_by: null, finished_at: new Date() },
    });
    const next = await db.prisma.supplierSyncRun.create({
      data: {
        connection_id: db.scope.connection_id,
        store_id: db.scope.store_id,
        kind: 'IMPORT',
        mode: 'APPLY',
        status: 'RUNNING',
        claimed_by: db.scope.owner,
        heartbeat_at: new Date(),
        attempt: 1,
      },
      select: { id: true },
    });
    const scope = { ...db.scope, run_id: next.id };
    const outcomes = MODELS.map(([code]) => ({
      supplier_code: code,
      action: 'UNCHANGED' as const,
    }));
    await db.writer.markOutcomes(scope, outcomes);
    const rows = await db.prisma.supplierModel.findMany({
      where: { connection_id: db.scope.connection_id },
      select: { last_apply_run_id: true, last_apply_action: true },
    });
    expect(rows).toEqual(
      MODELS.map(() => ({
        last_apply_run_id: next.id,
        last_apply_action: 'UNCHANGED',
      })),
    );

    // A failure replaces the action this run recorded; another one does not.
    await db.writer.markOutcomes(scope, [
      { supplier_code: 'M1', action: 'ERROR' },
      { supplier_code: 'M2', action: 'SKIP' },
    ]);
    const after = await db.prisma.supplierModel.findMany({
      where: { connection_id: db.scope.connection_id },
      select: { supplier_code: true, last_apply_action: true },
      orderBy: { supplier_code: 'asc' },
    });
    expect(after.map((m) => m.last_apply_action)).toEqual([
      'ERROR',
      'UNCHANGED',
      'UNCHANGED',
    ]);

    // A runner that no longer owns the run marks nothing.
    await db.writer.markOutcomes({ ...scope, owner: 'someone-else#9' }, [
      { supplier_code: 'M2', action: 'ERROR' },
    ]);
    const m2 = await db.prisma.supplierModel.findFirst({
      where: { connection_id: db.scope.connection_id, supplier_code: 'M2' },
      select: { last_apply_action: true },
    });
    expect(m2?.last_apply_action).toBe('UNCHANGED');
    await db.prisma.supplierSyncRun.delete({ where: { id: next.id } });
    // The later tests write under the run of the fixture again.
    await db.prisma.supplierSyncRun.update({
      where: { id: db.scope.run_id },
      data: {
        status: 'RUNNING',
        claimed_by: db.scope.owner,
        heartbeat_at: new Date(),
        finished_at: null,
      },
    });
  });

  it('later run: variants go off and on, and the ledger remembers who did it', async () => {
    const state = await db.reader.read(db.scope, readKeys());
    const shop = state.by_code.get('M2')!;
    const [first, second] = shop.variants;
    const sku = (ref: string | null) => ref!.replace('sup:roly:variant:', '');

    const off = db.updatePlan('M2', shop.id);
    off.variants.deactivate = [
      { variant_id: first.id, supplier_sku: sku(first.external_ref) },
    ];
    off.variants.relink = [
      { variant_id: second.id, supplier_sku: sku(second.external_ref) },
    ];
    db.log.take();
    passed(await db.writer.execute(db.scope, off, shop));
    const writes = shopWrites(db.log.take());
    // One bounded update of the variant table and nothing else in the shop.
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatch(/"ProductVariant"/);

    const rows = await db.prisma.productVariant.findMany({
      where: { product_id: shop.id, is_active: false },
      select: { id: true },
    });
    expect(rows.map((r) => r.id)).toEqual([first.id]);
    const marks = async (): Promise<Record<string, boolean | null>> =>
      Object.fromEntries(
        (
          await db.prisma.supplierVariant.findMany({
            where: {
              connection_id: db.scope.connection_id,
              supplier_sku: {
                in: [sku(first.external_ref), sku(second.external_ref)],
              },
            },
            select: { variant_id: true, sync_deactivated: true },
          })
        ).map((r) => [r.variant_id ?? '', r.sync_deactivated] as const),
      );
    // The repaired link keeps its mark; the switched-off variant is marked.
    expect(await marks()).toEqual({ [first.id]: true, [second.id]: false });

    const again = await db.reader.read(db.scope, readKeys());
    const on = db.updatePlan('M2', shop.id);
    on.variants.activate = [
      { variant_id: first.id, supplier_sku: sku(first.external_ref) },
    ];
    passed(await db.writer.execute(db.scope, on, again.by_code.get('M2')!));
    expect(
      await db.prisma.productVariant.count({
        where: { product_id: shop.id, is_active: false },
      }),
    ).toBe(0);
    expect(await marks()).toEqual({ [first.id]: false, [second.id]: false });
  });

  it('later run: a title the owner edited after the batch read is not overwritten, and nothing else of the model is written', async () => {
    const state = await db.reader.read(db.scope, readKeys());
    const shop = state.by_code.get('M3')!;
    // The owner saves a new title between the read and the write.
    await db.prisma.productTranslation.updateMany({
      where: { product_id: shop.id, locale: 'sv' },
      data: { title: 'Edited by the owner' },
    });
    const plan = db.updatePlan('M3', shop.id);
    plan.text = { set: { title: 'Supplier title' } };
    plan.variants.deactivate = [
      {
        variant_id: shop.variants[0].id,
        supplier_sku: shop.variants[0].external_ref!.replace(
          'sup:roly:variant:',
          '',
        ),
      },
    ];
    plan.locks_new = ['title'];
    const res = failed(await db.writer.execute(db.scope, plan, shop));
    expect(res.code).toBe('WRITE_FAILED');
    expect(res.error_name).toBe('ApplyStaleError:text');

    const text = await db.prisma.productTranslation.findFirst({
      where: { product_id: shop.id, locale: 'sv' },
      select: { title: true },
    });
    expect(text?.title).toBe('Edited by the owner');
    // The whole transaction was rolled back.
    expect(
      await db.prisma.productVariant.count({
        where: { product_id: shop.id, is_active: false },
      }),
    ).toBe(0);
    const model = await db.prisma.supplierModel.findFirst({
      where: { connection_id: db.scope.connection_id, supplier_code: 'M3' },
      select: { locks: true },
    });
    expect(model?.locks).toBeNull();

    // With the fresh read the same change goes through and the lock is kept.
    const fresh = await db.reader.read(db.scope, readKeys());
    const retry = db.updatePlan('M3', shop.id);
    retry.locks_new = ['title'];
    passed(await db.writer.execute(db.scope, retry, fresh.by_code.get('M3')!));
    const locked = await db.prisma.supplierModel.findFirst({
      where: { connection_id: db.scope.connection_id, supplier_code: 'M3' },
      select: { locks: true },
    });
    expect((locked?.locks as any).title.run_id).toBe(db.scope.run_id);
  });

  it('later run: the option config is written only over the config the plan was made from', async () => {
    const state = await db.reader.read(db.scope, readKeys());
    const shop = state.by_code.get('M1')!;
    const merged = [
      { name: COLOR, style: 'color', values: ['Colour 1', 'Colour 2'] },
      { name: SIZE, style: 'text', values: ['XS'] },
    ];
    const plan = db.updatePlan('M1', shop.id);
    plan.option_config = merged;
    passed(await db.writer.execute(db.scope, plan, shop));
    // The same plan on the stale read: the stored config is another one now.
    const res = failed(await db.writer.execute(db.scope, plan, shop));
    expect(res.error_name).toBe('ApplyStaleError:product');
    const row = await db.prisma.product.findUnique({
      where: { id: shop.id },
      select: { variant_option_config: true },
    });
    expect(row?.variant_option_config).toEqual(merged);
  });

  it('renames option values in the config and in the variants, in one transaction', async () => {
    const state = await db.reader.read(db.scope, readKeys());
    const shop = state.by_code.get('M2')!;
    const plan = db.updatePlan('M2', shop.id);
    plan.option_renames = [
      { option: COLOR, map: { 'Colour 1': 'Vit' } },
      { option: SIZE, option_to: 'Size', map: {} },
    ];
    passed(await db.writer.execute(db.scope, plan, shop));
    const row = await db.prisma.product.findUnique({
      where: { id: shop.id },
      select: {
        variant_option_config: true,
        variants: { select: { options: true } },
      },
    });
    const config = row?.variant_option_config as any[];
    expect(config[0].values).toEqual(['Vit', 'Colour 2']);
    expect(config[1].name).toBe('Size');
    const options = row!.variants.map(
      (v) => v.options as Record<string, string>,
    );
    expect(options).toHaveLength(12);
    expect(options.filter((o) => o[COLOR] === 'Vit')).toHaveLength(8);
    expect(options.filter((o) => o[COLOR] === 'Colour 2')).toHaveLength(4);
    expect(
      options.every((o) => typeof o.Size === 'string' && !(SIZE in o)),
    ).toBe(true);
  });

  it('refuses a second product for the same model (the unique reference holds)', async () => {
    const plan = await db.seedModel('M4', 2);
    passed(await db.writer.execute(db.scope, plan, null));
    const res = failed(await db.writer.execute(db.scope, plan, null));
    expect(res.code).toBe('WRITE_FAILED');
    expect(res.error_name).toBe('PrismaClientKnownRequestError:P2002');
    expect(
      await db.prisma.product.count({
        where: {
          creator_id: db.scope.creator_id,
          external_ref: 'sup:roly:model:M4',
        },
      }),
    ).toBe(1);
  });

  it('refuses a collection of another store and writes nothing', async () => {
    const plan = await db.seedModel('M5', 2);
    plan.links.add = [db.collections[0], db.foreignCollection];
    const res = failed(await db.writer.execute(db.scope, plan, null));
    expect(res.error_name).toBe('ApplyOwnershipError');
    expect(
      await db.prisma.product.count({
        where: {
          creator_id: db.scope.creator_id,
          external_ref: 'sup:roly:model:M5',
        },
      }),
    ).toBe(0);
  });

  it('a runner that lost the run commits nothing', async () => {
    const plan = await db.seedModel('M6', 3);
    await expect(
      db.writer.execute({ ...db.scope, owner: 'someone-else#9' }, plan, null),
    ).rejects.toThrow(ApplyRunLostError);
    expect(
      await db.prisma.product.count({
        where: {
          creator_id: db.scope.creator_id,
          external_ref: 'sup:roly:model:M6',
        },
      }),
    ).toBe(0);
    const model = await db.prisma.supplierModel.findFirst({
      where: { connection_id: db.scope.connection_id, supplier_code: 'M6' },
      select: { product_id: true, last_apply_run_id: true },
    });
    expect(model).toEqual({ product_id: null, last_apply_run_id: null });
  });

  it('left every row of the other store as it was', async () => {
    expect(await db.bystanderDigest()).toBe(bystanderBefore);
  });
});
