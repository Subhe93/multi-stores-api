/*
 * Statement budget of the import writer on a real database (plans/
 * namez-business/PHASE2-DESIGN.md, test T-D9, section 14).
 *
 *   - a first import costs at most 12 statements per model, whatever the
 *     number of variants (1, 50 and 400 are measured);
 *   - a generated 400-variant model is written in ONE transaction;
 *   - an unchanged batch of 25 models costs 4 shop reads and one statement
 *     on the import's own ledger, and no write to a shop table. With the two
 *     ledger reads of the executor (not part of this spec) that is 7: the
 *     design's "at most 6" counts the shop side, which is 4 here.
 *
 * The times are printed, not asserted against the design's targets (they
 * are budgets for the production server); only the hard limits of the
 * transaction are asserted.
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database. It writes only rows of its own namespace and removes them again.
 */
import { listingDbSpecsEnabled } from '../listing-index/testing/loadtest-db.mockspec';
import { APPLY_BATCH_MODELS, TX_TIMEOUT_MS } from './apply.constants';
import {
  openWriterDb,
  realStatements,
  shopWrites,
  writtenTable,
  type WriterDb,
} from './writer-db.mockspec';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(600_000);

/** Section 14: statements of a first import, independent of the variants. */
const CREATE_BUDGET = 12;
/** Section 14: shop-side statements of a batch in which nothing changed. */
const UNCHANGED_BATCH_BUDGET = 6;

describeDb('statement budget of the import writer (T-D9)', () => {
  let db: WriterDb;
  const measured: Record<string, { statements: number; ms: number }> = {};

  beforeAll(async () => {
    db = await openWriterDb('nb-p2b');
  });

  afterAll(async () => {
    if (!db) return;
    // Counts and durations only.
    console.info(`T-D9 measured: ${JSON.stringify(measured)}`);
    await db.cleanup();
    await db.close();
  });

  it.each([
    ['B001', 1],
    ['B050', 50],
    ['B400', 400],
  ])(
    'first import of %s (%i variants): one transaction, at most 12 statements',
    async (code, variants) => {
      const plan = await db.seedModel(code, variants);
      db.log.take();
      const res = await db.writer.execute(db.scope, plan, null);
      const log = db.log.take();
      if (!res.ok) throw new Error(`write failed: ${res.error_name}`);

      const statements = realStatements(log);
      measured[code] = { statements: statements.length, ms: res.ms };
      expect(log.filter((q) => /^\s*BEGIN\b/i.test(q))).toHaveLength(1);
      expect(log.filter((q) => /^\s*COMMIT\b/i.test(q))).toHaveLength(1);
      expect(log.filter((q) => /^\s*ROLLBACK\b/i.test(q))).toHaveLength(0);
      expect(statements.length).toBeLessThanOrEqual(CREATE_BUDGET);
      expect(res.statements).toBe(statements.length);
      expect(res.ms).toBeLessThan(TX_TIMEOUT_MS);

      // One insert of all variants, one set-based update of the ledger rows.
      const tables = statements
        .map((q) => writtenTable(q))
        .filter((t): t is string => t !== null);
      expect(tables.filter((t) => t === 'ProductVariant')).toHaveLength(1);
      expect(tables.filter((t) => t === 'SupplierVariant')).toHaveLength(1);
      expect(tables.filter((t) => t === 'Product')).toHaveLength(1);
      expect(tables.filter((t) => t === 'ProductTranslation')).toHaveLength(1);

      expect(
        await db.prisma.productVariant.count({
          where: { product_id: res.product_id! },
        }),
      ).toBe(variants);
      expect(
        await db.prisma.supplierVariant.count({
          where: {
            connection_id: db.scope.connection_id,
            model_code: code,
            variant_id: { not: null },
          },
        }),
      ).toBe(variants);
    },
  );

  it('the statement count does not grow with the variants', () => {
    expect(measured.B400.statements).toBe(measured.B001.statements);
    expect(measured.B050.statements).toBe(measured.B001.statements);
  });

  it('an unchanged batch of 25 models: four shop reads, one ledger statement, no shop write', async () => {
    const codes: string[] = [];
    const keys: { supplier_code: string; product_id: string | null }[] = [];
    for (let i = 0; i < APPLY_BATCH_MODELS; i++) {
      const code = `U${String(i).padStart(3, '0')}`;
      const plan = await db.seedModel(code, 8);
      const res = await db.writer.execute(db.scope, plan, null);
      if (!res.ok) throw new Error(`seed failed: ${res.error_name}`);
      codes.push(code);
      keys.push({ supplier_code: code, product_id: res.product_id });
    }

    db.log.take();
    const t0 = Date.now();
    const state = await db.reader.read(db.scope, keys);
    await db.writer.markOutcomes(
      db.scope,
      codes.map((code) => ({ supplier_code: code, action: 'UNCHANGED' })),
    );
    const ms = Date.now() - t0;
    const log = realStatements(db.log.take());
    measured.unchanged_batch = { statements: log.length, ms };

    expect(state.by_code.size).toBe(APPLY_BATCH_MODELS);
    expect(state.statements).toBe(4);
    expect(log).toHaveLength(5);
    expect(log.length).toBeLessThanOrEqual(UNCHANGED_BATCH_BUDGET);
    expect(shopWrites(log)).toEqual([]);
    expect(log.filter((q) => writtenTable(q) !== null)).toHaveLength(1);
    expect(writtenTable(log[4])).toBe('SupplierModel');
  });

  it('a later run that only switches variants costs the same for 1 and for 399 of them', async () => {
    const code = 'B400';
    const model = await db.prisma.supplierModel.findFirst({
      where: { connection_id: db.scope.connection_id, supplier_code: code },
      select: { product_id: true },
    });
    const state = await db.reader.read(db.scope, [
      { supplier_code: code, product_id: model!.product_id },
    ]);
    const shop = state.by_code.get(code)!;
    const refs = shop.variants.map((v) => ({
      variant_id: v.id,
      supplier_sku: v.external_ref!.replace('sup:roly:variant:', ''),
    }));

    const one = db.updatePlan(code, shop.id);
    one.variants.deactivate = refs.slice(0, 1);
    db.log.take();
    const a = await db.writer.execute(db.scope, one, shop);
    const logA = realStatements(db.log.take());

    const many = db.updatePlan(code, shop.id);
    many.variants.deactivate = refs.slice(1);
    const b = await db.writer.execute(db.scope, many, shop);
    const logB = realStatements(db.log.take());

    expect(a.ok && b.ok).toBe(true);
    // Timeouts, claim, one variant update, ledger variants, ledger model.
    expect(logA).toHaveLength(5);
    expect(logB).toHaveLength(5);
    measured.switch_399 = { statements: logB.length, ms: b.ms };
    expect(
      await db.prisma.productVariant.count({
        where: { product_id: shop.id, is_active: false },
      }),
    ).toBe(400);
    expect(
      await db.prisma.supplierVariant.count({
        where: {
          connection_id: db.scope.connection_id,
          model_code: code,
          sync_deactivated: true,
        },
      }),
    ).toBe(400);
  });
});
