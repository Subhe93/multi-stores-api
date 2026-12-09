/*
 * Variants without a usable price on a real database (plans/namez-business/
 * PHASE3-DESIGN.md, test T-D6, section 6).
 *
 * A zero, an empty and an other-currency price row end as an inactive shop
 * variant the price run itself switched off; nothing is ever stored as a new
 * zero price; a product somebody published although it never had a price is
 * taken back to DRAFT (the zero guard); when the price returns the variant
 * is active again, but only when the price run was the one that hid it.
 *
 * The listing index is not part of this spec: the writer answers
 * `index_change`, and the run's own specs prove what the index does with it.
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database. It writes only rows of its own namespace and removes them again.
 */
import type { AppliedState } from '../apply/apply.types';
import { appliedHash } from '../apply/hash';
import { COLOR, SIZE } from '../apply/writer-db.mockspec';
import { listingDbSpecsEnabled } from '../listing-index/testing/loadtest-db.mockspec';
import {
  issuesOf,
  openPriceDb,
  pricesOf,
  skuOf,
  type PriceDb,
} from './price-writer-db.mockspec';
import { readModelPriceState } from './pricing.types';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(300_000);

/** What the import recorded for a product it wrote with the given status. */
const appliedWith = (status: 'DRAFT' | 'PUBLISHED'): AppliedState => ({
  v: 1,
  excluded: null,
  product: {
    text_lang: 'sv',
    fields: {},
    status,
    status_before_archive: null,
    archived: null,
    option_names: { color: COLOR, size: SIZE },
    option_values: { color: {}, size: {} },
    links: [],
    links_dropped: [],
    image_mode: 'none',
    no_active_runs: [],
    translated: false,
  },
});

describeDb('variants without a price and the zero guard (T-D6)', () => {
  let db: PriceDb;

  const publish = async (code: string) => {
    const { product_id } = await db.model(code);
    await db.prisma.product.update({
      where: { id: product_id as string },
      data: { status: 'PUBLISHED' },
      select: { id: true },
    });
  };

  beforeAll(async () => {
    db = await openPriceDb('nb-p3z');
    await db.seedPriced('Z1', [
      '3.40',
      { base: '0', state: 'zero' },
      { base: null, state: 'empty' },
      { base: null, state: 'currency' },
      '4.00',
    ]);
    // Never priced: no variant has a base.
    await db.seedPriced('Z2', [
      { base: null, state: 'empty' },
      { base: '0', state: 'zero' },
    ]);
    await db.seedPriced('Z3', [{ base: null, state: 'empty' }]);
    // One priced variant, one without: nothing to guard.
    await db.seedPriced('Z4', ['3.40', { base: null, state: 'empty' }]);
  });

  afterAll(async () => {
    if (!db) return;
    await db.cleanup();
  });

  it('zero, empty and other-currency variants end inactive, marked as hidden by the sync; the others are priced', async () => {
    const { plan, result } = await db.pass('Z1');
    expect(plan.action).toBe('PRICE');
    expect(result).toMatchObject({ outcome: 'written', zero_guard: false });
    expect(issuesOf(plan)).toEqual([
      `PRICE_MISSING:${skuOf('Z1', 1)}:zero`,
      `PRICE_MISSING:${skuOf('Z1', 2)}:empty`,
      `PRICE_MISSING:${skuOf('Z1', 3)}:currency`,
    ]);

    const shop = await db.shop('Z1');
    expect(shop.status).toBe('DRAFT');
    expect(shop.base_price).toBe('76.00');
    expect(shop.variants.map((v) => v.is_active)).toEqual([
      true,
      false,
      false,
      false,
      true,
    ]);
    expect([shop.variants[0].price, shop.variants[4].price]).toEqual([
      '76.00',
      '89.00',
    ]);

    const sales = await db.sales('Z1');
    expect(sales.map((r) => r.sale_state)).toEqual([
      'PRICED',
      'UNPRICED',
      'UNPRICED',
      'UNPRICED',
      'PRICED',
    ]);
    // Only the three the price run switched off carry its mark.
    expect(sales.map((r) => r.sync_deactivated === true)).toEqual([
      false,
      true,
      true,
      true,
      false,
    ]);
    expect(sales.map((r) => r.sale_amount)).toEqual([
      '76.00',
      null,
      null,
      null,
      '89.00',
    ]);
    expect(sales[0].sale_alt).toEqual({ EUR: '8.50' });
    expect(sales[1].sale_alt).toBeNull();
  });

  it('nothing is stored as a new zero price', async () => {
    const shop = await db.shop('Z1');
    expect(Number(shop.base_price)).toBeGreaterThan(0);
    // No variant a customer can buy has a price of zero or below.
    for (const v of shop.variants.filter((x) => x.is_active)) {
      expect(Number(v.price)).toBeGreaterThan(0);
    }
    // The hidden ones keep the price they had (they were never priced): the
    // new base price did not move them.
    expect(
      shop.variants.filter((x) => !x.is_active).map((v) => v.price),
    ).toEqual(['0.00', '0.00', '0.00']);
    // The ledger records "no price" as nothing, never as 0.
    for (const r of await db.sales('Z1')) {
      if (r.sale_amount !== null) {
        expect(Number(r.sale_amount)).toBeGreaterThan(0);
      }
    }
  });

  it('a second run changes nothing', async () => {
    const before = await db.shop('Z1');
    const { plan, result } = await db.pass('Z1');
    expect(plan.action).toBe('UNCHANGED');
    expect(result).toBeNull();
    expect(await db.shop('Z1')).toEqual(before);
  });

  it('the price returns: the variant the sync hid is active again and priced', async () => {
    await db.setBase(skuOf('Z1', 1), '5.00');
    const { plan, result } = await db.pass('Z1');
    expect(result?.outcome).toBe('written');
    expect(plan.counts.unhidden).toBe(1);
    const shop = await db.shop('Z1');
    expect(shop.variants[1]).toMatchObject({
      is_active: true,
      price: '111.00',
    });
    expect(shop.variants.map((v) => v.is_active)).toEqual([
      true,
      true,
      false,
      false,
      true,
    ]);
    const sales = await db.sales('Z1');
    expect(sales[1]).toMatchObject({
      sale_state: 'PRICED',
      sale_amount: '111.00',
      sync_deactivated: false,
    });
  });

  it('a variant the OWNER switched off stays off when it has a price', async () => {
    const before = await db.shop('Z1');
    await db.prisma.productVariant.update({
      where: { id: before.variants[4].id },
      data: { is_active: false },
      select: { id: true },
    });
    await db.pass('Z1');
    const shop = await db.shop('Z1');
    expect(shop.variants[4].is_active).toBe(false);
    // Still priced by the rule.
    expect(shop.variants[4].price).toBe('89.00');
    expect((await db.sales('Z1'))[4].sync_deactivated).not.toBe(true);
  });

  it('a hand-published product that never had a price is taken back to DRAFT', async () => {
    // The import wrote a draft; somebody published it by hand.
    const draft = appliedWith('DRAFT');
    await db.setApplied('Z2', draft, appliedHash(draft));
    await publish('Z2');

    const { plan, result } = await db.pass('Z2');
    expect(plan.zero_guard).toBe(true);
    expect(issuesOf(plan)).toContain('PRICE_ZERO_UNPUBLISHED:Z2:');
    expect(result).toMatchObject({
      outcome: 'written',
      zero_guard: true,
      // The listing index must drop the product.
      index_change: true,
      public_change: true,
    });

    const shop = await db.shop('Z2');
    expect(shop.status).toBe('DRAFT');
    expect(shop.base_price).toBe('0.00');
    expect(shop.variants.map((v) => v.is_active)).toEqual([false, false]);

    const model = await db.model('Z2');
    expect(model.price_action).toBe('PRICE');
    expect(readModelPriceState(model.price_state)?.zero_guard).toMatchObject({
      run_id: db.scope.run_id,
      status_before: 'PUBLISHED',
    });
    // The import already recorded a draft: its applied state is untouched.
    expect(model.applied_hash).toBe(appliedHash(draft));

    // The next run has nothing left to guard.
    const again = await db.pass('Z2');
    expect(again.plan.zero_guard).toBe(false);
    expect(again.result).toBeNull();
    expect((await db.shop('Z2')).status).toBe('DRAFT');
  });

  it('when the import itself published it, the draft is recorded in the applied state too', async () => {
    const published = appliedWith('PUBLISHED');
    await db.setApplied('Z3', published, appliedHash(published));
    await publish('Z3');

    const { result } = await db.pass('Z3');
    expect(result).toMatchObject({ outcome: 'written', zero_guard: true });
    expect((await db.shop('Z3')).status).toBe('DRAFT');

    const model = await db.model('Z3');
    const next = appliedWith('DRAFT');
    expect(model.applied).toEqual(next);
    // The hash follows the state, so the import does not read the draft as
    // an edit of the owner.
    expect(model.applied_hash).toBe(appliedHash(next));
  });

  it('a published product with a priced active variant is not guarded', async () => {
    await publish('Z4');
    const { plan, result } = await db.pass('Z4');
    expect(plan.zero_guard).toBe(false);
    expect(result).toMatchObject({
      outcome: 'written',
      zero_guard: false,
      public_change: true,
      // A variant was switched off on a published product.
      index_change: true,
    });
    const shop = await db.shop('Z4');
    expect(shop.status).toBe('PUBLISHED');
    expect(pricesOf(shop)[0]).toBe('76.00');
    expect(shop.variants.map((v) => v.is_active)).toEqual([true, false]);
  });
});
