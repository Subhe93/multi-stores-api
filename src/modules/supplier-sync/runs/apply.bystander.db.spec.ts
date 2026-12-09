/*
 * A store without the app next to a full pilot import, on a real database
 * (plans/namez-business/PHASE2-DESIGN.md, section 15.3 and test T-I3).
 *
 * The bystander is built to be mistaken for the import's own rows: its
 * products, variants and collections carry the very references and slugs
 * the import writes for its own store ("sup:roly:model:CA6424",
 * "sup:roly:auto:brands", ...). The proof:
 *
 *   1. every shop row of the bystander (products, variants, texts, images,
 *      links, collections, collection names; every column, `updated_at` and
 *      the row version) is identical before and after a first import, a
 *      second run that changes rows, and a run with `refresh_text`;
 *   2. the statement log of those runs holds no write on a shop table that
 *      binds an id of the bystander, and every UPDATE or DELETE on a table
 *      that has `creator_id` names it;
 *   3. the tables the import never writes (stores, apps, orders, users,
 *      creators, platform categories) are unchanged as a whole.
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database (see listing-index/testing/loadtest-db.mockspec.ts), with the
 * migrations applied. Run with --runInBand: the third check reads whole
 * tables, so another spec writing at the same time would fail it. No
 * supplier call is made. It writes only rows of its own ids (`nb-p2g-bys*`)
 * and removes them again.
 */
import {
  autoRef,
  categoryRef,
  modelRef,
  variantRef,
} from '../apply/apply.constants';
import type { ApplyReportBlock } from '../apply/apply.types';
import {
  fixtureId,
  SHOP_TABLES,
  writtenTable,
} from '../apply/writer-db.mockspec';
import { listingDbSpecsEnabled } from '../listing-index/testing/loadtest-db.mockspec';
import { PILOT_EXPECTED } from '../testing/pilot-roly.mockspec';
import { openApplyDb, type ApplyDb } from './apply-db.mockspec';
import {
  creatorShopDigest,
  creatorShopRows,
  recordStatements,
  type StatementRecorder,
} from './apply-proof.mockspec';
import type { ExecuteResult } from './dry-run.executor';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(900_000);

const NS = 'nb-p2g-bys';
const blockOf = (result: ExecuteResult): ApplyReportBlock =>
  (result.report as { apply: ApplyReportBlock }).apply;

/** Tables no statement of the import may write, compared as a whole. */
const NEVER_WRITTEN = [
  'Store',
  'StoreApp',
  'Order',
  'OrderItem',
  'User',
  'Creator',
  'Category',
  'Market',
];
/** Shop tables whose rows carry `creator_id` themselves. */
const CREATOR_SCOPED = ['Product', 'CreatorCategory'];

describeDb('a store without the app during a pilot import (T-I3)', () => {
  let db: ApplyDb;
  let statements: StatementRecorder;
  const ids = {
    user: fixtureId(NS, 'bystander-user'),
    creator: fixtureId(NS, 'bystander-creator'),
    store: fixtureId(NS, 'bystander-store'),
    category: fixtureId(NS, 'bystander-category'),
    products: ['CA6424', 'PO6614', 'BO7501'].map((code) => ({
      code,
      id: fixtureId(NS, `bystander-product-${code}`),
    })),
    brands: fixtureId(NS, 'bystander-brands'),
    cat100: fixtureId(NS, 'bystander-cat-100'),
  };
  /** Every id of a bystander row: none may be bound by a write of the import. */
  let bystanderIds: string[] = [];
  let before: string;
  let wholeBefore: Record<string, string>;

  const removeBystander = async () => {
    // Children go with their product / collection (cascade).
    await db.prisma.product.deleteMany({ where: { creator_id: ids.creator } });
    await db.prisma.creatorCategory.deleteMany({
      where: { creator_id: ids.creator },
    });
    await db.prisma.store.deleteMany({ where: { id: ids.store } });
    await db.prisma.creator.deleteMany({ where: { id: ids.creator } });
    await db.prisma.user.deleteMany({ where: { id: ids.user } });
    await db.prisma.category.deleteMany({ where: { id: ids.category } });
  };

  const addBystander = async () => {
    await db.prisma.user.create({
      data: {
        id: ids.user,
        email: `${NS}-bystander@example.invalid`,
        // Not a usable hash: nobody signs in to this account.
        password_hash: 'bystander-spec-no-login',
        role: 'CREATOR',
        status: 'ACTIVE',
      },
    });
    await db.prisma.creator.create({
      data: { id: ids.creator, user_id: ids.user, display_name: NS },
    });
    // A LIVE store that never had the app: no StoreApp row, no connection.
    await db.prisma.store.create({
      data: {
        id: ids.store,
        creator_id: ids.creator,
        slug: `${NS}-bystander`,
        name: 'Bystander store',
        store_type: 'INDEPENDENT',
        currency: 'SEK',
        status: 'LIVE',
        cache_enabled: false,
        tax_country: 'SE',
      },
    });
    await db.prisma.category.create({
      data: { id: ids.category, slug: `${NS}-bystander-category` },
    });
    // Collections under the import's own references and slugs.
    await db.prisma.creatorCategory.create({
      data: {
        id: ids.brands,
        creator_id: ids.creator,
        slug: 'brands',
        external_ref: autoRef('roly', 'brands'),
        translations: { create: { locale: 'sv', name: 'Bystander brands' } },
      },
    });
    await db.prisma.creatorCategory.create({
      data: {
        id: ids.cat100,
        creator_id: ids.creator,
        parent_id: ids.brands,
        slug: 't-shirts',
        external_ref: categoryRef('roly', '100'),
        translations: { create: { locale: 'sv', name: 'Bystander shirts' } },
      },
    });
    for (const [i, p] of ids.products.entries()) {
      // Products under the import's own references, published, with the
      // columns the import never writes filled in.
      await db.prisma.product.create({
        data: {
          id: p.id,
          creator_id: ids.creator,
          category_id: ids.category,
          product_type: 'TRADITIONAL',
          status: 'PUBLISHED',
          base_price: 100 + i,
          sku: `${NS}-P-${p.code}`,
          brand: 'Bystander',
          mpn: p.code,
          external_ref: modelRef('roly', p.code),
          primary_creator_category_id: ids.cat100,
          variant_option_config: [
            { name: 'Färg', style: 'color', values: ['White'] },
            { name: 'Storlek', style: 'text', values: ['S', 'M'] },
          ],
          translations: {
            create: {
              locale: 'sv',
              title: `Bystander ${p.code}`,
              description: '<p>Bystander text</p>',
              slug: `bystander-${p.code.toLowerCase()}`,
            },
          },
          variants: {
            create: ['S', 'M'].map((size, n) => ({
              sku: `${NS}-V-${p.code}-${size}`,
              // The first pilot item codes of the model, under the import's prefix.
              external_ref: variantRef('roly', `${p.code}010${n + 1}`),
              options: { Färg: 'White', Storlek: size },
              price_adjustment: n,
              stock_quantity: 3,
            })),
          },
          creator_categories: {
            create: [{ creator_category_id: ids.cat100 }],
          },
        },
      });
    }
    const rows = await creatorShopRows(db.prisma, ids.creator);
    bystanderIds = [
      ids.creator,
      ids.store,
      ids.category,
      ...Object.values(rows).flatMap((list) =>
        list.flatMap((r) => r.id.split(':')),
      ),
    ];
  };

  /** Row count and highest row version of a whole table. */
  const wholeTables = async () => {
    const out: Record<string, string> = {};
    for (const table of NEVER_WRITTEN) {
      const rows = await db.prisma.$queryRawUnsafe<
        { n: bigint; v: string | null }[]
      >(
        `SELECT count(*) AS n, max(xmin::text::bigint)::text AS v FROM "${table}"`,
      );
      out[table] = `${rows[0].n}:${rows[0].v ?? '0'}`;
    }
    return out;
  };

  /** The two statement proofs over what one run sent. */
  const expectNoForeignWrite = (
    sent: { query: string; params: string }[],
  ): { shopWrites: number } => {
    let shopWrites = 0;
    for (const { query, params } of sent) {
      const table = writtenTable(query);
      if (table === null) continue;
      // Tables that are never the import's to write.
      expect([table, NEVER_WRITTEN.includes(table)]).toEqual([table, false]);
      if (!SHOP_TABLES.includes(table)) continue;
      shopWrites += 1;
      const hit = bystanderIds.find((id) => params.includes(id));
      expect([query.slice(0, 80), hit ?? null]).toEqual([
        query.slice(0, 80),
        null,
      ]);
      if (CREATOR_SCOPED.includes(table) && !/^\s*INSERT/i.test(query)) {
        const where = query.slice(query.search(/\bWHERE\b/i));
        expect([query.slice(0, 80), /"creator_id"/.test(where)]).toEqual([
          query.slice(0, 80),
          true,
        ]);
      }
      // The import deletes links and images of one product, never a
      // product, a variant or a collection.
      if (/^\s*DELETE/i.test(query)) {
        expect([
          table,
          ['ProductCreatorCategory', 'ProductImage'].includes(table),
        ]).toEqual([table, true]);
      }
    }
    return { shopWrites };
  };

  beforeAll(async () => {
    db = await openApplyDb(NS);
    statements = recordStatements(db.prisma);
    await removeBystander();
    await addBystander();
    before = await creatorShopDigest(db.prisma, ids.creator);
    wholeBefore = await wholeTables();
  });

  afterAll(async () => {
    if (!db) return;
    await removeBystander();
    await db.cleanup();
    await db.close();
  });

  it('the bystander holds rows under the references the import writes', async () => {
    const rows = await creatorShopRows(db.prisma, ids.creator);
    expect(rows.Product).toHaveLength(3);
    expect(rows.ProductVariant).toHaveLength(6);
    expect(rows.ProductTranslation).toHaveLength(3);
    expect(rows.CreatorCategory).toHaveLength(2);
    expect(rows.CreatorCategoryTranslation).toHaveLength(2);
    expect(rows.ProductCreatorCategory).toHaveLength(3);
    expect(bystanderIds.length).toBeGreaterThan(15);
  });

  it('a first pilot import leaves every bystander row as it was', async () => {
    statements.take();
    const result = await db.apply();
    const sent = statements.take();
    expect(result.error).toBeNull();
    expect(result.status).toBe('SUCCEEDED');
    // The import wrote its own rows and adopted none of the bystander's.
    expect(blockOf(result).models.CREATE).toBe(PILOT_EXPECTED.products);
    expect(blockOf(result).collections.created).toBe(
      PILOT_EXPECTED.collections,
    );
    expect(blockOf(result).collections.adopted).toBe(0);
    expect((await db.products()).length).toBe(PILOT_EXPECTED.products);

    expect(expectNoForeignWrite(sent).shopWrites).toBeGreaterThan(
      PILOT_EXPECTED.products,
    );
    expect(await creatorShopDigest(db.prisma, ids.creator)).toBe(before);
    expect(await wholeTables()).toEqual(wholeBefore);
  });

  it('a later run that updates and deactivates leaves them as they were too', async () => {
    // The supplier drops one variant of five models.
    for (const code of ['CA6424', 'PO6614', 'BO7501', 'SU1070', 'MD4005']) {
      const row = await db.prisma.supplierVariant.findFirstOrThrow({
        where: {
          connection_id: db.connectionId,
          model_code: code,
          state: 'ACTIVE',
        },
        orderBy: { supplier_sku: 'asc' },
        select: { id: true },
      });
      await db.prisma.supplierVariant.update({
        where: { id: row.id },
        data: { state: 'MISSING', last_seen_run_id: db.previousRunId },
      });
    }
    statements.take();
    const result = await db.apply({ refresh_text: true });
    const sent = statements.take();
    expect(result.error).toBeNull();
    expect(result.status).toBe('SUCCEEDED');
    expect(blockOf(result).variants.deactivate).toBe(5);

    expect(expectNoForeignWrite(sent).shopWrites).toBeGreaterThan(0);
    expect(await creatorShopDigest(db.prisma, ids.creator)).toBe(before);
    expect(await wholeTables()).toEqual(wholeBefore);
  });

  it('no ledger, run or index row exists for the bystander store', async () => {
    for (const table of [
      'SupplierConnection',
      'SupplierSyncRun',
      'SupplierSyncIssue',
      'SupplierModel',
      'SupplierVariant',
      'SupplierCategoryMap',
      'SupplierAutoCollection',
      'SupplierListingItem',
      'SupplierListingState',
    ]) {
      const rows = await db.prisma.$queryRawUnsafe<{ n: bigint }[]>(
        `SELECT count(*) AS n FROM "${table}" WHERE "store_id" = $1`,
        ids.store,
      );
      expect([table, Number(rows[0].n)]).toEqual([table, 0]);
    }
    // No ledger row of the importing store points at a bystander row.
    const pointing = await db.prisma.supplierModel.count({
      where: { product_id: { in: ids.products.map((p) => p.id) } },
    });
    expect(pointing).toBe(0);
  });
});
