import {
  CONFIRMABLE_PRICE_GUARD_CODES,
  DEFAULT_RULE_SET,
  HARD_PRICE_GUARD_CODES,
  MODEL_PRICE_ACTIONS,
  PRICE_GUARD_CODES,
  type PriceGuardCode,
} from './pricing.constants';
import {
  VARIANT_CHANGES,
  type ChangeStats,
  type PriceGuardInput,
  type PriceGuardResult,
  type RepriceCounts,
  type VariantChangeCounts,
} from './pricing.types';
import { evaluatePriceGuards } from './price-guards';

// T-U5 (PHASE3-DESIGN 14.1): each guard at its threshold, the 100-variant
// floor, what an accept does and what it cannot do.

const DIGEST = 'a'.repeat(64);
const OTHER_DIGEST = 'b'.repeat(64);

const zero = <K extends string>(keys: readonly K[]): Record<K, number> =>
  Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;

function counts(
  over: Partial<Omit<RepriceCounts, 'variants'>> & {
    variants?: Partial<VariantChangeCounts>;
  } = {},
): RepriceCounts {
  return {
    models: zero(MODEL_PRICE_ACTIONS),
    priced_before: 1000,
    priced_after: 1000,
    price_lost: 0,
    below_cost: 0,
    zero_guard: 0,
    ...over,
    variants: { ...zero(VARIANT_CHANGES), ...over.variants },
  };
}

const change = (over: Partial<ChangeStats> = {}): ChangeStats => ({
  up: null,
  down: null,
  median_pct: '0.00',
  max_factor: '1.00',
  histogram: [0, 0, 0, 0, 0],
  ...over,
});

function input(over: Partial<PriceGuardInput> = {}): PriceGuardInput {
  return {
    counts: counts(),
    change: change(),
    policy: { ...DEFAULT_RULE_SET.policy },
    trigger: 'manual',
    predicted_pct: null,
    app_on: true,
    store_readable: true,
    rule_set_valid: true,
    digest: DIGEST,
    confirm_digest: null,
    accept: [],
    ...over,
  };
}

function guard(
  code: PriceGuardCode,
  over: Partial<PriceGuardInput>,
): PriceGuardResult {
  const found = evaluatePriceGuards(input(over)).find((g) => g.code === code);
  if (!found) throw new Error(`no guard ${code}`);
  return found;
}

const blocking = (over: Partial<PriceGuardInput>): string[] =>
  evaluatePriceGuards(input(over))
    .filter((g) => g.blocking)
    .map((g) => g.code);

describe('evaluatePriceGuards', () => {
  it('answers every guard once, in list order, and none blocks a clean plan', () => {
    const results = evaluatePriceGuards(input());
    expect(results.map((g) => g.code)).toEqual([...PRICE_GUARD_CODES]);
    expect(results.filter((g) => g.blocking)).toEqual([]);
    for (const g of results) {
      expect(g.detail.tripped).toBe(false);
      expect(g.confirmable).toBe(
        (CONFIRMABLE_PRICE_GUARD_CODES as readonly string[]).includes(g.code) &&
          g.code !== 'GUARD_BELOW_COST',
      );
    }
  });

  describe('hard guards (8.1)', () => {
    it('the app is off, the store is unreadable, the rule set is invalid', () => {
      expect(blocking({ app_on: false })).toEqual(['GUARD_APP_OFF']);
      expect(blocking({ store_readable: false })).toEqual([
        'GUARD_STORE_UNREADABLE',
      ]);
      expect(blocking({ rule_set_valid: false })).toEqual([
        'PRICE_RULE_INVALID',
      ]);
    });

    it('the digest differs from the confirmed one; a dry run confirms nothing', () => {
      expect(blocking({ confirm_digest: OTHER_DIGEST })).toEqual([
        'REPRICE_PLAN_CHANGED',
      ]);
      expect(blocking({ confirm_digest: DIGEST })).toEqual([]);
      expect(blocking({ confirm_digest: null })).toEqual([]);
    });

    it('more than half of the priced variants lose their price', () => {
      const at = (hidden: number, pricedBefore: number) =>
        guard('GUARD_PRICE_LOSS', {
          counts: counts({ priced_before: pricedBefore, price_lost: hidden }),
        }).blocking;
      expect(at(500, 1000)).toBe(false);
      expect(at(501, 1000)).toBe(true);
      // No floor: a small selection that loses its prices is stopped too.
      expect(at(1, 2)).toBe(false);
      expect(at(2, 3)).toBe(true);
      expect(at(1, 1)).toBe(true);
      // Nothing was priced before: nothing can be lost.
      expect(at(5, 0)).toBe(false);
    });

    it('a variant that never had a price and is hidden now is not a loss', () => {
      // Ten priced variants keep their price; nine variants of models that
      // were imported before any rule was applied are hidden for the first
      // time. Neither loss guard may read that as a broken price list.
      const mixed = counts({
        priced_before: 10,
        price_lost: 0,
        variants: { hidden: 9 },
      });
      expect(guard('GUARD_PRICE_LOSS', { counts: mixed }).blocking).toBe(false);
      const large = counts({
        priced_before: 1000,
        price_lost: 0,
        variants: { hidden: 900 },
      });
      expect(guard('GUARD_PRICE_LOSS', { counts: large }).blocking).toBe(false);
      expect(guard('GUARD_UNPRICED_SHARE', { counts: large }).blocking).toBe(
        false,
      );
    });

    it('cannot be accepted', () => {
      const all = {
        app_on: false,
        store_readable: false,
        rule_set_valid: false,
        confirm_digest: OTHER_DIGEST,
        counts: counts({ priced_before: 10, price_lost: 9 }),
        accept: [...PRICE_GUARD_CODES],
      };
      const results = evaluatePriceGuards(input(all));
      for (const code of HARD_PRICE_GUARD_CODES) {
        const g = results.find((r) => r.code === code);
        expect(g).toMatchObject({ blocking: true, confirmable: false });
      }
    });
  });

  describe('confirmable guards (8.2)', () => {
    it('GUARD_UNPRICED_SHARE: more than 10 % of the priced variants hidden', () => {
      const at = (hidden: number, pricedBefore: number) =>
        guard('GUARD_UNPRICED_SHARE', {
          counts: counts({ priced_before: pricedBefore, price_lost: hidden }),
        }).blocking;
      expect(at(100, 1000)).toBe(false);
      expect(at(101, 1000)).toBe(true);
      expect(at(10, 100)).toBe(false);
      expect(at(11, 100)).toBe(true);
    });

    it('GUARD_MEDIAN_JUMP: the median moves more than 25 %, either way', () => {
      const at = (median: string | null) =>
        guard('GUARD_MEDIAN_JUMP', { change: change({ median_pct: median }) })
          .blocking;
      expect(at('25.00')).toBe(false);
      expect(at('25.01')).toBe(true);
      expect(at('-25.00')).toBe(false);
      expect(at('-25.01')).toBe(true);
      expect(at('4.98')).toBe(false);
      expect(at(null)).toBe(false);
    });

    it('GUARD_EXTREME: a variant changes by more than a factor of 3', () => {
      const at = (factor: string | null) =>
        guard('GUARD_EXTREME', { change: change({ max_factor: factor }) })
          .blocking;
      expect(at('3.00')).toBe(false);
      expect(at('3.01')).toBe(true);
      expect(at('1.05')).toBe(false);
      expect(at(null)).toBe(false);
    });

    it('GUARD_RULE_NOT_EXPLAINING: the median is more than 2 points off the prediction', () => {
      const at = (median: string, over: Partial<PriceGuardInput> = {}) =>
        guard('GUARD_RULE_NOT_EXPLAINING', {
          trigger: 'rule_change',
          predicted_pct: '4.98',
          change: change({ median_pct: median }),
          ...over,
        }).blocking;
      expect(at('4.98')).toBe(false);
      expect(at('6.98')).toBe(false);
      expect(at('6.99')).toBe(true);
      expect(at('2.98')).toBe(false);
      expect(at('2.97')).toBe(true);
      expect(at('-5.00')).toBe(true);
      // Only a rule change is judged, and only with a prediction.
      expect(at('20.00', { trigger: 'manual' })).toBe(false);
      expect(at('20.00', { trigger: 'supplier_change' })).toBe(false);
      expect(at('20.00', { predicted_pct: null })).toBe(false);
    });

    it('the floor: fewer than 100 priced variants are not judged statistically', () => {
      const wild = (pricedBefore: number): Partial<PriceGuardInput> => ({
        counts: counts({
          priced_before: pricedBefore,
          // 40 %: above the share limit, below the hard loss limit.
          price_lost: Math.floor(pricedBefore * 0.4),
        }),
        change: change({ median_pct: '80.00', max_factor: '9.00' }),
        trigger: 'rule_change',
        predicted_pct: '0.00',
      });
      expect(blocking(wild(99))).toEqual([]);
      expect(blocking(wild(100))).toEqual([
        'GUARD_UNPRICED_SHARE',
        'GUARD_MEDIAN_JUMP',
        'GUARD_EXTREME',
        'GUARD_RULE_NOT_EXPLAINING',
      ]);
      expect(guard('GUARD_MEDIAN_JUMP', wild(99)).detail.judged).toBe(false);
    });

    it('an accept unblocks exactly the guard it names', () => {
      const wild: Partial<PriceGuardInput> = {
        counts: counts({ price_lost: 200 }),
        change: change({ median_pct: '80.00', max_factor: '9.00' }),
      };
      expect(blocking(wild)).toEqual([
        'GUARD_UNPRICED_SHARE',
        'GUARD_MEDIAN_JUMP',
        'GUARD_EXTREME',
      ]);
      expect(blocking({ ...wild, accept: ['GUARD_MEDIAN_JUMP'] })).toEqual([
        'GUARD_UNPRICED_SHARE',
        'GUARD_EXTREME',
      ]);
      const accepted = guard('GUARD_MEDIAN_JUMP', {
        ...wild,
        accept: ['GUARD_MEDIAN_JUMP', 'NOT_A_CODE'],
      });
      // Still reported as tripped, for the confirm dialog.
      expect(accepted).toMatchObject({
        blocking: false,
        confirmable: true,
        detail: { tripped: true, accepted: true },
      });
      expect(
        blocking({
          ...wild,
          accept: [
            'GUARD_UNPRICED_SHARE',
            'GUARD_MEDIAN_JUMP',
            'GUARD_EXTREME',
          ],
        }),
      ).toEqual([]);
    });

    it('GUARD_BELOW_COST: one variant is enough, at any selection size', () => {
      const small = counts({ priced_before: 3, below_cost: 1 });
      expect(blocking({ counts: small })).toEqual(['GUARD_BELOW_COST']);
      expect(blocking({ counts: counts({ below_cost: 0 }) })).toEqual([]);
    });

    it('GUARD_BELOW_COST needs the rule set to allow it AND the accept', () => {
      const below = counts({ below_cost: 4 });
      const allow = { ...DEFAULT_RULE_SET.policy, allow_below_cost: true };
      // Not allowed: the accept alone does nothing.
      expect(
        guard('GUARD_BELOW_COST', {
          counts: below,
          accept: ['GUARD_BELOW_COST'],
        }),
      ).toMatchObject({ blocking: true, confirmable: false });
      // Allowed, not accepted.
      expect(
        guard('GUARD_BELOW_COST', { counts: below, policy: allow }),
      ).toMatchObject({ blocking: true, confirmable: true });
      // Allowed and accepted.
      expect(
        guard('GUARD_BELOW_COST', {
          counts: below,
          policy: allow,
          accept: ['GUARD_BELOW_COST'],
        }),
      ).toMatchObject({
        blocking: false,
        confirmable: true,
        detail: { below_cost: 4, tripped: true, accepted: true },
      });
    });
  });

  it('a detail holds counts, shares and percentages: plain values only', () => {
    const results = evaluatePriceGuards(
      input({
        counts: counts({ price_lost: 200, below_cost: 3 }),
        change: change({ median_pct: '80.00', max_factor: '9.00' }),
        trigger: 'rule_change',
        predicted_pct: '1.00',
        confirm_digest: OTHER_DIGEST,
      }),
    );
    for (const g of results) {
      for (const [key, value] of Object.entries(g.detail)) {
        expect(
          ['number', 'string', 'boolean'].includes(typeof value) ||
            value === null,
        ).toBe(true);
        expect(key).not.toMatch(/amount|base/);
      }
      // The digests themselves are not repeated.
      expect(JSON.stringify(g.detail)).not.toContain(DIGEST);
      expect(JSON.stringify(g.detail)).not.toContain(OTHER_DIGEST);
    }
  });
});
