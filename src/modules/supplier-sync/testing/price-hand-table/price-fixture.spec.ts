import { readFileSync } from 'fs';
import { join } from 'path';
import { Prisma } from '@prisma/client';
import {
  bandUnitPrice,
  DEFAULT_QUOTE_TIERS,
} from '@multi-stores/core/quote-bands';
import {
  salePrice,
  subtractMoney,
  validatePriceRule,
} from '@multi-stores/core/supplier-price';
import {
  DEFAULT_RULE_SET,
  SALE_PRICE_LIMIT,
  SUPPLIER_PRICE_STATES,
} from '../../pricing/pricing.constants';
import type { PriceRule } from '../../pricing/pricing.types';
import { loadPilotLedger } from '../pilot-seed.mockspec';
import { PILOT_EXPECTED } from '../pilot-roly.mockspec';
import {
  addPilotRuleSet,
  expectedPilotPrices,
  loadPilotPrices,
  loadPriceExpected,
  PILOT_RULE_KEYS,
  pilotLedgerPrices,
  pilotNormalizedPrices,
  pilotPriceRows,
  pilotRuleSet,
  seedPilotPrices,
  setPilotBase,
  type OutletMode,
} from '../price-seed.mockspec';

/*
 * Sanity of the pilot price fixture and of the independent hand table
 * (plans/namez-business/PHASE3-DESIGN.md, sections 14.3 and 14.5). No
 * database. The generator (pilot-30/gen-prices.mjs) and the derivation
 * (derive.py) are run by hand; this spec only reads their outputs.
 *
 * Direction of every comparison with product code: expected.json is the
 * reference. It was derived without the shared price function; where this
 * spec calls that function, the FUNCTION is being checked against the file,
 * never the file against the function. A mismatch means the function, the
 * rule constant or a row is wrong, and expected.json is then re-derived by
 * hand (README.md), not regenerated from the function.
 *
 * INVENTED DATA: every amount here is a test value.
 */

const prices = loadPilotPrices();
const expected = loadPriceExpected();
const ledger = loadPilotLedger();
const MODES: OutletMode[] = ['outlet_excluded', 'outlet_included'];

// -- Exact helpers of this spec (integers only) --------------------------------

/** Decimal text -> integer of 10^-places. Refuses anything else. */
function scaled(text: string, places: number): bigint {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text);
  if (!m || (m[3] ?? '').length > places) {
    throw new Error(`not a decimal with at most ${places} places`);
  }
  const n = BigInt(m[2] + (m[3] ?? '').padEnd(places, '0'));
  return m[1] ? -n : n;
}
const cents = (text: string) => scaled(text, 2);

/**
 * True when `price` is THE result of rounding base x multiplier x rate up
 * to the step: a whole number of steps, not below the exact product, and
 * less than one step above it. A verification by two inequalities, not a
 * second way of computing the price.
 */
function isRoundedUp(base: string, rule: PriceRule, price: string): boolean {
  // base 10^-4, multiplier 10^-4, rate 10^-6: the product is in 10^-14.
  const exact =
    scaled(base, 4) * scaled(rule.multiplier, 4) * scaled(rule.fx_rate, 6);
  const step = scaled(rule.round_step, 2);
  const p = cents(price);
  const lift = 10n ** 12n;
  return (
    p > 0n && p % step === 0n && p * lift >= exact && (p - step) * lift < exact
  );
}

// The table of the design, section 14.3, typed from the document:
// base, SEK, exact SEK, EUR, exact EUR.
const DESIGN_TABLE: [string, string, string, string, string][] = [
  ['3.13', '70', '69.173', '7.85', '7.825'],
  ['3.40', '76', '75.14', '8.50', '8.50'],
  ['1.00', '23', '22.1', '2.50', '2.50'],
  ['10.00', '221', '221', '25.00', '25.00'],
  ['2.00', '45', '44.2', '5.00', '5.00'],
  ['20.00', '442', '442', '50.00', '50.00'],
  ['0.95', '21', '20.995', '2.40', '2.375'],
  ['4.5248', '100', '99.99808', '11.35', '11.312'],
  ['4.5249', '101', '100.00029', '11.35', '11.31225'],
  ['21.50', '476', '475.15', '53.75', '53.75'],
  ['100.00', '2210', '2210', '250.00', '250.00'],
  ['0.01', '1', '0.221', '0.05', '0.025'],
  ['7.69', '170', '169.949', '19.25', '19.225'],
  ['1.06', '24', '23.426', '2.65', '2.65'],
  ['1.62', '36', '35.802', '4.05', '4.05'],
  ['3.24', '72', '71.604', '8.10', '8.10'],
];

describe('pilot price fixture', () => {
  const variantSkus = new Set(ledger.variants.map((v) => v.supplier_sku));
  const rowsBySku = new Map<string, Record<string, unknown>>();
  for (const row of prices.rows) rowsBySku.set(String(row.Productcode), row);

  it('is labelled as invented data in the documented shapes', () => {
    for (const file of [prices, expected]) {
      expect(file.notice).toMatch(/INVENTED DATA/);
      expect(file.source).toBe('documented');
      expect(file.compared_with_real_data).toBe(false);
    }
  });

  it('holds at most one row per item code, all but one for a pilot variant', () => {
    expect(rowsBySku.size).toBe(prices.rows.length);
    const strangers = [...rowsBySku.keys()].filter((s) => !variantSkus.has(s));
    expect(strangers).toEqual([prices.cases.price_row_without_variant]);
    expect(prices.counts.rows).toBe(prices.rows.length);
    expect(prices.counts.variants).toBe(ledger.variants.length);
    expect(prices.rows.length).toBe(
      ledger.variants.length - prices.cases.no_price_row_skus.length + 1,
    );
  });

  it('follows the ledger: model, size, colour and the outlet flag of each row', () => {
    for (const v of ledger.variants) {
      const row = rowsBySku.get(v.supplier_sku);
      if (!row) continue;
      expect([v.supplier_sku, row.Model, row.Size, row.Color]).toEqual([
        v.supplier_sku,
        v.model_code,
        v.size_code,
        v.color_code,
      ]);
      expect([v.supplier_sku, row.Outlet]).toEqual([
        v.supplier_sku,
        v.raw.outlet === true ? '1' : '0',
      ]);
    }
    expect(prices.counts.rows_outlet).toBe(
      ledger.variants.filter((v) => v.raw.outlet === true).length,
    );
  });

  it('holds every case of the design (14.5)', () => {
    const c = prices.cases;
    const rowsOf = (model: string) =>
      prices.rows.filter((r) => r.Model === model);
    // Roly: box, pack and unit of the three lists, as numbers.
    const roly = rowsOf(c.model_example)[0];
    for (const tier of ['box', 'pack', 'unit']) {
      for (const list of ['', '_conf', '_pvp']) {
        expect(typeof roly[`price_${tier}${list}`]).toBe('number');
      }
    }
    // Pack and unit tiers that differ from each other and from the box.
    const wide = rowsOf(c.wide_tiers_model)[0];
    expect(
      new Set([wide.price_box, wide.price_pack, wide.price_unit]).size,
    ).toBe(3);
    // Stamina, fixed list for the account; ranges for the confidential list.
    expect(c.stamina_fixed_models.length).toBeGreaterThan(0);
    for (const model of c.stamina_fixed_models) {
      for (const row of rowsOf(model)) {
        expect(row.Type).toBe('FIXED');
        expect(typeof row.price_box).toBe('string');
        expect(row.price_1).toBeUndefined();
        expect(row.price_box_conf).toBeUndefined();
        expect(typeof row.price_1_conf).toBe('string');
      }
    }
    // Stamina, range list.
    expect(c.stamina_range_models.length).toBeGreaterThan(0);
    for (const model of c.stamina_range_models) {
      for (const row of rowsOf(model)) {
        expect(row.Type).toBe('RANGE');
        expect(typeof row.price_1).toBe('string');
        expect(row.price_box).toBeUndefined();
        expect(typeof row.limit_1).toBe('string');
      }
    }
    const two = rowsOf(c.stamina_two_ranges_model)[0];
    expect(two.price_2_conf).toBeDefined();
    expect(two.price_3_conf).toBeUndefined();
    // A zero price, a variant without a row, a row in another currency, a
    // price that is not a number.
    expect(c.zero_price_skus.length).toBeGreaterThan(0);
    for (const sku of c.zero_price_skus) {
      expect(rowsBySku.get(sku)!.price_box_conf).toBe(0);
    }
    expect(c.no_price_row_skus.length).toBeGreaterThan(0);
    for (const sku of c.no_price_row_skus) {
      expect(variantSkus.has(sku)).toBe(true);
      expect(rowsBySku.has(sku)).toBe(false);
    }
    expect(c.non_eur_skus).toHaveLength(1);
    expect(rowsBySku.get(c.non_eur_skus[0])!.Currency).toBe('USD');
    expect(c.unparsed_price_skus).toHaveLength(1);
    expect(rowsBySku.get(c.unparsed_price_skus[0])!.price_box_conf).toBe('n/a');
    // Every other row is in EUR.
    expect(prices.rows.filter((r) => r.Currency !== 'EUR')).toHaveLength(1);
    // A whole model without a row, and a whole model of zero prices.
    expect(rowsOf(c.model_without_rows)).toHaveLength(0);
    expect(
      ledger.variants.filter((v) => v.model_code === c.model_without_rows)
        .length,
    ).toBeGreaterThan(1);
    expect(rowsOf(c.model_all_zero).length).toBeGreaterThan(1);
    expect(rowsOf(c.model_all_zero).every((r) => r.price_box_conf === 0)).toBe(
      true,
    );
    // Bases with four decimals, as a number and as text.
    const fourPlaces = prices.rows
      .map((r) => r.price_box_conf ?? r.price_1_conf)
      .filter((a) => /\.\d{3}[1-9]$/.test(String(a)));
    expect(fourPlaces.some((a) => typeof a === 'number')).toBe(true);
    expect(fourPlaces.some((a) => typeof a === 'string')).toBe(true);
    // Every pilot model but the one without rows has rows.
    const withRows = new Set(prices.rows.map((r) => r.Model));
    expect(
      ledger.models
        .map((m) => m.supplier_code)
        .filter((code) => !withRows.has(code)),
    ).toEqual([c.model_without_rows]);
  });

  it('is read by the connector as the independent reader read it', () => {
    const read = pilotLedgerPrices();
    expect(read.size).toBe(ledger.variants.length);
    const states: Record<string, number> = {};
    for (const v of ledger.variants) {
      const got = read.get(v.supplier_sku)!;
      const want = expected.pilot.variants[v.supplier_sku];
      states[got.state] = (states[got.state] ?? 0) + 1;
      expect([v.supplier_sku, got.state]).toEqual([
        v.supplier_sku,
        want.price_state,
      ]);
      // The base of a priced variant, to the character.
      if (want.price_state === 'ok') {
        expect([v.supplier_sku, got.base]).toEqual([v.supplier_sku, want.base]);
      } else {
        expect([v.supplier_sku, want.base]).toEqual([v.supplier_sku, null]);
      }
      expect([v.supplier_sku, want.outlet]).toEqual([
        v.supplier_sku,
        v.raw.outlet === true,
      ]);
      expect(want.model_code).toBe(v.model_code);
    }
    expect(Object.keys(expected.pilot.variants)).toHaveLength(
      ledger.variants.length,
    );
    for (const state of SUPPLIER_PRICE_STATES) {
      expect([state, states[state] ?? 0]).toEqual([
        state,
        expected.pilot.counts.by_price_state[state],
      ]);
      // Every state word of the connector occurs in the pilot.
      expect(states[state] ?? 0).toBeGreaterThan(0);
    }
    expect(expected.pilot.counts.variants_priced).toBe(states.ok);
    expect(expected.pilot.counts.outlet_variants).toBe(
      prices.counts.rows_outlet,
    );
  });

  it('stores what a run stores: no amount for another currency, cost at or below the base', () => {
    const read = pilotLedgerPrices();
    const c = prices.cases;
    let equal = 0;
    for (const p of read.values()) {
      if (p.state === 'currency') {
        expect([p.cost, p.base, p.detail, p.currency]).toEqual([
          null,
          null,
          null,
          'USD',
        ]);
        continue;
      }
      expect(p.currency).toBe('EUR');
      if (p.state === 'empty') {
        expect([p.cost, p.base, p.detail]).toEqual([null, null, null]);
        continue;
      }
      expect(p.detail).not.toBeNull();
      if (p.state !== 'ok') continue;
      // The account never pays more than the confidential list.
      expect(scaled(p.cost!, 4) <= scaled(p.base!, 4)).toBe(true);
      expect(scaled(p.cost!, 4) > 0n).toBe(true);
      if (p.cost === p.base) equal += 1;
    }
    // Only the no-discount model has cost = base.
    expect(equal).toBe(
      ledger.variants.filter((v) => v.model_code === c.no_discount_model)
        .length,
    );
    // The zero rows keep a base of zero and the state word.
    for (const sku of c.zero_price_skus) {
      expect([read.get(sku)!.base, read.get(sku)!.state]).toEqual([
        '0',
        'zero',
      ]);
    }
    // The retail list is twice the confidential one on every readable row.
    const normalized = pilotNormalizedPrices();
    expect(normalized.shape_issues).toBe(0);
    expect(normalized.rows).toHaveLength(pilotPriceRows().length);
    for (const n of normalized.rows) {
      if (n.unparsed) continue;
      expect([n.sku, n.pvp_checked]).toEqual([n.sku, true]);
    }
    // The other settings are served too (no expected prices for them).
    const customer = pilotLedgerPrices({ base: 'customer', tier: 'unit' });
    const sku = `${c.wide_tiers_model}0101`;
    expect(customer.get(sku)!.base).toBe(customer.get(sku)!.cost);
    expect(customer.get(sku)!.base).not.toBe(read.get(sku)!.base);
  });
});

describe('pilot price detail', () => {
  it('keeps the tiers and ranges of a row, as a run stores them', () => {
    const read = pilotLedgerPrices();
    const c = prices.cases;
    const roly = read.get(`${c.wide_tiers_model}0101`)!.detail!;
    expect(roly).toMatchObject({ kind: 'fixed', pack_incr: '10' });
    expect(Object.keys(roly.customer as object).sort()).toEqual([
      'box',
      'pack',
      'unit',
    ]);
    expect(Object.keys(roly.conf as object).sort()).toEqual([
      'box',
      'pack',
      'unit',
    ]);
    const firstOf = (model: string) =>
      read.get(
        ledger.variants.find((v) => v.model_code === model)!.supplier_sku,
      )!.detail!;
    // Stamina, fixed for the account: tiers there, ranges on the trade list.
    const fixed = firstOf(c.stamina_fixed_models[0]);
    expect(fixed.kind).toBe('range');
    expect(Object.keys(fixed.customer as object).sort()).toEqual([
      'box',
      'pack',
      'unit',
    ]);
    expect(fixed.conf as unknown[]).toHaveLength(4);
    expect(fixed.limits).toEqual([100, 500, 1000]);
    // Stamina, ranges on both lists.
    const range = firstOf(c.stamina_range_models[0]);
    expect(range.customer as unknown[]).toHaveLength(4);
    expect(range.conf as unknown[]).toHaveLength(4);
    // Two ranges only: the absent ones are empty, not invented.
    const two = firstOf(c.stamina_two_ranges_model);
    expect(two.conf).toEqual(['2', '1.9', null, null]);
    expect(two.limits).toEqual([100, null, null]);
  });
});

describe('price hand table', () => {
  const table = expected.hand_table;
  const sets = expected.rule_sets;

  it('holds the rows of the design, to the character', () => {
    const design = table.filter((r) => r.in_design);
    expect(design).toHaveLength(DESIGN_TABLE.length);
    design.forEach((row, i) => {
      const [base, sek, exactSek, eur, exactEur] = DESIGN_TABLE[i];
      expect(row.base).toBe(base);
      expect(cents(row.default.SEK)).toBe(cents(sek));
      expect(row.default.EUR).toBe(eur);
      // Exact values are compared as numbers ('8.50' in the design is 8.5).
      expect(scaled(row.exact.default.SEK, 14)).toBe(scaled(exactSek, 14));
      expect(scaled(row.exact.default.EUR, 14)).toBe(scaled(exactEur, 14));
    });
    // The three bases a float gets wrong in EUR.
    expect(
      table
        .filter((r) => r.float_naive_eur !== null)
        .map((r) => [r.base, r.default.EUR, r.float_naive_eur]),
    ).toEqual([
      ['1.06', '2.65', '2.70'],
      ['1.62', '4.05', '4.10'],
      ['3.24', '8.10', '8.15'],
    ]);
  });

  it('really shows a float trap on those three rows', () => {
    for (const row of table.filter((r) => r.float_naive_eur !== null)) {
      const naive = Math.ceil((Number(row.base) * 2.5) / 0.05) * 0.05;
      expect(naive.toFixed(2)).toBe(row.float_naive_eur);
      expect(naive.toFixed(2)).not.toBe(row.default.EUR);
    }
  });

  it('is priced with the rules the code ships as its default', () => {
    const fromCode: Record<string, PriceRule> = {};
    for (const r of DEFAULT_RULE_SET.rules) {
      expect(r.scope).toBe('GLOBAL');
      fromCode[r.currency] = {
        multiplier: r.multiplier,
        fx_rate: r.fx_rate,
        round_step: r.round_step,
        round_mode: r.round_mode,
      };
    }
    expect(fromCode).toEqual(sets.default);
    expect(sets.fx_1160).toEqual({
      SEK: { ...sets.default.SEK, fx_rate: '11.60' },
      EUR: sets.default.EUR,
    });
    expect(expected.pilot.store_currency).toBe('SEK');
    for (const key of PILOT_RULE_KEYS) {
      for (const rule of Object.values(sets[key])) {
        expect(validatePriceRule(rule).ok).toBe(true);
        expect(rule.round_mode).toBe('up');
      }
    }
  });

  it('holds, for every base and rule, the one price that is the product rounded up', () => {
    let checked = 0;
    for (const row of table) {
      for (const key of PILOT_RULE_KEYS) {
        for (const [currency, rule] of Object.entries(sets[key])) {
          const price = row[key][currency];
          expect(price).toMatch(/^\d+\.\d{2}$/);
          expect([
            row.base,
            key,
            currency,
            isRoundedUp(row.base, rule, price),
          ]).toEqual([row.base, key, currency, true]);
          // The exact product of the file is the product.
          expect(scaled(row.exact[key][currency], 14)).toBe(
            scaled(row.base, 4) *
              scaled(rule.multiplier, 4) *
              scaled(rule.fx_rate, 6),
          );
          checked += 1;
        }
      }
    }
    expect(table).toHaveLength(23);
    expect(checked).toBe(23 * 2 * 2);
    expect(new Set(table.map((r) => r.base)).size).toBe(23);
  });

  it('the shared price function gives every price of the table', () => {
    for (const row of table) {
      for (const key of PILOT_RULE_KEYS) {
        for (const [currency, rule] of Object.entries(sets[key])) {
          expect([row.base, key, currency, salePrice(row.base, rule)]).toEqual([
            row.base,
            key,
            currency,
            row[key][currency],
          ]);
        }
      }
    }
  });

  it('holds the model example of the design (5.1)', () => {
    expect(expected.model_example).toEqual({
      bases: ['3.40', '3.90', '4.40'],
      targets: ['76.00', '87.00', '98.00'],
      base_price: '76.00',
      adjustments: ['0.00', '11.00', '22.00'],
    });
  });

  it('holds the band rows of the design, and the band function agrees', () => {
    expect(expected.bands.pcts).toEqual([0, 10, 20, 25, 30]);
    expect(DEFAULT_QUOTE_TIERS.map((t) => t.pct)).toEqual(expected.bands.pcts);
    const plain = expected.bands.rows.map((r) => [
      Number(r.listed),
      r.prices.map(Number),
    ]);
    expect(plain).toEqual([
      [76, [76, 69, 61, 57, 54]],
      [87, [87, 79, 70, 66, 61]],
      [221, [221, 199, 177, 166, 155]],
    ]);
    for (const row of expected.bands.rows) {
      expect(
        expected.bands.pcts.map((pct) =>
          bandUnitPrice(Number(row.listed), pct, 'SEK').toFixed(2),
        ),
      ).toEqual(row.prices);
      // Each band price is the listed price less the percentage, rounded up
      // to 1 kr: whole, not below the exact value, less than 1 kr above it.
      row.prices.forEach((price, i) => {
        const exact = cents(row.listed) * BigInt(100 - expected.bands.pcts[i]);
        const p = cents(price);
        expect(p % 100n).toBe(0n);
        expect(p * 100n >= exact && (p - 100n) * 100n < exact).toBe(true);
      });
    }
  });
});

describe('expected pilot prices', () => {
  const pilot = expected.pilot;
  const byBase = new Map(
    expected.hand_table.map((r) => [scaled(r.base, 4), r] as const),
  );
  const variantsOf = new Map<string, string[]>();
  for (const v of ledger.variants) {
    variantsOf.set(v.model_code, [
      ...(variantsOf.get(v.model_code) ?? []),
      v.supplier_sku,
    ]);
  }

  it('covers every model and variant of the pilot, in both rule sets', () => {
    expect(pilot.counts.models).toBe(ledger.models.length);
    expect(pilot.counts.variants).toBe(ledger.variants.length);
    for (const key of PILOT_RULE_KEYS) {
      expect(Object.keys(pilot.expected[key]).sort()).toEqual(
        ledger.models.map((m) => m.supplier_code).sort(),
      );
      for (const m of ledger.models) {
        expect(
          Object.keys(pilot.expected[key][m.supplier_code].variants),
        ).toEqual(variantsOf.get(m.supplier_code));
        expect(pilot.models[m.supplier_code].origin).toBe(m.origin);
      }
    }
    // The models the import writes a product for (phase 2).
    expect(pilot.counts.models_with_product).toBe(PILOT_EXPECTED.products);
    expect(
      Object.entries(pilot.models)
        .filter(([, m]) => !m.product)
        .map(([code]) => code),
    ).toEqual([...PILOT_EXPECTED.skipped]);
    expect(PILOT_EXPECTED.skipped).toContain(
      prices.cases.model_without_product,
    );
  });

  it('gives each priced variant the hand-table price of its base, and no price to the rest', () => {
    let priced = 0;
    for (const key of PILOT_RULE_KEYS) {
      for (const [code, model] of Object.entries(pilot.expected[key])) {
        for (const [sku, price] of Object.entries(model.variants)) {
          const facts = pilot.variants[sku];
          if (facts.price_state !== 'ok') {
            expect([sku, price]).toEqual([sku, { target: null, hidden: true }]);
            continue;
          }
          const row = byBase.get(scaled(facts.base!, 4))!;
          expect([code, sku, price.target]).toEqual([code, sku, row[key].SEK]);
          if (price.target === null) continue;
          expect(price.alt).toEqual({ EUR: row[key].EUR });
          expect(cents(price.target) > 0n).toBe(true);
          expect(cents(price.target) <= cents(SALE_PRICE_LIMIT)).toBe(true);
          if (key === 'default') priced += 1;
        }
      }
    }
    expect(priced).toBe(pilot.counts.variants_priced);
    expect(pilot.counts.distinct_bases).toBe(expected.hand_table.length);
  });

  it('bases each model on its lowest active price; base + adjustment is the target', () => {
    for (const key of PILOT_RULE_KEYS) {
      for (const [code, model] of Object.entries(pilot.expected[key])) {
        const targets = Object.entries(model.variants).flatMap(([sku, p]) =>
          p.target === null
            ? []
            : [
                {
                  sku,
                  cents: cents(p.target),
                  outlet: pilot.variants[sku].outlet,
                },
              ],
        );
        expect([code, model.priced]).toEqual([code, targets.length > 0]);
        for (const mode of MODES) {
          const base = model.base_price[mode];
          if (targets.length === 0) {
            expect([code, base]).toEqual([code, null]);
            continue;
          }
          const active =
            mode === 'outlet_included'
              ? targets
              : targets.filter((t) => !t.outlet);
          const pool = active.length > 0 ? active : targets;
          const low = pool.reduce(
            (min, t) => (t.cents < min ? t.cents : min),
            pool[0].cents,
          );
          expect([code, mode, cents(base!)]).toEqual([code, mode, low]);
          for (const [sku, p] of Object.entries(model.variants)) {
            if (p.target === null) continue;
            const adjustment = p.adjustment[mode];
            expect(adjustment).toMatch(/^-?\d+\.\d{2}$/);
            expect([sku, mode, cents(base!) + cents(adjustment)]).toEqual([
              sku,
              mode,
              cents(p.target),
            ]);
            // The shared subtraction gives the same adjustment.
            expect(subtractMoney(p.target, base!)).toBe(adjustment);
            // Only a left-out outlet item may sit below the base.
            if (cents(adjustment) < 0n) {
              expect([sku, mode, pilot.variants[sku].outlet]).toEqual([
                sku,
                'outlet_excluded',
                true,
              ]);
            }
          }
        }
      }
    }
    expect(pilot.counts.models_priced + pilot.counts.models_unpriced).toBe(30);
  });

  it('the shared price function prices each stored base as the file says', () => {
    // From the base text the connector stores ('3.4'), not the table's ('3.40').
    const read = pilotLedgerPrices();
    for (const key of PILOT_RULE_KEYS) {
      for (const model of Object.values(pilot.expected[key])) {
        for (const [sku, price] of Object.entries(model.variants)) {
          const p = read.get(sku)!;
          if (p.state !== 'ok') continue;
          expect([
            sku,
            key,
            salePrice(p.base!, expected.rule_sets[key].SEK),
          ]).toEqual([sku, key, price.target]);
          if (price.target === null) continue;
          expect(salePrice(p.base!, expected.rule_sets[key].EUR)).toBe(
            price.alt.EUR,
          );
        }
      }
    }
  });

  it('places the named cases', () => {
    const c = prices.cases;
    const at = expected.pilot.expected.default;
    const targetsOf = (code: string, key: 'default' | 'fx_1160' = 'default') =>
      Object.values(expected.pilot.expected[key][code].variants).map(
        (p) => p.target,
      );
    // The model example: S, M, L at 76; XXL 87; 3XL 98; two colours.
    expect(at[c.model_example].base_price).toEqual({
      outlet_excluded: '76.00',
      outlet_included: '76.00',
    });
    expect(
      Object.values(at[c.model_example].variants).map((p) =>
        p.target === null ? null : [p.target, p.adjustment.outlet_excluded],
      ),
    ).toEqual([
      ['76.00', '0.00'],
      ['76.00', '0.00'],
      ['76.00', '0.00'],
      ['87.00', '11.00'],
      ['98.00', '22.00'],
      ['76.00', '0.00'],
      ['76.00', '0.00'],
      ['76.00', '0.00'],
      ['87.00', '11.00'],
      ['98.00', '22.00'],
    ]);
    // 400 variants on eight price levels; seven after the rate change
    // (4.5248 and 4.5249 land on the same krona at 11.60).
    expect(targetsOf(c.eight_levels_model)).toHaveLength(400);
    expect([...new Set(targetsOf(c.eight_levels_model))].sort()).toEqual(
      [
        '89.00',
        '94.00',
        '100.00',
        '101.00',
        '111.00',
        '221.00',
        '442.00',
        '476.00',
      ].sort(),
    );
    expect(new Set(targetsOf(c.eight_levels_model, 'fx_1160')).size).toBe(7);
    expect(targetsOf(c.three_levels_model)).toHaveLength(160);
    expect(new Set(targetsOf(c.three_levels_model)).size).toBe(3);
    // Outlet only: no variant will be active with outlet left out, so the
    // base is the lowest price of all.
    expect(at[c.outlet_only_model].base_price).toEqual({
      outlet_excluded: '21.00',
      outlet_included: '21.00',
    });
    // Partly outlet, the outlet colour cheaper: a negative adjustment when
    // it is left out, the new base when it is kept.
    const partly = at[c.outlet_cheaper_model];
    expect(partly.base_price).toEqual({
      outlet_excluded: '45.00',
      outlet_included: '23.00',
    });
    expect(
      Object.values(partly.variants).map((p) =>
        p.target === null ? null : p.adjustment,
      ),
    ).toEqual([
      { outlet_excluded: '0.00', outlet_included: '22.00' },
      { outlet_excluded: '11.00', outlet_included: '33.00' },
      { outlet_excluded: '0.00', outlet_included: '22.00' },
      { outlet_excluded: '11.00', outlet_included: '33.00' },
      { outlet_excluded: '-22.00', outlet_included: '0.00' },
      { outlet_excluded: '-22.00', outlet_included: '0.00' },
    ]);
    // The smallest base gives one step, never zero.
    expect(at[c.limits_model].base_price.outlet_excluded).toBe('1.00');
    expect(new Set(targetsOf(c.limits_model))).toEqual(
      new Set(['1.00', '2210.00']),
    );
    // No price at all: the two unpriced models.
    for (const code of [c.model_without_rows, c.model_all_zero]) {
      expect([code, at[code].priced, at[code].base_price]).toEqual([
        code,
        false,
        { outlet_excluded: null, outlet_included: null },
      ]);
    }
    expect(pilot.counts.models_unpriced).toBe(2);
    // One hidden variant inside a priced model, for each reason.
    for (const sku of [
      c.zero_price_skus[0],
      c.no_price_row_skus[0],
      c.non_eur_skus[0],
      c.unparsed_price_skus[0],
    ]) {
      const model = at[pilot.variants[sku].model_code];
      expect([sku, model.priced, model.variants[sku]]).toEqual([
        sku,
        true,
        { target: null, hidden: true },
      ]);
    }
    // Stamina is priced from range 1 of the confidential list.
    expect(targetsOf('BO7501')).toEqual(['476.00', '476.00']);
    expect(targetsOf('BO7502')).toEqual(['221.00', '221.00']);
    expect(targetsOf('GO7008')).toEqual(['101.00', '170.00', '24.00']);
    // The rate change moves the example to 79 / 91 / 103.
    expect([...new Set(targetsOf(c.model_example, 'fx_1160'))]).toEqual([
      '79.00',
      '91.00',
      '103.00',
    ]);
  });

  it('is served per outlet choice without arithmetic', () => {
    for (const include of [false, true]) {
      const mode: OutletMode = include ? 'outlet_included' : 'outlet_excluded';
      for (const key of PILOT_RULE_KEYS) {
        const served = expectedPilotPrices(key, { include_outlet: include });
        expect(served.size).toBe(30);
        for (const [code, model] of served) {
          const file = pilot.expected[key][code];
          expect(model.base_price).toBe(file.base_price[mode]);
          expect(model.product).toBe(pilot.models[code].product);
          for (const [sku, v] of model.variants) {
            const p = file.variants[sku];
            expect([sku, v.target, v.adjustment]).toEqual([
              sku,
              p.target,
              p.target === null ? null : p.adjustment[mode],
            ]);
          }
        }
      }
    }
  });
});

describe('price seed helpers', () => {
  it('builds the two rule sets from the default set of the code', () => {
    const first = pilotRuleSet();
    expect(first).toEqual(DEFAULT_RULE_SET);
    expect(Object.isFrozen(first)).toBe(false);
    const second = pilotRuleSet('fx_1160');
    const sek = second.rules.find((r) => r.currency === 'SEK')!;
    expect(sek.fx_rate).toBe('11.60');
    sek.fx_rate = '11.05';
    expect(second).toEqual(DEFAULT_RULE_SET);
  });

  it('writes the prices onto the ledger variants of the connection, and nothing else', async () => {
    const updates: {
      where: { connection_id_supplier_sku: Record<string, string> };
      data: Record<string, unknown>;
      select: unknown;
    }[] = [];
    let transactions = 0;
    const prisma = {
      supplierVariant: {
        update: (args: (typeof updates)[number]) => {
          updates.push(args);
          return Promise.resolve({ id: 'x' });
        },
      },
      $transaction: (ops: Promise<unknown>[]) => {
        transactions += 1;
        return Promise.all(ops);
      },
    };
    const counts = await seedPilotPrices(prisma as never, {
      connectionId: 'conn-1',
    });
    expect(counts).toEqual({
      variants: ledger.variants.length,
      priced: expected.pilot.counts.variants_priced,
      by_state: expected.pilot.counts.by_price_state,
    });
    expect(updates).toHaveLength(ledger.variants.length);
    expect(transactions).toBe(Math.ceil(ledger.variants.length / 100));
    const read = pilotLedgerPrices();
    updates.forEach((u, i) => {
      const v = ledger.variants[i];
      const p = read.get(v.supplier_sku)!;
      expect(u.where).toEqual({
        connection_id_supplier_sku: {
          connection_id: 'conn-1',
          supplier_sku: v.supplier_sku,
        },
      });
      expect(Object.keys(u.data).sort()).toEqual([
        'cost_amount',
        'cost_currency',
        'price_base_amount',
        'price_detail',
        'raw',
      ]);
      expect(u.data.cost_amount).toBe(p.cost);
      expect(u.data.price_base_amount).toBe(p.base);
      expect(u.data.cost_currency).toBe(p.currency);
      expect(u.data.price_detail).toEqual(p.detail ?? Prisma.DbNull);
      // The stored facts stay; only the state word is added.
      expect(u.data.raw).toEqual({ ...v.raw, price_state: p.state });
      // Nothing private comes back from the write.
      expect(u.select).toEqual({ id: true });
    });
  });

  it('moves one base and keeps the other facts of the row', async () => {
    const calls: Record<string, unknown>[] = [];
    const prisma = {
      supplierVariant: {
        findUniqueOrThrow: () =>
          Promise.resolve({ raw: { moq: 1, price_state: 'ok' } }),
        update: (args: Record<string, unknown>) => {
          calls.push(args);
          return Promise.resolve({ id: 'x' });
        },
      },
    };
    const scope = { connectionId: 'conn-1' };
    await setPilotBase(prisma as never, scope, 'A1', { base: '5.10' });
    await setPilotBase(prisma as never, scope, 'A1', {
      base: null,
      cost: null,
      state: 'zero',
    });
    await setPilotBase(prisma as never, scope, 'A1', { base: null });
    expect(calls.map((c) => c.data)).toEqual([
      { price_base_amount: '5.10', raw: { moq: 1, price_state: 'ok' } },
      {
        price_base_amount: null,
        cost_amount: null,
        raw: { moq: 1, price_state: 'zero' },
      },
      { price_base_amount: null, raw: { moq: 1, price_state: 'empty' } },
    ]);
  });

  it('creates a rule set row with the dates its status implies', async () => {
    const rows: Record<string, unknown>[] = [];
    const prisma = {
      supplierPriceRuleSet: {
        create: ({ data }: { data: Record<string, unknown> }) => {
          rows.push(data);
          return Promise.resolve({ id: `rs-${rows.length}` });
        },
      },
    };
    const ids = [
      await addPilotRuleSet(prisma as never, {
        storeId: 'store-1',
        connectionId: 'conn-1',
      }),
      await addPilotRuleSet(prisma as never, {
        storeId: 'store-1',
        connectionId: 'conn-1',
        version: 2,
        status: 'DRAFT',
        ruleSet: pilotRuleSet('fx_1160'),
        fingerprint: 'f'.repeat(64),
      }),
    ];
    expect(ids).toEqual(['rs-1', 'rs-2']);
    expect(rows[0]).toMatchObject({
      connection_id: 'conn-1',
      store_id: 'store-1',
      version: 1,
      status: 'APPLIED',
      rules: DEFAULT_RULE_SET,
    });
    expect(rows[0].fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0].frozen_at).toBeInstanceOf(Date);
    expect(rows[0].applied_at).toBeInstanceOf(Date);
    expect(rows[1]).toMatchObject({
      version: 2,
      status: 'DRAFT',
      fingerprint: 'f'.repeat(64),
      frozen_at: null,
      applied_at: null,
    });
  });

  it('keeps the price files out of the phase 2 ledger file', () => {
    // The phase 2 fixture promises a ledger without any money key; the
    // prices live in their own two files.
    const text = readFileSync(
      join(__dirname, '..', 'pilot-30', 'pilot-30.ledger.json'),
      'utf8',
    );
    expect(/price_state|price_box|cost_amount/.test(text)).toBe(false);
  });
});
