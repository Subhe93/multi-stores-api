/*
 * The listing index and the storefront cache after a STOCK run, on a real
 * database (plans/namez-business/PHASE4-DESIGN.md, section 3.6; T-D4).
 *
 *  - after a run, the index rows of the touched published products equal a
 *    full rebuild (the index stores `in_stock` and the "can be bought"
 *    option keys); no rank refresh; one flush;
 *  - a run that writes drafts only makes no index call and no flush.
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database. Written, not run by the implementer. Namespace `nb-p4s-idx`.
 */
import { modelRef } from '../apply/apply.constants';
import { listingDbSpecsEnabled } from '../listing-index/testing/loadtest-db.mockspec';
import { openStockDb, stockRow, type StockDb } from './stock-db.mockspec';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(600_000);

/** A model the published set may hold (the pilot's big ones have 160 and 400). */
const SMALL_MODEL_VARIANTS = 10;

describeDb('listing index and cache after a STOCK run (T-D4)', () => {
  let s: StockDb;

  beforeAll(async () => {
    s = await openStockDb('nb-p4s-idx');
  });

  afterAll(async () => {
    if (!s) return;
    await s.db.cleanup();
    await s.db.close();
  });

  it('drafts only: the shop is written, no index call, no flush', async () => {
    s.answers.MU = await s.defaultAnswer();
    s.db.revalidation.calls = [];
    s.listing.calls = [];
    const result = await s.run('APPLY');
    expect(result.status).toBe('SUCCEEDED');
    expect(result.stats.stock_run?.shop.variants_written).toBeGreaterThan(0);
    expect(s.listing.calls).toEqual([]);
    expect(s.db.revalidation.calls).toEqual([]);
    expect(result.stats.stock_run?.revalidated).toBe(false);
  });

  it('published products: index rows equal a full rebuild, one flush, no rank refresh', async () => {
    // The owner publishes five small models; the platform builds the index.
    // Small: their variants going out of stock must stay under the zero
    // share guard (STOCK_ZERO_SHARE, 40 % of the variants with stock), or
    // the run is refused as it should be. The pilot's first five models in
    // sku order hold CA1500 (400 variants): 420 of 673.
    const perModel = new Map<string, number>();
    for (const r of await s.imported()) {
      perModel.set(r.model_code, (perModel.get(r.model_code) ?? 0) + 1);
    }
    const codes = [...perModel.entries()]
      .filter(([, n]) => n <= SMALL_MODEL_VARIANTS)
      .map(([code]) => code)
      .slice(0, 5);
    expect(codes).toHaveLength(5);
    await s.db.prisma.product.updateMany({
      where: {
        creator_id: s.db.creatorId,
        external_ref: { in: codes.map((c) => modelRef('roly', c)) },
      },
      data: { status: 'PUBLISHED' },
    });
    await s.db.listing.rebuildStore(s.db.storeId);

    // Every variant of the published models runs out of stock; the rest
    // keeps its number.
    const imported = await s.imported();
    s.answers.MU = imported.map((r, i) =>
      stockRow(r.supplier_sku, codes.includes(r.model_code) ? 0 : i + 1),
    );
    s.db.revalidation.calls = [];
    s.listing.calls = [];
    const result = await s.run('APPLY');
    expect(result.error).toBeNull();
    expect(result.status).toBe('SUCCEEDED');
    expect(s.listing.calls.length).toBeGreaterThan(0);
    expect(s.listing.calls.every((c) => c.startsWith('rebuildProducts:'))).toBe(
      true,
    );
    expect(s.db.revalidation.calls).toEqual([s.db.storeId]);
    expect(result.stats.stock_run).toMatchObject({
      revalidated: true,
      public_pending: false,
    });
    expect(result.stats.stock_run?.index_products).toBe(codes.length);

    const afterRun = await s.db.indexDigest();
    await s.db.listing.rebuildStore(s.db.storeId);
    expect(await s.db.indexDigest()).toEqual(afterRun);
  });

  it('a run that changes nothing makes no index call and no flush', async () => {
    s.db.revalidation.calls = [];
    s.listing.calls = [];
    const result = await s.run('APPLY');
    expect(result.status).toBe('SUCCEEDED');
    expect(s.listing.calls).toEqual([]);
    expect(s.db.revalidation.calls).toEqual([]);
  });
});
