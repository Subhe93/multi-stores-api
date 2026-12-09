/*
 * Held price changes on a real database (plans/namez-business/
 * PHASE3-DESIGN.md, test T-D7, section 8.3).
 *
 * A 50 % jump of a supplier base is held: the old sale price stays and a
 * row waits on the pending list. Approved, the next run writes the new
 * price and closes the row; rejected, the old price stays for that base and
 * a new proposal is made only when the base moves again; a change that goes
 * away supersedes a waiting row; `approve_held` holds nothing.
 *
 * The tests of this file build on each other, in file order.
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database. It writes only rows of its own namespace and removes them again.
 */
import { listingDbSpecsEnabled } from '../listing-index/testing/loadtest-db.mockspec';
import {
  CURRENCY,
  issuesOf,
  openPriceDb,
  pricesOf,
  skuOf,
  type PriceDb,
} from './price-writer-db.mockspec';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(300_000);

describeDb('held price changes and the pending list (T-D7)', () => {
  let db: PriceDb;
  const A = skuOf('H1', 0);
  const B = skuOf('H1', 1);
  const C = skuOf('H1', 2);

  const rowOf = async (sku: string) =>
    (await db.pendingRows()).find((r) => r.supplier_sku === sku) ?? null;

  beforeAll(async () => {
    db = await openPriceDb('nb-p3h');
    await db.seedPriced('H1', ['3.40', '4.00', '5.00']);
    const first = await db.pass('H1');
    if (first.result?.outcome !== 'written') {
      throw new Error('The first price run of the fixture failed');
    }
  });

  afterAll(async () => {
    if (!db) return;
    await db.cleanup();
  });

  it('starts priced, with an empty pending list', async () => {
    expect(pricesOf(await db.shop('H1'))).toEqual(['76.00', '89.00', '111.00']);
    expect(await db.pendingRows()).toEqual([]);
  });

  it('a 50 % jump of the base is held: the old price stays and a row waits', async () => {
    await db.setBase(A, '5.10');
    const { plan, result } = await db.pass('H1');
    expect(result?.outcome).toBe('written');
    expect(plan.counts.held).toBe(1);
    expect(issuesOf(plan)).toEqual([`PRICE_HELD:${A}:`]);

    const shop = await db.shop('H1');
    expect(shop.base_price).toBe('76.00');
    expect(pricesOf(shop)).toEqual(['76.00', '89.00', '111.00']);
    const sales = await db.sales('H1');
    expect(sales[0]).toMatchObject({
      sale_state: 'HELD',
      sale_amount: '76.00',
      sale_rule_version: 1,
    });
    expect(sales[1].sale_state).toBe('PRICED');

    expect(await db.pendingRows()).toEqual([
      {
        supplier_sku: A,
        model_code: 'H1',
        currency: CURRENCY,
        old_amount: '76.00',
        new_amount: '113.00',
        change_pct: '48.68',
        status: 'PENDING',
        run_id: db.scope.run_id,
      },
    ]);
    // The owner's list shows the same row, through the store.
    const listed = await db.pending.list({
      connection_id: db.scope.connection_id,
      status: 'PENDING',
      page: 1,
      limit: 10,
    });
    expect(listed.total).toBe(1);
    expect(listed.rows[0]).toMatchObject({
      supplier_sku: A,
      old_amount: '76.00',
      new_amount: '113.00',
    });
    expect(await db.pending.counts(db.scope.connection_id)).toEqual({
      PENDING: 1,
    });
  });

  it('a second run while it waits: nothing moves and the issue is not raised again', async () => {
    const { plan, result } = await db.pass('H1');
    expect(result).toBeNull();
    expect(plan.action).toBe('UNCHANGED');
    expect(issuesOf(plan)).toEqual([]);
    expect(pricesOf(await db.shop('H1'))).toEqual(['76.00', '89.00', '111.00']);
    expect((await db.pendingRows()).map((r) => r.status)).toEqual(['PENDING']);
  });

  it('approved: the next run writes the new price and closes the row', async () => {
    const decided = await db.pending.decide({
      connection_id: db.scope.connection_id,
      skus: [A],
      decision: 'approve',
      user_id: null,
    });
    expect(decided).toBe(1);
    expect((await rowOf(A))?.status).toBe('APPROVED');

    const { plan, result } = await db.pass('H1');
    expect(result?.outcome).toBe('written');
    expect(plan.counts.held).toBe(0);
    const shop = await db.shop('H1');
    // The cheapest active variant is now the second one.
    expect(shop.base_price).toBe('89.00');
    expect(pricesOf(shop)).toEqual(['113.00', '89.00', '111.00']);
    expect((await db.sales('H1'))[0]).toMatchObject({
      sale_state: 'PRICED',
      sale_amount: '113.00',
    });
    expect((await rowOf(A))?.status).toBe('APPLIED');
    // A decision is taken for a row that waits, never for a closed one.
    expect(
      await db.pending.decide({
        connection_id: db.scope.connection_id,
        skus: [A],
        decision: 'reject',
        user_id: null,
      }),
    ).toBe(0);
  });

  it('rejected: the old price stays for that base, run after run', async () => {
    await db.setBase(B, '6.00');
    const held = await db.pass('H1');
    expect(held.result?.outcome).toBe('written');
    expect(await rowOf(B)).toMatchObject({
      old_amount: '89.00',
      new_amount: '133.00',
      change_pct: '49.44',
      status: 'PENDING',
    });

    expect(
      await db.pending.decide({
        connection_id: db.scope.connection_id,
        skus: [B],
        decision: 'reject',
        user_id: null,
      }),
    ).toBe(1);

    for (let run = 0; run < 2; run += 1) {
      const { plan } = await db.pass('H1');
      expect(plan.counts.held).toBe(1);
      // Known and rejected: no new issue.
      expect(issuesOf(plan)).toEqual([]);
      expect(pricesOf(await db.shop('H1'))).toEqual([
        '113.00',
        '89.00',
        '111.00',
      ]);
      expect((await rowOf(B))?.status).toBe('REJECTED');
    }
  });

  it('the base moves again: a new proposal replaces the rejected one', async () => {
    await db.setBase(B, '7.00');
    const plan = await db.plan('H1');
    const variant = plan.variants.find((v) => v.supplier_sku === B);
    expect(variant?.state).toBe('HELD');
    expect(variant?.held).toEqual({
      old_amount: '89.00',
      new_amount: '155.00',
      change_pct: '74.16',
    });
    expect(issuesOf(plan)).toEqual([`PRICE_HELD:${B}:`]);

    // No shop row and no ledger row of the variant changes, yet the plan is
    // a write: the pending row must follow the base, or the owner could
    // never approve the new price.
    expect(plan.writes).toBe(true);
    expect(plan.action).toBe('PRICE');
    expect(variant?.ledger).toBeNull();
    const { result } = await db.pass('H1');
    expect(result?.outcome).toBe('written');
    expect(await rowOf(B)).toMatchObject({
      old_amount: '89.00',
      new_amount: '155.00',
      change_pct: '74.16',
      status: 'PENDING',
    });
    expect(pricesOf(await db.shop('H1'))).toEqual([
      '113.00',
      '89.00',
      '111.00',
    ]);
    // The closed row of the first variant is not touched.
    expect((await rowOf(A))?.status).toBe('APPLIED');
    // The proposal is on the list now: the next run writes nothing.
    const again = await db.pass('H1');
    expect(again.result).toBeNull();
    expect(again.plan.action).toBe('UNCHANGED');
    expect(issuesOf(again.plan)).toEqual([]);
    expect((await rowOf(B))?.status).toBe('PENDING');
  });

  it('the change goes away: the price follows the rule and the waiting row is superseded', async () => {
    // 5 % above the base the stored price stands on: inside the limit.
    await db.setBase(B, '4.20');
    const { plan, result } = await db.pass('H1');
    expect(result?.outcome).toBe('written');
    expect(plan.counts.held).toBe(0);
    const shop = await db.shop('H1');
    expect(shop.base_price).toBe('93.00');
    expect(pricesOf(shop)).toEqual(['113.00', '93.00', '111.00']);
    expect((await rowOf(B))?.status).toBe('SUPERSEDED');
    expect((await rowOf(A))?.status).toBe('APPLIED');
  });

  it('`approve_held` holds nothing: the new price is written at once, no row is made', async () => {
    await db.setBase(C, '8.00');
    const { plan, result } = await db.pass('H1', { approve_held: true });
    expect(result?.outcome).toBe('written');
    expect(plan.counts.held).toBe(0);
    expect(pricesOf(await db.shop('H1'))).toEqual([
      '113.00',
      '93.00',
      '177.00',
    ]);
    expect(await rowOf(C)).toBeNull();
    expect(
      (await db.pendingRows()).map((r) => [r.supplier_sku, r.status]),
    ).toEqual([
      [A, 'APPLIED'],
      [B, 'SUPERSEDED'],
    ]);
  });
});
