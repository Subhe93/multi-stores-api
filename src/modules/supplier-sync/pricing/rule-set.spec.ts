import { salePrice } from '@multi-stores/core/supplier-price';
import {
  DEFAULT_RULE_SET,
  MAX_RULES_PER_SET,
  RULE_SET_ISSUE_CODES,
} from './pricing.constants';
import type { RuleSet, RuleSetContext, RuleSetRule } from './pricing.types';
import {
  chooseRules,
  parseRuleSet,
  predictedChangePct,
  ruleSetFingerprint,
  validateRuleSet,
} from './rule-set';

// T-U2 (PHASE3-DESIGN 14.1): each refusal and each confirmable warning of
// the validator, the band-step tie, the rule choice, the lenient parser.

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const base = (): RuleSet => clone(DEFAULT_RULE_SET) as RuleSet;
const SEK: RuleSetContext = { store_currency: 'SEK', applied: null };

const rule = (over: Partial<RuleSetRule> = {}): RuleSetRule => ({
  currency: 'SEK',
  scope: 'GLOBAL',
  scope_ref: null,
  multiplier: '2',
  fx_rate: '11.05',
  round_step: '1',
  round_mode: 'up',
  fx_set_at: null,
  ...over,
});

/** The set with one field of one rule or of the policy replaced. */
function withRule(index: number, over: Record<string, unknown>): unknown {
  const set = base() as unknown as { rules: Record<string, unknown>[] };
  set.rules[index] = { ...set.rules[index], ...over };
  return set;
}
function withPolicy(over: Record<string, unknown>): unknown {
  const set = base() as unknown as { policy: Record<string, unknown> };
  set.policy = { ...set.policy, ...over };
  return set;
}

function issuesOf(raw: unknown, context: RuleSetContext = SEK): string[] {
  const result = validateRuleSet(raw, context);
  if (result.ok) return [];
  return result.issues.map((i) => `${i.code}@${i.path}`);
}

describe('validateRuleSet: a good set', () => {
  it('accepts the defaults and answers the normalized set', () => {
    const result = validateRuleSet(base(), SEK);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.warnings).toEqual([]);
    // Canonical order: by currency, GLOBAL first.
    expect(result.rule_set.rules.map((r) => r.currency)).toEqual([
      'EUR',
      'SEK',
    ]);
    expect(result.rule_set.policy).toEqual(DEFAULT_RULE_SET.policy);
    expect(result.rule_set.v).toBe(1);
    expect(result.rule_set.base_currency).toBe('EUR');
  });

  it('accepts a body without v and base_currency (the route sends neither)', () => {
    const { rules, policy } = base();
    const result = validateRuleSet({ rules, policy }, SEK);
    expect(result.ok).toBe(true);
  });

  it('normalizes currency case, decimal texts and drops unknown keys', () => {
    const raw = {
      rules: [
        {
          ...rule({
            multiplier: '2.5000',
            fx_rate: '11.050',
            round_step: '1.00',
          }),
          currency: ' sek ',
          extra: 'x',
        },
        rule({
          currency: 'EUR',
          fx_rate: '1.000000',
          round_step: '0.05',
          multiplier: '2.50',
        }),
        {
          ...rule({ scope: 'ORIGIN', multiplier: '3' }),
          scope_ref: ' Stamina ',
        },
      ],
      policy: { ...DEFAULT_RULE_SET.policy, more: 1 },
      note: 'ignored',
    };
    const result = validateRuleSet(raw, {
      store_currency: 'sek',
      applied: null,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.rule_set.rules).toEqual([
      rule({
        currency: 'EUR',
        multiplier: '2.5',
        fx_rate: '1',
        round_step: '0.05',
      }),
      rule({ multiplier: '2.5', fx_rate: '11.05', round_step: '1' }),
      rule({ scope: 'ORIGIN', scope_ref: 'stamina', multiplier: '3' }),
    ]);
    expect(Object.keys(result.rule_set)).toEqual([
      'v',
      'base_currency',
      'rules',
      'policy',
    ]);
    expect(Object.keys(result.rule_set.policy).sort()).toEqual(
      Object.keys(DEFAULT_RULE_SET.policy).sort(),
    );
  });

  it('never throws on hostile input', () => {
    for (const raw of [
      null,
      undefined,
      0,
      'x',
      [],
      { rules: 'x', policy: 1 },
      { rules: [null, 1, 'x', []], policy: null },
      { rules: [{ currency: 5, scope: {}, scope_ref: [] }], policy: {} },
    ]) {
      expect(() => validateRuleSet(raw, SEK)).not.toThrow();
      expect(validateRuleSet(raw, SEK).ok).toBe(false);
      expect(parseRuleSet(raw)).toBeNull();
    }
  });
});

describe('validateRuleSet: refusals (section 4.3)', () => {
  it('refuses something that is not an object', () => {
    expect(issuesOf('x')).toEqual(['RULE_SET_SHAPE@']);
    expect(issuesOf([])).toEqual(['RULE_SET_SHAPE@']);
  });

  it('refuses another version, a missing rule list and a missing policy', () => {
    expect(issuesOf({ ...base(), v: 2 })).toEqual(['RULE_SET_SHAPE@v']);
    expect(issuesOf({ ...base(), rules: [] })).toContain(
      'RULE_SET_SHAPE@rules',
    );
    expect(issuesOf({ ...base(), rules: {} })).toContain(
      'RULE_SET_SHAPE@rules',
    );
    expect(issuesOf({ ...base(), policy: null })).toEqual([
      'RULE_SET_SHAPE@policy',
    ]);
    expect(issuesOf({ ...base(), rules: [...base().rules, 7] })).toEqual([
      'RULE_SET_SHAPE@rules.2',
    ]);
  });

  it('refuses more rules than a set may hold', () => {
    const rules = Array.from({ length: MAX_RULES_PER_SET + 1 }, () => rule());
    expect(issuesOf({ ...base(), rules })).toContain('RULE_SET_TOO_MANY@rules');
  });

  it('refuses a base currency other than the ledger currency', () => {
    expect(issuesOf({ ...base(), base_currency: 'SEK' })).toContain(
      'BASE_CURRENCY@base_currency',
    );
    expect(issuesOf({ ...base(), base_currency: 5 })).toContain(
      'BASE_CURRENCY@base_currency',
    );
    expect(issuesOf({ ...base(), base_currency: 'eur' })).toEqual([]);
  });

  it.each([
    ['multiplier', '0', 'MULTIPLIER'],
    ['multiplier', '1000.0001', 'MULTIPLIER'],
    ['multiplier', '2.00001', 'MULTIPLIER'],
    ['multiplier', 2, 'MULTIPLIER'],
    ['multiplier', '-2', 'MULTIPLIER'],
    ['multiplier', '2e1', 'MULTIPLIER'],
    ['fx_rate', '0', 'FX_RATE'],
    ['fx_rate', '11,05', 'FX_RATE'],
    ['fx_rate', '100000.1', 'FX_RATE'],
    ['round_step', '0', 'ROUND_STEP'],
    ['round_step', '0.005', 'ROUND_STEP'],
    ['round_step', '1001', 'ROUND_STEP'],
    ['round_mode', 'down', 'ROUND_MODE'],
    ['round_mode', undefined, 'ROUND_MODE'],
  ])('refuses rule field %s = %p with %s', (field, value, code) => {
    // Rule 0 of the defaults is the SEK rule.
    expect(issuesOf(withRule(0, { [field]: value }))).toEqual([
      `${code}@rules.0.${field}`,
    ]);
  });

  it('refuses a currency that is not three letters', () => {
    for (const currency of ['SE', 'SEKK', 'S3K', '', 5, null]) {
      expect(issuesOf(withRule(1, { currency }))).toContain(
        'RULE_CURRENCY@rules.1.currency',
      );
    }
  });

  it('refuses an unknown scope and a wrong scope_ref', () => {
    expect(issuesOf(withRule(0, { scope: 'CATEGORY' }))).toContain(
      'RULE_SCOPE@rules.0.scope',
    );
    expect(
      issuesOf(withRule(0, { scope: 'ORIGIN', scope_ref: 'nike' })),
    ).toContain('RULE_SCOPE_REF@rules.0.scope_ref');
    expect(
      issuesOf(withRule(0, { scope: 'ORIGIN', scope_ref: null })),
    ).toContain('RULE_SCOPE_REF@rules.0.scope_ref');
    // A GLOBAL rule carries no scope_ref.
    expect(issuesOf(withRule(0, { scope_ref: 'roly' }))).toContain(
      'RULE_SCOPE_REF@rules.0.scope_ref',
    );
  });

  it('refuses two rules of the same currency and scope', () => {
    const set = base();
    set.rules.push(rule({ multiplier: '3' }));
    expect(issuesOf(set)).toEqual(['RULE_DUPLICATE@rules.2']);
    const origins = base();
    origins.rules.push(
      rule({ scope: 'ORIGIN', scope_ref: 'roly' }),
      rule({ scope: 'ORIGIN', scope_ref: 'roly', multiplier: '4' }),
    );
    expect(issuesOf(origins)).toEqual(['RULE_DUPLICATE@rules.3']);
  });

  it('refuses an ORIGIN rule of a currency without a GLOBAL rule', () => {
    const set = base();
    set.rules.push(
      rule({
        currency: 'NOK',
        scope: 'ORIGIN',
        scope_ref: 'roly',
        round_step: '1',
      }),
    );
    expect(issuesOf(set)).toEqual(['RULE_GLOBAL_MISSING@rules.2']);
  });

  it('reports a GLOBAL rule with a wrong number for that number only', () => {
    const set = base();
    set.rules[0].multiplier = 'x';
    set.rules.push(rule({ scope: 'ORIGIN', scope_ref: 'roly' }));
    expect(issuesOf(set)).toEqual(['MULTIPLIER@rules.0.multiplier']);
  });

  it('refuses a set without a GLOBAL rule for the store currency', () => {
    expect(issuesOf(base(), { store_currency: 'NOK', applied: null })).toEqual([
      'RULE_STORE_CURRENCY@rules',
    ]);
    expect(issuesOf(base(), { store_currency: '', applied: null })).toEqual([
      'RULE_STORE_CURRENCY@rules',
    ]);
    // The EUR store is served by the EUR rule of the defaults.
    expect(issuesOf(base(), { store_currency: 'EUR', applied: null })).toEqual(
      [],
    );
    // The EUR rule alone does not serve a SEK store.
    const set = { ...base(), rules: [base().rules[1]] };
    expect(issuesOf(set)).toEqual(['RULE_STORE_CURRENCY@rules']);
  });

  it('refuses a rate other than 1 on a rule in the base currency', () => {
    expect(issuesOf(withRule(1, { fx_rate: '1.01' }))).toEqual([
      'RULE_BASE_FX@rules.1.fx_rate',
    ]);
    expect(issuesOf(withRule(1, { fx_rate: '1.000000' }))).toEqual([]);
  });

  it('ties the round step to the band step: SEK 1, EUR 0.05', () => {
    for (const step of ['1', '2', '5', '10', '100']) {
      expect(issuesOf(withRule(0, { round_step: step }))).toEqual([]);
    }
    for (const step of ['0.5', '0.01', '1.5', '0.99']) {
      expect(issuesOf(withRule(0, { round_step: step }))).toEqual([
        'ROUND_STEP_BAND@rules.0.round_step',
      ]);
    }
    for (const step of ['0.05', '0.1', '0.5', '1', '2.55']) {
      expect(issuesOf(withRule(1, { round_step: step }))).toEqual([]);
    }
    for (const step of ['0.01', '0.02', '0.99', '0.07']) {
      expect(issuesOf(withRule(1, { round_step: step }))).toEqual([
        'ROUND_STEP_BAND@rules.1.round_step',
      ]);
    }
    // Any other currency has a band step of 0.01: every step fits.
    const set = base();
    set.rules.push(rule({ currency: 'NOK', round_step: '0.01' }));
    expect(issuesOf(set)).toEqual([]);
  });

  it('refuses a date that is not a calendar day', () => {
    for (const day of [
      '2026-02-30',
      '2026-13-01',
      '26-12-08',
      '2026-12-8',
      20261208,
      '',
    ]) {
      expect(issuesOf(withRule(0, { fx_set_at: day }))).toEqual([
        'FX_SET_AT@rules.0.fx_set_at',
      ]);
    }
    expect(issuesOf(withRule(0, { fx_set_at: '2026-12-08' }))).toEqual([]);
    expect(issuesOf(withRule(0, { fx_set_at: '2028-02-29' }))).toEqual([]);
    expect(issuesOf(withRule(0, { fx_set_at: undefined }))).toEqual([]);
  });

  it.each([
    ['zero_price', 'show', 'ZERO_PRICE'],
    ['zero_price', undefined, 'ZERO_PRICE'],
    ['manual_prices', 'ask', 'MANUAL_PRICES'],
    ['update_mode', 'nightly', 'UPDATE_MODE'],
    ['hold_pct', 0, 'HOLD_PCT'],
    ['hold_pct', 101, 'HOLD_PCT'],
    ['hold_pct', 15.5, 'HOLD_PCT'],
    ['hold_pct', '15', 'HOLD_PCT'],
    ['allow_below_cost', 'no', 'ALLOW_BELOW_COST'],
    ['allow_below_cost', undefined, 'ALLOW_BELOW_COST'],
    ['fx_reminder_days', 6, 'FX_REMINDER_DAYS'],
    ['fx_reminder_days', 731, 'FX_REMINDER_DAYS'],
    ['fx_reminder_days', 30.5, 'FX_REMINDER_DAYS'],
  ])('refuses policy %s = %p with %s', (field, value, code) => {
    expect(issuesOf(withPolicy({ [field]: value }))).toEqual([
      `${code}@policy.${field}`,
    ]);
  });

  it('accepts the limits of the policy numbers', () => {
    expect(issuesOf(withPolicy({ hold_pct: 1 }))).toEqual([]);
    expect(issuesOf(withPolicy({ hold_pct: 100 }))).toEqual([]);
    expect(issuesOf(withPolicy({ fx_reminder_days: 7 }))).toEqual([]);
    expect(issuesOf(withPolicy({ fx_reminder_days: 730 }))).toEqual([]);
  });

  it('reports every issue of a body at once, with known codes only', () => {
    const raw = {
      base_currency: 'USD',
      rules: [
        {
          ...rule(),
          multiplier: 'x',
          fx_rate: 'y',
          round_step: 'z',
          round_mode: 'q',
        },
        rule({ currency: 'EUR', fx_rate: '2', round_step: '0.05' }),
      ],
      policy: { ...DEFAULT_RULE_SET.policy, hold_pct: 0, zero_price: 'x' },
    };
    const result = validateRuleSet(raw, SEK);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.map((i) => `${i.code}@${i.path}`)).toEqual([
      'BASE_CURRENCY@base_currency',
      'MULTIPLIER@rules.0.multiplier',
      'FX_RATE@rules.0.fx_rate',
      'ROUND_STEP@rules.0.round_step',
      'ROUND_MODE@rules.0.round_mode',
      'RULE_BASE_FX@rules.1.fx_rate',
      'ZERO_PRICE@policy.zero_price',
      'HOLD_PCT@policy.hold_pct',
    ]);
    for (const issue of result.issues) {
      expect(RULE_SET_ISSUE_CODES).toContain(issue.code);
    }
  });

  it('never repeats a value that was sent in an issue', () => {
    const raw = withRule(0, { multiplier: '987654.321', fx_rate: 'secret-42' });
    const text = JSON.stringify(validateRuleSet(raw, SEK));
    expect(text).not.toContain('987654');
    expect(text).not.toContain('secret-42');
  });
});

describe('validateRuleSet: warnings that need a confirmation', () => {
  const warningsOf = (raw: unknown, applied: RuleSet | null = null) => {
    const result = validateRuleSet(raw, { store_currency: 'SEK', applied });
    expect(result.ok).toBe(true);
    return result.ok ? result.warnings : [];
  };

  it('BELOW_ONE: a multiplier under 1, not at 1', () => {
    expect(warningsOf(withRule(0, { multiplier: '0.9999' }))).toEqual([
      'BELOW_ONE',
    ]);
    expect(warningsOf(withRule(0, { multiplier: '1' }))).toEqual([]);
    expect(warningsOf(withRule(1, { multiplier: '0.5' }))).toEqual([
      'BELOW_ONE',
    ]);
  });

  it('FX_RANGE: a SEK rate outside 8 to 16, the bounds included', () => {
    expect(warningsOf(withRule(0, { fx_rate: '8' }))).toEqual([]);
    expect(warningsOf(withRule(0, { fx_rate: '16' }))).toEqual([]);
    expect(warningsOf(withRule(0, { fx_rate: '7.999999' }))).toEqual([
      'FX_RANGE',
    ]);
    expect(warningsOf(withRule(0, { fx_rate: '16.000001' }))).toEqual([
      'FX_RANGE',
    ]);
    // The typing slip of the design: 110.5 for 11.05.
    expect(warningsOf(withRule(0, { fx_rate: '110.5' }))).toEqual(['FX_RANGE']);
  });

  it('FACTOR_JUMP: multiplier x rate moves more than 25 % against the applied set', () => {
    const applied = base();
    // 2 x 11.05 = 22.1. Exactly +25 % = 27.625 (2.5 x 11.05): no warning.
    expect(warningsOf(withRule(0, { multiplier: '2.5' }), applied)).toEqual([]);
    expect(warningsOf(withRule(0, { multiplier: '2.5001' }), applied)).toEqual([
      'FACTOR_JUMP',
    ]);
    // Exactly -25 % = 16.575 (1.5 x 11.05).
    expect(warningsOf(withRule(0, { multiplier: '1.5' }), applied)).toEqual([]);
    expect(warningsOf(withRule(0, { multiplier: '1.4999' }), applied)).toEqual([
      'FACTOR_JUMP',
    ]);
    // The rate moves it as well.
    expect(warningsOf(withRule(0, { fx_rate: '13.82' }), applied)).toEqual([
      'FACTOR_JUMP',
    ]);
    // Nothing to compare with: no warning.
    expect(warningsOf(withRule(0, { multiplier: '9' }), null)).toEqual([]);
  });

  it('FACTOR_JUMP: a new ORIGIN rule is compared with the GLOBAL rule it replaces', () => {
    const next = base();
    next.rules.push(
      rule({ scope: 'ORIGIN', scope_ref: 'stamina', multiplier: '3' }),
    );
    expect(warningsOf(next, base())).toEqual(['FACTOR_JUMP']);
    const mild = base();
    mild.rules.push(
      rule({ scope: 'ORIGIN', scope_ref: 'stamina', multiplier: '2.2' }),
    );
    expect(warningsOf(mild, base())).toEqual([]);
    // A currency the applied set does not have is not compared.
    const added = base();
    added.rules.push(rule({ currency: 'NOK', multiplier: '50' }));
    expect(warningsOf(added, base())).toEqual([]);
  });

  it('answers each warning once, in list order', () => {
    const next = base();
    next.rules[0] = rule({ multiplier: '0.5', fx_rate: '110.5' });
    next.rules[1] = rule({
      currency: 'EUR',
      multiplier: '0.2',
      fx_rate: '1',
      round_step: '0.05',
    });
    expect(warningsOf(next, base())).toEqual([
      'BELOW_ONE',
      'FACTOR_JUMP',
      'FX_RANGE',
    ]);
  });
});

describe('parseRuleSet: lenient reader of a stored set', () => {
  it('reads back what the validator answered', () => {
    const saved = validateRuleSet(base(), SEK);
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    const stored = JSON.parse(JSON.stringify(saved.rule_set)) as unknown;
    expect(parseRuleSet(stored)).toEqual(saved.rule_set);
  });

  it('needs no store currency', () => {
    const set = { ...base(), rules: [base().rules[1]] };
    expect(parseRuleSet(set)?.rules).toHaveLength(1);
  });

  it('a stored set must carry v and base_currency', () => {
    const { rules, policy } = base();
    expect(parseRuleSet({ rules, policy })).toBeNull();
    expect(parseRuleSet({ v: 1, rules, policy })).toBeNull();
    expect(
      parseRuleSet({ v: 2, base_currency: 'EUR', rules, policy }),
    ).toBeNull();
  });

  it.each([
    ['a broken multiplier', withRule(0, { multiplier: '2,0' })],
    ['a number instead of text', withRule(0, { fx_rate: 11.05 })],
    ['an unknown round mode', withRule(1, { round_mode: 'floor' })],
    ['a step off the band grid', withRule(0, { round_step: '0.5' })],
    ['a base-currency rate other than 1', withRule(1, { fx_rate: '1.1' })],
    ['a broken policy', withPolicy({ hold_pct: 0 })],
    ['a missing policy field', withPolicy({ manual_prices: undefined })],
    ['an unknown scope', withRule(0, { scope: 'MODEL' })],
  ])('a set with %s prices nothing', (_name, raw) => {
    expect(parseRuleSet(raw)).toBeNull();
  });

  it('a duplicate rule or an ORIGIN rule without its GLOBAL rule prices nothing', () => {
    const twice = base();
    twice.rules.push(rule());
    expect(parseRuleSet(twice)).toBeNull();
    const orphan = base();
    orphan.rules.push(
      rule({ currency: 'NOK', scope: 'ORIGIN', scope_ref: 'roly' }),
    );
    expect(parseRuleSet(orphan)).toBeNull();
  });
});

describe('chooseRules: the rules of one model', () => {
  const set = (): RuleSet => {
    const s = base();
    s.rules.push(
      rule({
        scope: 'ORIGIN',
        scope_ref: 'stamina',
        multiplier: '3',
        fx_rate: '11.6',
        round_step: '5',
      }),
      rule({
        currency: 'EUR',
        scope: 'ORIGIN',
        scope_ref: 'roly',
        multiplier: '2.2',
        fx_rate: '1',
        round_step: '0.05',
      }),
    );
    return s;
  };

  it('null origin: the GLOBAL rules', () => {
    expect(chooseRules(set(), 'SEK', null)).toEqual({
      rule: {
        multiplier: '2',
        fx_rate: '11.05',
        round_step: '1',
        round_mode: 'up',
      },
      alt: [
        {
          currency: 'EUR',
          rule: {
            multiplier: '2.5',
            fx_rate: '1',
            round_step: '0.05',
            round_mode: 'up',
          },
        },
      ],
    });
  });

  it('the ORIGIN rule of the model wins, per currency', () => {
    const stamina = chooseRules(set(), 'SEK', 'stamina');
    expect(stamina?.rule.multiplier).toBe('3');
    expect(stamina?.rule.fx_rate).toBe('11.6');
    expect(stamina?.alt[0].rule.multiplier).toBe('2.5');
    const roly = chooseRules(set(), 'SEK', 'roly');
    expect(roly?.rule.multiplier).toBe('2');
    expect(roly?.alt[0].rule.multiplier).toBe('2.2');
  });

  it('an unknown origin gets the GLOBAL rules; case and spaces do not matter', () => {
    expect(chooseRules(set(), 'SEK', 'nike')?.rule.multiplier).toBe('2');
    expect(chooseRules(set(), 'SEK', '')?.rule.multiplier).toBe('2');
    expect(chooseRules(set(), ' sek ', ' Stamina ')?.rule.multiplier).toBe('3');
  });

  it('the rule order in the set does not matter', () => {
    const s = set();
    s.rules.reverse();
    expect(chooseRules(s, 'SEK', 'stamina')).toEqual(
      chooseRules(set(), 'SEK', 'stamina'),
    );
  });

  it('the store currency decides which rule is the main one', () => {
    const eur = chooseRules(set(), 'EUR', 'roly');
    expect(eur?.rule.multiplier).toBe('2.2');
    expect(eur?.alt.map((a) => a.currency)).toEqual(['SEK']);
  });

  it('null when the store currency has no rule', () => {
    expect(chooseRules(set(), 'NOK', null)).toBeNull();
    expect(chooseRules(set(), '', null)).toBeNull();
    expect(chooseRules({ ...base(), rules: [] }, 'SEK', null)).toBeNull();
  });

  it('the chosen rule holds the four rule fields only and prices with the shared function', () => {
    const chosen = chooseRules(set(), 'SEK', null);
    expect(Object.keys(chosen?.rule ?? {}).sort()).toEqual([
      'fx_rate',
      'multiplier',
      'round_mode',
      'round_step',
    ]);
    // Hand table of the design (14.3): 3.13 -> 70, 1.06 -> 2.65 EUR.
    expect(salePrice('3.13', chosen!.rule)).toBe('70.00');
    expect(salePrice('1.06', chosen!.alt[0].rule)).toBe('2.65');
  });
});

describe('ruleSetFingerprint', () => {
  it('is a sha256 in lower-case hex', () => {
    expect(ruleSetFingerprint(base())).toMatch(/^[0-9a-f]{64}$/);
  });

  it('ignores the order of the rules and trailing zeros', () => {
    const a = base();
    const b = base();
    b.rules.reverse();
    // After the reverse the SEK rule is the second one.
    b.rules[1].multiplier = '2.0000';
    b.rules[1].fx_rate = '11.050';
    expect(ruleSetFingerprint(b)).toBe(ruleSetFingerprint(a));
  });

  it('equals the fingerprint of the normalized set', () => {
    const saved = validateRuleSet(base(), SEK);
    expect(saved.ok && ruleSetFingerprint(saved.rule_set)).toBe(
      ruleSetFingerprint(base()),
    );
  });

  it.each([
    ['a multiplier', (s: RuleSet) => (s.rules[0].multiplier = '2.1')],
    ['a rate', (s: RuleSet) => (s.rules[0].fx_rate = '11.6')],
    ['a step', (s: RuleSet) => (s.rules[0].round_step = '5')],
    ['a mode', (s: RuleSet) => (s.rules[0].round_mode = 'nearest')],
    ['the rate day', (s: RuleSet) => (s.rules[0].fx_set_at = '2026-12-08')],
    ['the hold limit', (s: RuleSet) => (s.policy.hold_pct = 20)],
    [
      'the manual policy',
      (s: RuleSet) => (s.policy.manual_prices = 'overwrite'),
    ],
    ['below cost', (s: RuleSet) => (s.policy.allow_below_cost = true)],
    [
      'one more rule',
      (s: RuleSet) =>
        s.rules.push(rule({ scope: 'ORIGIN', scope_ref: 'roly' })),
    ],
  ])('changes with %s', (_name, change) => {
    const changed = base();
    change(changed);
    expect(ruleSetFingerprint(changed)).not.toBe(ruleSetFingerprint(base()));
  });
});

describe('predictedChangePct', () => {
  const withSek = (over: Partial<RuleSetRule>): RuleSet => {
    const s = base();
    s.rules[0] = rule(over);
    return s;
  };

  it('is the change of multiplier x rate, two places', () => {
    // 11.60 / 11.05 = 1.049773...
    expect(
      predictedChangePct(withSek({ fx_rate: '11.6' }), base(), 'SEK'),
    ).toBe('4.98');
    expect(
      predictedChangePct(base(), withSek({ fx_rate: '11.6' }), 'SEK'),
    ).toBe('-4.74');
    expect(predictedChangePct(base(), base(), 'SEK')).toBe('0.00');
    // 2.5 x 11.05 / (2 x 11.05) = 1.25.
    expect(
      predictedChangePct(withSek({ multiplier: '2.5' }), base(), 'sek'),
    ).toBe('25.00');
    expect(
      predictedChangePct(withSek({ multiplier: '1' }), base(), 'SEK'),
    ).toBe('-50.00');
  });

  it('reads the GLOBAL rule only', () => {
    const next = base();
    next.rules.push(
      rule({ scope: 'ORIGIN', scope_ref: 'roly', multiplier: '9' }),
    );
    expect(predictedChangePct(next, base(), 'SEK')).toBe('0.00');
  });

  it('null when either set has no GLOBAL rule for the currency', () => {
    expect(predictedChangePct(base(), base(), 'NOK')).toBeNull();
    expect(
      predictedChangePct(
        base(),
        { ...base(), rules: [base().rules[1]] },
        'SEK',
      ),
    ).toBeNull();
  });
});
