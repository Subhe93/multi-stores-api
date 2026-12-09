/*
 * Listing index and storefront cache of a price run, on a real database
 * (plans/namez-business/PHASE3-DESIGN.md, test T-D9): after an apply the
 * listing price rows are the rows a full rebuild writes; products are
 * re-indexed one by one only when their active variants changed; a run
 * that changed something public asks for exactly one storefront flush, a
 * run that only touches drafts or changes nothing for none.
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database (see listing-index/testing/loadtest-db.mockspec.ts), with the
 * migration 20261217120000_supplier_sync_prices applied. Run with
 * --runInBand. No supplier call is made. It writes only rows of its own ids
 * (`nb-p3c-idx`) and removes them again.
 *
 * The index is the runner's own graph (runner/listing-index.runner.ts)
 * behind the REPRICE adapter and a recorder of its calls. The storefront
 * flush is a counter.
 *
 * INVENTED DATA, yet the amounts of the supplier side sit in private
 * columns: no assertion below reads one.
 *
 * The tests share one store and build on each other: they are meant to run
 * in file order.
 */
import { modelRef } from '../apply/apply.constants';
import { listingDbSpecsEnabled } from '../listing-index/testing/loadtest-db.mockspec';
import {
  expectedPilotPrices,
  setPilotBase,
} from '../testing/price-seed.mockspec';
import {
  openRepriceDb,
  repriceOf,
  type RepriceDb,
} from './reprice-db.mockspec';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(900_000);

/** Priced models the owner publishes. */
const PUBLISHED = ['CA6424', 'CA6502', 'PA0666', 'PO6634', 'SU1068'];
/** The published model one variant of which loses its supplier price. */
const SHRINKING = 'CA6424';
/** Not the cheapest variant of that model: its "from" price stays. */
const LOST_SKU = 'CA64244101';
const NO_INDEX_WORK = {
  rebuild_calls: 0,
  price_rebuilds: 0,
  rank_refreshes: 0,
  store_rebuilds: 0,
};

describeDb('listing index and revalidation of a price run (T-D9)', () => {
  let t: RepriceDb;

  const refs = (codes: string[]) => codes.map((c) => modelRef('roly', c));

  const productIds = async (codes: string[]) => {
    const rows = await t.db.prisma.product.findMany({
      where: {
        creator_id: t.db.creatorId,
        external_ref: { in: refs(codes) },
      },
      orderBy: { external_ref: 'asc' },
      select: { id: true },
    });
    return rows.map((r) => r.id);
  };

  const indexedProducts = () =>
    t.db.prisma.supplierListingItem.count({
      where: { store_id: t.db.storeId },
    });

  /** The listing price rows of the store, without build stamps. */
  const priceRows = async () => {
    const rows = await t.db.prisma.supplierListingPrice.findMany({
      where: { store_id: t.db.storeId },
      orderBy: [{ product_id: 'asc' }, { market_key: 'asc' }],
      select: {
        product_id: true,
        market_key: true,
        price: true,
        hidden: true,
      },
    });
    return rows.map((r) => ({ ...r, price: r.price.toFixed(3) }));
  };

  /**
   * The index digest without `SupplierListingItem.source_updated_at`. That
   * column copies `Product.updated_at` when an item row is built; a price run
   * moves `updated_at` of every product it writes, but re-indexes a product
   * only when its active variants change (PHASE3-DESIGN 7.8: "Price-only
   * changes do not need it"), refreshing the price rows instead. So after a
   * price-only change the stamp of an item is older than a full rebuild
   * would write, by design. No reader uses the stamp: every other column of
   * every index table is still compared.
   */
  const indexWithoutSourceStamp = async (): Promise<string> => {
    const digest = JSON.parse(await t.db.indexDigest()) as {
      items: Record<string, unknown>[];
    };
    for (const item of digest.items) delete item.source_updated_at;
    return JSON.stringify(digest);
  };

  const basePrices = async (codes: string[]) => {
    const snapshot = await t.snapshot();
    const wanted = new Set(refs(codes));
    return snapshot.products
      .filter((p) => p.external_ref !== null && wanted.has(p.external_ref))
      .map((p) => [p.external_ref ?? '', p.base_price] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  };

  const expectedBasePrices = (key: 'default' | 'fx_1160', codes: string[]) => {
    const want = expectedPilotPrices(key, { include_outlet: false });
    return codes
      .map((c) => [modelRef('roly', c), want.get(c)!.base_price] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  };

  beforeAll(async () => {
    t = await openRepriceDb('nb-p3c-idx');
    await t.addRuleSet(1, 'default');
  });

  afterAll(async () => {
    if (!t) return;
    await t.cleanup();
  });

  it('a first price run on drafts builds no index and asks for no flush', async () => {
    expect(t.imported.status).toBe('SUCCEEDED');
    const result = await t.apply(1);
    expect(result.error).toBeNull();
    expect(result.status).toBe('SUCCEEDED');
    const block = repriceOf(result);
    expect(block.finished).toBe(true);
    expect(block.models.PRICE).toBeGreaterThan(0);
    expect(block.index).toEqual(NO_INDEX_WORK);
    expect(block.revalidations).toBe(0);
    expect(t.index.calls).toEqual([]);
    expect(t.revalidation.calls).toEqual([]);
    expect(await indexedProducts()).toBe(0);
    expect(await t.ruleSetStatus(1)).toBe('APPLIED');
    // The prices of the hand table are in the shop.
    expect(await basePrices(PUBLISHED)).toEqual(
      expectedBasePrices('default', PUBLISHED),
    );
  });

  it('after hand-publishing, a price run leaves the index as a full rebuild would', async () => {
    // The owner publishes five priced products; the platform builds the index.
    await t.db.prisma.product.updateMany({
      where: {
        creator_id: t.db.creatorId,
        external_ref: { in: refs(PUBLISHED) },
      },
      data: { status: 'PUBLISHED' },
    });
    await t.db.listing.rebuildStore(t.db.storeId);
    expect(await indexedProducts()).toBe(PUBLISHED.length);
    const pricesBefore = await priceRows();
    expect(pricesBefore.length).toBeGreaterThanOrEqual(PUBLISHED.length);

    // A new exchange rate moves every price; one variant of one published
    // model has no supplier price any more.
    await t.addRuleSet(2, 'fx_1160');
    await setPilotBase(
      t.db.prisma,
      { connectionId: t.db.connectionId },
      LOST_SKU,
      { base: null, state: 'empty' },
    );
    t.index.calls = [];
    t.revalidation.calls = [];

    // The preview writes nothing: no index call, no flush.
    const run = await t.newApply(2);
    expect(t.index.calls).toEqual([]);
    expect(t.revalidation.calls).toEqual([]);
    expect(await priceRows()).toEqual(pricesBefore);

    const result = await t.execute(run);
    await t.db.finish(run, result);
    expect(result.error).toBeNull();
    expect(result.status).toBe('SUCCEEDED');
    const block = repriceOf(result);
    expect(block.finished).toBe(true);
    expect(block.changes.hidden).toBe(1);
    expect(block.changes.up).toBeGreaterThan(0);
    expect(await t.ruleSetStatus(2)).toBe('APPLIED');
    expect(await t.ruleSetStatus(1)).toBe('SUPERSEDED');

    // Re-indexed one by one: only the product whose active variants changed.
    // The four others changed their price only.
    const shrinking = await productIds([SHRINKING]);
    expect(shrinking).toHaveLength(1);
    const perProduct = t.index.calls.filter((c) => c.op === 'rebuildProducts');
    expect(perProduct).toEqual([
      { op: 'rebuildProducts', product_ids: shrinking },
    ]);
    // The price rows once, the name ranks once, never the whole store.
    expect(t.index.calls.map((c) => c.op).sort()).toEqual([
      'rebuildPrices',
      'rebuildProducts',
      'refreshRanks',
    ]);
    expect(block.index).toEqual({
      rebuild_calls: 1,
      price_rebuilds: 1,
      rank_refreshes: 1,
      store_rebuilds: 0,
    });

    // Exactly one flush for the whole run.
    expect(t.revalidation.calls).toEqual([t.db.storeId]);
    expect(block.revalidations).toBe(1);

    // The new prices are in the shop, and the lost variant is hidden.
    expect(await basePrices(PUBLISHED)).toEqual(
      expectedBasePrices('fx_1160', PUBLISHED),
    );
    const hidden = await t.db.prisma.productVariant.findMany({
      where: {
        product_id: { in: shrinking },
        is_active: false,
      },
      orderBy: { external_ref: 'asc' },
      select: { id: true },
    });
    expect(hidden.length).toBeGreaterThanOrEqual(1);

    // The index rows are the rows a full rebuild writes.
    const pricesAfterRun = await priceRows();
    expect(pricesAfterRun).not.toEqual(pricesBefore);
    const afterRun = await indexWithoutSourceStamp();
    await t.db.listing.rebuildStore(t.db.storeId);
    expect(await priceRows()).toEqual(pricesAfterRun);
    expect(await indexWithoutSourceStamp()).toBe(afterRun);
    expect(await indexedProducts()).toBe(PUBLISHED.length);
  });

  it('a run with nothing to change asks for no flush and touches no index row', async () => {
    const before = await t.db.indexDigest();
    t.index.calls = [];
    t.revalidation.calls = [];
    const result = await t.apply(2);
    expect(result.error).toBeNull();
    expect(result.status).toBe('SUCCEEDED');
    const block = repriceOf(result);
    expect(block.models.PRICE).toBe(0);
    expect(block.index).toEqual(NO_INDEX_WORK);
    expect(block.revalidations).toBe(0);
    expect(t.index.calls).toEqual([]);
    expect(t.revalidation.calls).toEqual([]);
    expect(await t.db.indexDigest()).toBe(before);
  });

  it('a run that only changes a draft asks for no flush and builds no index', async () => {
    // A draft model loses the supplier price of one variant.
    const draft = await t.db.prisma.supplierVariant.findFirstOrThrow({
      where: {
        connection_id: t.db.connectionId,
        model_code: 'CQ5074',
        sale_state: 'PRICED',
      },
      orderBy: { supplier_sku: 'asc' },
      select: { supplier_sku: true },
    });
    await setPilotBase(
      t.db.prisma,
      { connectionId: t.db.connectionId },
      draft.supplier_sku,
      { base: null, state: 'empty' },
    );
    const before = await t.db.indexDigest();
    t.index.calls = [];
    t.revalidation.calls = [];
    const result = await t.apply(2);
    expect(result.error).toBeNull();
    expect(result.status).toBe('SUCCEEDED');
    const block = repriceOf(result);
    expect(block.models.PRICE).toBe(1);
    expect(block.changes.hidden).toBe(1);
    expect(block.index).toEqual(NO_INDEX_WORK);
    expect(block.revalidations).toBe(0);
    expect(t.index.calls).toEqual([]);
    expect(t.revalidation.calls).toEqual([]);
    expect(await t.db.indexDigest()).toBe(before);
  });
});
