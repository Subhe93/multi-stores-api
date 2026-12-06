import 'reflect-metadata';
import { abProbabilityBBeatsA } from '@multi-stores/core/ab-testing';
import { IDS, setApp } from './ab-fake-db.mockspec';
import {
  ADMIN,
  DAY_MS,
  OWNER_A,
  buildAb,
  codeOf,
  type AbHarness,
} from './ab-harness.mockspec';

jest.mock('../storefront/storefront.service', () => ({
  resolveProductTargetBySlug: jest.fn(),
}));

// Results of an experiment: totals, the "not enough data yet" gate (both
// thresholds), the probability and the warnings. Reports only: nothing here
// ends an experiment or names a winner.

type Counters = Partial<
  Record<
    | 'visitors'
    | 'add_to_cart'
    | 'checkout_started'
    | 'orders'
    | 'revenue'
    | 'target_missing'
    | 'js_errors'
    | 'capped',
    number
  >
>;

function addDay(
  h: AbHarness,
  experimentId: string,
  variant: 'A' | 'B',
  day: string,
  counters: Counters,
): void {
  h.db.abExperimentDaily.push({
    experiment_id: experimentId,
    variant,
    day: new Date(`${day}T00:00:00.000Z`),
    visitors: 0,
    add_to_cart: 0,
    checkout_started: 0,
    orders: 0,
    revenue: 0,
    target_missing: 0,
    js_errors: 0,
    capped: 0,
    ...counters,
  });
}

function publishTemplate(h: AbHarness, at: string): void {
  h.db.page.push({
    store_id: IDS.storeA,
    type: 'PRODUCT_TEMPLATE',
    published_version_id: 'v1',
    published_version: { published_at: new Date(at) },
  });
}

async function running() {
  const h = buildAb();
  publishTemplate(h, '2026-11-01T00:00:00.000Z');
  const exp = await h.createRunning();
  return { h, exp };
}

describe('AbResultsService', () => {
  it('a fresh experiment: zeros, null rates, not enough data for both reasons, no probability', async () => {
    const { h, exp } = await running();
    const res = await h.results.results(exp.id);
    const zero = {
      visitors: 0,
      add_to_cart: 0,
      checkout_started: 0,
      orders: 0,
      revenue: 0,
      add_to_cart_rate: null,
    };
    expect(res).toMatchObject({
      currency: 'SEK',
      goal: 'add_to_cart',
      thresholds: { min_days: 14, min_visitors_per_variant: 100 },
      days_running: 0,
      variants: { A: zero, B: zero },
      enough_data: false,
      not_enough_reasons: ['days', 'sample'],
      probability_b_beats_a: null,
      daily: [],
      warnings: [],
    });
    expect(res.experiment).toMatchObject({ id: exp.id, status: 'RUNNING' });
    expect(Object.keys(res).sort()).toEqual(
      [
        'experiment',
        'currency',
        'goal',
        'thresholds',
        'days_running',
        'variants',
        'enough_data',
        'not_enough_reasons',
        'probability_b_beats_a',
        'daily',
        'warnings',
      ].sort(),
    );
  });

  it('sums the daily rows per variant and lists them in day order', async () => {
    const { h, exp } = await running();
    addDay(h, exp.id, 'B', '2026-12-07', {
      visitors: 30,
      add_to_cart: 9,
      checkout_started: 4,
      orders: 2,
      revenue: 698.5,
    });
    addDay(h, exp.id, 'A', '2026-12-06', { visitors: 40, add_to_cart: 4 });
    addDay(h, exp.id, 'B', '2026-12-06', {
      visitors: 20,
      add_to_cart: 1,
      orders: 1,
      revenue: 0.1,
    });
    addDay(h, exp.id, 'A', '2026-12-07', { visitors: 10, add_to_cart: 1 });
    const res = await h.results.results(exp.id);
    expect(res.variants).toEqual({
      A: {
        visitors: 50,
        add_to_cart: 5,
        checkout_started: 0,
        orders: 0,
        revenue: 0,
        add_to_cart_rate: 0.1,
      },
      B: {
        visitors: 50,
        add_to_cart: 10,
        checkout_started: 4,
        orders: 3,
        revenue: 698.6,
        add_to_cart_rate: 0.2,
      },
    });
    expect(res.daily.map((d) => `${d.day} ${d.variant} ${d.visitors}`)).toEqual(
      [
        '2026-12-06 A 40',
        '2026-12-06 B 20',
        '2026-12-07 A 10',
        '2026-12-07 B 30',
      ],
    );
    // Internal signal columns are not part of the daily rows.
    expect(Object.keys(res.daily[0]).sort()).toEqual(
      [
        'day',
        'variant',
        'visitors',
        'add_to_cart',
        'checkout_started',
        'orders',
        'revenue',
      ].sort(),
    );
  });

  it('the probability appears only when BOTH thresholds are met', async () => {
    const { h, exp } = await running();
    addDay(h, exp.id, 'A', '2026-12-06', { visitors: 200, add_to_cart: 20 });
    addDay(h, exp.id, 'B', '2026-12-06', { visitors: 200, add_to_cart: 40 });

    // Enough visitors, 13 days: still not enough.
    h.clock.now = new Date(h.clock.now.getTime() + 13 * DAY_MS);
    let res = await h.results.results(exp.id);
    expect(res).toMatchObject({
      days_running: 13,
      enough_data: false,
      not_enough_reasons: ['days'],
      probability_b_beats_a: null,
    });

    // 14 days and 100+ per variant.
    h.clock.now = new Date(h.clock.now.getTime() + DAY_MS);
    res = await h.results.results(exp.id);
    expect(res).toMatchObject({
      days_running: 14,
      enough_data: true,
      not_enough_reasons: [],
    });
    expect(res.probability_b_beats_a).toBe(
      abProbabilityBBeatsA(20, 200, 40, 200),
    );
    expect(res.probability_b_beats_a).toBeGreaterThan(0.99);
    expect(res.probability_b_beats_a).toBeLessThanOrEqual(1);
    // No winner, no decision: the experiment is untouched by the read.
    expect(res.experiment.status).toBe('RUNNING');
    expect(JSON.stringify(res)).not.toMatch(/winner|significan/i);
  });

  it('14 days but one variant under 100 visitors: not enough (sample)', async () => {
    const { h, exp } = await running();
    addDay(h, exp.id, 'A', '2026-12-06', { visitors: 500, add_to_cart: 50 });
    addDay(h, exp.id, 'B', '2026-12-06', { visitors: 99, add_to_cart: 30 });
    h.clock.now = new Date(h.clock.now.getTime() + 20 * DAY_MS);
    expect(await h.results.results(exp.id)).toMatchObject({
      enough_data: false,
      not_enough_reasons: ['sample'],
      probability_b_beats_a: null,
    });
  });

  it('an ENDED experiment keeps its days and its results', async () => {
    const { h, exp } = await running();
    addDay(h, exp.id, 'A', '2026-12-06', { visitors: 150, add_to_cart: 30 });
    addDay(h, exp.id, 'B', '2026-12-06', { visitors: 150, add_to_cart: 15 });
    h.clock.now = new Date(h.clock.now.getTime() + 15 * DAY_MS);
    await h.experiments.end(ADMIN, exp.id);
    h.clock.now = new Date(h.clock.now.getTime() + 100 * DAY_MS);
    const res = await h.results.results(exp.id);
    expect(res).toMatchObject({ days_running: 15, enough_data: true });
    expect(res.experiment.status).toBe('ENDED');
    expect(res.probability_b_beats_a).toBeLessThan(0.05);
  });

  it('currency: the store currency, else the platform default', async () => {
    const { h, exp } = await running();
    expect((await h.results.results(exp.id)).currency).toBe('SEK');
    h.db.store[0].currency = null;
    expect((await h.results.results(exp.id)).currency).toBe('EUR');
  });

  it('unknown experiment: 404 AB_EXPERIMENT_NOT_FOUND', async () => {
    const { h } = await running();
    expect(
      await codeOf(h.results.results('ffffffff-ffff-4fff-8fff-ffffffffffff')),
    ).toBe('AB_EXPERIMENT_NOT_FOUND');
  });
});

describe('AbResultsService warnings', () => {
  it('target_missing per variant and js_errors: from 5 reports and above 5 % of the visitors', async () => {
    const { h, exp } = await running();
    addDay(h, exp.id, 'A', '2026-12-06', { visitors: 100, target_missing: 5 });
    addDay(h, exp.id, 'B', '2026-12-06', {
      visitors: 100,
      target_missing: 6,
      js_errors: 4,
    });
    // A: 5 of 100 is not above 5 %. B: 6 of 100 is. js: under 5 reports.
    expect((await h.results.results(exp.id)).warnings).toEqual([
      { code: 'target_missing', variant: 'B', count: 6 },
    ]);
    addDay(h, exp.id, 'B', '2026-12-07', { visitors: 0, js_errors: 3 });
    addDay(h, exp.id, 'A', '2026-12-07', { visitors: 0, target_missing: 1 });
    expect((await h.results.results(exp.id)).warnings).toEqual([
      { code: 'target_missing', variant: 'A', count: 6 },
      { code: 'target_missing', variant: 'B', count: 6 },
      { code: 'js_errors', count: 7 },
    ]);
  });

  it('no_template without a published product template; template_changed when it was published after the start', async () => {
    const h = buildAb();
    const exp = await h.createRunning();
    expect((await h.results.results(exp.id)).warnings).toEqual([
      { code: 'no_template' },
    ]);
    publishTemplate(h, '2026-12-06T12:00:00.000Z');
    expect((await h.results.results(exp.id)).warnings).toEqual([
      { code: 'template_changed', at: new Date('2026-12-06T12:00:00.000Z') },
    ]);
  });

  it('code_changed after an edit of the code of a started experiment', async () => {
    const { h, exp } = await running();
    await h.experiments.pause(ADMIN, exp.id);
    h.clock.now = new Date('2026-12-07T08:00:00.000Z');
    await h.experiments.update(ADMIN, exp.id, {
      css: '[data-section-key="product-buy"]{--store-primary:#16A34A}',
    });
    expect((await h.results.results(exp.id)).warnings).toEqual([
      { code: 'code_changed', at: new Date('2026-12-07T08:00:00.000Z') },
    ]);
  });

  it('app_off while a RUNNING or PAUSED experiment cannot be served; not for an ENDED one', async () => {
    const { h, exp } = await running();
    setApp(h.db, IDS.storeA, { enabled: false });
    expect((await h.results.results(exp.id)).warnings).toEqual([
      { code: 'app_off' },
    ]);
    setApp(h.db, IDS.storeA, { enabled: true });
    await h.experiments.end(ADMIN, exp.id);
    setApp(h.db, IDS.storeA, { enabled: false });
    expect((await h.results.results(exp.id)).warnings).toEqual([]);
  });

  it('capped: the last day the daily visitor cap dropped visitors', async () => {
    const { h, exp } = await running();
    addDay(h, exp.id, 'A', '2026-12-06', { visitors: 10, capped: 1 });
    addDay(h, exp.id, 'B', '2026-12-08', { visitors: 10, capped: 1 });
    addDay(h, exp.id, 'B', '2026-12-09', { visitors: 10 });
    expect((await h.results.results(exp.id)).warnings).toEqual([
      { code: 'capped', day: '2026-12-08' },
    ]);
  });
});

describe('owner access to results', () => {
  it("the owner reads only an experiment of the session's store", async () => {
    const { h, exp } = await running();
    // Resolves to the same id for the owner of store A.
    expect(await h.experiments.ownerExperimentId(OWNER_A.id, exp.id)).toBe(
      exp.id,
    );
    // Another store without the app: refused before anything is read.
    expect(
      await codeOf(h.experiments.ownerExperimentId(IDS.ownerB, exp.id)),
    ).toBe('STORE_APP_NOT_AVAILABLE');
    // With the app, another store's experiment simply does not exist.
    setApp(h.db, IDS.storeB, { available: true, enabled: true });
    expect(
      await codeOf(h.experiments.ownerExperimentId(IDS.ownerB, exp.id)),
    ).toBe('AB_EXPERIMENT_NOT_FOUND');
  });
});
