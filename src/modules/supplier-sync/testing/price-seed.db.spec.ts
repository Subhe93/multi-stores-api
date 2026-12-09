/*
 * The pilot price seed on a real database (plans/namez-business/
 * PHASE3-DESIGN.md, 14.5): the helper the price specs build on writes what
 * a run would store, the private columns stay out of a default read, and a
 * connection holds at most one DRAFT and one APPLIED rule set.
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database (see listing-index/testing/loadtest-db.mockspec.ts), with the
 * migration 20261217120000_supplier_sync_prices applied. Run with
 * --runInBand. No supplier call is made. It writes only rows of its own ids
 * (`nb-p3f-seed`) and removes them again. No run is queued or started: the
 * two run rows of the harness are finished reads.
 *
 * INVENTED DATA: the amounts are test values, yet they sit in the private
 * columns, so no assertion below prints one in its failure text beyond the
 * item code.
 *
 * The tests share one store and build on each other: they are meant to run
 * in file order.
 */
import { Prisma } from '@prisma/client';
import { listingDbSpecsEnabled } from '../listing-index/testing/loadtest-db.mockspec';
import { openApplyDb, type ApplyDb } from '../runs/apply-db.mockspec';
import { loadPilotLedger } from './pilot-seed.mockspec';
import {
  addPilotRuleSet,
  loadPilotPrices,
  loadPriceExpected,
  pilotLedgerPrices,
  pilotRuleSet,
  removePilotPriceRows,
  seedPilotPrices,
  setPilotBase,
} from './price-seed.mockspec';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(300_000);

const PRIVATE_KEYS = [
  'cost_amount',
  'price_base_amount',
  'price_detail',
  'sale_base_amount',
];

/** Equal as decimals; null only equals null. Never prints the amounts. */
function sameAmount(stored: Prisma.Decimal | null, text: string | null) {
  if (stored === null || text === null) return stored === null && text === null;
  return new Prisma.Decimal(text).equals(stored);
}

describeDb('pilot price seed on a database', () => {
  let db: ApplyDb;
  const ledger = loadPilotLedger();
  const expected = loadPriceExpected();
  const cases = loadPilotPrices().cases;

  const scope = () => ({ connectionId: db.connectionId });
  const storedVariants = () =>
    db.prisma.supplierVariant.findMany({
      where: { connection_id: db.connectionId },
      orderBy: { supplier_sku: 'asc' },
      select: {
        supplier_sku: true,
        cost_amount: true,
        cost_currency: true,
        price_base_amount: true,
        price_detail: true,
        raw: true,
        state: true,
        last_seen_run_id: true,
        sale_amount: true,
        sale_state: true,
      },
    });

  beforeAll(async () => {
    db = await openApplyDb('nb-p3f-seed');
  });

  afterAll(async () => {
    if (!db) return;
    await removePilotPriceRows(db.prisma, db.storeId);
    await db.cleanup();
    await db.close();
  });

  it('starts from a ledger without any money', async () => {
    const rows = await storedVariants();
    expect(rows).toHaveLength(ledger.variants.length);
    expect(
      rows.filter(
        (r) =>
          r.cost_amount !== null ||
          r.price_base_amount !== null ||
          r.price_detail !== null,
      ),
    ).toHaveLength(0);
  });

  it('writes the prices a run would store, on every variant', async () => {
    const counts = await seedPilotPrices(db.prisma, scope());
    expect(counts).toEqual({
      variants: expected.pilot.counts.variants,
      priced: expected.pilot.counts.variants_priced,
      by_state: expected.pilot.counts.by_price_state,
    });

    const want = pilotLedgerPrices();
    const rawOf = new Map(ledger.variants.map((v) => [v.supplier_sku, v.raw]));
    const rows = await storedVariants();
    expect(rows).toHaveLength(ledger.variants.length);
    const wrong: string[] = [];
    for (const row of rows) {
      const p = want.get(row.supplier_sku)!;
      const raw = row.raw as Record<string, unknown>;
      const { price_state: state, ...rest } = raw;
      const ok =
        sameAmount(row.cost_amount, p.cost) &&
        sameAmount(row.price_base_amount, p.base) &&
        row.cost_currency === p.currency &&
        state === p.state &&
        (p.detail === null) === (row.price_detail === null);
      if (!ok) wrong.push(row.supplier_sku);
      // The facts the import reads are untouched; the read that saw the row
      // is still the qualifying one.
      expect([row.supplier_sku, rest]).toEqual([
        row.supplier_sku,
        rawOf.get(row.supplier_sku),
      ]);
      expect(row.state).toBe('ACTIVE');
      expect(row.last_seen_run_id).toBe(db.readRunId);
      // The seed never marks a variant as priced by REPRICE.
      expect([row.sale_amount, row.sale_state]).toEqual([null, null]);
    }
    expect(wrong).toEqual([]);

    // The stored state word and base are the ones the expected file is for.
    for (const row of rows) {
      const facts = expected.pilot.variants[row.supplier_sku];
      const state = (row.raw as Record<string, unknown>).price_state;
      expect([row.supplier_sku, state]).toEqual([
        row.supplier_sku,
        facts.price_state,
      ]);
      if (facts.price_state === 'ok') {
        expect([
          row.supplier_sku,
          sameAmount(row.price_base_amount, facts.base),
        ]).toEqual([row.supplier_sku, true]);
      }
    }
  });

  it('keeps the tiers and ranges of a row in the price detail', async () => {
    const one = async (sku: string) =>
      (
        await db.prisma.supplierVariant.findUniqueOrThrow({
          where: {
            connection_id_supplier_sku: {
              connection_id: db.connectionId,
              supplier_sku: sku,
            },
          },
          select: { price_detail: true },
        })
      ).price_detail as Record<string, unknown> | null;
    const roly = await one(`${cases.wide_tiers_model}0101`);
    expect(roly).toMatchObject({ kind: 'fixed', pack_incr: '10' });
    expect(Object.keys(roly!.customer as object).sort()).toEqual([
      'box',
      'pack',
      'unit',
    ]);
    const fixed = await db.prisma.supplierVariant.findFirstOrThrow({
      where: {
        connection_id: db.connectionId,
        model_code: cases.stamina_fixed_models[0],
      },
      orderBy: { supplier_sku: 'asc' },
      select: { price_detail: true },
    });
    const detail = fixed.price_detail as Record<string, unknown>;
    expect(detail.kind).toBe('range');
    expect(Array.isArray(detail.conf)).toBe(true);
    expect(detail.conf as unknown[]).toHaveLength(4);
    expect(detail.limits).toEqual([100, 500, 1000]);
    // A row in another currency stores no detail at all.
    expect(await one(cases.non_eur_skus[0])).toBeNull();
  });

  it('leaves the private columns out of a default read', async () => {
    const row = await db.prisma.supplierVariant.findFirstOrThrow({
      where: {
        connection_id: db.connectionId,
        supplier_sku: `${cases.model_example}0101`,
      },
    });
    for (const key of PRIVATE_KEYS) {
      expect([key, key in row]).toEqual([key, false]);
    }
    expect(row.supplier_sku).toBe(`${cases.model_example}0101`);
  });

  it('touches no row of another connection and no shop table', async () => {
    // The harness store has no product before an import ran.
    expect(
      await db.prisma.product.count({ where: { creator_id: db.creatorId } }),
    ).toBe(0);
    expect(
      await db.prisma.supplierVariant.count({
        where: {
          store_id: db.storeId,
          connection_id: { not: db.connectionId },
        },
      }),
    ).toBe(0);
  });

  it('moves one base and nothing else', async () => {
    const sku = `${cases.model_example}0101`;
    const before = await storedVariants();
    await setPilotBase(db.prisma, scope(), sku, { base: '5.10' });
    let after = await storedVariants();
    const changed = after.filter(
      (row, i) =>
        !sameAmount(
          row.price_base_amount,
          before[i].price_base_amount?.toString() ?? null,
        ),
    );
    expect(changed.map((r) => r.supplier_sku)).toEqual([sku]);
    expect(sameAmount(changed[0].price_base_amount, '5.1')).toBe(true);
    expect((changed[0].raw as Record<string, unknown>).price_state).toBe('ok');
    // The cost was not named, so it stays.
    const index = after.findIndex((r) => r.supplier_sku === sku);
    expect(
      sameAmount(
        after[index].cost_amount,
        before[index].cost_amount?.toString() ?? null,
      ),
    ).toBe(true);

    await setPilotBase(db.prisma, scope(), sku, { base: null, state: 'zero' });
    after = await storedVariants();
    expect(after[index].price_base_amount).toBeNull();
    expect((after[index].raw as Record<string, unknown>).price_state).toBe(
      'zero',
    );

    // Back to the fixture value for whoever reads the rows next.
    const original = pilotLedgerPrices().get(sku)!;
    await setPilotBase(db.prisma, scope(), sku, {
      base: original.base,
      state: original.state,
    });
    after = await storedVariants();
    expect(sameAmount(after[index].price_base_amount, original.base)).toBe(
      true,
    );
  });

  it('holds one applied and one draft rule set per connection, no second of either', async () => {
    const ids = { storeId: db.storeId, connectionId: db.connectionId };
    await addPilotRuleSet(db.prisma, { ...ids, version: 1 });
    await addPilotRuleSet(db.prisma, {
      ...ids,
      version: 2,
      status: 'DRAFT',
      ruleSet: pilotRuleSet('fx_1160'),
    });
    // A third row of another status is fine.
    await addPilotRuleSet(db.prisma, {
      ...ids,
      version: 3,
      status: 'SUPERSEDED',
    });
    // A second APPLIED or a second DRAFT is refused by the partial indexes.
    await expect(
      addPilotRuleSet(db.prisma, { ...ids, version: 4, status: 'APPLIED' }),
    ).rejects.toMatchObject({ code: 'P2002' });
    await expect(
      addPilotRuleSet(db.prisma, { ...ids, version: 4, status: 'DRAFT' }),
    ).rejects.toMatchObject({ code: 'P2002' });
    // And so is a version used twice.
    await expect(
      addPilotRuleSet(db.prisma, { ...ids, version: 3, status: 'DISCARDED' }),
    ).rejects.toMatchObject({ code: 'P2002' });

    const rows = await db.prisma.supplierPriceRuleSet.findMany({
      where: { connection_id: db.connectionId },
      orderBy: { version: 'asc' },
      select: {
        version: true,
        status: true,
        rules: true,
        frozen_at: true,
        applied_at: true,
      },
    });
    expect(rows.map((r) => [r.version, r.status])).toEqual([
      [1, 'APPLIED'],
      [2, 'DRAFT'],
      [3, 'SUPERSEDED'],
    ]);
    // The rules come back as they were written (decimal text, not numbers).
    expect(rows[0].rules).toEqual(pilotRuleSet('default'));
    expect(rows[1].rules).toEqual(pilotRuleSet('fx_1160'));
    expect(rows[0].applied_at).not.toBeNull();
    expect([rows[1].frozen_at, rows[1].applied_at]).toEqual([null, null]);
    expect(rows[2].frozen_at).not.toBeNull();
    expect(rows[2].applied_at).toBeNull();
  });

  it('removes its price rows', async () => {
    await removePilotPriceRows(db.prisma, db.storeId);
    expect(
      await db.prisma.supplierPriceRuleSet.count({
        where: { store_id: db.storeId },
      }),
    ).toBe(0);
    expect(
      await db.prisma.supplierPendingPrice.count({
        where: { store_id: db.storeId },
      }),
    ).toBe(0);
  });
});
