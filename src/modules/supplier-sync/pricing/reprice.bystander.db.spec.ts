/*
 * A store without the app next to a full pilot price run, on a real database
 * (plans/namez-business/PHASE3-DESIGN.md, section 15 and test T-I3).
 *
 * The bystander is built to be mistaken for the rows a price run writes: its
 * products and variants carry the very references of the pilot
 * ("sup:roly:model:CA6424", "sup:roly:variant:CA64240101", ...), they are
 * published, they have prices, a cost, a compare-at price and price rows of
 * a market of their own. The proof:
 *
 *   1. every shop row of the bystander (products, variants, texts, images,
 *      links, collections; every column, `updated_at` and the row version)
 *      and every one of its market price rows is identical before and after
 *      a first price run, a rule change and a run that changes nothing;
 *   2. the statement log of those runs holds no write that binds an id of
 *      the bystander; every UPDATE of `Product` names `creator_id` and every
 *      UPDATE of `ProductVariant` names `product_id`; no shop table other
 *      than those two is written, and nothing is inserted or deleted there;
 *   3. the tables a price run never writes (stores, apps, markets, market
 *      prices, orders, users, creators, platform categories) are unchanged
 *      as a whole;
 *   4. no rule set, pending price, ledger or run row exists for the
 *      bystander store.
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database (see listing-index/testing/loadtest-db.mockspec.ts), with the
 * migration 20261217120000_supplier_sync_prices applied. Run with
 * --runInBand: the third check reads whole tables, so another spec writing
 * at the same time would fail it. No supplier call is made. It writes only
 * rows of its own ids (`nb-p3g-bys*`) and removes them again.
 *
 * INVENTED DATA: no amount here is a real price. The supplier-side amounts
 * of the pilot sit in private columns and are never read.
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
import { loadPriceExpected } from '../testing/price-seed.mockspec';
import {
  openRepriceDb,
  repriceOf,
  type RepriceDb,
} from './reprice-db.mockspec';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(900_000);

const NS = 'nb-p3g-bys';

/** Tables no statement of a price run may write, compared as a whole. */
const NEVER_WRITTEN = [
  'Store',
  'StoreApp',
  'Market',
  'ProductMarketPrice',
  'Order',
  'OrderItem',
  'User',
  'Creator',
  'Category',
  'ProductTranslation',
  'ProductImage',
  'ProductCreatorCategory',
  'CreatorCategory',
  'CreatorCategoryTranslation',
];
/** The two shop tables a price run updates. */
const PRICE_TABLES = ['Product', 'ProductVariant'];

describeDb('a store without the app during a pilot price run (T-I3)', () => {
  let t: RepriceDb;
  let statements: StatementRecorder;
  const ids = {
    user: fixtureId(NS, 'bystander-user'),
    creator: fixtureId(NS, 'bystander-creator'),
    store: fixtureId(NS, 'bystander-store'),
    market: fixtureId(NS, 'bystander-market'),
    category: fixtureId(NS, 'bystander-category'),
    // Pilot models that get a price, one of them the design's example.
    products: ['CA6424', 'CA6532', 'CA1500'].map((code) => ({
      code,
      id: fixtureId(NS, `bystander-product-${code}`),
    })),
  };
  /** Every id of a bystander row: none may be bound by a write of a run. */
  let bystanderIds: string[] = [];
  let before: string;
  let marketBefore: string;
  let wholeBefore: Record<string, string>;

  const removeBystander = async () => {
    // Children go with their product (cascade); market rows with the store.
    await t.db.prisma.product.deleteMany({
      where: { creator_id: ids.creator },
    });
    await t.db.prisma.store.deleteMany({ where: { id: ids.store } });
    await t.db.prisma.creator.deleteMany({ where: { id: ids.creator } });
    await t.db.prisma.user.deleteMany({ where: { id: ids.user } });
    await t.db.prisma.category.deleteMany({ where: { id: ids.category } });
  };

  const addBystander = async () => {
    await t.db.prisma.user.create({
      data: {
        id: ids.user,
        email: `${NS}-bystander@example.invalid`,
        // Not a usable hash: nobody signs in to this account.
        password_hash: 'bystander-spec-no-login',
        role: 'CREATOR',
        status: 'ACTIVE',
      },
    });
    await t.db.prisma.creator.create({
      data: { id: ids.creator, user_id: ids.user, display_name: NS },
    });
    // A LIVE store that never had the app: no StoreApp row, no connection.
    await t.db.prisma.store.create({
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
    await t.db.prisma.market.create({
      data: {
        id: ids.market,
        store_id: ids.store,
        key: 'default',
        name: 'Sverige',
        countries: ['SE'],
        default_locale: 'sv',
        locales: [],
        currency: 'SEK',
        is_default: true,
        status: 'LIVE',
      },
    });
    await t.db.prisma.category.create({
      data: { id: ids.category, slug: `${NS}-bystander-category` },
    });
    for (const [i, p] of ids.products.entries()) {
      // Products under the pilot's own references, published, with every
      // amount column filled in.
      await t.db.prisma.product.create({
        data: {
          id: p.id,
          creator_id: ids.creator,
          category_id: ids.category,
          product_type: 'TRADITIONAL',
          status: 'PUBLISHED',
          base_price: 100 + i,
          compare_at_price: 150 + i,
          cost_price: 40 + i,
          sku: `${NS}-P-${p.code}`,
          brand: 'Bystander',
          mpn: p.code,
          external_ref: modelRef('roly', p.code),
          variant_option_config: [
            { name: 'Färg', style: 'color', values: ['White'] },
            { name: 'Storlek', style: 'text', values: ['S', 'M'] },
          ],
          translations: {
            create: {
              locale: 'sv',
              title: `Bystander ${p.code}`,
              description: '<p>Bystander text</p>',
              slug: `bystander-price-${p.code.toLowerCase()}`,
            },
          },
          variants: {
            create: ['S', 'M'].map((size, n) => ({
              sku: `${NS}-V-${p.code}-${size}`,
              // The first pilot item codes of the model, under the import's prefix.
              external_ref: variantRef('roly', `${p.code}010${n + 1}`),
              options: { Färg: 'White', Storlek: size },
              price_adjustment: n * 5,
              stock_quantity: 3,
            })),
          },
          // A fixed price of its market: a price run writes no such row.
          market_prices: {
            create: [{ market_id: ids.market, price: 90 + i }],
          },
        },
      });
    }
    const rows = await creatorShopRows(t.db.prisma, ids.creator);
    bystanderIds = [
      ids.creator,
      ids.store,
      ids.market,
      ids.category,
      ...Object.values(rows).flatMap((list) =>
        list.flatMap((r) => r.id.split(':')),
      ),
    ];
  };

  /** The market price rows of the bystander, every column and the row version. */
  const marketDigest = async (): Promise<string> => {
    const rows = await t.db.prisma.$queryRawUnsafe<unknown[]>(
      `SELECT t."id" AS id, t.xmin::text AS xmin, to_jsonb(t) AS row
         FROM "ProductMarketPrice" t
        WHERE t."market_id" = $1
        ORDER BY t."id"`,
      ids.market,
    );
    return JSON.stringify(rows);
  };

  /** Row count and highest row version of a whole table. */
  const wholeTables = async () => {
    const out: Record<string, string> = {};
    for (const table of NEVER_WRITTEN) {
      const rows = await t.db.prisma.$queryRawUnsafe<
        { n: bigint; v: string | null }[]
      >(
        `SELECT count(*) AS n, max(xmin::text::bigint)::text AS v FROM "${table}"`,
      );
      out[table] = `${rows[0].n}:${rows[0].v ?? '0'}`;
    }
    return out;
  };

  /** The statement proofs over what one run (dry run and apply) sent. */
  const expectNoForeignWrite = (
    sent: { query: string; params: string }[],
  ): { shopWrites: number } => {
    let shopWrites = 0;
    for (const { query, params } of sent) {
      const table = writtenTable(query);
      if (table === null) continue;
      const head = query.slice(0, 80);
      // Only the two price tables of the shop and the app's own tables.
      expect([
        head,
        PRICE_TABLES.includes(table) || table.startsWith('Supplier'),
      ]).toEqual([head, true]);
      expect([head, NEVER_WRITTEN.includes(table)]).toEqual([head, false]);
      if (!SHOP_TABLES.includes(table)) continue;
      shopWrites += 1;
      // A price run updates; it never creates or removes a shop row.
      expect([head, /^\s*UPDATE\b/i.test(query)]).toEqual([head, true]);
      const hit = bystanderIds.find((id) => params.includes(id));
      expect([head, hit ?? null]).toEqual([head, null]);
      const where = query.slice(query.search(/\bWHERE\b/i));
      const bound = table === 'Product' ? '"creator_id"' : '"product_id"';
      expect([head, where.includes(bound)]).toEqual([head, true]);
      // The creator of the run is the one bound, never another.
      if (table === 'Product') {
        expect([head, params.includes(t.db.creatorId)]).toEqual([head, true]);
      }
    }
    return { shopWrites };
  };

  const expectBystanderUntouched = async () => {
    expect(await creatorShopDigest(t.db.prisma, ids.creator)).toBe(before);
    expect(await marketDigest()).toBe(marketBefore);
    expect(await wholeTables()).toEqual(wholeBefore);
  };

  beforeAll(async () => {
    t = await openRepriceDb(NS);
    statements = recordStatements(t.db.prisma);
    await removeBystander();
    await addBystander();
    await t.addRuleSet(1, 'default');
    before = await creatorShopDigest(t.db.prisma, ids.creator);
    marketBefore = await marketDigest();
    wholeBefore = await wholeTables();
  });

  afterAll(async () => {
    if (!t) return;
    await removeBystander();
    await t.cleanup();
  });

  it('the bystander holds priced rows under the references of the pilot', async () => {
    const rows = await creatorShopRows(t.db.prisma, ids.creator);
    expect(rows.Product).toHaveLength(3);
    expect(rows.ProductVariant).toHaveLength(6);
    expect(rows.ProductTranslation).toHaveLength(3);
    expect(JSON.parse(marketBefore)).toHaveLength(3);
    expect(bystanderIds.length).toBeGreaterThan(12);
    // The pilot store has products under the very same references.
    const own = await t.db.prisma.product.count({
      where: {
        creator_id: t.db.creatorId,
        external_ref: { in: ids.products.map((p) => modelRef('roly', p.code)) },
      },
    });
    expect(own).toBe(3);
  });

  it('a first pilot price run leaves every bystander row as it was', async () => {
    statements.take();
    const result = await t.apply(1);
    const sent = statements.take();
    expect(result.error).toBeNull();
    expect(result.status).toBe('SUCCEEDED');
    const block = repriceOf(result);
    expect(block.finished).toBe(true);
    expect(block.models.ERROR).toBe(0);
    // The whole pilot was priced: every model with a product and a price.
    const counts = loadPriceExpected().pilot.counts;
    expect(block.models.PRICE).toBeGreaterThanOrEqual(
      counts.models_with_product - counts.models_unpriced,
    );

    expect(expectNoForeignWrite(sent).shopWrites).toBeGreaterThan(
      block.models.PRICE,
    );
    await expectBystanderUntouched();
  });

  it('a rule change that moves every price leaves them as they were too', async () => {
    await t.addRuleSet(2, 'fx_1160');
    statements.take();
    const result = await t.apply(2);
    const sent = statements.take();
    expect(result.error).toBeNull();
    expect(result.status).toBe('SUCCEEDED');
    const block = repriceOf(result);
    expect(block.finished).toBe(true);
    expect(block.changes.up).toBeGreaterThan(600);

    expect(expectNoForeignWrite(sent).shopWrites).toBeGreaterThan(0);
    await expectBystanderUntouched();
  });

  it('a run that changes nothing sends no shop write at all', async () => {
    statements.take();
    const result = await t.apply(2);
    const sent = statements.take();
    expect(result.error).toBeNull();
    expect(result.status).toBe('SUCCEEDED');
    expect(repriceOf(result).models.PRICE).toBe(0);

    expect(expectNoForeignWrite(sent).shopWrites).toBe(0);
    await expectBystanderUntouched();
  });

  it('no rule set, pending price, ledger or run row exists for the bystander store', async () => {
    for (const table of [
      'SupplierConnection',
      'SupplierSyncRun',
      'SupplierSyncIssue',
      'SupplierModel',
      'SupplierVariant',
      'SupplierPriceRuleSet',
      'SupplierPendingPrice',
      'SupplierListingItem',
      'SupplierListingState',
    ]) {
      const rows = await t.db.prisma.$queryRawUnsafe<{ n: bigint }[]>(
        `SELECT count(*) AS n FROM "${table}" WHERE "store_id" = $1`,
        ids.store,
      );
      expect([table, Number(rows[0].n)]).toEqual([table, 0]);
    }
    // No ledger row of the pricing store points at a bystander row.
    const products = await t.db.prisma.supplierModel.count({
      where: { product_id: { in: ids.products.map((p) => p.id) } },
    });
    expect(products).toBe(0);
    const variants = await t.db.prisma.productVariant.findMany({
      where: { product_id: { in: ids.products.map((p) => p.id) } },
      orderBy: { id: 'asc' },
      select: { id: true },
    });
    const linked = await t.db.prisma.supplierVariant.count({
      where: { variant_id: { in: variants.map((v) => v.id) } },
    });
    expect(linked).toBe(0);
  });
});
