/*
 * A STOCK run meets a locked shop row, on a real database
 * (plans/namez-business/PHASE4-DESIGN.md, section 3.4; T-D5).
 *
 * Another transaction holds a row lock on one shop variant. The model of
 * that variant ends WRITE_LOCK_TIMEOUT (lock_timeout 3 s, one retry, the
 * retry wait is not slept in this fixture), nothing is written for it, the
 * other models are written, and the run still succeeds.
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database. Written, not run by the implementer. Namespace `nb-p4s-lck`.
 */
import { listingDbSpecsEnabled } from '../listing-index/testing/loadtest-db.mockspec';
import { openStockDb, type StockDb } from './stock-db.mockspec';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(600_000);

describeDb('a locked shop row during a STOCK run (T-D5)', () => {
  let s: StockDb;

  beforeAll(async () => {
    s = await openStockDb('nb-p4s-lck');
  });

  afterAll(async () => {
    if (!s) return;
    await s.db.cleanup();
    await s.db.close();
  });

  it('the locked model times out; the others are written', async () => {
    s.answers.MU = await s.defaultAnswer();
    const imported = await s.imported();
    const victim = imported[0];
    const victimModel = victim.model_code;

    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => {
      locked = r;
    });
    const locker = s.db.prisma.$transaction(
      async (tx) => {
        await tx.$queryRawUnsafe(
          'SELECT "id" FROM "ProductVariant" WHERE "id" = $1 FOR UPDATE',
          victim.variant_id,
        );
        locked();
        await held;
      },
      { timeout: 120_000, maxWait: 10_000 },
    );
    await isLocked;

    const started = Date.now();
    let run: Awaited<ReturnType<StockDb['run']>> | null = null;
    try {
      run = await s.run('APPLY');
    } finally {
      release();
      await locker;
    }
    const elapsed = Date.now() - started;
    const result = run!;

    expect(result.error).toBeNull();
    expect(result.status).toBe('SUCCEEDED');
    expect(result.stats.stock_run?.shop.lock_timeouts).toBe(1);
    // Two waits of 3 s at most, plus the rest of the run.
    expect(elapsed).toBeLessThan(60_000);

    const issues = await s.db.prisma.supplierSyncIssue.findMany({
      where: { store_id: s.db.storeId, code: 'WRITE_LOCK_TIMEOUT' },
      select: { supplier_ref: true, level: true },
    });
    expect(issues).toEqual([{ supplier_ref: victimModel, level: 'WARN' }]);

    const shop = await s.shopStock();
    // Nothing of the victim's model was written (one transaction per product).
    const ofVictim = imported.filter((r) => r.model_code === victimModel);
    for (const r of ofVictim) expect(shop.get(r.variant_id!)).toBeNull();
    // Every other variant got its number.
    imported.forEach((r, i) => {
      if (r.model_code === victimModel) return;
      expect(shop.get(r.variant_id!)).toBe(i + 1);
    });

    // The next run writes it.
    const next = await s.run('APPLY');
    expect(next.status).toBe('SUCCEEDED');
    const after = await s.shopStock();
    expect(after.get(victim.variant_id!)).toBe(1);
  });
});
