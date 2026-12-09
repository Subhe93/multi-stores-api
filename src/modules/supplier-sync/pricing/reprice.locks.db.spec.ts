/*
 * Locks of the price writer on a real database (plans/namez-business/
 * PHASE3-DESIGN.md, test T-D8, section 7.4).
 *
 * Another connection holds `FOR UPDATE` on one product of the run (what an
 * owner's save in the dashboard does while it is open). That model must
 * answer `lock_timeout` inside 3.5 s and write nothing (the run reports it
 * as WRITE_LOCK_TIMEOUT); the models around it are written; a read of
 * another store is not delayed while the writer waits; once the lock is gone
 * the same plan goes through (the run's single retry).
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database. It writes only rows of its own namespace and removes them again.
 */
import { listingDbSpecsEnabled } from '../listing-index/testing/loadtest-db.mockspec';
import {
  CURRENCY,
  openPriceDb,
  pricesOf,
  skuOf,
  type PriceDb,
} from './price-writer-db.mockspec';
import type { ModelPricePlan, PriceWriteResult } from './pricing.types';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(300_000);

/** The design's bound for a model that meets a lock (lock_timeout is 3 s). */
const LOCK_BUDGET_MS = 3_500;
/** A read of another store while the writer waits must stay this fast. */
const BYSTANDER_READ_MS = 500;
const CTX = { currency: CURRENCY, rule_version: 1 };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describeDb('price writer and row locks (T-D8)', () => {
  let db: PriceDb;
  const CODES = ['K1', 'K2', 'K3'];
  const plans = new Map<string, ModelPricePlan>();

  /**
   * Holds a row lock in its own connection until `release` is called, then
   * rolls back (the holder changes nothing).
   */
  const holdLock = async (table: 'Product' | 'SupplierSyncRun', id: string) => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const done = db.prisma
      .$transaction(
        async (tx) => {
          if (table === 'Product') {
            await tx.$queryRaw`SELECT "id" FROM "Product" WHERE "id" = ${id} FOR UPDATE`;
          } else {
            await tx.$queryRaw`SELECT "id" FROM "SupplierSyncRun" WHERE "id" = ${id} FOR UPDATE`;
          }
          locked();
          await gate;
          throw new Error('rollback');
        },
        { timeout: 60_000, maxWait: 10_000 },
      )
      .catch(() => undefined);
    await isLocked;
    return async () => {
      release();
      await done;
    };
  };

  const timed = async (
    plan: ModelPricePlan,
  ): Promise<{ result: PriceWriteResult; ms: number }> => {
    const t0 = Date.now();
    const result = await db.prices.execute(db.scope, plan, CTX);
    return { result, ms: Date.now() - t0 };
  };

  beforeAll(async () => {
    db = await openPriceDb('nb-p3l');
    for (const code of CODES) {
      await db.seedPriced(code, ['3.40', '4.00']);
    }
    // The plans are made before any lock is taken, as a batch of a run is.
    for (const code of CODES) plans.set(code, await db.plan(code));
  });

  afterAll(async () => {
    if (!db) return;
    await db.cleanup();
  });

  it('the plans of the fixture all write', () => {
    expect(CODES.map((c) => plans.get(c)!.writes)).toEqual([true, true, true]);
  });

  it('a locked product fails its own model inside 3.5 s; the others are written; another store reads without delay', async () => {
    const bystanderBefore = await db.w.bystanderDigest();
    const lockedProduct = (await db.model('K2')).product_id as string;
    const release = await holdLock('Product', lockedProduct);
    const results = new Map<string, { result: PriceWriteResult; ms: number }>();
    let bystanderMs = -1;
    try {
      results.set('K1', await timed(plans.get('K1')!));

      const waiting = timed(plans.get('K2')!);
      // While the writer waits for the lock: a read of the other store.
      await sleep(500);
      const t0 = Date.now();
      const rows = await db.prisma.product.findMany({
        where: { creator_id: db.w.bystander.creatorId },
        select: { id: true, variants: { select: { id: true } } },
      });
      bystanderMs = Date.now() - t0;
      expect(rows).toHaveLength(1);
      results.set('K2', await waiting);

      results.set('K3', await timed(plans.get('K3')!));
    } finally {
      await release();
    }

    const k2 = results.get('K2')!;
    expect(k2.result).toEqual({ outcome: 'lock_timeout' });
    expect(k2.ms).toBeGreaterThanOrEqual(2_900);
    expect(k2.ms).toBeLessThanOrEqual(LOCK_BUDGET_MS);
    expect(results.get('K1')!.result.outcome).toBe('written');
    expect(results.get('K3')!.result.outcome).toBe('written');
    expect(bystanderMs).toBeGreaterThanOrEqual(0);
    expect(bystanderMs).toBeLessThan(BYSTANDER_READ_MS);

    expect(pricesOf(await db.shop('K1'))).toEqual(['76.00', '89.00']);
    expect(pricesOf(await db.shop('K3'))).toEqual(['76.00', '89.00']);
    // Nothing of the locked model was written: not the product, not a
    // variant, not the ledger (the whole transaction was rolled back).
    const k2Shop = await db.shop('K2');
    expect(k2Shop.base_price).toBe('0.00');
    expect(pricesOf(k2Shop)).toEqual(['0.00', '0.00']);
    expect((await db.sales('K2')).map((r) => r.sale_state)).toEqual([
      null,
      null,
    ]);
    expect((await db.model('K2')).price_action).toBeNull();
    expect((await db.model('K1')).price_action).toBe('PRICE');
    expect(await db.w.bystanderDigest()).toBe(bystanderBefore);
  });

  it('the failure is recorded on the model, and only there', async () => {
    await db.prices.markOutcomes(db.scope, [
      { supplier_code: 'K2', action: 'ERROR' },
    ]);
    const models = await db.prisma.supplierModel.findMany({
      where: { connection_id: db.scope.connection_id },
      select: { supplier_code: true, price_action: true },
      orderBy: { supplier_code: 'asc' },
    });
    expect(models.map((m) => [m.supplier_code, m.price_action])).toEqual([
      ['K1', 'PRICE'],
      ['K2', 'ERROR'],
      ['K3', 'PRICE'],
    ]);
  });

  it('the same plan goes through once the lock is gone (the single retry)', async () => {
    const { result } = await timed(plans.get('K2')!);
    expect(result.outcome).toBe('written');
    expect(pricesOf(await db.shop('K2'))).toEqual(['76.00', '89.00']);
    expect((await db.model('K2')).price_action).toBe('PRICE');
  });

  it('the timeouts are local: the session keeps its own settings after a transaction', async () => {
    const rows = await db.prisma.$queryRawUnsafe<
      { lock_timeout: string; statement_timeout: string }[]
    >(
      `SELECT current_setting('lock_timeout') AS lock_timeout, current_setting('statement_timeout') AS statement_timeout`,
    );
    // Whatever the database default is, it is not the transaction's 3 s / 15 s.
    expect(rows[0].lock_timeout).not.toBe('3s');
    expect(rows[0].statement_timeout).not.toBe('15s');
  });

  it('a lock on the run row (a second runner claiming it) is a lock timeout too, not a hang', async () => {
    // A plan that writes: the base moved a little (4.00 -> 4.20 gives 93).
    await db.setBase(skuOf('K1', 1), '4.20');
    const plan = await db.plan('K1');
    expect(plan.writes).toBe(true);
    const release = await holdLock('SupplierSyncRun', db.scope.run_id);
    try {
      const { result, ms } = await timed(plan);
      expect(result).toEqual({ outcome: 'lock_timeout' });
      expect(ms).toBeLessThanOrEqual(LOCK_BUDGET_MS);
    } finally {
      await release();
    }
    // Nothing moved.
    expect(pricesOf(await db.shop('K1'))).toEqual(['76.00', '89.00']);
  });
});
