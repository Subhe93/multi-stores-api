import { createHash } from 'node:crypto';
import { bandRoundStep } from '@multi-stores/core/quote-bands';
import { validatePriceRule } from '@multi-stores/core/supplier-price';
import {
  SUPPLIER_ORIGINS,
  type SupplierOrigin,
} from '../supplier-sync.constants';
import { canonicalDecimal, ratioText, toScaled } from './decimal-text';
import {
  FX_REMINDER_DAYS_MAX,
  FX_REMINDER_DAYS_MIN,
  HOLD_PCT_MAX,
  HOLD_PCT_MIN,
  MANUAL_PRICE_MODES,
  MAX_RULES_PER_SET,
  PRICE_BASE_CURRENCY,
  RULE_FACTOR_JUMP_PCT,
  RULE_SCOPES,
  RULE_SET_VERSION,
  RULE_SET_WARNING_CODES,
  SEK_FX_MAX,
  SEK_FX_MIN,
  UPDATE_MODES,
  ZERO_PRICE_MODES,
  type ManualPriceMode,
  type RuleScope,
  type RuleSetIssueCode,
  type RuleSetWarningCode,
  type UpdateMode,
  type ZeroPriceMode,
} from './pricing.constants';
import type {
  ChooseRulesFn,
  ParseRuleSetFn,
  PredictedChangeFn,
  PricePolicy,
  PriceRule,
  RuleSet,
  RuleSetFingerprintFn,
  RuleSetIssue,
  RuleSetRule,
  ValidateRuleSetFn,
} from './pricing.types';

// The price rule set (PHASE3-DESIGN sections 4.2 to 4.4): the strict
// validator of a save, the lenient reader of a stored set, the rule choice
// for one model, the fingerprint and the change two sets predict.
//
// Pure: no database, no clock, no float on a rate or a multiplier. An issue
// names a code and a path, never the value that was sent.

const MULTIPLIER_PLACES = 4;
const FX_PLACES = 6;
const STEP_PLACES = 2;
const ONE_MULTIPLIER = 10n ** BigInt(MULTIPLIER_PLACES);
const ONE_FX = 10n ** BigInt(FX_PLACES);
const CURRENCY = /^[A-Z]{3}$/;
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Field of a rule for each code of the shared rule validator. */
const RULE_FIELD: Readonly<Record<string, [RuleSetIssueCode, string]>> = {
  MULTIPLIER: ['MULTIPLIER', 'multiplier'],
  FX_RATE: ['FX_RATE', 'fx_rate'],
  ROUND_STEP: ['ROUND_STEP', 'round_step'],
  ROUND_MODE: ['ROUND_MODE', 'round_mode'],
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const includes = <T extends string>(list: readonly T[], v: unknown): v is T =>
  typeof v === 'string' && (list as readonly string[]).includes(v);

/** A real calendar day as YYYY-MM-DD. */
function isCalendarDay(text: string): boolean {
  const m = DAY.exec(text);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return (
    date.getUTCFullYear() === y &&
    date.getUTCMonth() === mo - 1 &&
    date.getUTCDate() === d
  );
}

/** The band step of a currency in 1/100 (SEK 100, EUR 5, others 1). */
function bandStepMinor(currency: string): bigint {
  return BigInt(Math.round(bandRoundStep(currency) * 100));
}

const ruleKey = (r: {
  currency: string;
  scope: string;
  scope_ref: string | null;
}): string => `${r.currency}|${r.scope}|${r.scope_ref ?? ''}`;

/** Canonical order: currency, GLOBAL before ORIGIN, then the origin. */
function compareRules(a: RuleSetRule, b: RuleSetRule): number {
  if (a.currency !== b.currency) return a.currency < b.currency ? -1 : 1;
  if (a.scope !== b.scope) return a.scope === 'GLOBAL' ? -1 : 1;
  const [x, y] = [a.scope_ref ?? '', b.scope_ref ?? ''];
  return x < y ? -1 : x > y ? 1 : 0;
}

interface Checked {
  issues: RuleSetIssue[];
  /** Set only when `issues` is empty. */
  rule_set: RuleSet | null;
}

/**
 * Every check that needs nothing but the set itself. `stored`: the value is
 * read back from the table, so `v` and `base_currency` must be present (a
 * save may leave them out: the body of the route has no `v`).
 */
function checkRuleSet(raw: unknown, stored: boolean): Checked {
  const issues: RuleSetIssue[] = [];
  const add = (code: RuleSetIssueCode, path: string) =>
    issues.push({ code, path });
  if (!isRecord(raw)) {
    return { issues: [{ code: 'RULE_SET_SHAPE', path: '' }], rule_set: null };
  }

  if (!(raw.v === RULE_SET_VERSION || (!stored && raw.v === undefined))) {
    add('RULE_SET_SHAPE', 'v');
  }

  const baseRaw =
    raw.base_currency === undefined && !stored
      ? PRICE_BASE_CURRENCY
      : raw.base_currency;
  const baseCurrency =
    typeof baseRaw === 'string' ? baseRaw.trim().toUpperCase() : null;
  if (baseCurrency !== PRICE_BASE_CURRENCY)
    add('BASE_CURRENCY', 'base_currency');

  const rules: RuleSetRule[] = [];
  if (!Array.isArray(raw.rules) || raw.rules.length === 0) {
    add('RULE_SET_SHAPE', 'rules');
  } else if (raw.rules.length > MAX_RULES_PER_SET) {
    add('RULE_SET_TOO_MANY', 'rules');
  } else {
    const seen = new Set<string>();
    // Currencies that carry a GLOBAL rule, readable or not: a GLOBAL rule
    // with a wrong number is reported for that number only.
    const globals = new Set<string>();
    // Index of the rule in the body, for the paths of the cross checks.
    const placed: { rule: RuleSetRule; index: number }[] = [];
    raw.rules.forEach((item: unknown, i: number) => {
      const at = `rules.${i}`;
      if (!isRecord(item)) {
        add('RULE_SET_SHAPE', at);
        return;
      }
      let good = true;
      const bad = (code: RuleSetIssueCode, field: string) => {
        add(code, `${at}.${field}`);
        good = false;
      };

      const currency =
        typeof item.currency === 'string'
          ? item.currency.trim().toUpperCase()
          : '';
      if (!CURRENCY.test(currency)) bad('RULE_CURRENCY', 'currency');

      let scope: RuleScope | null = null;
      let scopeRef: SupplierOrigin | null = null;
      if (!includes(RULE_SCOPES, item.scope)) {
        bad('RULE_SCOPE', 'scope');
      } else {
        scope = item.scope;
        if (scope === 'GLOBAL') globals.add(currency);
        const ref = item.scope_ref;
        if (scope === 'GLOBAL') {
          if (ref !== null && ref !== undefined) {
            bad('RULE_SCOPE_REF', 'scope_ref');
          }
        } else {
          const word = typeof ref === 'string' ? ref.trim().toLowerCase() : '';
          if (includes(SUPPLIER_ORIGINS, word)) scopeRef = word;
          else bad('RULE_SCOPE_REF', 'scope_ref');
        }
      }

      const checked = validatePriceRule(item);
      if (!checked.ok) {
        for (const code of checked.issues) {
          const field = RULE_FIELD[code];
          if (field) bad(field[0], field[1]);
          else bad('RULE_SET_SHAPE', 'rule');
        }
      }

      let fxSetAt: string | null = null;
      if (item.fx_set_at !== null && item.fx_set_at !== undefined) {
        if (
          typeof item.fx_set_at === 'string' &&
          isCalendarDay(item.fx_set_at)
        ) {
          fxSetAt = item.fx_set_at;
        } else {
          bad('FX_SET_AT', 'fx_set_at');
        }
      }

      if (checked.ok) {
        const fx = toScaled(checked.rule.fx_rate, FX_PLACES);
        const step = toScaled(checked.rule.round_step, STEP_PLACES);
        if (currency === PRICE_BASE_CURRENCY && fx !== ONE_FX) {
          bad('RULE_BASE_FX', 'fx_rate');
        }
        if (
          CURRENCY.test(currency) &&
          (step === null || step % bandStepMinor(currency) !== 0n)
        ) {
          bad('ROUND_STEP_BAND', 'round_step');
        }
      }

      if (!good || !checked.ok || scope === null) return;
      const rule: RuleSetRule = {
        currency,
        scope,
        scope_ref: scopeRef,
        // The validator passed, so each text is a decimal of its field.
        multiplier: canonicalDecimal(
          checked.rule.multiplier,
          MULTIPLIER_PLACES,
        ) as string,
        fx_rate: canonicalDecimal(checked.rule.fx_rate, FX_PLACES) as string,
        round_step: canonicalDecimal(
          checked.rule.round_step,
          STEP_PLACES,
        ) as string,
        round_mode: checked.rule.round_mode,
        fx_set_at: fxSetAt,
      };
      const key = ruleKey(rule);
      if (seen.has(key)) {
        add('RULE_DUPLICATE', at);
        return;
      }
      seen.add(key);
      placed.push({ rule, index: i });
    });
    for (const { rule, index } of placed) {
      if (rule.scope === 'ORIGIN' && !globals.has(rule.currency)) {
        add('RULE_GLOBAL_MISSING', `rules.${index}`);
      }
      rules.push(rule);
    }
  }

  let policy: PricePolicy | null = null;
  const p = raw.policy;
  if (!isRecord(p)) {
    add('RULE_SET_SHAPE', 'policy');
  } else {
    const before = issues.length;
    if (!includes(ZERO_PRICE_MODES, p.zero_price)) {
      add('ZERO_PRICE', 'policy.zero_price');
    }
    if (!includes(MANUAL_PRICE_MODES, p.manual_prices)) {
      add('MANUAL_PRICES', 'policy.manual_prices');
    }
    if (!includes(UPDATE_MODES, p.update_mode)) {
      add('UPDATE_MODE', 'policy.update_mode');
    }
    if (
      typeof p.hold_pct !== 'number' ||
      !Number.isInteger(p.hold_pct) ||
      p.hold_pct < HOLD_PCT_MIN ||
      p.hold_pct > HOLD_PCT_MAX
    ) {
      add('HOLD_PCT', 'policy.hold_pct');
    }
    if (typeof p.allow_below_cost !== 'boolean') {
      add('ALLOW_BELOW_COST', 'policy.allow_below_cost');
    }
    if (
      typeof p.fx_reminder_days !== 'number' ||
      !Number.isInteger(p.fx_reminder_days) ||
      p.fx_reminder_days < FX_REMINDER_DAYS_MIN ||
      p.fx_reminder_days > FX_REMINDER_DAYS_MAX
    ) {
      add('FX_REMINDER_DAYS', 'policy.fx_reminder_days');
    }
    if (issues.length === before) {
      policy = {
        zero_price: p.zero_price as ZeroPriceMode,
        manual_prices: p.manual_prices as ManualPriceMode,
        update_mode: p.update_mode as UpdateMode,
        hold_pct: p.hold_pct as number,
        allow_below_cost: p.allow_below_cost as boolean,
        fx_reminder_days: p.fx_reminder_days as number,
      };
    }
  }

  if (issues.length > 0 || policy === null) return { issues, rule_set: null };
  return {
    issues,
    rule_set: {
      v: RULE_SET_VERSION,
      base_currency: PRICE_BASE_CURRENCY,
      rules: rules.sort(compareRules),
      policy,
    },
  };
}

/** multiplier x rate of a rule at scale 10^10; null when either is unreadable. */
function factorOf(rule: PriceRule): bigint | null {
  const m = toScaled(rule.multiplier, MULTIPLIER_PLACES);
  const fx = toScaled(rule.fx_rate, FX_PLACES);
  if (m === null || fx === null || m <= 0n || fx <= 0n) return null;
  return m * fx;
}

const globalRule = (set: RuleSet, currency: string): RuleSetRule | null =>
  (Array.isArray(set?.rules) ? set.rules : []).find(
    (r) => r?.currency === currency && r.scope === 'GLOBAL',
  ) ?? null;

function warningsOf(
  next: RuleSet,
  applied: RuleSet | null,
): RuleSetWarningCode[] {
  const found = new Set<RuleSetWarningCode>();
  const sekMin = toScaled(SEK_FX_MIN, FX_PLACES) as bigint;
  const sekMax = toScaled(SEK_FX_MAX, FX_PLACES) as bigint;
  for (const rule of next.rules) {
    const multiplier = toScaled(rule.multiplier, MULTIPLIER_PLACES) as bigint;
    const fx = toScaled(rule.fx_rate, FX_PLACES) as bigint;
    if (multiplier < ONE_MULTIPLIER) found.add('BELOW_ONE');
    if (rule.currency === 'SEK' && (fx < sekMin || fx > sekMax)) {
      found.add('FX_RANGE');
    }
    if (applied) {
      // The rule this one replaces: the same scope, else the GLOBAL rule the
      // models of that scope were priced with until now.
      const before =
        (Array.isArray(applied.rules) ? applied.rules : []).find(
          (r) => r && ruleKey(r) === ruleKey(rule),
        ) ?? globalRule(applied, rule.currency);
      const old = before ? factorOf(before) : null;
      if (old !== null) {
        const now = multiplier * fx;
        const diff = now > old ? now - old : old - now;
        if (diff * 100n > BigInt(RULE_FACTOR_JUMP_PCT) * old) {
          found.add('FACTOR_JUMP');
        }
      }
    }
  }
  return RULE_SET_WARNING_CODES.filter((code) => found.has(code));
}

/**
 * Strict check of a set that is about to be saved. A body may leave `v` and
 * `base_currency` out. The answer holds the normalized set (upper-case
 * currencies, shortest decimal texts, rules in canonical order) or the
 * issues, each with the path of its field.
 */
export const validateRuleSet: ValidateRuleSetFn = (raw, context) => {
  const { issues, rule_set } = checkRuleSet(raw, false);
  const storeCurrency =
    typeof context?.store_currency === 'string'
      ? context.store_currency.trim().toUpperCase()
      : '';
  // Judged on the rules that passed; a body without a readable rule list is
  // already refused for that.
  if (Array.isArray(isRecord(raw) ? raw.rules : null)) {
    const hasStoreRule =
      rule_set !== null
        ? globalRule(rule_set, storeCurrency) !== null
        : ((raw as Record<string, unknown>).rules as unknown[]).some(
            (r) =>
              isRecord(r) &&
              r.scope === 'GLOBAL' &&
              typeof r.currency === 'string' &&
              r.currency.trim().toUpperCase() === storeCurrency,
          );
    if (!hasStoreRule || !CURRENCY.test(storeCurrency)) {
      issues.push({ code: 'RULE_STORE_CURRENCY', path: 'rules' });
    }
  }
  if (issues.length > 0 || rule_set === null) return { ok: false, issues };
  return {
    ok: true,
    rule_set,
    warnings: warningsOf(rule_set, context?.applied ?? null),
  };
};

/**
 * Lenient reader of a stored set: the normalized set when every rule and
 * the policy still validate, else null. A set that no longer validates
 * prices nothing; it never invents a price.
 */
export const parseRuleSet: ParseRuleSetFn = (raw) => {
  try {
    return checkRuleSet(raw, true).rule_set;
  } catch {
    return null;
  }
};

const plainRule = (r: PriceRule): PriceRule => ({
  multiplier: r.multiplier,
  fx_rate: r.fx_rate,
  round_step: r.round_step,
  round_mode: r.round_mode,
});

/**
 * The rules of one model: per currency the ORIGIN rule of the model's
 * origin, else the GLOBAL rule. Null when the store currency has no rule.
 */
export const chooseRules: ChooseRulesFn = (ruleSet, storeCurrency, origin) => {
  const wanted =
    typeof storeCurrency === 'string' ? storeCurrency.trim().toUpperCase() : '';
  const brand = typeof origin === 'string' ? origin.trim().toLowerCase() : '';
  const byCurrency = new Map<string, RuleSetRule>();
  for (const rule of Array.isArray(ruleSet?.rules) ? ruleSet.rules : []) {
    if (!rule) continue;
    const own =
      rule.scope === 'ORIGIN' && brand !== '' && rule.scope_ref === brand;
    if (own) byCurrency.set(rule.currency, rule);
    else if (rule.scope === 'GLOBAL' && !byCurrency.has(rule.currency)) {
      byCurrency.set(rule.currency, rule);
    }
  }
  const main = byCurrency.get(wanted);
  if (!main) return null;
  return {
    rule: plainRule(main),
    alt: [...byCurrency.entries()]
      .filter(([currency]) => currency !== wanted)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([currency, rule]) => ({ currency, rule: plainRule(rule) })),
  };
};

/**
 * sha256 hex of the canonical JSON of a set: fixed key order, rules in
 * canonical order, shortest decimal texts. Two sets that differ only in the
 * order of their rules or in trailing zeros have the same fingerprint.
 */
export const ruleSetFingerprint: RuleSetFingerprintFn = (ruleSet) => {
  const text = (v: unknown, places: number): unknown =>
    canonicalDecimal(v, places) ?? v ?? null;
  const rules = (Array.isArray(ruleSet?.rules) ? [...ruleSet.rules] : [])
    .sort(compareRules)
    .map((r) => [
      r.currency,
      r.scope,
      r.scope_ref ?? null,
      text(r.multiplier, MULTIPLIER_PLACES),
      text(r.fx_rate, FX_PLACES),
      text(r.round_step, STEP_PLACES),
      r.round_mode,
      r.fx_set_at ?? null,
    ]);
  const p = ruleSet?.policy;
  const canonical = JSON.stringify([
    ruleSet?.v ?? null,
    ruleSet?.base_currency ?? null,
    rules,
    [
      p?.zero_price ?? null,
      p?.manual_prices ?? null,
      p?.update_mode ?? null,
      p?.hold_pct ?? null,
      p?.allow_below_cost ?? null,
      p?.fx_reminder_days ?? null,
    ],
  ]);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
};

/**
 * What a rule change alone does to a price of the store currency, in
 * percent with two places (half away from zero): the GLOBAL rule's
 * multiplier x rate of `next` against that of `applied`. Null when either
 * set has no GLOBAL rule for the currency.
 */
export const predictedChangePct: PredictedChangeFn = (
  next,
  applied,
  storeCurrency,
) => {
  const currency =
    typeof storeCurrency === 'string' ? storeCurrency.trim().toUpperCase() : '';
  const after = globalRule(next, currency);
  const before = globalRule(applied, currency);
  const now = after ? factorOf(after) : null;
  const old = before ? factorOf(before) : null;
  if (now === null || old === null) return null;
  return ratioText((now - old) * 100n, old);
};
