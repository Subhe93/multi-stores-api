import { toSignedScaled } from './decimal-text';
import {
  CONFIRMABLE_PRICE_GUARD_CODES,
  GUARD_EXTREME_FACTOR,
  GUARD_MEDIAN_JUMP_PCT,
  GUARD_MIN_PRICED_VARIANTS,
  GUARD_PRICE_LOSS_SHARE,
  GUARD_RULE_EXPLAIN_POINTS,
  GUARD_UNPRICED_SHARE_LIMIT,
  PRICE_GUARD_CODES,
  type ConfirmablePriceGuardCode,
  type PriceGuardCode,
} from './pricing.constants';
import type {
  EvaluatePriceGuardsFn,
  PriceGuardInput,
  PriceGuardResult,
} from './pricing.types';

// The guards of a REPRICE run (PHASE3-DESIGN section 8). Pure: they judge
// counts, shares and percentages, never an amount. One result per guard, in
// the order of PRICE_GUARD_CODES; `blocking` says whether an apply stops
// before its first shop write.
//
// Every `detail` carries `tripped` (the condition holds) and, for a
// confirmable guard, `accepted` (the request lists the code), so the confirm
// dialog can repeat an accepted guard.

type Detail = PriceGuardResult['detail'];

/** Percent text with two places to an integer of 1/100; null when unreadable. */
const pctHundredths = (text: string | null): bigint | null =>
  toSignedScaled(text, 2);

const abs = (n: bigint): bigint => (n < 0n ? -n : n);

/** A share as a whole per mille, for the detail (never used to decide). */
const perMille = (part: number, whole: number): number | null =>
  whole > 0 ? Math.round((part * 1000) / whole) : null;

/** A threshold constant as an integer of 1/100. */
const hundredths = (value: number): bigint => BigInt(Math.round(value * 100));

const count = (n: unknown): number =>
  typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;

interface Verdict {
  tripped: boolean;
  detail: Detail;
  /** Overrides "the owner may accept it" of a confirmable guard. */
  confirmable?: boolean;
}

function judge(code: PriceGuardCode, input: PriceGuardInput): Verdict {
  const { counts, change } = input;
  const pricedBefore = count(counts.priced_before);
  // Variants that had a price and lose it. Not `variants.hidden`: that also
  // counts a variant that never had a price and is hidden for the first
  // time, which is no loss (a selection that mixes priced models with
  // models imported before any rule was applied would trip on it).
  const hidden = count(counts.price_lost);
  // The statistical guards judge only a selection that is large enough.
  const enough = pricedBefore >= GUARD_MIN_PRICED_VARIANTS;
  const median = pctHundredths(change.median_pct);

  switch (code) {
    case 'GUARD_APP_OFF':
      return { tripped: input.app_on !== true, detail: {} };
    case 'GUARD_STORE_UNREADABLE':
      return { tripped: input.store_readable !== true, detail: {} };
    case 'PRICE_RULE_INVALID':
      return { tripped: input.rule_set_valid !== true, detail: {} };
    case 'REPRICE_PLAN_CHANGED':
      // A dry run confirms nothing.
      return {
        tripped:
          input.confirm_digest !== null &&
          input.confirm_digest !== input.digest,
        detail: { confirmed: input.confirm_digest !== null },
      };
    case 'GUARD_PRICE_LOSS': {
      // More than half of the priced variants lose their price: a broken
      // price list, not a price change. Judged at any selection size.
      const limit = Math.round(GUARD_PRICE_LOSS_SHARE * 1000);
      return {
        tripped: pricedBefore > 0 && hidden * 1000 > limit * pricedBefore,
        detail: {
          hidden,
          priced_before: pricedBefore,
          share_per_mille: perMille(hidden, pricedBefore),
          limit_per_mille: limit,
        },
      };
    }
    case 'GUARD_UNPRICED_SHARE': {
      const limit = Math.round(GUARD_UNPRICED_SHARE_LIMIT * 1000);
      return {
        tripped: enough && hidden * 1000 > limit * pricedBefore,
        detail: {
          hidden,
          priced_before: pricedBefore,
          share_per_mille: perMille(hidden, pricedBefore),
          limit_per_mille: limit,
          judged: enough,
        },
      };
    }
    case 'GUARD_MEDIAN_JUMP':
      return {
        tripped:
          enough &&
          median !== null &&
          abs(median) > hundredths(GUARD_MEDIAN_JUMP_PCT),
        detail: {
          median_pct: change.median_pct,
          limit_pct: GUARD_MEDIAN_JUMP_PCT,
          judged: enough,
        },
      };
    case 'GUARD_EXTREME': {
      const factor = pctHundredths(change.max_factor);
      return {
        tripped:
          enough &&
          factor !== null &&
          factor > hundredths(GUARD_EXTREME_FACTOR),
        detail: {
          max_factor: change.max_factor,
          limit_factor: GUARD_EXTREME_FACTOR,
          judged: enough,
        },
      };
    }
    case 'GUARD_BELOW_COST': {
      // Not a statistic: one variant below cost is enough, at any selection
      // size. Acceptable only when the rule set allows it.
      const below = count(counts.below_cost);
      const allowed = input.policy.allow_below_cost === true;
      return {
        tripped: below > 0,
        confirmable: allowed,
        detail: { below_cost: below, allowed },
      };
    }
    case 'GUARD_RULE_NOT_EXPLAINING': {
      const predicted = pctHundredths(input.predicted_pct);
      const judged =
        input.trigger === 'rule_change' &&
        enough &&
        predicted !== null &&
        median !== null;
      return {
        tripped:
          judged &&
          abs(median - predicted) > hundredths(GUARD_RULE_EXPLAIN_POINTS),
        detail: {
          median_pct: change.median_pct,
          predicted_pct: input.predicted_pct,
          limit_points: GUARD_RULE_EXPLAIN_POINTS,
          judged,
        },
      };
    }
  }
}

export const evaluatePriceGuards: EvaluatePriceGuardsFn = (input) => {
  const accept = new Set(Array.isArray(input.accept) ? input.accept : []);
  return PRICE_GUARD_CODES.map((code): PriceGuardResult => {
    const verdict = judge(code, input);
    const soft = (CONFIRMABLE_PRICE_GUARD_CODES as readonly string[]).includes(
      code,
    );
    if (!soft) {
      return {
        code,
        blocking: verdict.tripped,
        confirmable: false,
        detail: { ...verdict.detail, tripped: verdict.tripped },
      };
    }
    const confirmable = verdict.confirmable ?? true;
    const accepted = accept.has(code as ConfirmablePriceGuardCode);
    return {
      code,
      blocking: verdict.tripped && !(confirmable && accepted),
      confirmable,
      detail: { ...verdict.detail, tripped: verdict.tripped, accepted },
    };
  });
};
