import type {
  FxAgeView,
  ModelPriceView,
  PendingPriceView,
  RuleSetView,
  VariantPriceView,
} from '../dto/prices.dto';
import type {
  ModelPricePlan,
  PendingRow,
  RuleSet,
  RuleSetRow,
} from './pricing.types';

// Answers of the price routes (PHASE3-DESIGN section 12). Every view is
// built field by field from the named source, never by spreading a row or a
// plan: a plan and a ledger row carry the supplier's amounts next to the
// sale prices, and only the sale prices, the states and the owner's own
// rules may leave the API.

const DAY_MS = 24 * 60 * 60 * 1000;
const CALENDAR_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Whole days from a calendar day (YYYY-MM-DD, UTC) to `now`; null when unreadable. */
export function daysSince(day: string | null, now: Date): number | null {
  if (day === null) return null;
  const m = CALENDAR_DAY.exec(day);
  if (!m) return null;
  const at = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  // A day that does not exist (2026-02-31) rolls over: not a date.
  if (new Date(at).toISOString().slice(0, 10) !== day) return null;
  const today = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  return Math.max(0, Math.floor((today - at) / DAY_MS));
}

/**
 * The age of every exchange rate of a set. A rule in the base currency has
 * no rate to keep fresh (it is 1 by definition): never stale.
 */
export function toFxAges(ruleSet: RuleSet, now: Date): FxAgeView[] {
  return ruleSet.rules.map((rule) => {
    const age = daysSince(rule.fx_set_at, now);
    return {
      currency: rule.currency,
      scope: rule.scope,
      scope_ref: rule.scope_ref,
      fx_set_at: rule.fx_set_at,
      age_days: age,
      stale:
        rule.currency !== ruleSet.base_currency &&
        age !== null &&
        age > ruleSet.policy.fx_reminder_days,
    };
  });
}

/** One saved set. `parsed` null: the stored rules no longer validate. */
export function toRuleSetView(
  row: RuleSetRow,
  parsed: RuleSet | null,
  now: Date,
): RuleSetView {
  return {
    version: row.version,
    status: row.status,
    rules: parsed,
    valid: parsed !== null,
    frozen: row.frozen_at !== null,
    note: row.note,
    created_by: row.created_by,
    created_at: row.created_at,
    applied_at: row.applied_at,
    applied_run_id: row.applied_run_id,
    fx: parsed ? toFxAges(parsed, now) : [],
  };
}

/** What the shop holds for the product of a model right now. */
export interface ShopBefore {
  /** Product.base_price as decimal text with two places. */
  base_price: string;
  /** ProductVariant.is_active by variant id. */
  active: Map<string, boolean>;
}

/**
 * Before / after of one model. Sale prices and states only: the plan's
 * ledger writes, its pending proposals' bases and its cost flag stay behind.
 */
export function toModelPriceView(
  plan: ModelPricePlan,
  shop: ShopBefore | null,
  version: number,
  currency: string,
): ModelPriceView {
  const variants: VariantPriceView[] = plan.variants.map((v) => {
    const before =
      shop && v.variant_id !== null
        ? (shop.active.get(v.variant_id) ?? null)
        : null;
    return {
      supplier_sku: v.supplier_sku,
      state: v.state,
      change: v.change,
      old_amount: v.old_amount,
      new_amount: v.target,
      change_pct: v.change_pct,
      active_before: before,
      active_after: before === null ? null : (v.set_active ?? before),
      alt: { ...v.alt },
    };
  });
  const baseBefore = shop ? shop.base_price : null;
  return {
    code: plan.supplier_code,
    product_id: plan.product_id,
    version,
    currency,
    action: plan.action,
    base_price_before: baseBefore,
    // No target at all: no price is written, the stored one stays.
    base_price_after: plan.base_price ?? baseBefore,
    manual: plan.action === 'MANUAL' || plan.next_state.manual !== null,
    zero_guard: plan.zero_guard,
    variants,
  };
}

/** One row of the pending list. */
export function toPendingView(row: PendingRow): PendingPriceView {
  return {
    supplier_sku: row.supplier_sku,
    model_code: row.model_code,
    currency: row.currency,
    old_amount: row.old_amount,
    new_amount: row.new_amount,
    change_pct: row.change_pct,
    status: row.status,
    run_id: row.run_id,
    decided_at: row.decided_at,
    updated_at: row.updated_at,
  };
}
