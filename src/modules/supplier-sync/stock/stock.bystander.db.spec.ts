/*
 * A store without the app next to a full STOCK run, on a real database
 * (plans/namez-business/PHASE4-DESIGN.md, sections 16.3 and 17; T-I3).
 *
 * The bystander is built to be mistaken for the run's own rows: its
 * products and variants carry the very references the import writes
 * (`sup:roly:model:<code>`, `sup:roly:variant:<sku>`), and one ledger row of
 * the run is corrupted on purpose to name a bystander variant as its shop
 * variant. The proof:
 *
 *   1. every shop row of the bystander (products, variants, texts, images,
 *      links, collections; every column and the row version) is identical
 *      before and after a full stock run and a second run that changes
 *      numbers;
 *   2. the statement log of those runs holds no write on a shop table that
 *      binds an id of the bystander;
 *   3. the corrupted ledger row is skipped (its product is not read under
 *      the run's creator), the run still succeeds.
 *
 * The maintenance pass of the design's T-I3 belongs to the maintenance part
 * and is not exercised here.
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database. Written, not run by the implementer. Run with --runInBand.
 * Namespace `nb-p4s-bys`; its rows are removed again.
 */
import { modelRef, variantRef } from '../apply/apply.constants';
import {
  fixtureId,
  SHOP_TABLES,
  writtenTable,
} from '../apply/writer-db.mockspec';
import { listingDbSpecsEnabled } from '../listing-index/testing/loadtest-db.mockspec';
import {
  creatorShopDigest,
  creatorShopRows,
  recordStatements,
  type StatementRecorder,
} from '../runs/apply-proof.mockspec';
import { openStockDb, stockRow, type StockDb } from './stock-db.mockspec';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(900_000);

const NS = 'nb-p4s-bys';

describeDb('a store without the app during a STOCK run (T-I3)', () => {
  let s: StockDb;
  let statements: StatementRecorder;
  const ids = {
    user: fixtureId(NS, 'bystander-user'),
    creator: fixtureId(NS, 'bystander-creator'),
    store: fixtureId(NS, 'bystander-store'),
    category: fixtureId(NS, 'bystander-category'),
  };
  let bystanderIds: string[] = [];
  let bystanderVariant = '';
  let corruptedSku = '';
  let before = '';

  const removeBystander = async () => {
    await s.db.prisma.product.deleteMany({ where: { creator_id: ids.creator } });
    await s.db.prisma.store.deleteMany({ where: { id: ids.store } });
    await s.db.prisma.creator.deleteMany({ where: { id: ids.creator } });
    await s.db.prisma.user.deleteMany({ where: { id: ids.user } });
    await s.db.prisma.category.deleteMany({ where: { id: ids.category } });
  };

  const addBystander = async () => {
    await s.db.prisma.user.create({
      data: {
        id: ids.user,
        email: `${NS}-bystander@example.invalid`,
        // Not a usable hash: nobody signs in to this account.
        password_hash: 'bystander-spec-no-login',
        role: 'CREATOR',
        status: 'ACTIVE',
      },
    });
    await s.db.prisma.creator.create({
      data: { id: ids.creator, user_id: ids.user, display_name: NS },
    });
    await s.db.prisma.store.create({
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
    await s.db.prisma.category.create({
      data: { id: ids.category, slug: `${NS}-bystander-category` },
    });
    // Products under the run's own references, published, tracked, with
    // stock numbers of their own.
    const imported = await s.imported();
    const byModel = new Map<string, string[]>();
    for (const r of imported) {
      const list = byModel.get(r.model_code) ?? [];
      list.push(r.supplier_sku);
      byModel.set(r.model_code, list);
    }
    for (const [code, skus] of [...byModel.entries()].slice(0, 3)) {
      await s.db.prisma.product.create({
        data: {
          id: fixtureId(NS, `bystander-product-${code}`),
          creator_id: ids.creator,
          category_id: ids.category,
          product_type: 'TRADITIONAL',
          status: 'PUBLISHED',
          track_inventory: true,
          base_price: 100,
          sku: `${NS}-P-${code}`,
          external_ref: modelRef('roly', code),
          translations: {
            create: {
              locale: 'sv',
              title: `Bystander ${code}`,
              description: '<p>Bystander text</p>',
              slug: `bystander-${code.toLowerCase()}`,
            },
          },
          variants: {
            create: skus.slice(0, 2).map((sku, n) => ({
              sku: `${NS}-V-${sku}`,
              external_ref: variantRef('roly', sku),
              options: { Storlek: `S${n}` },
              stock_quantity: 3,
            })),
          },
        },
      });
    }
    const rows = await creatorShopRows(s.db.prisma, ids.creator);
    bystanderIds = [
      ids.creator,
      ids.store,
      ids.category,
      ...Object.values(rows).flatMap((list) =>
        list.flatMap((r) => r.id.split(':')),
      ),
    ];
    bystanderVariant = rows.ProductVariant[0].id;
  };

  beforeAll(async () => {
    s = await openStockDb(NS);
    statements = recordStatements(s.db.prisma);
    await removeBystander();
    await addBystander();
    // One ledger row of the run names a bystander variant (a corrupted
    // link): the shop writer must never write it.
    const victim = (await s.imported())[0];
    corruptedSku = victim.supplier_sku;
    await s.db.prisma.supplierVariant.updateMany({
      where: { connection_id: s.db.connectionId, supplier_sku: corruptedSku },
      data: { variant_id: bystanderVariant },
    });
    before = await creatorShopDigest(s.db.prisma, ids.creator);
  });

  afterAll(async () => {
    if (!s) return;
    await removeBystander();
    await s.db.cleanup();
    await s.db.close();
  });

  const expectNoForeignWrite = (sent: { query: string; params: string }[]) => {
    let shopWrites = 0;
    for (const { query, params } of sent) {
      const table = writtenTable(query);
      if (table === null || !SHOP_TABLES.includes(table)) continue;
      shopWrites += 1;
      // A stock run writes one shop table, and only by an update.
      expect([table, /^\s*UPDATE/i.test(query)]).toEqual([
        'ProductVariant',
        true,
      ]);
      const hit = bystanderIds.find((id) => params.includes(id));
      expect([query.slice(0, 80), hit ?? null]).toEqual([
        query.slice(0, 80),
        null,
      ]);
    }
    return shopWrites;
  };

  it('a full stock run leaves every bystander row as it was', async () => {
    s.answers.MU = (await s.imported()).map((r, i) =>
      stockRow(r.supplier_sku, i + 1),
    );
    // The corrupted row is in the answer like every other.
    expect(s.answers.MU.some((r) => r.sku === corruptedSku)).toBe(true);
    statements.take();
    const result = await s.run('APPLY');
    const sent = statements.take();
    expect(result.error).toBeNull();
    expect(result.status).toBe('SUCCEEDED');
    expect(expectNoForeignWrite(sent)).toBeGreaterThan(0);
    expect(await creatorShopDigest(s.db.prisma, ids.creator)).toBe(before);
    // The corrupted link was skipped, not followed.
    expect(result.stats.stock_run?.shop.skipped_gone).toBeGreaterThanOrEqual(1);
  });

  it('a second run that changes numbers leaves it as it was too', async () => {
    s.answers.MU = (await s.imported()).map((r) => stockRow(r.supplier_sku, 5));
    statements.take();
    const result = await s.run('APPLY');
    const sent = statements.take();
    expect(result.status).toBe('SUCCEEDED');
    expect(expectNoForeignWrite(sent)).toBeGreaterThan(0);
    expect(await creatorShopDigest(s.db.prisma, ids.creator)).toBe(before);
  });
});
