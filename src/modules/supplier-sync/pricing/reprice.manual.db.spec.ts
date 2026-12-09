/*
 * Manual prices on a real database (plans/namez-business/PHASE3-DESIGN.md,
 * test T-D5, section 5.3).
 *
 * The owner's save is the REAL `ProductsService.update` (the dashboard's
 * save), with the numbers a browser sends: a save that changes nothing is
 * not read as a manual price; a typed price is; `keep` leaves the model
 * alone, `overwrite` replaces it. A save that deletes variants, followed by
 * an import that creates them again, gives the new rows the right price
 * through the import's price resolver.
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database. It writes only rows of its own namespace and removes them again.
 */
import { UserRole } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import { ProductsService } from '../../products/products.service';
import { variantRef } from '../apply/apply.constants';
import { COLOR, SIZE, fixtureId } from '../apply/writer-db.mockspec';
import { listingDbSpecsEnabled } from '../listing-index/testing/loadtest-db.mockspec';
import {
  defaultRules,
  issuesOf,
  openPriceDb,
  pricesOf,
  skuOf,
  type PriceDb,
} from './price-writer-db.mockspec';
import { readModelPriceState } from './pricing.types';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(300_000);

const NS = 'nb-p3m';

/** Rate 11.60 instead of 11.05: 3.40 -> 79, 4.00 -> 93, 5.00 -> 116. */
const fx1160 = (manual: 'keep' | 'overwrite') =>
  defaultRules((set) => {
    set.rules[0].fx_rate = '11.60';
    set.policy.manual_prices = manual;
  });

describeDb('manual prices and the dashboard save (T-D5)', () => {
  let db: PriceDb;
  let products: ProductsService;
  const userId = fixtureId(NS, 'user');

  /**
   * The dashboard's save: the product is read, shown as numbers and sent
   * back whole. `change` edits the payload the way a form does.
   */
  const save = async (
    code: string,
    change: (payload: {
      base_price: number;
      variants: {
        id: string;
        sku?: string;
        price_adjustment: number;
        is_active: boolean;
        options: Record<string, string>;
      }[];
    }) => void = () => undefined,
  ) => {
    const { product_id } = await db.model(code);
    const row = await db.prisma.product.findUniqueOrThrow({
      where: { id: product_id as string },
      select: {
        base_price: true,
        variants: {
          orderBy: [{ external_ref: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            sku: true,
            price_adjustment: true,
            is_active: true,
            options: true,
          },
        },
      },
    });
    const payload = {
      // A browser holds a price as a number.
      base_price: Number(row.base_price),
      variants: row.variants.map((v) => ({
        id: v.id,
        ...(v.sku ? { sku: v.sku } : {}),
        price_adjustment: Number(v.price_adjustment),
        is_active: v.is_active,
        options: v.options as Record<string, string>,
      })),
    };
    change(payload);
    await products.update(
      product_id as string,
      userId,
      UserRole.CREATOR,
      payload as never,
    );
  };

  /**
   * The fixture runs every pass under its ONE claimed run. Within one run
   * the price writer keeps an outcome already recorded as a write (a
   * resumed run must not turn PRICE into UNCHANGED; reprice.budget.db.spec
   * proves it), so the outcome of a later pass is only visible when it is a
   * run of its own. This clears the model's run mark, as a new run finds it.
   */
  const asNextRun = async (code: string) => {
    await db.prisma.supplierModel.updateMany({
      where: { connection_id: db.scope.connection_id, supplier_code: code },
      data: { price_run_id: null },
    });
  };

  beforeAll(async () => {
    db = await openPriceDb(NS);
    // The import's price resolver prices in the store's currency and
    // refuses one other than the currency the applied set ran with. The
    // writer fixture has no Store row (the store id is a bare id), so the
    // store gets one here: an independent store selling in SEK, like the
    // passes. It goes with its creator in the fixture's cleanup (cascade).
    await db.prisma.store.deleteMany({ where: { id: db.scope.store_id } });
    await db.prisma.store.create({
      data: {
        id: db.scope.store_id,
        creator_id: db.scope.creator_id,
        slug: `${NS}-store`,
        name: `Manual price spec store ${NS}`,
        store_type: 'INDEPENDENT',
        currency: 'SEK',
        status: 'DRAFT',
        cache_enabled: false,
        tax_country: 'SE',
      },
    });
    // The real service on the real database. Its neighbours do nothing here:
    // no bundle, no tax class and no storefront cache is part of a price.
    const quiet = new Proxy(
      {},
      { get: () => () => Promise.resolve(undefined) },
    );
    products = new ProductsService(
      db.prisma as unknown as PrismaService,
      quiet as never,
      quiet as never,
      quiet as never,
    );
    // The answer of a save (the product read back) is not part of this spec.
    (products as unknown as Record<string, unknown>).findById = (id: string) =>
      Promise.resolve({ id });

    await db.seedPriced('MAN1', ['3.40', '3.40', '4.00', '5.00']);
    await db.seedPriced('MAN2', ['3.40', '4.00', '5.00']);
  });

  afterAll(async () => {
    if (!db) return;
    await db.prisma.store.deleteMany({ where: { id: db.scope.store_id } });
    await db.cleanup();
  });

  it('the first price run writes the rule prices', async () => {
    const { plan, result } = await db.pass('MAN1');
    expect(plan.action).toBe('PRICE');
    expect(result?.outcome).toBe('written');
    const shop = await db.shop('MAN1');
    expect(shop.base_price).toBe('76.00');
    expect(pricesOf(shop)).toEqual(['76.00', '76.00', '89.00', '111.00']);
    expect(shop.variants.map((v) => v.price_adjustment)).toEqual([
      '0.00',
      '0.00',
      '13.00',
      '35.00',
    ]);
  });

  it('a save that changes nothing is NOT read as a manual price', async () => {
    const before = await db.shop('MAN1');
    await save('MAN1');
    // The save kept every price to the cent and every variant row.
    expect(await db.shop('MAN1')).toEqual(before);

    await asNextRun('MAN1');
    const { plan, result } = await db.pass('MAN1');
    expect(plan.action).toBe('UNCHANGED');
    expect(result).toBeNull();
    expect(issuesOf(plan)).toEqual([]);
    const model = await db.model('MAN1');
    expect(model.price_action).toBe('UNCHANGED');
    expect(readModelPriceState(model.price_state)?.manual).toBeNull();
  });

  it('a typed price is manual; `keep` leaves the model alone, also when the rule changes', async () => {
    // The owner types 96 kr for the third variant (76 + 20).
    await save('MAN1', (p) => {
      p.variants[2].price_adjustment = 20;
    });
    const edited = await db.shop('MAN1');
    expect(pricesOf(edited)).toEqual(['76.00', '76.00', '96.00', '111.00']);

    await asNextRun('MAN1');
    const first = await db.pass('MAN1');
    expect(first.plan.action).toBe('MANUAL');
    expect(first.result).toBeNull();
    expect(issuesOf(first.plan)).toEqual(['PRICE_MANUAL:MAN1:keep']);
    expect(await db.shop('MAN1')).toEqual(edited);
    const marked = await db.model('MAN1');
    expect(marked.price_action).toBe('MANUAL');
    const mark = readModelPriceState(marked.price_state)?.manual;
    expect(mark?.run_id).toBe(db.scope.run_id);

    // A new rate moves every other model; this one stays as typed.
    const second = await db.pass('MAN1', {
      rule_set: fx1160('keep'),
      version: 2,
    });
    expect(second.plan.action).toBe('MANUAL');
    expect(await db.shop('MAN1')).toEqual(edited);
    // The mark keeps the time it was first seen.
    expect(
      readModelPriceState((await db.model('MAN1')).price_state)?.manual,
    ).toEqual(mark);
    // The ledger still says what the price run itself last wrote.
    expect((await db.sales('MAN1')).map((r) => r.sale_amount)).toEqual([
      '76.00',
      '76.00',
      '89.00',
      '111.00',
    ]);
  });

  it('`overwrite` replaces the typed price with the rule price and drops the mark', async () => {
    const { plan, result } = await db.pass('MAN1', {
      rule_set: fx1160('overwrite'),
      version: 2,
    });
    expect(plan.action).toBe('PRICE');
    expect(result?.outcome).toBe('written');
    const shop = await db.shop('MAN1');
    expect(shop.base_price).toBe('79.00');
    expect(pricesOf(shop)).toEqual(['79.00', '79.00', '93.00', '116.00']);
    const model = await db.model('MAN1');
    expect(model.price_action).toBe('PRICE');
    const state = readModelPriceState(model.price_state);
    expect(state?.manual).toBeNull();
    expect(state?.rule_version).toBe(2);
    expect((await db.sales('MAN1')).map((r) => r.sale_rule_version)).toEqual([
      2, 2, 2, 2,
    ]);
  });

  it('a save that deletes variants, then an import: the new rows get the right price through the resolver', async () => {
    const priced = await db.pass('MAN2');
    expect(priced.result?.outcome).toBe('written');
    expect(pricesOf(await db.shop('MAN2'))).toEqual([
      '76.00',
      '89.00',
      '111.00',
    ]);
    await db.applyRuleSet(1, defaultRules());

    // The owner removes two variants in the dashboard.
    await save('MAN2', (p) => {
      p.variants = p.variants.slice(0, 1);
    });
    const cut = await db.shop('MAN2');
    expect(pricesOf(cut)).toEqual(['76.00']);

    // What the import asks before it creates the missing variants again.
    const skus = [0, 1, 2].map((i) => skuOf('MAN2', i));
    const answer = await db
      .resolver()
      .resolve(db.scope, [{ supplier_code: 'MAN2', supplier_skus: skus }]);
    const price = answer.get('MAN2');
    expect(price?.priced).toBe(true);
    expect(price?.base_price).toBe('76.00');
    expect(skus.map((s) => price?.variants.get(s))).toEqual([
      { price_adjustment: '0.00', hide: false },
      { price_adjustment: '13.00', hide: false },
      { price_adjustment: '35.00', hide: false },
    ]);

    // The import creates them with the resolver's answer.
    const state = await db.w.reader.read(db.scope, [
      { supplier_code: 'MAN2', product_id: cut.product_id },
    ]);
    const shopProduct = state.by_code.get('MAN2') ?? null;
    expect(shopProduct).not.toBeNull();
    const plan = db.w.updatePlan('MAN2', cut.product_id);
    plan.variants.create = [1, 2].map((i) => ({
      supplier_sku: skus[i],
      external_ref: variantRef(db.scope.connector_key, skus[i]),
      options: { [COLOR]: 'Colour 1', [SIZE]: ['S', 'M'][i - 1] },
      price_adjustment: price!.variants.get(skus[i])!.price_adjustment,
      is_active: true,
      sync_deactivated: false,
      recreated: true,
    }));
    const written = await db.w.writer.execute(db.scope, plan, shopProduct);
    expect(written.ok).toBe(true);
    expect(pricesOf(await db.shop('MAN2'))).toEqual([
      '76.00',
      '89.00',
      '111.00',
    ]);

    // The next price run finds nothing typed and nothing to do.
    const next = await db.pass('MAN2');
    expect(next.plan.action).toBe('UNCHANGED');
    expect(issuesOf(next.plan)).toEqual([]);
    expect(next.plan.counts.unlinked).toBe(0);
    expect(
      readModelPriceState((await db.model('MAN2')).price_state)?.manual,
    ).toBeNull();
  });
});
