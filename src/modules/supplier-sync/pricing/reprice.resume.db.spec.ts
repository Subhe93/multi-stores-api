/*
 * Resume of a price run on a real database (plans/namez-business/
 * PHASE3-DESIGN.md, test T-D4): a run that dies after its first batch and
 * again inside its second one ends with the same prices and the same report
 * counts as a run nobody interrupted, asks for one storefront flush over
 * all its attempts, and a runner that no longer owns the run writes nothing.
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database (see listing-index/testing/loadtest-db.mockspec.ts), with the
 * migration 20261217120000_supplier_sync_prices applied. Run with
 * --runInBand. No supplier call is made: the ledger rows and their prices
 * are invented (testing/pilot-30). It writes only rows of its own ids
 * (`nb-p3c-res-*`) and removes them again.
 *
 * "Dies" is simulated by throwing RunLostError from a test hook: the
 * executor passes that error on without storing anything more, which is
 * what a killed process leaves behind. The pilot has 29 imported models and
 * a batch is 25, so the run has two batches.
 *
 * INVENTED DATA, yet the amounts of the supplier side sit in private
 * columns: no assertion below reads one. What is compared is what the run
 * wrote to the shop and to the sale columns.
 *
 * The tests share their stores and build on each other: they are meant to
 * run in file order.
 */
import { modelRef } from '../apply/apply.constants';
import { listingDbSpecsEnabled } from '../listing-index/testing/loadtest-db.mockspec';
import { RunLostError, type ExecuteResult } from '../runs/dry-run.executor';
import {
  expectedPilotPrices,
  loadPriceExpected,
} from '../testing/price-seed.mockspec';
import { REPRICE_BATCH_MODELS } from './pricing.constants';
import {
  comparableReprice,
  openRepriceDb,
  repriceOf,
  type RepriceDb,
} from './reprice-db.mockspec';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(900_000);

/** One model of the first batch and one of the second, published by hand. */
const PUBLISHED = ['CA6424', 'SU1091'];
/** A model of the second batch. */
const LATE_MODEL = 'SU1091';
const OTHER_RUNNER = 'nb-p3c-res-other#9';

describeDb('price run resume on the database (T-D4)', () => {
  let whole: RepriceDb;
  let cut: RepriceDb;
  let lost: RepriceDb;
  let wholeResult: ExecuteResult;
  const imported = loadPriceExpected().pilot.counts.models_with_product;

  beforeAll(async () => {
    whole = await openRepriceDb('nb-p3c-res-whole');
    cut = await openRepriceDb('nb-p3c-res-cut');
    lost = await openRepriceDb('nb-p3c-res-lost');
    for (const t of [whole, cut, lost]) {
      await t.addRuleSet(1, 'default');
    }
    // The owner publishes two products before any price exists.
    for (const t of [whole, cut]) {
      await t.db.prisma.product.updateMany({
        where: {
          creator_id: t.db.creatorId,
          external_ref: { in: PUBLISHED.map((c) => modelRef('roly', c)) },
        },
        data: { status: 'PUBLISHED' },
      });
    }
  });

  afterAll(async () => {
    for (const t of [whole, cut, lost]) {
      if (!t) continue;
      await t.cleanup();
    }
  });

  const runRow = (t: RepriceDb, id: string) =>
    t.db.prisma.supplierSyncRun.findUniqueOrThrow({
      where: { id },
      select: { cursor: true, stats: true, status: true, claimed_by: true },
    });

  /** Models the given run recorded an outcome for. */
  const touchedBy = (t: RepriceDb, runId: string) =>
    t.db.prisma.supplierModel.count({
      where: { connection_id: t.db.connectionId, price_run_id: runId },
    });

  /** Variants of the ledger that carry a sale state. */
  const pricedRows = (t: RepriceDb, modelCode?: string) =>
    t.db.prisma.supplierVariant.count({
      where: {
        connection_id: t.db.connectionId,
        sale_state: { not: null },
        ...(modelCode ? { model_code: modelCode } : {}),
      },
    });

  it('the fixture imported the pilot and has two batches of models', () => {
    for (const t of [whole, cut, lost]) {
      expect(t.imported.error).toBeNull();
      expect(t.imported.status).toBe('SUCCEEDED');
    }
    expect(imported).toBeGreaterThan(REPRICE_BATCH_MODELS);
    expect(imported).toBeLessThanOrEqual(2 * REPRICE_BATCH_MODELS);
  });

  it('a run nobody interrupts prices the pilot', async () => {
    expect(await pricedRows(whole)).toBe(0);
    wholeResult = await whole.apply(1);
    expect(wholeResult.error).toBeNull();
    expect(wholeResult.status).toBe('SUCCEEDED');
    const block = repriceOf(wholeResult);
    expect(block.finished).toBe(true);
    expect(block.models.PRICE).toBeGreaterThan(0);
    expect(block.models.ERROR).toBe(0);
    expect(await whole.ruleSetStatus(1)).toBe('APPLIED');
    // Two published products got a price: one flush for the whole run.
    expect(whole.revalidation.calls).toEqual([whole.db.storeId]);
    expect(block.revalidations).toBe(1);

    // The model of the design's example, from the hand table.
    const want = expectedPilotPrices('default', { include_outlet: false }).get(
      'CA6424',
    )!;
    const got = await whole.snapshot();
    const product = got.products.find(
      (p) => p.external_ref === modelRef('roly', 'CA6424'),
    );
    expect(product?.base_price).toBe(want.base_price);
    for (const [sku, variant] of want.variants) {
      const row = got.ledger.find((v) => v.supplier_sku === sku);
      expect([sku, row?.sale_state, row?.sale_amount]).toEqual([
        sku,
        'PRICED',
        variant.target,
      ]);
      expect([sku, row?.sale_alt]).toEqual([sku, variant.alt]);
    }
  });

  it('killed after batch 1 and inside batch 2, the run resumes to the same result', async () => {
    const first = await cut.newApply(1);

    // Attempt 1: dies right after the first batch was committed.
    await expect(
      cut.execute(first, {
        afterBatch: (i) => {
          if (i === 0) throw new RunLostError();
          return Promise.resolve();
        },
      }),
    ).rejects.toBeInstanceOf(RunLostError);
    const afterOne = await runRow(cut, first.id);
    expect(afterOne.cursor).toMatchObject({
      stage: 'prices',
      done: REPRICE_BATCH_MODELS,
      total: imported,
    });
    expect(await touchedBy(cut, first.id)).toBe(REPRICE_BATCH_MODELS);
    expect(await pricedRows(cut, LATE_MODEL)).toBe(0);
    // The run is not over: no flush yet, and the set is not the applied one.
    expect(cut.revalidation.calls).toEqual([]);
    expect(await cut.ruleSetStatus(1)).toBe('DRAFT');

    // Attempt 2: dies inside the second batch, after its first written model.
    const second = await cut.db.reclaim(first.id);
    const writtenTwo: string[] = [];
    await expect(
      cut.execute(second, {
        afterModel: (code) => {
          writtenTwo.push(code);
          throw new RunLostError();
        },
      }),
    ).rejects.toBeInstanceOf(RunLostError);
    expect(writtenTwo).toHaveLength(1);
    const afterTwo = await runRow(cut, first.id);
    // The resume point did not move past the unfinished batch.
    expect(afterTwo.cursor).toEqual(afterOne.cursor);
    expect(await pricedRows(cut, writtenTwo[0])).toBeGreaterThan(0);
    expect(cut.revalidation.calls).toEqual([]);
    expect(await cut.ruleSetStatus(1)).toBe('DRAFT');

    // Attempt 3: runs to its end.
    const third = await cut.db.reclaim(first.id);
    const result = await cut.execute(third);
    await cut.db.finish(third, result);
    expect(result.error).toBeNull();
    expect(result.status).toBe('SUCCEEDED');
    expect(await cut.ruleSetStatus(1)).toBe('APPLIED');
    expect(await touchedBy(cut, first.id)).toBe(imported);

    // The same shop prices, sale columns and outcomes as the whole run.
    const got = await cut.snapshot();
    const want = await whole.snapshot();
    expect(got.products).toEqual(want.products);
    expect(got.ledger).toEqual(want.ledger);
    expect(got.models).toEqual(want.models);

    // The report counts what the three attempts did together.
    expect(comparableReprice(result)).toEqual(comparableReprice(wholeResult));

    // One flush for the run, not one per attempt.
    expect(cut.revalidation.calls).toEqual([cut.db.storeId]);
    expect(repriceOf(result).revalidations).toBe(1);

    // The index is what a full rebuild writes, however the attempts ended.
    const afterRun = await cut.db.indexDigest();
    await cut.db.listing.rebuildStore(cut.db.storeId);
    expect(afterRun).toBe(await cut.db.indexDigest());
  });

  it('a second run with the same rules writes nothing again', async () => {
    const before = await cut.snapshot();
    cut.revalidation.calls = [];
    cut.index.calls = [];
    const result = await cut.apply(1);
    expect(result.error).toBeNull();
    expect(result.status).toBe('SUCCEEDED');
    const block = repriceOf(result);
    expect(block.models.PRICE).toBe(0);
    expect(block.models.ERROR).toBe(0);
    expect(block.changes).toMatchObject({ first_price: 0, up: 0, down: 0 });
    const after = await cut.snapshot();
    expect(after.products).toEqual(before.products);
    expect(after.ledger).toEqual(before.ledger);
    expect(cut.revalidation.calls).toEqual([]);
    expect(cut.index.calls).toEqual([]);
  });

  it('a runner that does not own the run commits nothing', async () => {
    const before = await lost.snapshot();
    const run = await lost.newApply(1);
    await expect(lost.execute(run, {}, OTHER_RUNNER)).rejects.toBeInstanceOf(
      RunLostError,
    );
    const row = await runRow(lost, run.id);
    expect(row.cursor).toBeNull();
    expect(row.stats).toBeNull();
    expect(await lost.snapshot()).toEqual(before);
    expect(await pricedRows(lost)).toBe(0);
    expect(await lost.ruleSetStatus(1)).toBe('DRAFT');
    expect(lost.revalidation.calls).toEqual([]);
  });

  it('a runner that loses the run between two batches stops writing', async () => {
    // One active run per connection (the partial unique index): the run of
    // the test before, which nobody finished, is ended first.
    await lost.endOpenRuns();
    const run = await lost.newApply(1);
    await expect(
      lost.execute(run, {
        afterBatch: async (i) => {
          if (i !== 0) return;
          // Another runner took the run over (a stale claim was requeued).
          await lost.db.prisma.supplierSyncRun.update({
            where: { id: run.id },
            data: { claimed_by: OTHER_RUNNER },
          });
        },
      }),
    ).rejects.toBeInstanceOf(RunLostError);
    const row = await runRow(lost, run.id);
    expect(row.claimed_by).toBe(OTHER_RUNNER);
    // Exactly what the first batch wrote; the cursor still points behind it.
    expect(row.cursor).toMatchObject({
      stage: 'prices',
      done: REPRICE_BATCH_MODELS,
    });
    expect(await touchedBy(lost, run.id)).toBe(REPRICE_BATCH_MODELS);
    expect(await pricedRows(lost)).toBeGreaterThan(0);
    expect(await pricedRows(lost, LATE_MODEL)).toBe(0);
    // Not finished by this runner: the set is not the applied one.
    expect(await lost.ruleSetStatus(1)).toBe('DRAFT');
    expect(lost.revalidation.calls).toEqual([]);
    await lost.endOpenRuns();
  });
});
