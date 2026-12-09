/*
 * Resume of an apply run on a real database (plans/namez-business/
 * PHASE2-DESIGN.md, test T-D4): a run that dies after its first batch and
 * again inside its second one ends with the same shop rows and the same
 * report counts as a run nobody interrupted, and a runner that no longer
 * owns the run writes nothing.
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database (see listing-index/testing/loadtest-db.mockspec.ts). No supplier
 * call is made: the ledger rows are the invented pilot rows. It writes only
 * rows of its own ids (`nb-p2d-res-*`) and removes them again.
 *
 * "Dies" is simulated by throwing RunLostError from a test hook: the
 * executor passes that error on without storing anything more, which is
 * what a killed process leaves behind. The pilot has 30 models and a batch
 * is 25, so the run has two batches.
 */
import { listingDbSpecsEnabled } from '../listing-index/testing/loadtest-db.mockspec';
import { APPLY_BATCH_MODELS } from '../apply/apply.constants';
import {
  comparableApply,
  openApplyDb,
  type ApplyDb,
} from './apply-db.mockspec';
import { RunLostError, type ExecuteResult } from './dry-run.executor';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(600_000);

describeDb('apply resume on the database (T-D4)', () => {
  let whole: ApplyDb;
  let cut: ApplyDb;
  let lost: ApplyDb;
  let wholeResult: ExecuteResult;

  beforeAll(async () => {
    whole = await openApplyDb('nb-p2d-res-whole');
    cut = await openApplyDb('nb-p2d-res-cut');
    lost = await openApplyDb('nb-p2d-res-lost');
  });

  afterAll(async () => {
    for (const db of [whole, cut, lost]) {
      if (!db) continue;
      await db.cleanup();
      await db.close();
    }
  });

  const refsOf = async (db: ApplyDb) => {
    const products = await db.products();
    return {
      products: products.map((p) => p.external_ref),
      variants: products.flatMap((p) => p.variants.map((v) => v.external_ref)),
    };
  };

  const runRow = (db: ApplyDb, id: string) =>
    db.prisma.supplierSyncRun.findUniqueOrThrow({
      where: { id },
      select: { cursor: true, stats: true, status: true, claimed_by: true },
    });

  it('a run nobody interrupts imports the pilot models', async () => {
    wholeResult = await whole.apply();
    expect(wholeResult.error).toBeNull();
    expect(wholeResult.status).toBe('SUCCEEDED');
    const refs = await refsOf(whole);
    expect(refs.products.length).toBeGreaterThan(APPLY_BATCH_MODELS / 2);
    expect(new Set(refs.products).size).toBe(refs.products.length);
    expect(new Set(refs.variants).size).toBe(refs.variants.length);
  });

  it('killed after batch 1 and inside batch 2, the run resumes to the same result', async () => {
    const first = await cut.newRun();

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
    expect(afterOne.cursor).toMatchObject({ stage: 'products', batch_i: 1 });
    const writtenOne = (await refsOf(cut)).products.length;
    expect(writtenOne).toBeGreaterThan(0);
    expect(writtenOne).toBeLessThanOrEqual(APPLY_BATCH_MODELS);

    // Attempt 2: dies inside the second batch, after its second model.
    const second = await cut.reclaim(first.id);
    let written = 0;
    await expect(
      cut.execute(second, {
        afterModel: () => {
          written += 1;
          if (written === 2) throw new RunLostError();
          return Promise.resolve();
        },
      }),
    ).rejects.toBeInstanceOf(RunLostError);
    expect(written).toBe(2);
    const afterTwo = await runRow(cut, first.id);
    // The resume point did not move past the unfinished batch.
    expect(afterTwo.cursor).toMatchObject({ stage: 'products', batch_i: 1 });
    expect((await refsOf(cut)).products.length).toBe(writtenOne + 2);

    // Attempt 3: runs to its end.
    const third = await cut.reclaim(first.id);
    const result = await cut.execute(third);
    await cut.finish(third, result);
    expect(result.error).toBeNull();
    expect(result.status).toBe('SUCCEEDED');

    // No duplicate and nothing missing: the same references as the whole run.
    const got = await refsOf(cut);
    const want = await refsOf(whole);
    expect(new Set(got.products).size).toBe(got.products.length);
    expect(new Set(got.variants).size).toBe(got.variants.length);
    expect(got.products).toEqual(want.products);
    expect(got.variants).toEqual(want.variants);

    // The report counts what the three attempts did together.
    expect(comparableApply(result)).toEqual(comparableApply(wholeResult));
  });

  it('a run that resumes after its end writes nothing again', async () => {
    const before = await refsOf(cut);
    const result = await cut.apply();
    expect(result.status).toBe('SUCCEEDED');
    const block = comparableApply(result) as {
      models: Record<string, number>;
      variants: Record<string, number>;
    };
    expect(block.models.CREATE).toBe(0);
    expect(block.variants.create).toBe(0);
    expect(await refsOf(cut)).toEqual(before);
  });

  it('a runner that does not own the run commits nothing', async () => {
    const run = await lost.newRun();
    await expect(
      lost.execute(run, {}, 'nb-p2d-res-lost-other#9'),
    ).rejects.toBeInstanceOf(RunLostError);
    const row = await runRow(lost, run.id);
    expect(row.cursor).toBeNull();
    expect(row.stats).toBeNull();
    expect((await refsOf(lost)).products).toEqual([]);
    expect(
      await lost.prisma.creatorCategory.count({
        where: { creator_id: lost.creatorId },
      }),
    ).toBe(0);
  });

  it('a runner that loses the run between two batches stops writing', async () => {
    // One active run per connection (the partial unique index): the run of
    // the test before, which nobody finished, is ended first.
    await lost.prisma.supplierSyncRun.updateMany({
      where: { connection_id: lost.connectionId, status: 'RUNNING' },
      data: { status: 'CANCELLED', claimed_by: null, finished_at: new Date() },
    });
    const run = await lost.newRun();
    await expect(
      lost.execute(run, {
        afterBatch: async (i) => {
          if (i !== 0) return;
          // Another runner took the run over (a stale claim was requeued).
          await lost.prisma.supplierSyncRun.update({
            where: { id: run.id },
            data: { claimed_by: 'nb-p2d-res-lost-other#9' },
          });
        },
      }),
    ).rejects.toBeInstanceOf(RunLostError);
    const row = await runRow(lost, run.id);
    expect(row.claimed_by).toBe('nb-p2d-res-lost-other#9');
    // Exactly what the first batch wrote; the cursor still points behind it.
    expect(row.cursor).toMatchObject({ stage: 'products', batch_i: 1 });
    const count = (await refsOf(lost)).products.length;
    expect(count).toBeGreaterThan(0);
    expect(count).toBeLessThanOrEqual(APPLY_BATCH_MODELS);
    const marked = await lost.prisma.supplierModel.count({
      where: { connection_id: lost.connectionId, product_id: { not: null } },
    });
    expect(marked).toBe(count);
  });
});
