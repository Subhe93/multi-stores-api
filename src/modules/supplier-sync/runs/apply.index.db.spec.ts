/*
 * Listing index and storefront cache of an apply run, on a real database
 * (plans/namez-business/PHASE2-DESIGN.md, test T-D8): after the owner
 * published pilot products and a run changed them, the index rows are the
 * rows a full rebuild writes; such a run asks for exactly one storefront
 * flush, a run that only touches drafts for none. The first import is not
 * such a run: it creates the collections, which are public, and so asks for
 * one flush (design section 10) while it builds no index.
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database (see listing-index/testing/loadtest-db.mockspec.ts). No supplier
 * call is made. It writes only rows of its own ids (`nb-p2d-idx`) and
 * removes them again.
 *
 * The index is the runner's own graph (runner/listing-index.runner.ts), so
 * this spec also proves that graph works without the platform's cache
 * listeners. The storefront flush is a counter.
 *
 * The tests share one store and build on each other: they are meant to run
 * in file order.
 */
import { listingDbSpecsEnabled } from '../listing-index/testing/loadtest-db.mockspec';
import { modelRef } from '../apply/apply.constants';
import type { ApplyReportBlock } from '../apply/apply.types';
import { openApplyDb, type ApplyDb } from './apply-db.mockspec';
import type { ExecuteResult } from './dry-run.executor';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(600_000);

const blockOf = (result: ExecuteResult): ApplyReportBlock =>
  (result.report as { apply: ApplyReportBlock }).apply;

/** Models the owner publishes, and one that stays a draft. */
const PUBLISHED = ['CA6424', 'PO6614', 'SU1070', 'BO7501', 'MD4005'];
const DRAFT = 'CQ5074';

describeDb('listing index and revalidation of an apply (T-D8)', () => {
  let db: ApplyDb;

  /** One variant of the model is no longer listed by the supplier. */
  const dropOneVariant = async (code: string) => {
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
  };

  const indexedProducts = () =>
    db.prisma.supplierListingItem.count({ where: { store_id: db.storeId } });

  beforeAll(async () => {
    db = await openApplyDb('nb-p2d-idx');
  });

  afterAll(async () => {
    if (!db) return;
    await db.cleanup();
    await db.close();
  });

  it('the first import writes drafts and public collections: one flush, no index', async () => {
    const result = await db.apply();
    expect(result.error).toBeNull();
    expect(result.status).toBe('SUCCEEDED');
    expect(blockOf(result).models.CREATE).toBeGreaterThan(0);
    expect(blockOf(result).published).toBe(0);
    // The flush is for the collections alone: no product is public.
    expect(blockOf(result).collections.created).toBeGreaterThan(0);
    expect(db.revalidation.calls).toEqual([db.storeId]);
    expect(blockOf(result).revalidations).toBe(1);
    expect(blockOf(result).index).toEqual({
      rebuild_calls: 0,
      rank_refreshes: 0,
      store_rebuilds: 0,
    });
    expect(await indexedProducts()).toBe(0);
  });

  it('a run that only writes drafts asks for no flush and builds no index', async () => {
    await dropOneVariant(DRAFT);
    db.revalidation.calls = [];
    const result = await db.apply();
    expect(result.status).toBe('SUCCEEDED');
    expect(blockOf(result).variants.deactivate).toBe(1);
    expect(blockOf(result).collections).toEqual({
      created: 0,
      updated: 0,
      adopted: 0,
    });
    expect(db.revalidation.calls).toEqual([]);
    expect(blockOf(result).revalidations).toBe(0);
    expect(blockOf(result).index).toEqual({
      rebuild_calls: 0,
      rank_refreshes: 0,
      store_rebuilds: 0,
    });
    expect(await indexedProducts()).toBe(0);
  });

  it('after hand-publishing, a run leaves the index as a full rebuild would', async () => {
    // The owner publishes five products; the platform builds the index.
    await db.prisma.product.updateMany({
      where: {
        creator_id: db.creatorId,
        external_ref: { in: PUBLISHED.map((c) => modelRef('roly', c)) },
      },
      data: { status: 'PUBLISHED' },
    });
    await db.listing.rebuildStore(db.storeId);
    expect(await indexedProducts()).toBe(PUBLISHED.length);

    // The supplier drops one variant of each published model.
    for (const code of PUBLISHED) await dropOneVariant(code);
    db.revalidation.calls = [];
    const result = await db.apply();
    expect(result.error).toBeNull();
    expect(result.status).toBe('SUCCEEDED');
    const block = blockOf(result);
    expect(block.variants.deactivate).toBe(PUBLISHED.length);
    // Changed in batches, never as a rebuild of the whole store.
    expect(block.index.rebuild_calls).toBeGreaterThanOrEqual(1);
    expect(block.index.store_rebuilds).toBe(0);
    expect(block.index.rank_refreshes).toBe(1);

    // Exactly one flush for the whole run.
    expect(db.revalidation.calls).toEqual([db.storeId]);
    expect(block.revalidations).toBe(1);

    const afterRun = await db.indexDigest();
    await db.listing.rebuildStore(db.storeId);
    const afterRebuild = await db.indexDigest();
    expect(await indexedProducts()).toBe(PUBLISHED.length);
    expect(afterRun).toBe(afterRebuild);
  });

  it('a run with nothing to write asks for no flush', async () => {
    db.revalidation.calls = [];
    const result = await db.apply();
    expect(result.status).toBe('SUCCEEDED');
    expect(db.revalidation.calls).toEqual([]);
    expect(blockOf(result).revalidations).toBe(0);
    expect(blockOf(result).index.rebuild_calls).toBe(0);
  });
});
