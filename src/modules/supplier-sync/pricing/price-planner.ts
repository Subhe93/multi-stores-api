import {
  changePct,
  salePrice,
  validatePriceRule,
} from '@multi-stores/core/supplier-price';
import {
  canonicalDecimal,
  formatScaled,
  toScaled,
  toSignedScaled,
} from './decimal-text';
import {
  HOLD_PCT_MAX,
  HOLD_PCT_MIN,
  type ModelPriceAction,
  type PriceIssueCode,
  type SaleState,
} from './pricing.constants';
import {
  EMPTY_MODEL_PRICE_STATE,
  VARIANT_CHANGES,
  type HeldProposal,
  type LedgerSaleWrite,
  type ModelPriceState,
  type PriceModelFn,
  type PricedVariantInput,
  type PricePlanIssue,
  type PriceRule,
  type RebasedShopVariant,
  type VariantChange,
  type VariantChangeCounts,
  type VariantPricePlan,
} from './pricing.types';

// The price decision for one model (PHASE3-DESIGN sections 3.3, 5, 6, 8.3).
// One pure function, used by the price resolver of the import and by the
// REPRICE run, so a variant the import creates and one repriced later get the
// same number. No database, no clock, no float: money is BigInt of 1/100, a
// supplier base BigInt of 1/10000.
//
// Privacy: `base`, `sale_base` and `cost` of the input are confidential. The
// plan repeats a base only in `ledger.sale_base` (the private ledger column);
// an issue names a code, an item or model code and a state word, never an
// amount; an error text carries no value.
//
// Reading of the contract, where it leaves a choice:
//  - `writes` is true exactly when `action` is 'PRICE'. A MANUAL, UNPRICED,
//    UNCHANGED or SKIP plan writes nothing.
//  - A held variant whose proposal is not the one on the pending list (no
//    row, a row for another base, a row that was closed) makes the plan a
//    write, even when no shop or ledger row changes: the pending row is what
//    the owner approves, so it must follow the supplier's base.
//  - Manual detection needs a model REPRICE priced before
//    (`state.rule_version` set) and a ledger sale price to compare with.
//    Releasing a model therefore stores `releasedModelPriceState(state)`:
//    the next plan compares nothing and writes the rule prices.
//  - The planner has no clock and no run id: it never creates a `manual` or
//    `zero_guard` mark in `next_state`, it carries the stored ones. The
//    writer stamps the zero-guard mark when `zero_guard` is true.
//  - Shop variants no ledger row points at (added by the owner) are not
//    priced, hidden or counted; when `base_price` moves they are re-based
//    (`rebased`) so their absolute price stays what it was.
//  - The plan carries the shop values it was made from (`base_price_before`,
//    `adjustment_before`, `active_before`): the writer changes only rows
//    that still hold them.

const BASE_PLACES = 4;
const FX_PLACES = 6;
const MONEY_PLACES = 2;
/** Largest absolute value a Decimal(10,2) shop column holds, in 1/100. */
const SHOP_MONEY_MAX = 9_999_999_999n;
// target (10^2) against cost (10^4) x rate (10^6): bring the target to 10^10.
const TARGET_TO_COST_SCALE = 10n ** 8n;

const money = (minor: bigint): string => formatScaled(minor, MONEY_PLACES);

/** A stored sale amount of the ledger, in 1/100; null when unreadable. */
const ledgerMoney = (text: string | null): bigint | null =>
  toScaled(text, MONEY_PLACES);

/** A price column of the shop, in 1/100. Unreadable input is a caller error. */
function shopMoney(text: unknown): bigint {
  const minor = toSignedScaled(text, MONEY_PLACES);
  if (minor === null) {
    throw new TypeError('priceModel: a shop price is not decimal text');
  }
  return minor;
}

/** The state `SupplierModel.price_state` takes when the owner releases a manual model. */
export function releasedModelPriceState(
  state: ModelPriceState | null,
): ModelPriceState {
  return {
    ...EMPTY_MODEL_PRICE_STATE,
    zero_guard: state?.zero_guard ?? null,
  };
}

interface ShopRow {
  adjustment: bigint;
  active: boolean;
}

interface Draft {
  input: PricedVariantInput;
  /** The shop row of the variant; null = unlinked. */
  row: ShopRow | null;
  /** Stored absolute price of the shop row, in 1/100. */
  stored: bigint | null;
  /** The usable base, shortest text; null = none. */
  base: string | null;
  /** The rule price for `base`, in 1/100. */
  rulePrice: bigint | null;
  outOfRange: boolean;
  state: SaleState;
  target: bigint | null;
  held: boolean;
  setActive: boolean | null;
  willBeActive: boolean;
}

const emptyCounts = (): VariantChangeCounts =>
  Object.fromEntries(VARIANT_CHANGES.map((c) => [c, 0])) as VariantChangeCounts;

/** Two base texts name the same amount. */
function sameBase(a: string | null, b: string | null): boolean {
  const [x, y] = [toScaled(a, BASE_PLACES), toScaled(b, BASE_PLACES)];
  return x !== null && y !== null && x === y;
}

/** The state word of a variant without a usable base. Never an amount. */
function missingWord(v: PricedVariantInput): string {
  if (v.price_state === null) return 'empty';
  if (v.price_state !== 'ok') return v.price_state;
  if (v.base === null) return 'empty';
  const base = toScaled(v.base, BASE_PLACES);
  return base === null ? 'unparsed' : 'zero';
}

/** Sale prices of the other currencies for one base. */
function altPrices(
  base: string | null,
  alt: { currency: string; rule: PriceRule }[],
): Record<string, string> {
  const out: Record<string, string> = {};
  if (base === null) return out;
  for (const { currency, rule } of alt) {
    const price = salePrice(base, rule);
    if (price !== null) out[currency] = price;
  }
  return out;
}

export const priceModel: PriceModelFn = (input) => {
  const { policy, rules, shop } = input;
  // A broken rule never prices and never hides: refuse the whole call. The
  // callers take their rule from `chooseRules` of a parsed set, which
  // validates; this is the guard behind that.
  if (!validatePriceRule(rules.rule).ok) {
    throw new TypeError('priceModel: the price rule is not valid');
  }
  if (
    !Number.isInteger(policy.hold_pct) ||
    policy.hold_pct < HOLD_PCT_MIN ||
    policy.hold_pct > HOLD_PCT_MAX
  ) {
    throw new TypeError('priceModel: the hold limit is not valid');
  }
  const rule = rules.rule;
  const fx = toScaled(rule.fx_rate, FX_PLACES) as bigint;
  const holdPct = BigInt(policy.hold_pct);
  const prev: ModelPriceState = input.state ?? { ...EMPTY_MODEL_PRICE_STATE };
  const issues: PricePlanIssue[] = [];
  const issue = (code: PriceIssueCode, ref: string, word: string | null) =>
    issues.push({ code, ref, word });

  // -- The shop side ----------------------------------------------------------
  const shopBase = shop ? shopMoney(shop.base_price) : null;
  const shopRows = new Map<string, ShopRow>();
  if (shop) {
    for (const v of shop.variants) {
      shopRows.set(v.id, {
        adjustment: shopMoney(v.price_adjustment),
        active: v.is_active === true,
      });
    }
  }

  // -- Each variant: its shop row and its rule price --------------------------
  const claimed = new Set<string>();
  const drafts: Draft[] = input.variants.map((v) => {
    let row: ShopRow | null = null;
    // A shop row belongs to one ledger variant; a second claim is unlinked.
    if (shop && v.variant_id !== null && !claimed.has(v.variant_id)) {
      row = shopRows.get(v.variant_id) ?? null;
      if (row) claimed.add(v.variant_id);
    }
    const base =
      v.price_state === 'ok' ? canonicalDecimal(v.base, BASE_PLACES) : null;
    const positive =
      base !== null && (toScaled(base, BASE_PLACES) as bigint) > 0n;
    const ruleText = positive ? salePrice(base, rule) : null;
    return {
      input: v,
      row,
      stored: row && shopBase !== null ? shopBase + row.adjustment : null,
      base: ruleText !== null ? base : null,
      rulePrice: ruleText !== null ? ledgerMoney(ruleText) : null,
      // A good base whose price does not fit the shop column.
      outOfRange: positive && ruleText === null,
      state: 'UNPRICED',
      target: null,
      held: false,
      setActive: null,
      willBeActive: false,
    };
  });

  // -- Manual model (section 5.3) ---------------------------------------------
  // Somebody typed a price: the stored absolute price of an active variant
  // differs from the one REPRICE last wrote for it. A stored price that
  // already equals the rule price is never an edit (a variant the import
  // created again carries the resolver's price, not the recorded one).
  const edited =
    shop !== null &&
    prev.rule_version !== null &&
    drafts.some((d) => {
      const last = ledgerMoney(d.input.last.sale_amount);
      return (
        d.row !== null &&
        d.row.active &&
        last !== null &&
        d.stored !== last &&
        d.stored !== d.rulePrice
      );
    });
  const manual =
    policy.manual_prices === 'keep' && (edited || prev.manual !== null);

  // -- State and target of each variant (section 3.3) --------------------------
  for (const d of drafts) {
    if (d.rulePrice === null || d.base === null) {
      d.state = 'UNPRICED';
      continue;
    }
    if (manual) {
      d.state = 'MANUAL';
      continue;
    }
    const last = d.input.last;
    // The price that stays when the variant is held: the stored one, or for
    // a variant without a shop row the one REPRICE last wrote.
    const kept = d.row !== null ? d.stored : ledgerMoney(last.sale_amount);
    const before = toScaled(last.sale_base, BASE_PLACES);
    const now = toScaled(d.base, BASE_PLACES) as bigint;
    const jump =
      before !== null &&
      before > 0n &&
      (now > before ? now - before : before - now) * 100n > holdPct * before;
    const approved =
      last.pending?.status === 'APPROVED' &&
      sameBase(last.pending.base, d.base);
    if (
      jump &&
      !approved &&
      !input.approve_held &&
      kept !== null &&
      kept > 0n
    ) {
      d.state = 'HELD';
      d.held = true;
      d.target = kept;
    } else {
      d.state = 'PRICED';
      d.target = d.rulePrice;
    }
  }

  // -- The active flag (section 6) ---------------------------------------------
  for (const d of drafts) {
    if (shop === null) {
      // First import: the import creates the variant active when it wants it
      // active and it has a price.
      d.willBeActive = d.target !== null && d.input.wants_active;
      continue;
    }
    if (d.row === null) continue;
    if (manual) {
      d.willBeActive = d.row.active;
      continue;
    }
    if (d.target === null) {
      // No usable price: hidden. The stored price is not touched.
      d.setActive = d.row.active ? false : null;
      d.willBeActive = false;
    } else {
      const back =
        !d.row.active && d.input.sync_deactivated && d.input.wants_active;
      d.setActive = back ? true : null;
      d.willBeActive = d.row.active || back;
    }
  }

  // -- base_price: the lowest target that will be active (section 5.1) ---------
  const candidates = drafts.filter(
    (d) => d.target !== null && (shop === null || d.row !== null),
  );
  const pool = candidates.some((d) => d.willBeActive)
    ? candidates.filter((d) => d.willBeActive)
    : candidates;
  let newBase: bigint | null = null;
  for (const d of pool) {
    const t = d.target as bigint;
    if (newBase === null || t < newBase) newBase = t;
  }
  const basePriceChanged =
    shop !== null && newBase !== null && newBase !== shopBase;

  // -- Variant plans ------------------------------------------------------------
  const counts = emptyCounts();
  const adjustmentAfter = new Map<string, bigint>();
  // A held variant whose proposal the pending list does not hold yet.
  let pendingWrite = false;
  const variants: VariantPricePlan[] = drafts.map((d) => {
    const v = d.input;
    const last = v.last;
    const linked = d.row !== null;
    const hidden = d.state === 'UNPRICED' && !manual;

    // price_adjustment: target - base; an unpriced variant is re-based so
    // that its stored absolute price does not move.
    let adjustment: string | null = null;
    if (newBase !== null && !manual) {
      if (shop === null) {
        if (d.target !== null) adjustment = money(d.target - newBase);
      } else if (d.row !== null) {
        const wanted = (d.target ?? (d.stored as bigint)) - newBase;
        const fits = wanted <= SHOP_MONEY_MAX && wanted >= -SHOP_MONEY_MAX;
        if (fits && wanted !== d.row.adjustment) {
          adjustment = money(wanted);
          if (v.variant_id !== null) adjustmentAfter.set(v.variant_id, wanted);
        }
      }
    }

    let change: VariantChange;
    if (manual) change = 'none';
    else if (!linked) change = 'unlinked';
    else if (d.state === 'HELD') change = 'held';
    else if (d.state === 'UNPRICED') {
      change = d.setActive === false ? 'hidden' : 'none';
    } else if (d.setActive === true) change = 'unhidden';
    else if (ledgerMoney(last.sale_amount) === null) change = 'first_price';
    else {
      const [t, s] = [d.target as bigint, d.stored as bigint];
      change = t > s ? 'up' : t < s ? 'down' : 'same';
    }
    counts[change] += 1;

    let held: HeldProposal | null = null;
    if (d.held && d.target !== null && d.rulePrice !== null) {
      const [oldText, newText] = [money(d.target), money(d.rulePrice)];
      held = {
        old_amount: oldText,
        new_amount: newText,
        change_pct: changePct(oldText, newText) ?? '0.00',
      };
    }

    const cost = toScaled(v.cost, BASE_PLACES);
    const belowCost =
      d.target !== null &&
      cost !== null &&
      cost > 0n &&
      d.target * TARGET_TO_COST_SCALE < cost * fx;

    // Other currencies: from the base the sale price stands on.
    const alt =
      d.state === 'PRICED'
        ? altPrices(d.base, rules.alt)
        : d.state === 'HELD'
          ? altPrices(canonicalDecimal(last.sale_base, BASE_PLACES), rules.alt)
          : {};

    // The ledger row: written only when it differs from what is recorded.
    let ledger: LedgerSaleWrite | null = null;
    if (shop !== null && linked && !manual) {
      const flag =
        d.setActive === false ? true : d.setActive === true ? false : null;
      const repriced = d.state === 'PRICED';
      const row: LedgerSaleWrite = {
        supplier_sku: v.supplier_sku,
        sale_amount: repriced
          ? money(d.target as bigint)
          : d.state === 'HELD'
            ? money(d.target as bigint)
            : last.sale_amount,
        sale_base: repriced ? d.base : last.sale_base,
        sale_rule_version: repriced
          ? input.rule_version
          : last.sale_rule_version,
        sale_state: d.state,
        sale_alt: Object.keys(alt).length > 0 ? alt : null,
        sync_deactivated: flag,
      };
      const [a, b] = [
        ledgerMoney(row.sale_amount),
        ledgerMoney(last.sale_amount),
      ];
      const same =
        flag === null &&
        row.sale_state === last.sale_state &&
        row.sale_rule_version === last.sale_rule_version &&
        a === b &&
        (row.sale_base === last.sale_base ||
          sameBase(row.sale_base, last.sale_base));
      if (!same) ledger = row;
    }

    if (shop !== null && !manual) {
      if (!linked) issue('PRICE_VARIANT_UNLINKED', v.supplier_sku, null);
      else if (d.state === 'UNPRICED') {
        if (d.outOfRange) issue('PRICE_OUT_OF_RANGE', v.supplier_sku, null);
        else if (v.wants_active) {
          issue('PRICE_MISSING', v.supplier_sku, missingWord(v));
        }
      } else if (d.state === 'HELD') {
        // Once per proposal: not again while the same one waits or was
        // rejected.
        const known =
          (last.pending?.status === 'PENDING' ||
            last.pending?.status === 'REJECTED') &&
          sameBase(last.pending.base, d.base);
        if (!known) {
          issue('PRICE_HELD', v.supplier_sku, null);
          // The pending row must be written (or reopened for the new base),
          // also when the ledger row of the variant stays as it is.
          if (held !== null) pendingWrite = true;
        }
      }
    }

    const oldAmount = d.stored !== null ? money(d.stored) : null;
    return {
      supplier_sku: v.supplier_sku,
      variant_id: v.variant_id,
      state: d.state,
      change,
      target: d.target !== null ? money(d.target) : null,
      old_amount: oldAmount,
      adjustment_before: d.row !== null ? money(d.row.adjustment) : null,
      active_before: d.row !== null ? d.row.active : null,
      change_pct:
        oldAmount !== null && d.target !== null && (d.stored as bigint) > 0n
          ? changePct(oldAmount, money(d.target))
          : null,
      price_adjustment: adjustment,
      set_active: d.setActive,
      hide: hidden && policy.zero_price === 'hide',
      alt,
      below_cost: belowCost,
      held,
      ledger,
    };
  });

  // -- Shop rows no ledger row points at -----------------------------------------
  // A variant the owner added keeps its absolute price when the base moves.
  const rebased: RebasedShopVariant[] = [];
  if (shop !== null && shopBase !== null && basePriceChanged && !manual) {
    for (const [id, row] of shopRows) {
      if (claimed.has(id)) continue;
      const wanted = shopBase + row.adjustment - (newBase as bigint);
      if (wanted > SHOP_MONEY_MAX || wanted < -SHOP_MONEY_MAX) continue;
      if (wanted === row.adjustment) continue;
      rebased.push({
        variant_id: id,
        adjustment_before: money(row.adjustment),
        price_adjustment: money(wanted),
      });
      adjustmentAfter.set(id, wanted);
    }
  }

  // -- Zero guard (section 6) ---------------------------------------------------
  // A published product must not show 0 kr: no active variant has a price
  // above zero after the plan, and either an active variant or the product's
  // own "from" price is at zero. A product whose variants are all hidden but
  // whose stored price is real is left to the import (it archives it).
  let zeroGuard = false;
  if (shop !== null && shopBase !== null && shop.status === 'PUBLISHED') {
    const baseAfter = newBase !== null && !manual ? newBase : shopBase;
    const activeAfter = new Map<string, boolean>();
    for (const d of drafts) {
      if (
        d.row !== null &&
        d.input.variant_id !== null &&
        d.setActive !== null
      ) {
        activeAfter.set(d.input.variant_id, d.setActive);
      }
    }
    let anyActive = false;
    let anyPositive = false;
    for (const [id, row] of shopRows) {
      if (!(activeAfter.get(id) ?? row.active)) continue;
      anyActive = true;
      const adjustment = adjustmentAfter.get(id) ?? row.adjustment;
      if (baseAfter + adjustment > 0n) anyPositive = true;
    }
    zeroGuard = !anyPositive && (anyActive || baseAfter <= 0n);
  }

  // -- The model ------------------------------------------------------------------
  const priced = variants.some(
    (v) => v.state === 'PRICED' || v.state === 'HELD',
  );
  const linkedPriced = drafts.some(
    (d) => d.row !== null && d.state === 'PRICED',
  );
  let nextState: ModelPriceState;
  if (shop === null || manual) {
    nextState = { ...prev };
  } else {
    nextState = {
      v: 1,
      rule_version: linkedPriced ? input.rule_version : prev.rule_version,
      base_price: newBase !== null ? money(newBase) : prev.base_price,
      // Not manual: a mark the policy no longer keeps is dropped.
      manual: null,
      zero_guard: prev.zero_guard,
    };
  }
  const stateChanged =
    nextState.rule_version !== prev.rule_version ||
    nextState.base_price !== prev.base_price ||
    (nextState.manual === null) !== (prev.manual === null);

  const shopWrite =
    basePriceChanged ||
    rebased.length > 0 ||
    variants.some((v) => v.price_adjustment !== null || v.set_active !== null);
  const activeWrite = variants.some((v) => v.set_active !== null);
  const writes =
    shop !== null &&
    (zeroGuard ||
      (!manual &&
        (shopWrite ||
          stateChanged ||
          pendingWrite ||
          variants.some((v) => v.ledger !== null))));

  let action: ModelPriceAction;
  if (shop === null) action = 'SKIP';
  else if (writes) action = 'PRICE';
  else if (manual) action = 'MANUAL';
  else if (!priced) action = 'UNPRICED';
  else action = 'UNCHANGED';

  if (shop !== null) {
    if (manual) issue('PRICE_MANUAL', input.supplier_code, 'keep');
    else if (edited) issue('PRICE_MANUAL', input.supplier_code, 'overwrite');
    if (zeroGuard) issue('PRICE_ZERO_UNPUBLISHED', input.supplier_code, null);
  }

  const published = shop !== null && shop.status === 'PUBLISHED';
  return {
    supplier_code: input.supplier_code,
    product_id: shop?.product_id ?? null,
    action,
    priced,
    base_price: newBase !== null && !manual ? money(newBase) : null,
    base_price_changed: basePriceChanged && !manual,
    base_price_before: shopBase !== null ? money(shopBase) : null,
    variants,
    rebased,
    zero_guard: zeroGuard,
    writes,
    public_change: published && writes && (zeroGuard || (!manual && shopWrite)),
    index_change:
      published && writes && (zeroGuard || (!manual && activeWrite)),
    next_state: nextState,
    counts,
    issues,
  };
};
