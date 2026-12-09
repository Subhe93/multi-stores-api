/*
 * Builds the PRICE LIST of the 30-model pilot fixture (phase 3, sale prices).
 *
 * !! INVENTED DATA in the DOCUMENTED shapes !!  The row shape is the one of
 * connectors/roly/__fixtures__/documented/pricelist.documented.json: field
 * names from the supplier manual, the envelope (a root array) and the value
 * types ASSUMED. No value was ever compared with real supplier data and no
 * real price is in here: every amount below was typed for a test case.
 *
 * Input  (read only, never written): pilot-30.ledger.json (phase 2)
 * Output (next to this file):        pilot-30.prices.json
 *
 * Run by hand (Node 22), never by a build or a test:
 *   node gen-prices.mjs
 * The output is deterministic: running it twice changes nothing.
 *
 * This script does NO price arithmetic of the sale rule. It only lays out
 * supplier rows: which confidential price each variant has, the account's
 * price (the confidential one less a discount) and the pack / unit tiers.
 * The expected SALE prices are derived elsewhere, independently
 * (testing/price-hand-table/README.md).
 *
 * Amounts are integers of 1/10000 here, so nothing is rounded by a float.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ledger = JSON.parse(
  readFileSync(join(HERE, 'pilot-30.ledger.json'), 'utf8'),
);

// -- Amount helpers (integers of 1/10000) -------------------------------------

/** '3.40' -> 34000. Decimal text with at most four places. */
function units(text) {
  const m = /^(\d+)(?:\.(\d{1,4}))?$/.exec(text);
  if (!m) throw new Error(`not a decimal with at most four places: ${text}`);
  return Number(m[1]) * 10_000 + Number((m[2] ?? '').padEnd(4, '0'));
}
/** value x pct / 100, half up, in integers. */
const share = (value, pct) => Math.floor((value * pct + 50) / 100);
/** A JSON number with at most four places (the Roly rows of the manual). */
const asNumber = (u) => Number((u / 10_000).toFixed(4));
/** Text with four places (the Stamina rows of the documented fixture). */
const asText = (u) =>
  `${Math.floor(u / 10_000)}.${String(u % 10_000).padStart(4, '0')}`;

// -- The plan: one entry per pilot model --------------------------------------
//
// `conf(v, i)` answers the CONFIDENTIAL price of a variant as decimal text
// (box tier for Roly, range 1 for Stamina), or one of the words:
//   'ZERO'      a row whose confidential price is 0
//   'NO_ROW'    no row in the list
//   'USD'       a row in another currency (its amounts are those of `usd`)
//   'UNPARSED'  a row whose confidential box price is not a number
// `v` is the ledger variant, `i` its position inside the model.

const bySize = (map) => (v) => {
  if (!Object.hasOwn(map, v.size_code)) {
    throw new Error(
      `no price planned for size ${v.size_code} of ${v.model_code}`,
    );
  }
  return map[v.size_code];
};
const all = (text) => () => text;
const firstIs = (word, rest) => (_v, i) => (i === 0 ? word : rest);

/** CA1500: sixteen sizes on eight price levels (two sizes per level). */
const EIGHT_LEVELS = [
  '4.00',
  '4.25',
  '4.5248',
  '4.5249',
  '5.00',
  '10.00',
  '20.00',
  '21.50',
];
/** CQ5076: sixteen sizes on three price levels. */
const threeLevels = (v) => {
  const n = Number(v.size_code);
  return n <= 8 ? '3.40' : n <= 12 ? '3.90' : '4.40';
};

const LONG_MODEL = 'ZQABCDEFGHIJKLMNOPQRSTUVWXYZ0123';

const PLAN = {
  // The model example of the design (section 5.1): 76 / 87 / 98 kr.
  CA6424: {
    conf: bySize({
      '01': '3.40',
      '02': '3.40',
      '03': '3.40',
      40: '3.90',
      41: '4.40',
    }),
  },
  // One price for the whole model.
  CA6502: { conf: all('3.13') },
  // Two of the three bases whose EUR price a float gets wrong.
  CA6554: { conf: bySize({ '01': '1.06', '02': '1.62' }) },
  // The third float base, and a plain one.
  CA6696: { conf: bySize({ '01': '3.24', '02': '7.69' }) },
  // Outlet-only model: every row is an outlet row.
  CA0407: { conf: all('0.95') },
  // Partly outlet: the outlet colour (03) is CHEAPER than the rest, so its
  // price adjustment is negative when outlet items are left out.
  CA6532: {
    conf: (v) =>
      v.color_code === '03' ? '1.00' : v.size_code === '01' ? '2.00' : '2.50',
  },
  // 400 variants on eight price levels, two of them with four decimals.
  CA1500: {
    conf: (v) => EIGHT_LEVELS[Math.floor((Number(v.size_code) - 1) / 2)],
  },
  // The smallest and a large base in one model (limits of the adjustment).
  PO6614: { conf: bySize({ '01': '0.01', '02': '100.00' }) },
  PO6634: { conf: all('3.40') },
  // One variant with a ZERO price, the others priced.
  PO6603: { conf: firstIs('ZERO', '2.37') },
  // The import skips this model (no title): it has prices but no product.
  PO6402: { conf: all('7.69') },
  // One variant WITHOUT a row.
  PO6638: { conf: firstIs('NO_ROW', '3.90') },
  // One variant in ANOTHER CURRENCY.
  PO6609: { conf: firstIs('USD', '4.40'), usd: '4.40' },
  // A WHOLE MODEL without prices: no row at all.
  SU1070: { conf: all('NO_ROW') },
  // One variant whose confidential box price is not a number.
  SU1087: { conf: firstIs('UNPARSED', '1.00'), unparsed: '1.00' },
  // Bases that land exactly on the rounding step in SEK (221 and 442).
  SU1067: { conf: bySize({ '01': '10.00', '02': '20.00' }) },
  // No discount: the account's price equals the confidential price.
  SU1091: { conf: all('2.00'), discount: 0 },
  SU1068: { conf: bySize({ '01': '0.95', '02': '1.06', '03': '1.62' }) },
  CQ5074: { conf: bySize({ 40: '3.13', 41: '3.40' }) },
  // 160 variants on three price levels.
  CQ5076: { conf: threeLevels },
  // A whole model whose rows all hold a ZERO price.
  CQ5090: { conf: all('ZERO') },
  // Pack and unit tiers far from the box tier (10 % and 20 %).
  PA0460: { conf: all('3.24'), packIncr: 10, unitsIncr: 20 },
  PA0666: { conf: bySize({ 40: '7.69', 41: '21.50' }) },
  // The one-variant model.
  PA0001: { conf: all('3.13') },
  // Stamina, FIXED list for the account (the confidential list is ranges).
  BO7501: { conf: all('21.50'), stamina: 'fixed' },
  // Stamina, RANGE list.
  BO7502: { conf: all('10.00'), stamina: 'range' },
  // Stamina, range list, one price per colour; a base with four decimals.
  GO7008: {
    conf: (v) => ({ '01': '4.5249', '02': '7.69', '03': '1.06' })[v.color_code],
    stamina: 'range',
  },
  // Stamina, a range list with TWO ranges only (ranges 3 and 4 absent).
  MD4005: { conf: all('2.00'), stamina: 'range', ranges: 2 },
  MD4007: { conf: all('100.00'), stamina: 'fixed' },
  // The 64-character item codes.
  [LONG_MODEL]: {
    conf: (_v, i) => (i === 0 ? '3.40' : '3.90'),
    stamina: 'range',
  },
};

/** A price row whose item code no variant of the pilot has. */
const ROW_WITHOUT_VARIANT = 'ZZ00000000';
/** The account's discount on the confidential list, in percent. */
const DISCOUNT_PCT = 10;
/** Each further Stamina range is this many percent below range 1. */
const RANGE_STEPS_PCT = [0, 5, 10, 15];
const LIMITS = ['100', '500', '1000'];

// -- Rows ---------------------------------------------------------------------

const rows = [];
const cases = {
  zero_price_skus: [],
  no_price_row_skus: [],
  non_eur_skus: [],
  unparsed_price_skus: [],
};
const perModel = new Map();

for (const v of ledger.variants) {
  const plan = PLAN[v.model_code];
  if (!plan) throw new Error(`no price plan for the model ${v.model_code}`);
  const i = perModel.get(v.model_code) ?? 0;
  perModel.set(v.model_code, i + 1);

  let word = plan.conf(v, i);
  if (typeof word !== 'string') {
    throw new Error(`no price planned for ${v.supplier_sku}`);
  }
  if (word === 'NO_ROW') {
    cases.no_price_row_skus.push(v.supplier_sku);
    continue;
  }
  let currency = 'EUR';
  let unparsed = false;
  if (word === 'USD') {
    cases.non_eur_skus.push(v.supplier_sku);
    currency = 'USD';
    word = plan.usd;
  } else if (word === 'UNPARSED') {
    cases.unparsed_price_skus.push(v.supplier_sku);
    unparsed = true;
    word = plan.unparsed;
  } else if (word === 'ZERO') {
    cases.zero_price_skus.push(v.supplier_sku);
    word = '0';
  }

  const conf = units(word);
  const discount = plan.discount ?? DISCOUNT_PCT;
  const packIncr = plan.packIncr ?? 5;
  const unitsIncr = plan.unitsIncr ?? 5;
  const less = (u) => share(u, 100 - discount);
  // The manual prints these ten names with a capital.
  const head = {
    Productcode: v.supplier_sku,
    Model: v.model_code,
    Size: v.size_code,
    Color: v.color_code,
    Outlet: v.raw.outlet === true ? '1' : '0',
    Shop: 'B2B',
    Currency: currency,
    Type: plan.stamina === 'range' ? 'RANGE' : 'FIXED',
    Packincr: String(packIncr),
    Unitsincr: String(unitsIncr),
  };

  if (!plan.stamina) {
    // Roly: box, pack and unit for the account, the confidential list and
    // the retail list (twice the confidential one). Amounts as numbers.
    const pack = (u) => share(u, 100 + packIncr);
    const unit = (u) => share(u, 100 + unitsIncr);
    const box = less(conf);
    const row = {
      ...head,
      price_box: asNumber(box),
      price_pack: asNumber(pack(box)),
      price_unit: asNumber(unit(box)),
      price_box_conf: asNumber(conf),
      price_pack_conf: asNumber(pack(conf)),
      price_unit_conf: asNumber(unit(conf)),
      price_box_pvp: asNumber(conf * 2),
      price_pack_pvp: asNumber(pack(conf) * 2),
      price_unit_pvp: asNumber(unit(conf) * 2),
    };
    if (unparsed) row.price_box_conf = 'n/a';
    rows.push(row);
    continue;
  }

  // Stamina: the confidential and the retail list are always ranges, the
  // account's list is either fixed or ranges. Amounts as text.
  const count = plan.ranges ?? 4;
  const ranges = RANGE_STEPS_PCT.slice(0, count).map((pct) =>
    share(conf, 100 - pct),
  );
  const row = { ...head };
  if (plan.stamina === 'fixed') {
    const box = less(ranges[0]);
    row.price_box = asText(box);
    row.price_pack = asText(share(box, 100 + packIncr));
    row.price_unit = asText(share(box, 100 + unitsIncr));
  } else {
    ranges.forEach((u, k) => {
      row[`price_${k + 1}`] = asText(less(u));
    });
  }
  ranges.forEach((u, k) => {
    row[`price_${k + 1}_conf`] = asText(u);
  });
  ranges.forEach((u, k) => {
    row[`price_${k + 1}_pvp`] = asText(u * 2);
  });
  LIMITS.slice(0, count - 1).forEach((limit, k) => {
    row[`limit_${k + 1}`] = limit;
  });
  rows.push(row);
}

for (const code of Object.keys(PLAN)) {
  if (!perModel.has(code))
    throw new Error(`the plan names ${code}, the pilot does not`);
}

rows.push({
  Productcode: ROW_WITHOUT_VARIANT,
  Model: 'ZZ0000',
  Size: '00',
  Color: '00',
  Outlet: '0',
  Shop: 'B2B',
  Currency: 'EUR',
  Type: 'FIXED',
  Packincr: '5',
  Unitsincr: '5',
  price_box: 1,
  price_pack: 1.05,
  price_unit: 1.05,
  price_box_conf: 1,
  price_pack_conf: 1.05,
  price_unit_conf: 1.05,
  price_box_pvp: 2,
  price_pack_pvp: 2.1,
  price_unit_pvp: 2.1,
});

const modelsOf = (pick) =>
  Object.entries(PLAN)
    .filter(([, plan]) => pick(plan))
    .map(([code]) => code);

const file = {
  notice:
    'INVENTED DATA in the DOCUMENTED shapes. Built by gen-prices.mjs from the field names of the supplier manual; the envelope and the value types are ASSUMED. No value was ever compared with real data and no real price is in here.',
  source: 'documented',
  compared_with_real_data: false,
  generator: 'gen-prices.mjs',
  built_from: {
    variants: 'pilot-30.ledger.json',
    shape: 'connectors/roly/__fixtures__/documented/pricelist.documented.json',
    manual: 'GOR_WSClients_EN_v4.17',
  },
  assumed: {
    envelope: 'A root array of rows (kept under `rows` in this file).',
    amounts:
      'Roly amounts are JSON numbers, Stamina amounts are text with four places.',
    stamina:
      'The confidential and retail lists of Stamina are always ranges; a FIXED row carries box / pack / unit for the account only.',
    outlet: 'The words of the outlet flag ("1" / "0") are ASSUMED.',
  },
  settings_expected: {
    price_base: 'confidential',
    price_tier: 'box',
    currency: 'EUR',
  },
  counts: {
    variants: ledger.variants.length,
    rows: rows.length,
    rows_with_a_variant: rows.length - 1,
    rows_roly: rows.filter((r) => !Object.hasOwn(r, 'price_1_conf')).length - 1,
    rows_stamina: rows.filter((r) => Object.hasOwn(r, 'price_1_conf')).length,
    rows_outlet: rows.filter((r) => r.Outlet === '1').length,
    variants_without_row: cases.no_price_row_skus.length,
  },
  cases: {
    ...cases,
    model_example: 'CA6424',
    one_price_model: 'CA6502',
    float_base_models: ['CA6554', 'CA6696'],
    outlet_only_model: 'CA0407',
    outlet_cheaper_model: 'CA6532',
    eight_levels_model: 'CA1500',
    three_levels_model: 'CQ5076',
    four_decimals_models: ['CA1500', 'GO7008'],
    limits_model: 'PO6614',
    model_without_product: 'PO6402',
    model_without_rows: 'SU1070',
    model_all_zero: 'CQ5090',
    no_discount_model: 'SU1091',
    wide_tiers_model: 'PA0460',
    one_variant_model: 'PA0001',
    stamina_fixed_models: modelsOf((p) => p.stamina === 'fixed'),
    stamina_range_models: modelsOf((p) => p.stamina === 'range'),
    stamina_two_ranges_model: 'MD4005',
    long_code_model: LONG_MODEL,
    price_row_without_variant: ROW_WITHOUT_VARIANT,
  },
  rows,
};

writeFileSync(
  join(HERE, 'pilot-30.prices.json'),
  `${JSON.stringify(file, null, 1)}\n`,
);
console.log(
  `price rows ${rows.length} for ${ledger.variants.length} variants (${cases.no_price_row_skus.length} without a row)`,
);
