/*
 * The STOCK run on a real database (plans/namez-business/PHASE4-DESIGN.md,
 * sections 3.1 to 3.5 and 3.8; tests T-D1 and T-D2).
 *
 *  T-D1  ledger columns and shop numbers after a run; a second run with the
 *        same answer writes nothing (statement log) and moves the stamp; a
 *        changed answer writes exactly the changed rows.
 *  T-D2  a run stopped by a guard writes no ledger row, no shop row and does
 *        not move the stamp; a dry run writes nothing either.
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database, with the migrations applied. Written, not run by the
 * implementer: the coordinator runs it. No supplier call is made. Its rows
 * carry the namespace `nb-p4s-run` and are removed again.
 */
import { listingDbSpecsEnabled } from '../listing-index/testing/loadtest-db.mockspec';
import { openStockDb, stockRow, type StockDb } from './stock-db.mockspec';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(600_000);

/** Tables a stock run may write. */
const WRITABLE = new Set([
  'SupplierVariant',
  'ProductVariant',
  'SupplierSyncRun',
  'SupplierSyncIssue',
  'SupplierSyncSchedule',
]);

const WRITE = /^\s*(INSERT INTO|UPDATE|DELETE FROM)\s+"public"\."(\w+)"|^\s*(?:INSERT INTO|UPDATE|DELETE FROM)\s+"(\w+)"/i;
const writtenTables = (log: string[]): string[] => {
  const out = new Set<string>();
  for (const q of log) {
    const m = WRITE.exec(q);
    if (m) out.add(m[2] ?? m[3]);
  }
  return [...out].sort();
};

describeDb('the STOCK run on the database (T-D1, T-D2)', () => {
  let s: StockDb;

  beforeAll(async () => {
    s = await openStockDb('nb-p4s-run');
  });

  afterAll(async () => {
    if (!s) return;
    await s.db.cleanup();
    await s.db.close();
  });

  const ledgerXmin = async () =>
    s.db.prisma.$queryRawUnsafe<{ id: string; xmin: string }[]>(
      `SELECT "id", xmin::text AS xmin FROM "SupplierVariant" WHERE "connection_id" = $1 ORDER BY 1`,
      s.db.connectionId,
    );
  const shopXmin = async () =>
    s.db.prisma.$queryRawUnsafe<{ id: string; xmin: string }[]>(
      `SELECT v."id", v.xmin::text AS xmin FROM "ProductVariant" v
         JOIN "Product" p ON p."id" = v."product_id"
        WHERE p."creator_id" = $1 ORDER BY 1`,
      s.db.creatorId,
    );

  it('has imported variants to work on', async () => {
    const imported = await s.imported();
    expect(imported.length).toBeGreaterThan(50);
  });

  it('a dry run reads and judges, and writes nothing but its run row', async () => {
    s.answers.MU = await s.defaultAnswer();
    const ledger = await ledgerXmin();
    const shop = await shopXmin();
    s.db.log.take();
    const result = await s.run('DRY_RUN');
    expect(result.error).toBeNull();
    expect(result.status).toBe('SUCCEEDED');
    expect(result.stats.stock_run?.changes.ledger_rows).toBeGreaterThan(0);
    expect(await ledgerXmin()).toEqual(ledger);
    expect(await shopXmin()).toEqual(shop);
    expect(await s.schedule()).toBeNull();
    expect(
      writtenTables(s.db.log.take()).filter(
        (t) => t !== 'SupplierSyncRun' && t !== 'SupplierSyncIssue',
      ),
    ).toEqual([]);
  });

  it('the first APPLY: ledger numbers, shop numbers, the stamp', async () => {
    s.answers.MU = await s.defaultAnswer();
    // The fixture's import flushed for its collections.
    s.db.revalidation.calls = [];
    s.db.log.take();
    const result = await s.run('APPLY');
    expect(result.error).toBeNull();
    expect(result.status).toBe('SUCCEEDED');
    for (const t of writtenTables(s.db.log.take())) {
      expect([t, WRITABLE.has(t)]).toEqual([t, true]);
    }
    const imported = await s.imported();
    const shop = await s.shopStock();
    imported.forEach((row, i) => {
      expect(row.stock_qty).toBe(i + 1);
      expect(row.stock_absent_since).toBeNull();
      expect(shop.get(row.variant_id!)).toBe(i + 1);
    });
    const stamp = await s.schedule();
    expect(stamp?.last_ok_at).toBeInstanceOf(Date);
    expect(stamp?.state).toMatchObject({
      rows_by_warehouse: { MU: imported.length },
      warehouses: ['MU'],
      brand: 'roly',
    });
    // Drafts only: no flush, no index call.
    expect(s.db.revalidation.calls).toEqual([]);
    expect(s.listing.calls).toEqual([]);
  });

  it('a second run with the same answer writes nothing and moves the stamp', async () => {
    const before = (await s.schedule())!.last_ok_at!;
    const ledger = await ledgerXmin();
    const shop = await shopXmin();
    await new Promise((r) => setTimeout(r, 20));
    s.db.log.take();
    const result = await s.run('APPLY');
    expect(result.status).toBe('SUCCEEDED');
    const log = s.db.log.take();
    expect(
      log.filter((q) => /UPDATE\s+"(public"\.")?(SupplierVariant|ProductVariant)"/i.test(q)),
    ).toEqual([]);
    expect(await ledgerXmin()).toEqual(ledger);
    expect(await shopXmin()).toEqual(shop);
    expect(result.stats.stock_run).toMatchObject({
      changes: { ledger_rows: 0 },
      shop: { models_written: 0, variants_written: 0 },
    });
    const after = (await s.schedule())!.last_ok_at!;
    expect(after.getTime()).toBeGreaterThan(before.getTime());
  });

  it('a changed answer writes exactly the changed rows', async () => {
    const imported = await s.imported();
    const [a, b] = [imported[0], imported[3]];
    s.answers.MU = imported.map((r, i) =>
      stockRow(r.supplier_sku, r === a ? 500 : r === b ? 0 : i + 1),
    );
    const ledger = new Map((await ledgerXmin()).map((r) => [r.id, r.xmin]));
    const shop = await shopXmin();
    const result = await s.run('APPLY');
    expect(result.status).toBe('SUCCEEDED');
    expect(result.stats.stock_run?.changes.ledger_rows).toBe(2);
    expect(result.stats.stock_run?.shop.variants_written).toBe(2);
    const changedLedger = (await ledgerXmin()).filter(
      (r) => ledger.get(r.id) !== r.xmin,
    );
    expect(changedLedger).toHaveLength(2);
    const changedShop = (await shopXmin())
      .filter((r) => shop.find((x) => x.id === r.id)?.xmin !== r.xmin)
      .map((r) => r.id)
      .sort();
    expect(changedShop).toEqual([a.variant_id!, b.variant_id!].sort());
    const now = await s.shopStock();
    expect(now.get(a.variant_id!)).toBe(500);
    expect(now.get(b.variant_id!)).toBe(0);
  });

  describe('guards (T-D2): nothing written, the stamp does not move', () => {
    const unchanged = async (fn: () => Promise<void>) => {
      const ledger = await ledgerXmin();
      const shop = await shopXmin();
      const stamp = (await s.schedule())!.last_ok_at!.getTime();
      await fn();
      expect(await ledgerXmin()).toEqual(ledger);
      expect(await shopXmin()).toEqual(shop);
      expect((await s.schedule())!.last_ok_at!.getTime()).toBe(stamp);
    };

    it('STOCK_ANSWER_EMPTY', async () => {
      await unchanged(async () => {
        s.answers.MU = [];
        const r = await s.run('APPLY');
        expect(r.error).toMatch(/^STOCK_ANSWER_EMPTY: /);
      });
    });

    it('STOCK_ANSWER_SHORT, and accept_guard on a manual run', async () => {
      const imported = await s.imported();
      const short = imported
        .slice(0, Math.floor(imported.length / 3))
        .map((r) => stockRow(r.supplier_sku, 1));
      await unchanged(async () => {
        s.answers.MU = short;
        const r = await s.run('APPLY');
        expect(r.error).toMatch(/^STOCK_ANSWER_SHORT: /);
      });
      // A scheduled run never carries accept_guard.
      await unchanged(async () => {
        const r = await s.run('APPLY', {
          trigger: 'schedule',
          accept_guard: true,
        });
        expect(r.error).toMatch(/^STOCK_ANSWER_SHORT: /);
      });
    });

    it('STOCK_ZERO_SHARE when most variants with stock go to zero', async () => {
      // Back to a full answer first, so every variant has stock.
      s.answers.MU = await s.defaultAnswer();
      expect((await s.run('APPLY')).status).toBe('SUCCEEDED');
      const imported = await s.imported();
      if (imported.length < 100) {
        // Under the guard's floor of 100 variants the rule is not judged.
        return;
      }
      await unchanged(async () => {
        s.answers.MU = imported.map((r) => stockRow(r.supplier_sku, 0));
        const r = await s.run('APPLY');
        expect(r.error).toMatch(/^STOCK_ZERO_SHARE: /);
      });
    });

    it('GUARD_ENV_DEVELOPMENT: an APPLY on the test system makes no call', async () => {
      s.fetches.length = 0;
      await unchanged(async () => {
        const r = await s.run('APPLY', {}, { environment: 'development' });
        expect(r.error).toMatch(/^GUARD_ENV_DEVELOPMENT: /);
      });
      expect(s.fetches).toEqual([]);
    });
  });
});
