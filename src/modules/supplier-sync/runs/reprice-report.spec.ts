/*
 * The counters, the stored state and the report blocks of a REPRICE run
 * (runs/reprice-report.ts; PHASE3-DESIGN 7.5 to 7.7). Pure: no database.
 * Every expected number below was worked out by hand.
 */
import {
  REPORT_KEY_REPRICE,
  REPORT_KEY_REPRICE_PREVIEW,
} from '../pricing/pricing.constants';
import type {
  ModelPricePlan,
  PriceGuardResult,
  PricedVariantInput,
  RepricePreviewBlock,
  VariantPricePlan,
} from '../pricing/pricing.types';
import {
  DEFAULT_REPRICE_OPTIONS,
  REPORT_MAX_BYTES,
} from '../supplier-sync.constants';
import {
  EvenSampler,
  RepricePreviewCollector,
  buildRepriceBlock,
  buildRepricePreviewBlock,
  buildRepriceReport,
  changeBucket,
  emptyActionCounts,
  emptyChangeCounts,
  emptyRepriceState,
  emptySaleStateCounts,
  hundredthsToPct,
  moneyToCents,
  pctToHundredths,
  restoreRepriceCursor,
  restoreRepriceState,
  splitGuards,
} from './reprice-report';

const variant = (over: Partial<VariantPricePlan>): VariantPricePlan => ({
  supplier_sku: 'SKU',
  variant_id: 'v',
  state: 'PRICED',
  change: 'up',
  target: '110.00',
  old_amount: '100.00',
  adjustment_before: '0.00',
  active_before: true,
  change_pct: '10.00',
  price_adjustment: null,
  set_active: null,
  hide: false,
  alt: {},
  below_cost: false,
  held: null,
  ledger: null,
  ...over,
});

const plan = (
  code: string,
  variants: VariantPricePlan[],
  over: Partial<ModelPricePlan> = {},
): ModelPricePlan => {
  const counts = emptyChangeCounts();
  for (const v of variants) counts[v.change] += 1;
  return {
    supplier_code: code,
    product_id: `p-${code}`,
    action: 'PRICE',
    priced: true,
    base_price: '100.00',
    base_price_changed: true,
    base_price_before: '100.00',
    variants,
    rebased: [],
    zero_guard: false,
    writes: true,
    public_change: false,
    index_change: false,
    next_state: {
      v: 1,
      rule_version: 1,
      base_price: '100.00',
      manual: null,
      zero_guard: null,
    },
    counts,
    issues: [],
    ...over,
  };
};

const ledgerVariant = (
  state: PricedVariantInput['last']['sale_state'],
  sku = 'SKU',
): PricedVariantInput => ({
  supplier_sku: sku,
  variant_id: 'v',
  base: null,
  cost: null,
  price_state: 'ok',
  wants_active: true,
  sync_deactivated: false,
  last: {
    sale_amount: null,
    sale_base: null,
    sale_state: state,
    sale_rule_version: null,
    pending: null,
  },
});

/** One model per change, in percent with two places. */
function collectChanges(pcts: string[]): RepricePreviewCollector {
  const collector = new RepricePreviewCollector();
  pcts.forEach((pct, i) => {
    const h = pctToHundredths(pct)!;
    collector.add(
      plan(`M${String(i).padStart(3, '0')}`, [
        variant({
          supplier_sku: `S${i}`,
          change: h > 0 ? 'up' : h < 0 ? 'down' : 'same',
          change_pct: pct,
          old_amount: '100.00',
          // 100 kr moved by the percentage.
          target: ((10_000 + h) / 100).toFixed(2),
        }),
      ]),
      [],
    );
  });
  return collector;
}

describe('exact helpers', () => {
  it('reads a percentage as hundredths without a float', () => {
    expect(pctToHundredths('12.34')).toBe(1234);
    expect(pctToHundredths('-5')).toBe(-500);
    expect(pctToHundredths('0.1')).toBe(10);
    expect(pctToHundredths('-0.00')).toBe(0);
    expect(pctToHundredths('99999999800.00')).toBe(9_999_999_980_000);
    for (const bad of ['', '1.234', '1e2', ' 1', 'x', '+1', '1.']) {
      expect(pctToHundredths(bad)).toBeNull();
    }
    expect(pctToHundredths(null)).toBeNull();
  });

  it('prints hundredths with two places', () => {
    expect(hundredthsToPct(1234)).toBe('12.34');
    expect(hundredthsToPct(-500)).toBe('-5.00');
    expect(hundredthsToPct(7)).toBe('0.07');
    expect(hundredthsToPct(0)).toBe('0.00');
  });

  it('reads an amount as cents', () => {
    expect(moneyToCents('76.00')).toBe(7600n);
    expect(moneyToCents('0.05')).toBe(5n);
    expect(moneyToCents('9999999.99')).toBe(999_999_999n);
    expect(moneyToCents('76')).toBe(7600n);
    for (const bad of ['-1.00', '1.234', '', '1e3', 'abc']) {
      expect(moneyToCents(bad)).toBeNull();
    }
  });

  it('puts a change equal to a bound in the lower bucket', () => {
    // Bounds 1, 5, 15, 30 percent.
    expect(changeBucket(0)).toBe(0);
    expect(changeBucket(100)).toBe(0);
    expect(changeBucket(101)).toBe(1);
    expect(changeBucket(-500)).toBe(1);
    expect(changeBucket(-501)).toBe(2);
    expect(changeBucket(1500)).toBe(2);
    expect(changeBucket(1501)).toBe(3);
    expect(changeBucket(3000)).toBe(3);
    expect(changeBucket(3001)).toBe(4);
    expect(changeBucket(-250_000)).toBe(4);
  });
});

describe('EvenSampler', () => {
  it('keeps everything while the stream is short', () => {
    const s = new EvenSampler<number>(10);
    for (let i = 0; i < 7; i++) s.add(i);
    expect(s.result()).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it('spreads its picks over a long stream, in bounded memory and without chance', () => {
    const run = () => {
      const s = new EvenSampler<number>(10);
      for (let i = 0; i < 23_000; i++) s.add(i);
      return s.result();
    };
    const picked = run();
    expect(picked).toHaveLength(10);
    expect(picked).toEqual(run());
    expect(picked[0]).toBe(0);
    // Ascending, and reaching into the last third of the stream.
    expect([...picked].sort((a, b) => a - b)).toEqual(picked);
    expect(picked[9]).toBeGreaterThan(15_000);
    // No two picks from the same tenth of the stream.
    const tenths = new Set(picked.map((n) => Math.floor(n / 2_300)));
    expect(tenths.size).toBeGreaterThanOrEqual(8);
  });

  it('with nothing to keep, keeps nothing', () => {
    const s = new EvenSampler<number>(0);
    s.add(1);
    expect(s.result()).toEqual([]);
  });
});

describe('RepricePreviewCollector', () => {
  it('gives the distribution per direction as magnitudes and a signed median', () => {
    // Sorted: -20, -3, 0, 0.5, 2, 4, 40. Seven values.
    const collector = collectChanges([
      '4.00',
      '-3.00',
      '0.00',
      '40.00',
      '2.00',
      '-20.00',
      '0.50',
    ]);
    const change = collector.change();
    // Up: 0.5, 2, 4, 40. Nearest rank: median = 2nd, p95 = 4th.
    expect(change.up).toEqual({
      n: 4,
      min_pct: '0.50',
      median_pct: '2.00',
      p95_pct: '40.00',
      max_pct: '40.00',
    });
    // Down: 3, 20. Median = 1st.
    expect(change.down).toEqual({
      n: 2,
      min_pct: '3.00',
      median_pct: '3.00',
      p95_pct: '20.00',
      max_pct: '20.00',
    });
    // The 4th of seven.
    expect(change.median_pct).toBe('0.50');
    // 0 and 0.5 | 2, -3, 4 | none | -20 | 40.
    expect(change.histogram).toEqual([2, 3, 0, 1, 1]);
    // 100 -> 140 is 1.40; 100 -> 80 is 1.25.
    expect(change.max_factor).toBe('1.40');
  });

  it('has no distribution without a changed price', () => {
    const change = new RepricePreviewCollector().change();
    expect(change).toEqual({
      up: null,
      down: null,
      median_pct: null,
      max_factor: null,
      histogram: [0, 0, 0, 0, 0],
    });
  });

  it('rounds the largest factor up, so a hair above a limit never prints as the limit', () => {
    const collector = new RepricePreviewCollector();
    collector.add(
      plan('M1', [
        // 300.01 / 100.00 = 3.0001
        variant({
          old_amount: '100.00',
          target: '300.01',
          change_pct: '200.01',
        }),
        // A decrease counts by the same ratio: 100 / 40 = 2.5.
        variant({
          supplier_sku: 'S2',
          old_amount: '100.00',
          target: '40.00',
          change: 'down',
          change_pct: '-60.00',
        }),
      ]),
      [],
    );
    expect(collector.change().max_factor).toBe('3.01');

    const exact = new RepricePreviewCollector();
    exact.add(
      plan('M1', [
        variant({
          old_amount: '100.00',
          target: '300.00',
          change_pct: '200.00',
        }),
      ]),
      [],
    );
    expect(exact.change().max_factor).toBe('3.00');
  });

  it('counts models, variants, priced before and after, below cost and the zero guard', () => {
    const collector = new RepricePreviewCollector();
    collector.add(
      plan(
        'M1',
        [
          variant({ supplier_sku: 'A', below_cost: true }),
          variant({
            supplier_sku: 'B',
            state: 'HELD',
            change: 'held',
            target: '100.00',
            change_pct: '0.00',
          }),
          variant({
            supplier_sku: 'C',
            state: 'UNPRICED',
            change: 'hidden',
            target: null,
            change_pct: null,
            set_active: false,
          }),
          // Never had a price and is hidden now: not a loss.
          variant({
            supplier_sku: 'D',
            state: 'UNPRICED',
            change: 'hidden',
            target: null,
            old_amount: '0.00',
            change_pct: null,
            set_active: false,
          }),
          // Inactive with a price: nobody can buy it today, not counted.
          variant({
            supplier_sku: 'E',
            state: 'UNPRICED',
            change: 'none',
            target: null,
            change_pct: null,
            active_before: false,
          }),
        ],
        {
          zero_guard: true,
          issues: [
            { code: 'PRICE_MISSING', ref: 'C', word: 'zero' },
            { code: 'PRICE_HELD', ref: 'B', word: null },
          ],
        },
      ),
      [
        ledgerVariant('PRICED', 'A'),
        ledgerVariant('HELD', 'B'),
        ledgerVariant('PRICED', 'C'),
        // Never priced and without a price now: hidden, but not a loss.
        ledgerVariant(null, 'D'),
      ],
    );
    collector.add(
      plan('M2', [variant({ state: 'MANUAL', change: 'none', target: null })], {
        action: 'MANUAL',
        writes: false,
        issues: [{ code: 'PRICE_MANUAL', ref: 'M2', word: null }],
      }),
      [ledgerVariant('MANUAL')],
    );
    expect(collector.counts).toEqual({
      models: { PRICE: 1, UNCHANGED: 0, MANUAL: 1, UNPRICED: 0, SKIP: 0 },
      variants: {
        first_price: 0,
        up: 1,
        down: 0,
        same: 0,
        held: 1,
        hidden: 2,
        unhidden: 0,
        unlinked: 0,
        none: 2,
      },
      // A, B, C and the manual model's variant: active with a price today.
      priced_before: 4,
      priced_after: 2,
      // C had a price and is hidden now; the manual variant keeps its price.
      price_lost: 1,
      below_cost: 1,
      zero_guard: 1,
    });
    expect(collector.issues).toEqual({
      PRICE_MISSING: 1,
      PRICE_HELD: 1,
      PRICE_MANUAL: 1,
    });
    // A held variant keeps its price: it is not part of the distribution.
    expect(collector.change().up?.n).toBe(1);
  });

  it('counts prices the import or the owner set: a ledger without sale states still trips the loss guard', () => {
    // 50 published models, 4 active variants each at 76 kr, priced by the
    // import (no REPRICE ever wrote a sale state); the supplier list drops
    // to zero.
    const collector = new RepricePreviewCollector();
    for (let m = 0; m < 50; m++) {
      const variants = [0, 1, 2, 3].map((i) =>
        variant({
          supplier_sku: `S${m}-${i}`,
          variant_id: `v${m}-${i}`,
          state: 'UNPRICED',
          change: 'hidden',
          target: null,
          old_amount: '76.00',
          change_pct: null,
          set_active: false,
        }),
      );
      collector.add(
        plan(`M${m}`, variants, { action: 'PRICE' }),
        variants.map((v) => ledgerVariant(null, v.supplier_sku)),
      );
    }
    expect(collector.counts.priced_before).toBe(200);
    expect(collector.counts.price_lost).toBe(200);
  });

  it('samples the largest increases and decreases, and never an unchanged price', () => {
    const pcts: string[] = [];
    for (let i = 1; i <= 40; i++) pcts.push(`${i}.00`);
    for (let i = 1; i <= 15; i++) pcts.push(`-${i}.00`);
    for (let i = 0; i < 20; i++) pcts.push('0.00');
    const samples = collectChanges(pcts).samples();
    expect(samples.up.map((s) => s.change_pct)).toEqual([
      '40.00',
      '39.00',
      '38.00',
      '37.00',
      '36.00',
      '35.00',
      '34.00',
      '33.00',
      '32.00',
      '31.00',
    ]);
    expect(samples.down.map((s) => s.change_pct).slice(0, 3)).toEqual([
      '-15.00',
      '-14.00',
      '-13.00',
    ]);
    expect(samples.down).toHaveLength(10);
    expect(samples.even).toHaveLength(10);
    expect(samples.even.every((s) => s.change_pct !== '0.00')).toBe(true);
    expect(samples.up[0]).toEqual({
      model_code: 'M039',
      supplier_sku: 'S39',
      old_amount: '100.00',
      new_amount: '140.00',
      change_pct: '40.00',
    });
  });

  it('a first price has no old amount in its sample', () => {
    const collector = new RepricePreviewCollector();
    collector.add(
      plan('M1', [
        variant({
          change: 'first_price',
          old_amount: '0.00',
          target: '76.00',
          change_pct: null,
          alt: { EUR: '8.50' },
        }),
      ]),
      [],
    );
    expect(collector.samples().even).toEqual([
      {
        model_code: 'M1',
        supplier_sku: 'SKU',
        old_amount: null,
        new_amount: '76.00',
        change_pct: null,
      },
    ]);
    expect(collector.altBlocks()).toEqual([
      {
        currency: 'EUR',
        priced: 1,
        samples: [{ model_code: 'M1', supplier_sku: 'SKU', amount: '8.50' }],
      },
    ]);
  });
});

describe('guards of a preview', () => {
  const guard = (
    code: PriceGuardResult['code'],
    blocking: boolean,
    confirmable: boolean,
  ): PriceGuardResult => ({ code, blocking, confirmable, detail: {} });

  it('separates what blocks for good from what waits for an accept', () => {
    const guards = [
      guard('GUARD_APP_OFF', false, false),
      guard('GUARD_PRICE_LOSS', true, false),
      guard('GUARD_MEDIAN_JUMP', true, true),
      guard('GUARD_EXTREME', false, true),
      guard('GUARD_BELOW_COST', true, false),
    ];
    const split = splitGuards(guards);
    expect(split.hard.map((g) => g.code)).toEqual([
      'GUARD_PRICE_LOSS',
      'GUARD_BELOW_COST',
    ]);
    expect(split.needs_accept).toEqual(['GUARD_MEDIAN_JUMP']);

    const collector = new RepricePreviewCollector();
    const block = buildRepricePreviewBlock({
      options: { ...DEFAULT_REPRICE_OPTIONS, rule_set_version: 3 },
      rule_set: {
        version: 3,
        fingerprint: 'f'.repeat(64),
        rules: { v: 1, base_currency: 'EUR', rules: [], policy: {} as never },
      },
      currency: 'SEK',
      ledger_run_id: 'read-1',
      collector,
      change: collector.change(),
      margin: {
        ran: false,
        checked: 0,
        below_cost: 0,
        thin: 0,
        by_band: [],
        model_codes: [],
      },
      guards,
      digest: 'd'.repeat(64),
    });
    expect(block.blocking).toBe(true);
    expect(block.needs_accept).toEqual(['GUARD_MEDIAN_JUMP']);
    expect(block.digest).toBe('d'.repeat(64));
  });
});

describe('stored state of a run', () => {
  it('is no state without the read and the rule set', () => {
    expect(restoreRepriceState(null)).toBeNull();
    expect(restoreRepriceState({ v: 2 })).toBeNull();
    expect(restoreRepriceState({ v: 1, ledger_run_id: 'r' })).toBeNull();
    expect(
      restoreRepriceState({ v: 1, ledger_run_id: '', rule_set_version: 1 }),
    ).toBeNull();
  });

  it('comes back as it was stored', () => {
    const state = emptyRepriceState('read-1', 4);
    state.changes.up = 7;
    state.changes.hidden = 2;
    state.zero_guard = 1;
    state.lock_timeouts = 3;
    state.retries = 2;
    state.rows_moved = 1;
    state.write_failures = 1;
    state.failure_streak = 4;
    state.tx.n = 9;
    state.tx.max = 120;
    state.tx.buckets[3] = 9;
    state.index.rebuild_calls = 2;
    state.ranks_dirty = true;
    state.prices_dirty = true;
    state.public_dirty = true;
    state.revalidations = 1;
    state.revalidated_at = '2026-12-09T10:00:00.000Z';
    state.stage_ms = { plan: 12, prices: 340 };
    state.finished = true;
    const restored = restoreRepriceState(JSON.parse(JSON.stringify(state)));
    expect(restored).toEqual(state);
    expect(restored).not.toBe(state);
  });

  it('a crash inside a public batch counts as written and asks for a store rebuild', () => {
    const state = emptyRepriceState('read-1', 1);
    state.public_pending = true;
    const restored = restoreRepriceState(JSON.parse(JSON.stringify(state)))!;
    expect(restored.public_pending).toBe(false);
    expect(restored.public_dirty).toBe(true);
    expect(restored.prices_dirty).toBe(true);
    expect(restored.index_dirty).toBe(true);
  });

  it('starts unreadable counters at zero', () => {
    const restored = restoreRepriceState({
      v: 1,
      ledger_run_id: 'read-1',
      rule_set_version: 2,
      lock_timeouts: 'many',
      retries: -4,
      changes: { up: 2.9, down: 'x', bogus: 5 },
      tx: { n: 1, buckets: 'none' },
      stage_ms: { plan: 5, unknown: 9 },
      preview: { v: 2 },
      guards: 'none',
    })!;
    expect(restored.lock_timeouts).toBe(0);
    expect(restored.retries).toBe(0);
    expect(restored.changes.up).toBe(2);
    expect(restored.changes.down).toBe(0);
    expect(restored.tx.buckets.every((n) => n === 0)).toBe(true);
    expect(restored.stage_ms).toEqual({ plan: 5 });
    expect(restored.preview).toBeNull();
    expect(restored.guards).toEqual([]);
  });

  it('restores the cursor; the plan stage never resumes in the middle', () => {
    expect(restoreRepriceCursor(null)).toEqual({
      stage: 'plan',
      after_code: null,
      done: 0,
      total: 0,
    });
    expect(
      restoreRepriceCursor({
        stage: 'plan',
        after_code: 'M010',
        done: 10,
        total: 60,
      }),
    ).toEqual({ stage: 'plan', after_code: null, done: 0, total: 0 });
    expect(
      restoreRepriceCursor({
        stage: 'prices',
        after_code: 'M025',
        done: 25,
        total: 60,
      }),
    ).toEqual({ stage: 'prices', after_code: 'M025', done: 25, total: 60 });
    // An unreadable key starts the stage from its first model.
    expect(
      restoreRepriceCursor({
        stage: 'prices',
        after_code: 7,
        done: 99,
        total: 60,
      }),
    ).toEqual({ stage: 'prices', after_code: null, done: 60, total: 60 });
    expect(restoreRepriceCursor({ stage: 'finalize', total: 60 })).toEqual({
      stage: 'finalize',
      after_code: null,
      done: 60,
      total: 60,
    });
    // The cursor of an import run is not a price cursor.
    expect(restoreRepriceCursor({ stage: 'products', batch_i: 2 }).stage).toBe(
      'plan',
    );
  });
});

describe('report of a run', () => {
  const preview = (samples: number): RepricePreviewBlock => {
    const collector = new RepricePreviewCollector();
    const block = buildRepricePreviewBlock({
      options: { ...DEFAULT_REPRICE_OPTIONS, rule_set_version: 1 },
      rule_set: {
        version: 1,
        fingerprint: 'f'.repeat(64),
        rules: { v: 1, base_currency: 'EUR', rules: [], policy: {} as never },
      },
      currency: 'SEK',
      ledger_run_id: 'read-1',
      collector,
      change: collector.change(),
      margin: {
        ran: true,
        checked: 5,
        below_cost: 0,
        thin: 1,
        by_band: [],
        model_codes: ['M001'],
      },
      guards: [],
      digest: 'd'.repeat(64),
    });
    block.samples.even = Array.from({ length: samples }, (_, i) => ({
      model_code: `M${i}`,
      supplier_sku: 'x'.repeat(60),
      old_amount: '1.00',
      new_amount: '2.00',
      change_pct: '100.00',
    }));
    return block;
  };

  it('a dry run holds the preview and no executed block', () => {
    const { report, bytes } = buildRepriceReport(
      {
        mode: 'DRY_RUN',
        connector: 'roly',
        shapes_source: 'probe',
        failed_code: null,
      },
      preview(3),
      null,
    );
    expect(report).toMatchObject({ v: 1, kind: 'REPRICE', mode: 'DRY_RUN' });
    expect(report[REPORT_KEY_REPRICE_PREVIEW]).toBeDefined();
    expect(REPORT_KEY_REPRICE in report).toBe(false);
    expect(bytes).toBe(Buffer.byteLength(JSON.stringify(report), 'utf8'));
  });

  it('an apply holds both blocks, with what was executed', () => {
    const state = emptyRepriceState('read-1', 1);
    state.changes.up = 4;
    state.finished = true;
    state.tx.n = 2;
    state.tx.max = 30;
    state.tx.buckets[3] = 2;
    const models = emptyActionCounts();
    models.PRICE = 2;
    const variants = emptySaleStateCounts();
    variants.PRICED = 4;
    const block = buildRepriceBlock({
      options: { ...DEFAULT_REPRICE_OPTIONS, rule_set_version: 1 },
      currency: 'SEK',
      state,
      models,
      variants,
      pending: 3,
    });
    expect(block).toMatchObject({
      v: 1,
      rule_set_version: 1,
      currency: 'SEK',
      ledger_run_id: 'read-1',
      models: { PRICE: 2, ERROR: 0 },
      variants: { PRICED: 4 },
      changes: { up: 4 },
      pending: 3,
      finished: true,
      tx_ms: { n: 2, max: 30 },
    });
    const { report } = buildRepriceReport(
      {
        mode: 'APPLY',
        connector: 'roly',
        shapes_source: 'probe',
        failed_code: 'X',
      },
      preview(1),
      block,
    );
    expect(report[REPORT_KEY_REPRICE]).toEqual(block);
    expect(report.failed_code).toBe('X');
  });

  it('drops the samples before it passes the size cap; counts, guards and digest stay', () => {
    const big = preview(4_000);
    expect(Buffer.byteLength(JSON.stringify(big), 'utf8')).toBeGreaterThan(
      REPORT_MAX_BYTES,
    );
    const { report, bytes } = buildRepriceReport(
      {
        mode: 'DRY_RUN',
        connector: 'roly',
        shapes_source: 'probe',
        failed_code: null,
      },
      big,
      null,
    );
    expect(bytes).toBeLessThanOrEqual(REPORT_MAX_BYTES);
    const block = report[REPORT_KEY_REPRICE_PREVIEW] as RepricePreviewBlock;
    expect(block.samples).toEqual({ up: [], down: [], even: [] });
    expect(block.digest).toBe('d'.repeat(64));
    expect(block.margin.model_codes).toEqual(['M001']);
    expect(block.counts).toEqual(big.counts);
  });
});
