/*
 * Statement budget of the price writer on a real database (plans/
 * namez-business/PHASE3-DESIGN.md, test T-D10, section 7.4).
 *
 *   - a written model costs one statement on the product, one per DISTINCT
 *     new adjustment, one on the ledger variants and one on the ledger
 *     model, whatever its number of variants (1 and 400 are measured);
 *   - a generated 400-variant model with 8 price levels is written in ONE
 *     transaction, inside the budget of 12 statements;
 *   - only the four tables of a price write are written (and the run row,
 *     by the claim check);
 *   - an unchanged model costs no write to a shop table, and its reads do
 *     not grow with its variants;
 *   - a model above the cap of 40 statements is refused whole.
 *
 * The times are printed, not asserted against the design's targets (they
 * are budgets for the production server).
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database. It writes only rows of its own namespace and removes them again.
 */
import { TX_TIMEOUT_MS } from '../apply/apply.constants';
import {
  realStatements,
  shopWrites,
  writtenTable,
} from '../apply/writer-db.mockspec';
import { listingDbSpecsEnabled } from '../listing-index/testing/loadtest-db.mockspec';
import {
  CURRENCY,
  openPriceDb,
  type BaseSeed,
  type PriceDb,
} from './price-writer-db.mockspec';
import {
  REPRICE_STATEMENT_BUDGET,
  REPRICE_STATEMENT_CAP,
} from './pricing.constants';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(900_000);

const CTX = { currency: CURRENCY, rule_version: 1 };
/** Eight price levels: 76, 89, 111, 133, 155, 177, 199 and 221 kr. */
const LEVELS = [
  '3.40',
  '4.00',
  '5.00',
  '6.00',
  '7.00',
  '8.00',
  '9.00',
  '10.00',
];

/** `count` variants spread evenly over the eight levels. */
const eightLevels = (count: number): BaseSeed[] =>
  Array.from({ length: count }, (_x, i) => LEVELS[i % LEVELS.length]);

/** `count` variants, each with a price of its own (3.40, 4.40, 5.40, ...). */
const ownLevels = (count: number): BaseSeed[] =>
  Array.from({ length: count }, (_x, i) => `${i + 3}.40`);

const begins = (log: string[]) =>
  log.filter((q) => /^\s*BEGIN\b/i.test(q)).length;

describeDb('statement budget of the price writer (T-D10)', () => {
  let db: PriceDb;
  const measured: Record<string, { statements: number; ms: number }> = {};
  /** Statements of the transaction's preamble (settings, claim check). */
  const preamble: number[] = [];

  beforeAll(async () => {
    db = await openPriceDb('nb-p3b');
    await db.seedPriced('B001', ['3.40']);
    await db.seedPriced('B008', eightLevels(8));
    await db.seedPriced('B400', eightLevels(400));
    await db.seedPriced('B031', ownLevels(31));
    await db.seedPriced('B046', ownLevels(46));
  });

  afterAll(async () => {
    if (!db) return;
    // Counts and durations only.
    console.info(`T-D10 measured: ${JSON.stringify(measured)}`);
    await db.cleanup();
  });

  it.each([
    // The cheapest level keeps adjustment 0, which is what the rows already
    // hold: 8 levels cost 7 variant statements.
    ['B001', 1, 0],
    ['B008', 8, 7],
    ['B400', 400, 7],
  ])(
    'first price of %s (%i variants): one transaction, product + levels + ledger',
    async (code, variants, levelStatements) => {
      const plan = await db.plan(code);
      expect(plan.writes).toBe(true);
      expect(plan.variants).toHaveLength(variants);

      db.w.log.take();
      const result = await db.prices.execute(db.scope, plan, CTX);
      const raw = db.w.log.take();
      if (result.outcome !== 'written') {
        throw new Error(
          `The price write of ${code} ended as ${result.outcome}`,
        );
      }
      const statements = realStatements(raw);
      measured[code] = { statements: result.statements, ms: result.ms };

      expect(begins(raw)).toBe(1);
      // Product, one per changed level, ledger variants, ledger model.
      expect(result.statements).toBe(1 + levelStatements + 1 + 1);
      expect(result.statements).toBeLessThanOrEqual(REPRICE_STATEMENT_BUDGET);
      preamble.push(statements.length - result.statements);
      expect(result.ms).toBeLessThan(TX_TIMEOUT_MS);

      const written = statements
        .map((q) => writtenTable(q))
        .filter((t): t is string => t !== null);
      // The claim check of the transaction touches the run row, once.
      expect(written.filter((t) => t === 'SupplierSyncRun')).toHaveLength(1);
      const tables = written.filter((t) => t !== 'SupplierSyncRun');
      expect([...new Set(tables)].sort()).toEqual(
        levelStatements
          ? ['Product', 'ProductVariant', 'SupplierModel', 'SupplierVariant']
          : ['Product', 'SupplierModel', 'SupplierVariant'],
      );
      expect(tables.filter((t) => t === 'Product')).toHaveLength(1);
      expect(tables.filter((t) => t === 'ProductVariant')).toHaveLength(
        levelStatements,
      );
      expect(tables.filter((t) => t === 'SupplierVariant')).toHaveLength(1);
      expect(tables.filter((t) => t === 'SupplierModel')).toHaveLength(1);

      const shop = await db.shop(code);
      expect(shop.base_price).toBe('76.00');
      expect(new Set(shop.variants.map((v) => v.price)).size).toBe(
        Math.min(variants, LEVELS.length),
      );
      const sales = await db.sales(code);
      expect(sales.filter((r) => r.sale_state === 'PRICED')).toHaveLength(
        variants,
      );
    },
  );

  it('the statements do not depend on the number of variants, and the preamble is the same every time', () => {
    expect(measured.B400.statements).toBe(measured.B008.statements);
    expect(new Set(preamble).size).toBe(1);
    // Timeouts and the claim check: a handful, never per row.
    expect(preamble[0]).toBeGreaterThanOrEqual(1);
    expect(preamble[0]).toBeLessThanOrEqual(4);
  });

  it('the 400-variant model holds every level it was given', async () => {
    const shop = await db.shop('B400');
    const byPrice = new Map<string, number>();
    for (const v of shop.variants) {
      byPrice.set(v.price, (byPrice.get(v.price) ?? 0) + 1);
    }
    expect(
      [...byPrice.entries()].sort((a, b) => Number(a[0]) - Number(b[0])),
    ).toEqual([
      ['76.00', 50],
      ['89.00', 50],
      ['111.00', 50],
      ['133.00', 50],
      ['155.00', 50],
      ['177.00', 50],
      ['199.00', 50],
      ['221.00', 50],
    ]);
  });

  it('an unchanged model: the same reads whatever its size, no write to a shop table, one mark on the ledger', async () => {
    const reads: Record<string, number> = {};
    for (const code of ['B001', 'B400']) {
      db.w.log.take();
      const plan = await db.plan(code);
      const log = realStatements(db.w.log.take());
      expect(plan.writes).toBe(false);
      expect(plan.action).toBe('UNCHANGED');
      expect(log.map((q) => writtenTable(q)).filter(Boolean)).toEqual([]);
      reads[code] = log.length;
    }
    measured.unchanged_reads = { statements: reads.B400, ms: 0 };
    expect(reads.B400).toBe(reads.B001);
    // Ledger: models, variants, pending rows. Shop: products, variants.
    expect(reads.B400).toBeLessThanOrEqual(5);

    db.w.log.take();
    await db.prices.markOutcomes(db.scope, [
      { supplier_code: 'B001', action: 'UNCHANGED' },
      { supplier_code: 'B400', action: 'UNCHANGED' },
    ]);
    const marks = realStatements(db.w.log.take());
    expect(marks).toHaveLength(1);
    expect(writtenTable(marks[0])).toBe('SupplierModel');
    expect(shopWrites(marks)).toEqual([]);
    // The outcome of this run was already recorded as a write: it stays.
    expect((await db.model('B400')).price_action).toBe('PRICE');
  });

  it('a model with 30 changed levels is still one transaction, under the cap', async () => {
    const plan = await db.plan('B031');
    db.w.log.take();
    const result = await db.prices.execute(db.scope, plan, CTX);
    const raw = db.w.log.take();
    if (result.outcome !== 'written') {
      throw new Error(`The price write of B031 ended as ${result.outcome}`);
    }
    measured.B031 = { statements: result.statements, ms: result.ms };
    expect(begins(raw)).toBe(1);
    expect(result.statements).toBe(1 + 30 + 1 + 1);
    expect(result.statements).toBeLessThanOrEqual(REPRICE_STATEMENT_CAP);
    expect(
      new Set((await db.shop('B031')).variants.map((v) => v.price)).size,
    ).toBe(31);
  });

  it('a model above the cap is refused whole: no transaction, nothing written', async () => {
    const plan = await db.plan('B046');
    const before = await db.shop('B046');
    db.w.log.take();
    const result = await db.prices.execute(db.scope, plan, CTX);
    const raw = db.w.log.take();
    expect(result).toEqual({
      outcome: 'failed',
      code: 'PricePlanError:statement_cap',
    });
    expect(begins(raw)).toBe(0);
    expect(realStatements(raw)).toEqual([]);
    expect(await db.shop('B046')).toEqual(before);
    expect((await db.sales('B046')).every((r) => r.sale_state === null)).toBe(
      true,
    );
  });
});
