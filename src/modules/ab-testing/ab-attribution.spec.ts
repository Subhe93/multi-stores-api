import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { abVariant } from '@multi-stores/core/ab-testing';
import { PrismaService } from '../../prisma/prisma.service';
import { OrdersService } from '../orders/orders.service';
import { personalizationCoreArgs } from '../personalization/__fixtures__/personalization-service.factory';
import { PromotionsService } from '../promotions/promotions.service';
import { ShippingService } from '../shipping/shipping.service';
import { MailService } from '../mail/mail.service';
import { TaxService } from '../taxes/tax.service';
import { MarketsContextService } from '../markets/markets-context.service';
import { MarketPricingService } from '../markets/market-pricing.service';
import { B2bService } from '../b2b/b2b.service';
import { abOrderRevenue } from './ab-attribution.service';
import type { AbAttributionPort } from '../../common/ports/ab-attribution.port';
import { IDS, p2002 } from './ab-fake-db.mockspec';
import { AB_RECONCILE_PAGE } from './ab-testing.constants';
import {
  ADMIN,
  DAY_MS,
  META,
  buildAb,
  visitorIds,
  type AbHarness,
} from './ab-harness.mockspec';

jest.mock('../storefront/storefront.service', () => ({
  resolveProductTargetBySlug: jest.fn(),
}));

// Paid-order attribution (M181): which variant an order belongs to, and the
// proof that an order is counted exactly once whatever is replayed, raced or
// lost, without the order itself ever being written.

type Row = Record<string, unknown>;

const settle = async () => {
  for (let i = 0; i < 8; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

function addOrder(h: AbHarness, over: Row = {}): Row {
  const row: Row = {
    id: `order-${h.db.order.length + 1}`,
    store_id: IDS.storeA,
    status: 'PENDING',
    payment_status: 'awaiting_payment',
    payment_method: 'STRIPE',
    total: 349,
    currency: 'SEK',
    fx_rate_snapshot: null,
    is_test: false,
    deleted_at: null,
    paid_at: null,
    customer: { user_id: 'u1' },
    items: [{ product_id: IDS.mug, custom_product_id: null }],
    ...over,
  };
  h.db.order.push(row);
  return row;
}

/** A RUNNING experiment plus one counted visitor of each variant. */
async function world() {
  const h = buildAb();
  const exp = await h.createRunning();
  const [a] = visitorIds(exp.id, 'A', 1);
  const [b] = visitorIds(exp.id, 'B', 1);
  for (const vid of [a, b]) {
    await h.beacon.record(
      'alpha',
      { experiment_id: exp.id, vid, event: 'visitor' },
      META,
    );
  }
  const ab = (vid: string) => ({ vid, experiments: [exp.id] });
  return { h, exp, a, b, ab };
}

/**
 * The REAL OrdersService over the order rows of the fake database: its paid
 * flip is the guarded updateMany of production, and the A/B port is the real
 * attribution service (11th optional constructor argument).
 */
function ordersOver(h: AbHarness, port: AbAttributionPort = h.attribution) {
  const find = (id: string) => h.db.order.find((o) => o.id === id);
  const writes: Row[] = [];
  const prisma = {
    order: {
      findUnique: jest.fn(({ where }: { where: { id: string } }) => {
        const row = find(where.id);
        return Promise.resolve(row ? { ...row } : null);
      }),
      updateMany: jest.fn(
        ({ where, data }: { where: { id: string }; data: Row }) => {
          const row = find(where.id);
          if (!row || row.payment_status === 'paid' || row.deleted_at) {
            return Promise.resolve({ count: 0 });
          }
          writes.push(data);
          Object.assign(row, data);
          return Promise.resolve({ count: 1 });
        },
      ),
    },
    orderTimeline: {
      create: jest.fn(() => Promise.resolve({})),
      findFirst: jest.fn(() => Promise.resolve(null)),
    },
  };
  const service = new OrdersService(
    prisma as unknown as PrismaService,
    {} as PromotionsService,
    {} as ShippingService,
    {} as MailService,
    {} as TaxService,
    {} as MarketsContextService,
    {} as MarketPricingService,
    {} as ConfigService,
    {} as B2bService,
    ...personalizationCoreArgs(prisma),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    port,
  );
  return { service, prisma, writes };
}

describe('attribution of an order to a variant', () => {
  it('the variant is the one the SERVER computes from the visitor id', async () => {
    const { h, exp, a, b, ab } = await world();
    const o1 = addOrder(h);
    const o2 = addOrder(h);
    await h.attribution.attributeOrder(o1.id as string, ab(a));
    await h.attribution.attributeOrder(o2.id as string, {
      ...ab(b),
      // Extra client fields have no meaning.
      variant: 'A',
    });
    expect(
      h.db.abOrderAttribution.map((r): unknown[] => [
        r.order_id,
        r.variant,
        r.counted_at,
      ]),
    ).toEqual([
      [o1.id, 'A', null],
      [o2.id, 'B', null],
    ]);
    expect(abVariant(a, exp.id, 50)).toBe('A');
    // Not paid yet: nothing counted.
    expect(h.totals(exp.id)).toMatchObject({
      A: { orders: 0, revenue: 0 },
      B: { orders: 0, revenue: 0 },
    });
  });

  it('needs a counted visit: an unseen visitor id attributes nothing', async () => {
    const { h, exp } = await world();
    const order = addOrder(h);
    const stranger = visitorIds(exp.id, 'B', 5)[4];
    await h.attribution.attributeOrder(order.id as string, {
      vid: stranger,
      experiments: [exp.id],
    });
    expect(h.db.abOrderAttribution).toHaveLength(0);
  });

  it('needs a product of the experiment among the order lines', async () => {
    const { h, b, ab } = await world();
    const order = addOrder(h, {
      items: [{ product_id: IDS.poster, custom_product_id: null }],
    });
    await h.attribution.attributeOrder(order.id as string, ab(b));
    expect(h.db.abOrderAttribution).toHaveLength(0);
    // A custom-product line carries its base product id too: an own-product
    // target is not matched through it.
    const custom = addOrder(h, {
      items: [{ product_id: IDS.mug, custom_product_id: IDS.customTee }],
    });
    await h.attribution.attributeOrder(custom.id as string, ab(b));
    expect(h.db.abOrderAttribution).toHaveLength(0);
  });

  it('an experiment of another store, a DRAFT or an ENDED one attributes nothing', async () => {
    const { h, exp, b, ab } = await world();
    const foreign = addOrder(h, { store_id: IDS.storeB });
    await h.attribution.attributeOrder(foreign.id as string, ab(b));
    expect(h.db.abOrderAttribution).toHaveLength(0);

    await h.experiments.end(ADMIN, exp.id);
    const late = addOrder(h);
    await h.attribution.attributeOrder(late.id as string, ab(b));
    expect(h.db.abOrderAttribution).toHaveLength(0);
  });

  it('a PAUSED experiment still attributes the checkout of a visitor it already counted', async () => {
    const { h, exp, b, ab } = await world();
    await h.experiments.pause(ADMIN, exp.id);
    const order = addOrder(h);
    await h.attribution.attributeOrder(order.id as string, ab(b));
    expect(h.db.abOrderAttribution).toHaveLength(1);
  });

  it('a malformed `ab` field is dropped silently and reads nothing', async () => {
    const { h, exp, b } = await world();
    const order = addOrder(h);
    const spy = jest.spyOn(h.prisma.order, 'findUnique');
    for (const bad of [
      undefined,
      null,
      'B',
      42,
      [],
      {},
      { vid: b },
      { vid: b, experiments: 'x' },
      { vid: b, experiments: ['not-a-uuid', 7, null] },
      { vid: 'no', experiments: [exp.id] },
      { vid: `${b}<script>`, experiments: [exp.id] },
    ]) {
      await expect(
        h.attribution.attributeOrder(order.id as string, bad),
      ).resolves.toBeUndefined();
    }
    expect(spy).not.toHaveBeenCalled();
    expect(h.db.abOrderAttribution).toHaveLength(0);
  });

  it('the same order attributed twice keeps one row', async () => {
    const { h, b, ab } = await world();
    const order = addOrder(h);
    await h.attribution.attributeOrder(order.id as string, ab(b));
    await h.attribution.attributeOrder(order.id as string, ab(b));
    expect(h.db.abOrderAttribution).toHaveLength(1);
  });
});

describe('a paid order is counted exactly once', () => {
  it('Stripe: counted when markOrderPaid flips the order, with the order total as revenue', async () => {
    const { h, exp, b, ab } = await world();
    const order = addOrder(h, { total: 349.5 });
    await h.attribution.attributeOrder(order.id as string, ab(b));
    const { service } = ordersOver(h);

    await expect(
      service.markOrderPaid(order.id as string, 'pi_1'),
    ).resolves.toMatchObject({ changed: true });
    await settle();
    expect(h.totals(exp.id)).toMatchObject({
      A: { orders: 0, revenue: 0 },
      B: { orders: 1, revenue: 349.5 },
    });
    const row = h.db.abOrderAttribution[0];
    expect(row.counted_at).toEqual(h.clock.now);
    expect(row.revenue).toBe(349.5);
  });

  it('webhook replay: the same payment delivered five more times counts nothing more', async () => {
    const { h, exp, b, ab } = await world();
    const order = addOrder(h);
    await h.attribution.attributeOrder(order.id as string, ab(b));
    const { service } = ordersOver(h);
    await service.markOrderPaid(order.id as string, 'pi_1');
    await settle();
    for (let i = 0; i < 5; i++) {
      await expect(
        service.markOrderPaid(order.id as string, 'pi_1'),
      ).resolves.toMatchObject({ changed: false });
    }
    await settle();
    expect(h.totals(exp.id).B).toMatchObject({ orders: 1, revenue: 349 });
    expect(
      h.db.abExperimentDaily.filter((r) => Number(r.orders) > 0),
    ).toHaveLength(1);
  });

  it('two concurrent deliveries: one flip, one count', async () => {
    const { h, exp, b, ab } = await world();
    const order = addOrder(h);
    await h.attribution.attributeOrder(order.id as string, ab(b));
    const { service } = ordersOver(h);
    const results = await Promise.all([
      service.markOrderPaid(order.id as string, 'pi_1'),
      service.markOrderPaid(order.id as string, 'pi_1'),
      service.markOrderPaid(order.id as string, 'pi_1'),
    ]);
    expect(results.filter((r) => r?.changed)).toHaveLength(1);
    await settle();
    expect(h.totals(exp.id).B).toMatchObject({ orders: 1, revenue: 349 });
  });

  it('the hook itself called concurrently and repeatedly counts once (the claim is the key, not the caller)', async () => {
    const { h, exp, b, ab } = await world();
    const order = addOrder(h, { payment_status: 'paid' });
    await h.attribution.attributeOrder(order.id as string, ab(b));
    await Promise.all(
      Array.from({ length: 10 }, () =>
        h.attribution.onOrderPaid(order.id as string),
      ),
    );
    await h.attribution.onOrderPaid(order.id as string);
    await h.attribution.reconcile(exp.id);
    expect(h.totals(exp.id).B).toMatchObject({ orders: 1, revenue: 349 });
  });

  it('cash on delivery: counted at creation, and a later paid flip adds nothing', async () => {
    const { h, exp, a, ab } = await world();
    const order = addOrder(h, { payment_method: 'COD', total: 120 });
    await h.attribution.attributeOrder(order.id as string, ab(a));
    expect(h.totals(exp.id).A).toMatchObject({ orders: 1, revenue: 120 });
    const { service } = ordersOver(h);
    await service.markOrderPaid(order.id as string, undefined, 'COD');
    await settle();
    expect(h.totals(exp.id).A).toMatchObject({ orders: 1, revenue: 120 });
  });

  it('an order that is never paid is never counted', async () => {
    const { h, exp, b, ab } = await world();
    const order = addOrder(h);
    await h.attribution.attributeOrder(order.id as string, ab(b));
    await h.attribution.onOrderPaid(order.id as string);
    order.payment_status = 'failed';
    await h.attribution.onOrderPaid(order.id as string);
    h.clock.now = new Date(h.clock.now.getTime() + DAY_MS);
    await h.attribution.reconcile(exp.id);
    expect(h.totals(exp.id).B).toMatchObject({ orders: 0, revenue: 0 });
  });

  it('a paid order nobody attributed changes no counter', async () => {
    const { h, exp } = await world();
    const order = addOrder(h);
    const { service } = ordersOver(h);
    await service.markOrderPaid(order.id as string, 'pi_1');
    await settle();
    expect(h.totals(exp.id)).toMatchObject({
      A: { orders: 0 },
      B: { orders: 0 },
    });
    expect(h.db.abOrderAttribution).toHaveLength(0);
  });

  it('test orders and trashed orders are not counted; a restored paid order is', async () => {
    const { h, exp, b, ab } = await world();
    const test = addOrder(h, { is_test: true, payment_status: 'paid' });
    await h.attribution.attributeOrder(test.id as string, ab(b));
    const trashed = addOrder(h, {
      payment_status: 'paid',
      deleted_at: new Date('2026-12-06T09:00:00Z'),
    });
    await h.attribution.attributeOrder(trashed.id as string, ab(b));
    expect(h.totals(exp.id).B.orders).toBe(0);
    trashed.deleted_at = null;
    await h.attribution.onOrderPaid(trashed.id as string);
    expect(h.totals(exp.id).B).toMatchObject({ orders: 1, revenue: 349 });
  });

  it('revenue is in the store currency: a market order is converted with its own rate snapshot', async () => {
    const { h, exp, b, ab } = await world();
    const order = addOrder(h, {
      payment_status: 'paid',
      total: 50,
      currency: 'EUR',
      fx_rate_snapshot: 0.1,
    });
    await h.attribution.attributeOrder(order.id as string, ab(b));
    expect(h.totals(exp.id).B).toMatchObject({ orders: 1, revenue: 500 });
    expect(abOrderRevenue({ total: 50, fx_rate_snapshot: 0.1 })).toBe(500);
    expect(abOrderRevenue({ total: '349.50', fx_rate_snapshot: null })).toBe(
      349.5,
    );
    expect(abOrderRevenue({ total: 10, fx_rate_snapshot: 0 })).toBe(10);
    expect(abOrderRevenue({ total: -5, fx_rate_snapshot: null })).toBe(0);
    expect(abOrderRevenue({ total: 'x', fx_rate_snapshot: null })).toBe(0);
  });

  it('the order lands on the UTC day of its payment', async () => {
    const { h, b, ab } = await world();
    const order = addOrder(h);
    await h.attribution.attributeOrder(order.id as string, ab(b));
    h.clock.now = new Date('2026-12-08T00:10:00.000Z');
    order.payment_status = 'paid';
    await h.attribution.onOrderPaid(order.id as string);
    const row = h.db.abExperimentDaily.find((r) => Number(r.orders) === 1);
    expect((row?.day as Date).toISOString()).toBe('2026-12-08T00:00:00.000Z');
  });
});

describe('Kustom-first checkout: session, then order, then payment', () => {
  async function kustomWorld() {
    const w = await world();
    w.h.db.kustomCheckoutSession.push({
      id: 'session-1',
      store_id: IDS.storeA,
    });
    return w;
  }

  it('session attributed, linked to its order, counted once over push + confirmation', async () => {
    const { h, exp, b, ab } = await kustomWorld();
    await h.attribution.attributeSession('session-1', ab(b));
    expect(h.db.abOrderAttribution[0]).toMatchObject({
      kustom_session_id: 'session-1',
      order_id: null,
      variant: 'B',
      store_id: IDS.storeA,
    });
    // Nothing to count while there is no order.
    expect(h.totals(exp.id).B.orders).toBe(0);

    const order = addOrder(h, { payment_method: 'KUSTOM', total: 799 });
    await h.attribution.linkSessionOrder('session-1', order.id as string);
    expect(h.db.abOrderAttribution[0]).toMatchObject({
      order_id: order.id,
      counted_at: null,
    });

    const { service } = ordersOver(h);
    // The push and the confirmation both end in markOrderPaid.
    await service.markOrderPaid(order.id as string, undefined, 'Kustom');
    await service.markOrderPaid(order.id as string, undefined, 'Kustom');
    await settle();
    // A replayed validation callback links again: still one row, one count.
    await h.attribution.linkSessionOrder('session-1', order.id as string);
    expect(h.db.abOrderAttribution).toHaveLength(1);
    expect(h.totals(exp.id).B).toMatchObject({ orders: 1, revenue: 799 });
  });

  it('payment that lands before the link is still counted by the link', async () => {
    const { h, exp, a, ab } = await kustomWorld();
    await h.attribution.attributeSession('session-1', ab(a));
    const order = addOrder(h, { payment_method: 'KUSTOM' });
    const { service } = ordersOver(h);
    await service.markOrderPaid(order.id as string, undefined, 'Kustom');
    await settle();
    expect(h.totals(exp.id).A.orders).toBe(0);
    await h.attribution.linkSessionOrder('session-1', order.id as string);
    expect(h.totals(exp.id).A).toMatchObject({ orders: 1, revenue: 349 });
  });

  it('a session whose order holds no experiment product drops its attribution', async () => {
    const { h, exp, b, ab } = await kustomWorld();
    await h.attribution.attributeSession('session-1', ab(b));
    const order = addOrder(h, {
      payment_status: 'paid',
      items: [{ product_id: IDS.poster, custom_product_id: null }],
    });
    await h.attribution.linkSessionOrder('session-1', order.id as string);
    expect(h.db.abOrderAttribution).toHaveLength(0);
    expect(h.totals(exp.id).B.orders).toBe(0);
  });

  it('unknown session, session of another store, repeated session: nothing extra', async () => {
    const { h, b, ab } = await kustomWorld();
    await h.attribution.attributeSession('nope', ab(b));
    h.db.kustomCheckoutSession.push({ id: 'session-b', store_id: IDS.storeB });
    await h.attribution.attributeSession('session-b', ab(b));
    expect(h.db.abOrderAttribution).toHaveLength(0);
    await h.attribution.attributeSession('session-1', ab(b));
    await h.attribution.attributeSession('session-1', ab(b));
    expect(h.db.abOrderAttribution).toHaveLength(1);
    // Linking an unknown session or order does nothing.
    await h.attribution.linkSessionOrder('nope', 'order-x');
    await h.attribution.linkSessionOrder('session-1', 'order-x');
    expect(h.db.abOrderAttribution[0].order_id).toBeNull();
  });
});

describe('Kustom-first checkout: an order abandoned by the validation', () => {
  it('the retry re-points the uncounted rows: the paid order is counted once', async () => {
    const { h, exp, b, ab } = await world();
    h.db.kustomCheckoutSession.push({ id: 'session-1', store_id: IDS.storeA });
    await h.attribution.attributeSession('session-1', ab(b));
    // A first link to an order that is abandoned afterwards.
    const dead = addOrder(h, { payment_method: 'KUSTOM' });
    await h.attribution.linkSessionOrder('session-1', dead.id as string);
    dead.status = 'CANCELLED';
    dead.payment_status = 'failed';
    // The retry of the validation creates the order that gets paid.
    const live = addOrder(h, { payment_method: 'KUSTOM', total: 500 });
    await h.attribution.linkSessionOrder('session-1', live.id as string);
    expect(h.db.abOrderAttribution).toHaveLength(1);
    expect(h.db.abOrderAttribution[0].order_id).toBe(live.id);
    live.payment_status = 'paid';
    await h.attribution.onOrderPaid(live.id as string);
    expect(h.totals(exp.id).B).toMatchObject({ orders: 1, revenue: 500 });

    // A counted row is never moved to another order.
    const late = addOrder(h, {
      payment_method: 'KUSTOM',
      payment_status: 'paid',
    });
    await h.attribution.linkSessionOrder('session-1', late.id as string);
    expect(h.db.abOrderAttribution[0].order_id).toBe(live.id);
    expect(h.totals(exp.id).B).toMatchObject({ orders: 1, revenue: 500 });
  });
});

describe('orders flagged as test or trashed AFTER they were counted', () => {
  it('leave the results (orders, revenue, daily row) and come back when restored', async () => {
    const { h, exp, a, b, ab } = await world();
    const kept = addOrder(h, { payment_status: 'paid', total: 100 });
    const test = addOrder(h, { payment_status: 'paid', total: 200 });
    const trashed = addOrder(h, { payment_status: 'paid', total: 300 });
    await h.attribution.attributeOrder(kept.id as string, ab(b));
    await h.attribution.attributeOrder(test.id as string, ab(b));
    await h.attribution.attributeOrder(trashed.id as string, ab(a));
    expect(h.totals(exp.id).B).toMatchObject({ orders: 2, revenue: 300 });

    test.is_test = true;
    trashed.deleted_at = new Date(h.clock.now);
    expect(await h.attribution.excludedOrders(exp.id)).toHaveLength(2);
    const res = await h.results.results(exp.id);
    expect(res.variants.B).toMatchObject({ orders: 1, revenue: 100 });
    expect(res.variants.A).toMatchObject({ orders: 0, revenue: 0 });
    expect(
      res.daily.map((d) => [d.variant, d.orders, d.revenue]).sort(),
    ).toEqual([
      ['A', 0, 0],
      ['B', 1, 100],
    ]);
    // The stored counters are untouched: the correction is a read.
    expect(h.totals(exp.id).B).toMatchObject({ orders: 2, revenue: 300 });

    test.is_test = false;
    trashed.deleted_at = null;
    const back = await h.results.results(exp.id);
    expect(back.variants.B).toMatchObject({ orders: 2, revenue: 300 });
    expect(back.variants.A).toMatchObject({ orders: 1, revenue: 300 });
  });

  it('a failing read corrects nothing instead of failing the results', async () => {
    const { h, exp, b, ab } = await world();
    const order = addOrder(h, { payment_status: 'paid' });
    await h.attribution.attributeOrder(order.id as string, ab(b));
    order.is_test = true;
    h.prisma.failNext = 'order.findMany';
    expect(await h.attribution.excludedOrders(exp.id)).toEqual([]);
  });
});

describe('reconcile: abandoned unpaid orders never hide a lost hook', () => {
  it('finds the paid order behind more uncounted rows than one page', async () => {
    const { h, exp, b, ab } = await world();
    const old = new Date(h.clock.now.getTime() - 10 * DAY_MS);
    for (let i = 0; i < AB_RECONCILE_PAGE + 50; i++) {
      const id = `abandoned-${i}`;
      h.db.order.push({
        id,
        store_id: IDS.storeA,
        payment_status: 'awaiting_payment',
        payment_method: 'STRIPE',
        total: 10,
        fx_rate_snapshot: null,
        is_test: false,
        deleted_at: null,
      });
      h.db.abOrderAttribution.push({
        id: `attr-${String(i).padStart(5, '0')}`,
        experiment_id: exp.id,
        store_id: IDS.storeA,
        variant: 'A',
        kustom_session_id: null,
        order_id: id,
        counted_at: null,
        revenue: null,
        created_at: new Date(old.getTime() + i),
      });
    }
    // The newest row: paid, but its hook was lost.
    const order = addOrder(h);
    await h.attribution.attributeOrder(order.id as string, ab(b));
    const row = h.db.abOrderAttribution.find((r) => r.order_id === order.id);
    (row as Row).created_at = new Date(h.clock.now.getTime() - 5 * 60 * 1000);
    order.payment_status = 'paid';

    const findOrder = jest.spyOn(h.prisma.order, 'findUnique');
    await h.attribution.reconcile(exp.id);
    expect(h.totals(exp.id).B).toMatchObject({ orders: 1, revenue: 349 });
    expect(h.totals(exp.id).A.orders).toBe(0);
    // Only the confirmed order was re-checked, not the abandoned ones.
    expect(findOrder).toHaveBeenCalledTimes(1);
  });

  it('a test order and a trashed order are never picked up', async () => {
    const { h, exp, b, ab } = await world();
    const order = addOrder(h);
    await h.attribution.attributeOrder(order.id as string, ab(b));
    h.db.abOrderAttribution[0].created_at = new Date(
      h.clock.now.getTime() - 5 * 60 * 1000,
    );
    order.payment_status = 'paid';
    order.is_test = true;
    await h.attribution.reconcile(exp.id);
    expect(h.totals(exp.id).B.orders).toBe(0);
  });
});

describe('the counter row of a day: a lost creation race', () => {
  it('is retried once, so the paid order is counted by its own hook', async () => {
    const { h, exp, b, ab } = await world();
    const order = addOrder(h, { payment_status: 'paid' });
    h.prisma.failNext = 'abExperimentDaily.upsert';
    h.prisma.failNextError = p2002('experiment_id,variant,day');
    await h.attribution.attributeOrder(order.id as string, ab(b));
    expect(h.totals(exp.id).B).toMatchObject({ orders: 1, revenue: 349 });
    expect(h.db.abOrderAttribution[0].counted_at).not.toBeNull();
  });
});

describe('reconcile: a lost hook call heals on the results read', () => {
  it('counts a paid order whose hook never ran, once, and only after a minute', async () => {
    const { h, exp, b, ab } = await world();
    const order = addOrder(h);
    await h.attribution.attributeOrder(order.id as string, ab(b));
    const created = new Date(h.clock.now);
    h.db.abOrderAttribution[0].created_at = created;
    // The paid flip happened but the process died before the hook.
    order.payment_status = 'paid';

    h.clock.now = new Date(created.getTime() + 30 * 1000);
    await h.attribution.reconcile(exp.id);
    expect(h.totals(exp.id).B.orders).toBe(0);

    h.clock.now = new Date(created.getTime() + 61 * 1000);
    const results = await h.results.results(exp.id);
    expect(results.variants.B).toMatchObject({ orders: 1, revenue: 349 });
    await h.results.results(exp.id);
    await h.attribution.reconcile(exp.id);
    expect(h.totals(exp.id).B).toMatchObject({ orders: 1, revenue: 349 });
  });
});

describe('the payment path never depends on the experiment code', () => {
  it('every hook swallows a database failure', async () => {
    const { h, exp, b, ab } = await world();
    const order = addOrder(h, { payment_status: 'paid' });
    for (const [failing, call] of [
      [
        'order.findUnique',
        () => h.attribution.attributeOrder('order-1', ab(b)),
      ],
      [
        'abOrderAttribution.createMany',
        () => h.attribution.attributeOrder('order-1', ab(b)),
      ],
      [
        'kustomCheckoutSession.findUnique',
        () => h.attribution.attributeSession('session-1', ab(b)),
      ],
      [
        'abOrderAttribution.findMany',
        () => h.attribution.linkSessionOrder('session-1', 'order-1'),
      ],
      [
        'abOrderAttribution.findMany',
        () => h.attribution.onOrderPaid('order-1'),
      ],
      ['abOrderAttribution.findMany', () => h.attribution.reconcile(exp.id)],
    ] as const) {
      h.prisma.failNext = failing;
      await expect(call()).resolves.toBeUndefined();
      h.prisma.failNext = null;
    }
    // A failure inside the counting transaction rolls the claim back, so the
    // next attempt still counts the order (never lost, never doubled).
    await h.attribution.attributeOrder(order.id as string, ab(b));
    expect(h.totals(exp.id).B.orders).toBe(1);
    const second = addOrder(h, { payment_status: 'paid' });
    h.prisma.failNext = 'abExperimentDaily.upsert';
    await h.attribution.attributeOrder(second.id as string, ab(b));
    expect(h.totals(exp.id).B.orders).toBe(1);
    expect(h.db.abOrderAttribution[1].counted_at).toBeNull();
    await h.attribution.onOrderPaid(second.id as string);
    expect(h.totals(exp.id).B).toMatchObject({ orders: 2, revenue: 698 });
  });

  it('markOrderPaid answers the same with a failing, throwing, hanging or absent port', async () => {
    const answers: unknown[] = [];
    const ports: (AbAttributionPort | undefined)[] = [
      undefined,
      {
        onOrderPaid: () => Promise.reject(new Error('down')),
      } as unknown as AbAttributionPort,
      {
        onOrderPaid: () => {
          throw new Error('sync failure');
        },
      } as unknown as AbAttributionPort,
      {
        onOrderPaid: () => new Promise<void>(() => undefined),
      } as unknown as AbAttributionPort,
    ];
    for (const port of ports) {
      const { h } = await world();
      const order = addOrder(h);
      const { service, writes } = ordersOver(
        h,
        port as unknown as AbAttributionPort,
      );
      const res = await service.markOrderPaid(order.id as string, 'pi_1');
      answers.push({
        changed: res?.changed,
        stockShortfall: res?.stockShortfall,
        writes: writes.map((w) => ({ ...w, paid_at: 'date' })),
      });
    }
    await settle();
    for (const answer of answers) expect(answer).toEqual(answers[0]);
    expect(answers[0]).toEqual({
      changed: true,
      stockShortfall: false,
      writes: [
        {
          payment_status: 'paid',
          paid_at: 'date',
          status: 'CONFIRMED',
          stripe_payment_id: 'pi_1',
        },
      ],
    });
  });

  it('with and without an attributed experiment the order row ends identical', async () => {
    const snapshot = async (attributed: boolean) => {
      const { h, b, ab } = await world();
      const order = addOrder(h, { total: 349.5 });
      if (attributed) {
        await h.attribution.attributeOrder(order.id as string, ab(b));
      }
      const { service, prisma } = ordersOver(h);
      await service.markOrderPaid(order.id as string, 'pi_1');
      await settle();
      return {
        order: { ...order, paid_at: 'date' },
        orderWrites: prisma.order.updateMany.mock.calls.length,
        timeline: prisma.orderTimeline.create.mock.calls,
      };
    };
    const without = await snapshot(false);
    const withAb = await snapshot(true);
    expect(withAb).toEqual(without);
    expect(withAb.order).toMatchObject({
      total: 349.5,
      currency: 'SEK',
      payment_status: 'paid',
      status: 'CONFIRMED',
    });
    expect(withAb.orderWrites).toBe(1);
  });

  it('the attribution service has no write call on an order, a session or a payment', () => {
    const source = readFileSync(
      join(__dirname, 'ab-attribution.service.ts'),
      'utf8',
    );
    const writes = [
      ...source.matchAll(
        /\.(\w+)\s*\.\s*(create|createMany|update|updateMany|upsert|delete|deleteMany)\(/g,
      ),
    ].map((m) => m[1]);
    expect([...new Set(writes)].sort()).toEqual([
      'abExperimentDaily',
      'abOrderAttribution',
      'abVisitorEvent',
    ]);
    expect(source).not.toMatch(/\$(executeRaw|queryRaw)/);
    // Payment creation knows nothing about experiments: the charged amount
    // comes from the stored order total alone.
    for (const file of [
      '../payments/payments.service.ts',
      '../payments/kustom/kustom.service.ts',
    ]) {
      const payment = readFileSync(join(__dirname, file), 'utf8');
      expect(payment).not.toMatch(/ab[-_]?(testing|attribution|experiment)/i);
    }
  });
});

describe('retention', () => {
  const RUN = { dryRun: false, limit: 1000 };

  it('purges visitor rows 30 days after the end and unpaid attributions after 90 days; keeps counters and counted rows', async () => {
    const { h, exp, a, b, ab } = await world();
    const paid = addOrder(h, { payment_status: 'paid' });
    const unpaid = addOrder(h);
    await h.attribution.attributeOrder(paid.id as string, ab(b));
    await h.attribution.attributeOrder(unpaid.id as string, ab(a));
    await h.experiments.end(ADMIN, exp.id);
    const ended = h.db.abExperiment[0].ended_at as Date;

    const soon = new Date(ended.getTime() + 29 * DAY_MS);
    expect(await h.attribution.purge(soon, RUN)).toMatchObject({ purged: 0 });
    expect(h.db.abVisitorEvent).toHaveLength(2);

    const later = new Date(ended.getTime() + 31 * DAY_MS);
    expect(
      await h.attribution.purge(later, { ...RUN, dryRun: true }),
    ).toMatchObject({
      purged: 0,
      skipped: 2,
      details: { visitors: 2, attributions: 0 },
    });
    expect(await h.attribution.purge(later, RUN)).toMatchObject({
      purged: 2,
      details: { visitors: 2, attributions: 0 },
    });
    expect(h.db.abVisitorEvent).toHaveLength(0);
    expect(h.db.abOrderAttribution).toHaveLength(2);

    const muchLater = new Date(ended.getTime() + 91 * DAY_MS);
    for (const row of h.db.abOrderAttribution) row.created_at = ended;
    expect(await h.attribution.purge(muchLater, RUN)).toMatchObject({
      purged: 1,
      details: { visitors: 0, attributions: 1 },
    });
    expect(h.db.abOrderAttribution.map((r): unknown => r.order_id)).toEqual([
      paid.id,
    ]);
    // Aggregated counters stay for the results.
    expect(h.totals(exp.id)).toMatchObject({
      A: { visitors: 1, orders: 0 },
      B: { visitors: 1, orders: 1, revenue: 349 },
    });
  });
});
