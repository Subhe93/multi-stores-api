/*
 * A STOCK run that dies and is resumed, on a real database
 * (plans/namez-business/PHASE4-DESIGN.md, sections 3.1 and 3.6; T-D3).
 *
 *  - killed in `ledger` and in `shop`, the next attempt reaches the same end
 *    state as an uninterrupted run (the diff compares with stored rows, so
 *    nothing is written twice);
 *  - one storefront flush over all attempts;
 *  - a runner that lost the claim commits nothing.
 *
 * "Killed" = the hook throws RunLostError out of the executor, as a process
 * that dies leaves the run: RUNNING, its last commit stored. The next
 * attempt reclaims the row (attempt + 1) as the runner does.
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database. Written, not run by the implementer. Namespace `nb-p4s-res`.
 */
import { modelRef } from '../apply/apply.constants';
import { listingDbSpecsEnabled } from '../listing-index/testing/loadtest-db.mockspec';
import { RunLostError } from '../runs/dry-run.executor';
import { STOCK_LEDGER_CHUNK } from './stock.types';
import { openStockDb, stockRow, type StockDb } from './stock-db.mockspec';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(600_000);

describeDb('a STOCK run resumed after a crash (T-D3)', () => {
  let s: StockDb;

  beforeAll(async () => {
    s = await openStockDb('nb-p4s-res');
    // Every product public, so each shop batch is a public write.
    await s.db.prisma.product.updateMany({
      where: { creator_id: s.db.creatorId, external_ref: { not: null } },
      data: { status: 'PUBLISHED' },
    });
    await s.db.listing.rebuildStore(s.db.storeId);
  });

  afterAll(async () => {
    if (!s) return;
    await s.db.cleanup();
    await s.db.close();
  });

  /** The end state a run should reach, without timestamps. */
  const endState = async () => ({
    ledger: (await s.ledgerStock()).map((r) => ({
      sku: r.supplier_sku,
      qty: r.stock_qty,
      detail: r.stock_detail,
      incoming: [r.stock_incoming_on, r.stock_incoming_qty],
      absent: r.stock_absent_since !== null,
    })),
    shop: [...(await s.shopStock()).entries()],
  });

  const answer = async (shift: number) =>
    (await s.imported()).map((r, i) => stockRow(r.supplier_sku, i + shift));

  it('killed in the ledger stage: the next attempt ends where a clean run ends', async () => {
    s.answers.MU = await answer(1);
    s.db.revalidation.calls = [];
    // Every ledger row changes on this first stock run (no stock yet, or
    // absent and marked unknown): more rows than one ledger chunk, so the
    // kill below lands between two chunks.
    const ledgerRows = (await s.ledgerStock()).length;
    expect(ledgerRows).toBeGreaterThan(STOCK_LEDGER_CHUNK);
    const run = await s.newRun('APPLY');
    await expect(
      s.execute(run, {
        afterChunk: () => {
          throw new RunLostError();
        },
      }),
    ).rejects.toBeInstanceOf(RunLostError);
    // The ledger chunk is committed; the shop is not written yet.
    const shopBefore = await s.shopStock();
    expect([...shopBefore.values()].every((v) => v === null)).toBe(true);

    const again = await s.db.reclaim(run.id);
    const result = await s.execute(again);
    await s.db.finish(again, result);
    expect(result.error).toBeNull();
    expect(result.status).toBe('SUCCEEDED');
    // The rows written by the first attempt (its one committed chunk)
    // compare as unchanged: the next attempt writes only the rest.
    expect(result.stats.stock_run?.changes.ledger_rows).toBe(
      ledgerRows - STOCK_LEDGER_CHUNK,
    );
    const imported = await s.imported();
    const shop = await s.shopStock();
    imported.forEach((r, i) => expect(shop.get(r.variant_id!)).toBe(i + 1));
    expect(s.db.revalidation.calls).toEqual([s.db.storeId]);
  });

  it('killed in the shop stage: same end state, one flush over both attempts', async () => {
    s.answers.MU = await answer(100);
    s.db.revalidation.calls = [];
    const run = await s.newRun('APPLY');
    await expect(
      s.execute(run, {
        afterBatch: () => {
          throw new RunLostError();
        },
      }),
    ).rejects.toBeInstanceOf(RunLostError);
    // The dead attempt left its public mark in the run row.
    const row = await s.db.prisma.supplierSyncRun.findUnique({
      where: { id: run.id },
      select: { stats: true },
    });
    expect(
      (row?.stats as { stock_run?: { public_pending?: boolean } }).stock_run
        ?.public_pending,
    ).toBe(true);
    expect(s.db.revalidation.calls).toEqual([]);

    const again = await s.db.reclaim(run.id);
    const result = await s.execute(again);
    await s.db.finish(again, result);
    expect(result.status).toBe('SUCCEEDED');
    expect(s.db.revalidation.calls).toEqual([s.db.storeId]);
    const resumed = await endState();

    // A clean run with the same answer from the same start state reaches it.
    s.answers.MU = await answer(1);
    expect((await s.run('APPLY')).status).toBe('SUCCEEDED');
    s.answers.MU = await answer(100);
    expect((await s.run('APPLY')).status).toBe('SUCCEEDED');
    expect(await endState()).toEqual(resumed);
  });

  it('a runner that lost the claim commits nothing', async () => {
    const before = await endState();
    s.answers.MU = await answer(7);
    const run = await s.newRun('APPLY');
    await expect(s.execute(run, {}, 'another-runner#9')).rejects.toBeInstanceOf(
      RunLostError,
    );
    expect(await endState()).toEqual(before);
    // The row is still ours: end it.
    await s.db.prisma.supplierSyncRun.update({
      where: { id: run.id },
      data: { status: 'CANCELLED', claimed_by: null, finished_at: new Date() },
    });
  });

  it('touches only products of the connector', async () => {
    const refs = await s.db.prisma.product.findMany({
      where: { creator_id: s.db.creatorId },
      select: { external_ref: true },
    });
    for (const r of refs) {
      expect(r.external_ref?.startsWith(modelRef('roly', ''))).toBe(true);
    }
  });
});
