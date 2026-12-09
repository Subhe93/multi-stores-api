import {
  DEFAULT_RULE_SET,
  PRICE_ISSUE_CODES,
  SUPPLIER_PRICE_STATES,
  type SupplierPriceState,
} from './pricing.constants';
import type {
  LastSale,
  ModelPricePlan,
  ModelPriceState,
  ModelRules,
  PendingMark,
  PriceModelInput,
  PricedVariantInput,
  PricePolicy,
  ShopPriceState,
  ShopVariantPrice,
} from './pricing.types';
import { priceModel, releasedModelPriceState } from './price-planner';
import { chooseRules } from './rule-set';

// T-U3 (PHASE3-DESIGN 14.1). Expected prices are typed from the hand table
// of the design (14.3), not computed with the code under test:
//   SEK = base x 2 x 11.05, up to 1 kr; EUR = base x 2.5, up to 0.05.
//   3.13 -> 70 | 3.40 -> 76 | 3.90 -> 87 | 4.40 -> 98 | 1.00 -> 23 |
//   10.00 -> 221 | 2.00 -> 45 | 20.00 -> 442 | 0.01 -> 1 | 100.00 -> 2210

const RULES = chooseRules(DEFAULT_RULE_SET, 'SEK', null) as ModelRules;
const POLICY: PricePolicy = { ...DEFAULT_RULE_SET.policy };
const VERSION = 3;

const NEVER: LastSale = {
  sale_amount: null,
  sale_base: null,
  sale_state: null,
  sale_rule_version: null,
  pending: null,
};

function variant(
  sku: string,
  base: string | null,
  over: Partial<PricedVariantInput> = {},
): PricedVariantInput {
  return {
    supplier_sku: sku,
    variant_id: `v-${sku}`,
    base,
    cost: null,
    price_state: base === null ? 'empty' : 'ok',
    wants_active: true,
    sync_deactivated: false,
    last: { ...NEVER },
    ...over,
  };
}

/** A variant REPRICE priced before: `amount` from `base`, version VERSION. */
function priced(
  sku: string,
  base: string,
  amount: string,
  over: Partial<PricedVariantInput> = {},
  pending: PendingMark | null = null,
): PricedVariantInput {
  return variant(sku, base, {
    last: {
      sale_amount: amount,
      sale_base: base,
      sale_state: 'PRICED',
      sale_rule_version: VERSION,
      pending,
    },
    ...over,
  });
}

function shopOf(
  basePrice: string,
  rows: [sku: string, adjustment: string, active?: boolean][],
  status: ShopPriceState['status'] = 'PUBLISHED',
): ShopPriceState {
  return {
    product_id: 'p-1',
    base_price: basePrice,
    status,
    variants: rows.map(
      ([sku, adjustment, active]): ShopVariantPrice => ({
        id: `v-${sku}`,
        price_adjustment: adjustment,
        is_active: active ?? true,
      }),
    ),
  };
}

const PRICED_STATE: ModelPriceState = {
  v: 1,
  rule_version: VERSION,
  base_price: null,
  manual: null,
  zero_guard: null,
};

function plan(
  variants: PricedVariantInput[],
  shop: ShopPriceState | null,
  over: Partial<PriceModelInput> = {},
): ModelPricePlan {
  return priceModel({
    supplier_code: 'M1',
    variants,
    shop,
    rules: RULES,
    policy: POLICY,
    rule_version: VERSION,
    state: null,
    applied_status: null,
    approve_held: false,
    ...over,
  });
}

const bySku = (p: ModelPricePlan, sku: string) => {
  const found = p.variants.find((v) => v.supplier_sku === sku);
  if (!found) throw new Error(`no variant ${sku}`);
  return found;
};

const cents = (text: string): number => Math.round(Number(text) * 100);

/**
 * What the writer does with a plan, on plain data: the shop rows, the ledger
 * rows and the model state after it. Used to prove that a second plan is a
 * no-op and that base_price + price_adjustment equals the target.
 */
function applyPlan(input: PriceModelInput, p: ModelPricePlan): PriceModelInput {
  if (!p.writes || input.shop === null) return input;
  const byId = new Map(p.variants.map((v) => [v.variant_id, v]));
  const shop: ShopPriceState = {
    ...input.shop,
    base_price: p.base_price_changed
      ? (p.base_price as string)
      : input.shop.base_price,
    status: p.zero_guard ? 'DRAFT' : input.shop.status,
    variants: input.shop.variants.map((row) => {
      const v = byId.get(row.id);
      return {
        ...row,
        price_adjustment: v?.price_adjustment ?? row.price_adjustment,
        is_active: v?.set_active ?? row.is_active,
      };
    }),
  };
  const variants = input.variants.map((v) => {
    const out = bySku(p, v.supplier_sku);
    // The pending row of a held variant is upserted by every written plan,
    // whether or not the ledger row of the variant changes: a decision for
    // the same base stands, anything else becomes PENDING for this base.
    const pending: PendingMark | null = out.held
      ? v.last.pending !== null &&
        (v.last.pending.status === 'APPROVED' ||
          v.last.pending.status === 'REJECTED') &&
        v.last.pending.base === v.base
        ? v.last.pending
        : { status: 'PENDING', base: v.base }
      : v.last.pending;
    if (!out.ledger) return { ...v, last: { ...v.last, pending } };
    return {
      ...v,
      sync_deactivated: out.ledger.sync_deactivated ?? v.sync_deactivated,
      last: {
        sale_amount: out.ledger.sale_amount,
        sale_base: out.ledger.sale_base,
        sale_state: out.ledger.sale_state,
        sale_rule_version: out.ledger.sale_rule_version,
        pending,
      },
    };
  });
  return { ...input, shop, variants, state: p.next_state };
}

function inputOf(
  variants: PricedVariantInput[],
  shop: ShopPriceState | null,
  over: Partial<PriceModelInput> = {},
): PriceModelInput {
  return {
    supplier_code: 'M1',
    variants,
    shop,
    rules: RULES,
    policy: POLICY,
    rule_version: VERSION,
    state: null,
    applied_status: null,
    approve_held: false,
    ...over,
  };
}

/** The stored absolute price of every shop variant, in cents, by id. */
function absolutes(shop: ShopPriceState): Map<string, number> {
  return new Map(
    shop.variants.map((v) => [
      v.id,
      cents(shop.base_price) + cents(v.price_adjustment),
    ]),
  );
}

describe('priceModel: the example of section 5.1', () => {
  // A model the import created without prices: base_price 0, adjustments 0.
  const sizes = ['S', 'M', 'L', 'XL'];
  const variants = [
    ...sizes.map((s) => variant(s, '3.40')),
    variant('XXL', '3.90'),
    variant('3XL', '4.40'),
    variant('4XL', null),
  ];
  const shop = shopOf(
    '0.00',
    [...sizes, 'XXL', '3XL', '4XL'].map((s) => [s, '0.00']),
    'DRAFT',
  );
  const p = plan(variants, shop);

  it('prices 76 / 87 / 98 with base_price 76.00', () => {
    expect(p.base_price).toBe('76.00');
    expect(p.base_price_changed).toBe(true);
    for (const s of sizes) {
      expect(bySku(p, s)).toMatchObject({
        state: 'PRICED',
        target: '76.00',
        change: 'first_price',
        // The stored adjustment is already 0.00: the column is not written.
        price_adjustment: null,
      });
    }
    expect(bySku(p, 'XXL')).toMatchObject({
      target: '87.00',
      price_adjustment: '11.00',
    });
    expect(bySku(p, '3XL')).toMatchObject({
      target: '98.00',
      price_adjustment: '22.00',
    });
  });

  it('hides the variant without a price row and leaves its price alone', () => {
    const v = bySku(p, '4XL');
    expect(v).toMatchObject({
      state: 'UNPRICED',
      target: null,
      change: 'hidden',
      set_active: false,
      hide: true,
    });
    // Re-based: its stored absolute price (0.00) does not move with the base.
    expect(v.price_adjustment).toBe('-76.00');
    expect(v.ledger).toMatchObject({
      sale_amount: null,
      sale_base: null,
      sale_state: 'UNPRICED',
      sync_deactivated: true,
    });
    expect(p.issues).toContainEqual({
      code: 'PRICE_MISSING',
      ref: '4XL',
      word: 'empty',
    });
  });

  it('is a PRICE plan with the counts of its variants', () => {
    expect(p.action).toBe('PRICE');
    expect(p.writes).toBe(true);
    expect(p.priced).toBe(true);
    expect(p.zero_guard).toBe(false);
    expect(p.counts).toMatchObject({
      first_price: 6,
      hidden: 1,
      up: 0,
      same: 0,
    });
    expect(p.next_state).toEqual({
      v: 1,
      rule_version: VERSION,
      base_price: '76.00',
      manual: null,
      zero_guard: null,
    });
    // A draft product: nothing public moved.
    expect(p.public_change).toBe(false);
    expect(p.index_change).toBe(false);
  });

  it('records the price, its base and the other currency on the ledger row', () => {
    expect(bySku(p, 'XXL').ledger).toEqual({
      supplier_sku: 'XXL',
      sale_amount: '87.00',
      sale_base: '3.9',
      sale_rule_version: VERSION,
      sale_state: 'PRICED',
      // 3.90 x 2.5 = 9.75, on the 0.05 step.
      sale_alt: { EUR: '9.75' },
      sync_deactivated: null,
    });
    // 3.40 x 2.5 = 8.50 (hand table).
    expect(bySku(p, 'S').alt).toEqual({ EUR: '8.50' });
  });

  it('a second plan after the write changes nothing', () => {
    const first = inputOf(variants, shop);
    const again = priceModel(applyPlan(first, p));
    expect(again.action).toBe('UNCHANGED');
    expect(again.writes).toBe(false);
    expect(again.base_price).toBe('76.00');
    expect(again.base_price_changed).toBe(false);
    for (const v of again.variants) {
      expect(v.price_adjustment).toBeNull();
      expect(v.set_active).toBeNull();
      expect(v.ledger).toBeNull();
    }
    expect(again.counts).toMatchObject({ same: 6, none: 1, first_price: 0 });
  });
});

describe('priceModel: the decision table of section 3.3', () => {
  it.each(SUPPLIER_PRICE_STATES.filter((s) => s !== 'ok'))(
    'row 1: price_state %s is UNPRICED whatever the base says',
    (state) => {
      const p = plan(
        [
          variant('A', '3.40', { price_state: state as SupplierPriceState }),
          variant('B', '3.40'),
        ],
        shopOf('76.00', [
          ['A', '0.00'],
          ['B', '0.00'],
        ]),
      );
      expect(bySku(p, 'A')).toMatchObject({
        state: 'UNPRICED',
        target: null,
        hide: true,
        set_active: false,
      });
      expect(p.issues).toContainEqual({
        code: 'PRICE_MISSING',
        ref: 'A',
        word: state,
      });
    },
  );

  it.each([
    ['no base', null, 'ok', 'empty'],
    ['a zero base', '0', 'ok', 'zero'],
    ['a zero base with places', '0.0000', 'ok', 'zero'],
    ['a negative base', '-3.40', 'ok', 'unparsed'],
    ['a base with five places', '3.40001', 'ok', 'unparsed'],
    ['a base that is not a number', 'abc', 'ok', 'unparsed'],
    ['exponent text', '1e2', 'ok', 'unparsed'],
    ['no verdict of the connector', '3.40', null, 'empty'],
  ])('row 1: %s is UNPRICED', (_name, base, state, word) => {
    const p = plan(
      [
        variant('A', base, { price_state: state as SupplierPriceState | null }),
        variant('B', '3.40'),
      ],
      shopOf('76.00', [
        ['A', '0.00'],
        ['B', '0.00'],
      ]),
    );
    expect(bySku(p, 'A')).toMatchObject({ state: 'UNPRICED', target: null });
    expect(bySku(p, 'B')).toMatchObject({ state: 'PRICED', target: '76.00' });
    expect(p.issues).toContainEqual({ code: 'PRICE_MISSING', ref: 'A', word });
  });

  it('row 4: a base with trailing zeros is the same base', () => {
    const p = plan([variant('A', '3.4000')], shopOf('0.00', [['A', '0.00']]));
    expect(bySku(p, 'A').target).toBe('76.00');
    expect(bySku(p, 'A').ledger?.sale_base).toBe('3.4');
  });

  it('row 4: the hand table', () => {
    const table: [string, string][] = [
      ['3.13', '70.00'],
      ['1.00', '23.00'],
      ['10.00', '221.00'],
      ['2.00', '45.00'],
      ['20.00', '442.00'],
      ['0.95', '21.00'],
      ['4.5248', '100.00'],
      ['4.5249', '101.00'],
      ['21.50', '476.00'],
      ['100.00', '2210.00'],
      ['0.01', '1.00'],
      ['7.69', '170.00'],
    ];
    const variants = table.map(([base], i) => variant(`K${i}`, base));
    const p = plan(
      variants,
      shopOf(
        '0.00',
        variants.map((v) => [v.supplier_sku, '0.00']),
      ),
    );
    table.forEach(([, expected], i) => {
      expect(bySku(p, `K${i}`).target).toBe(expected);
    });
    expect(p.base_price).toBe('1.00');
  });

  it('a price that does not fit the shop column is UNPRICED with its own issue', () => {
    // 500000 x 22.1 = 11,050,000 > 9,999,999.99.
    const p = plan(
      [variant('A', '500000'), variant('B', '3.40')],
      shopOf('76.00', [
        ['A', '0.00'],
        ['B', '0.00'],
      ]),
    );
    expect(bySku(p, 'A')).toMatchObject({ state: 'UNPRICED', hide: true });
    expect(p.issues).toContainEqual({
      code: 'PRICE_OUT_OF_RANGE',
      ref: 'A',
      word: null,
    });
    expect(p.issues.some((i) => i.code === 'PRICE_MISSING')).toBe(false);
  });

  it('a broken rule throws instead of hiding everything, without a value', () => {
    const broken = {
      rule: { ...RULES.rule, multiplier: '2,5' },
      alt: [],
    };
    expect(() =>
      plan([variant('A', '3.40')], shopOf('76.00', [['A', '0.00']]), {
        rules: broken,
      }),
    ).toThrow(TypeError);
    try {
      plan([variant('A', '3.40')], null, { rules: broken });
    } catch (e) {
      expect(String(e)).not.toMatch(/2,5|3\.40/);
    }
  });

  it('shop text that is not a decimal throws without the value', () => {
    expect(() =>
      plan([variant('A', '3.40')], shopOf('76,00', [['A', '0.00']])),
    ).toThrow('priceModel: a shop price is not decimal text');
  });
});

describe('priceModel: base_price and adjustments (section 5.1)', () => {
  it('base_price is the lowest target among variants that will be active', () => {
    // A is cheaper but inactive (the owner switched it off): negative adjustment.
    const p = plan(
      [variant('A', '2.00'), variant('B', '3.40'), variant('C', '3.90')],
      shopOf('0.00', [
        ['A', '0.00', false],
        ['B', '0.00'],
        ['C', '0.00'],
      ]),
    );
    expect(p.base_price).toBe('76.00');
    expect(bySku(p, 'A')).toMatchObject({
      state: 'PRICED',
      target: '45.00',
      price_adjustment: '-31.00',
      // Not deactivated by the sync: it stays off.
      set_active: null,
    });
    expect(bySku(p, 'C').price_adjustment).toBe('11.00');
  });

  it('with no active variant the lowest target of all is the base', () => {
    const p = plan(
      [variant('A', '2.00'), variant('B', '3.40')],
      shopOf('0.00', [
        ['A', '0.00', false],
        ['B', '0.00', false],
      ]),
    );
    expect(p.base_price).toBe('45.00');
    expect(bySku(p, 'B').price_adjustment).toBe('31.00');
  });

  it('a variant the plan activates counts as active for the base', () => {
    const p = plan(
      [variant('A', '2.00', { sync_deactivated: true }), variant('B', '3.40')],
      shopOf('76.00', [
        ['A', '0.00', false],
        ['B', '0.00'],
      ]),
    );
    expect(bySku(p, 'A')).toMatchObject({
      set_active: true,
      change: 'unhidden',
    });
    expect(p.base_price).toBe('45.00');
    expect(bySku(p, 'B').price_adjustment).toBe('31.00');
  });

  it('a variant the plan hides does not count for the base', () => {
    const p = plan(
      [variant('A', null), variant('B', '3.40'), variant('C', '3.90')],
      shopOf('45.00', [
        ['A', '0.00'],
        ['B', '31.00'],
        ['C', '42.00'],
      ]),
    );
    expect(p.base_price).toBe('76.00');
    // A keeps its absolute price of 45.00: 45 - 76 = -31.
    expect(bySku(p, 'A')).toMatchObject({
      set_active: false,
      price_adjustment: '-31.00',
      old_amount: '45.00',
    });
    expect(bySku(p, 'B').price_adjustment).toBe('0.00');
    expect(bySku(p, 'C').price_adjustment).toBe('11.00');
  });

  it('an unpriced variant is not written when the base does not move', () => {
    const p = plan(
      [priced('B', '3.40', '76.00'), variant('A', null)],
      shopOf('76.00', [
        ['B', '0.00'],
        ['A', '5.00', false],
      ]),
      { state: PRICED_STATE },
    );
    expect(bySku(p, 'A')).toMatchObject({
      state: 'UNPRICED',
      change: 'none',
      price_adjustment: null,
      set_active: null,
      hide: true,
    });
  });

  it('a model with no priced variant writes no price', () => {
    const variants = [
      variant('A', null),
      variant('B', '0', { price_state: 'zero' }),
    ];
    const shop = shopOf(
      '76.00',
      [
        ['A', '0.00'],
        ['B', '11.00'],
      ],
      'DRAFT',
    );
    const p = plan(variants, shop);
    expect(p.base_price).toBeNull();
    expect(p.base_price_changed).toBe(false);
    expect(p.priced).toBe(false);
    for (const v of p.variants) {
      expect(v.price_adjustment).toBeNull();
      expect(v.target).toBeNull();
      expect(v.set_active).toBe(false);
      // Never a new zero: the recorded sale price stays what it was (none).
      expect(v.ledger?.sale_amount).toBeNull();
    }
    // The hides are a write; after them the model is UNPRICED and quiet.
    expect(p.action).toBe('PRICE');
    const again = priceModel(applyPlan(inputOf(variants, shop), p));
    expect(again.action).toBe('UNPRICED');
    expect(again.writes).toBe(false);
    expect(again.next_state.base_price).toBeNull();
  });

  it('a priced model that loses every price keeps its stored prices', () => {
    const variants = [
      priced('A', '3.40', '76.00', { base: null, price_state: 'empty' }),
      priced('B', '3.90', '87.00', { base: '0', price_state: 'zero' }),
    ];
    const shop = shopOf('76.00', [
      ['A', '0.00'],
      ['B', '11.00'],
    ]);
    const p = plan(variants, shop, {
      state: { ...PRICED_STATE, base_price: '76.00' },
    });
    expect(p.base_price).toBeNull();
    for (const v of p.variants) {
      expect(v.price_adjustment).toBeNull();
      expect(v.set_active).toBe(false);
    }
    // The ledger keeps the last real price and its base.
    expect(bySku(p, 'A').ledger).toMatchObject({
      sale_amount: '76.00',
      sale_base: '3.40',
      sale_state: 'UNPRICED',
    });
    expect(p.next_state.base_price).toBe('76.00');
    // Stored price real, variants all hidden: the import archives it, the
    // zero guard does not fire.
    expect(p.zero_guard).toBe(false);
    expect(p.index_change).toBe(true);
  });

  it('a price returns: the hidden variant is activated and priced', () => {
    const p = plan(
      [
        priced('A', '3.40', '76.00'),
        variant('B', '3.90', {
          sync_deactivated: true,
          last: { ...NEVER, sale_state: 'UNPRICED' },
        }),
      ],
      shopOf('76.00', [
        ['A', '0.00'],
        ['B', '0.00', false],
      ]),
      { state: PRICED_STATE },
    );
    expect(bySku(p, 'B')).toMatchObject({
      state: 'PRICED',
      change: 'unhidden',
      set_active: true,
      target: '87.00',
      price_adjustment: '11.00',
    });
    expect(bySku(p, 'B').ledger?.sync_deactivated).toBe(false);
    expect(p.index_change).toBe(true);
    expect(p.public_change).toBe(true);
  });

  it.each([
    [
      'the owner switched it off',
      { sync_deactivated: false, wants_active: true },
    ],
    [
      'the import does not want it',
      { sync_deactivated: true, wants_active: false },
    ],
  ])('an inactive variant stays off when %s', (_name, over) => {
    const p = plan(
      [priced('A', '3.40', '76.00'), variant('B', '3.90', over)],
      shopOf('76.00', [
        ['A', '0.00'],
        ['B', '0.00', false],
      ]),
      { state: PRICED_STATE },
    );
    expect(bySku(p, 'B')).toMatchObject({
      state: 'PRICED',
      set_active: null,
      price_adjustment: '11.00',
    });
    expect(p.index_change).toBe(false);
  });

  it('first import (no shop): the full answer for the resolver', () => {
    const p = plan(
      [
        variant('A', '3.40'),
        variant('B', '3.90'),
        variant('C', null),
        variant('D', '2.00', { wants_active: false }),
      ],
      null,
    );
    expect(p.action).toBe('SKIP');
    expect(p.writes).toBe(false);
    expect(p.product_id).toBeNull();
    expect(p.priced).toBe(true);
    // D is cheaper but will not be active: the base is A's price.
    expect(p.base_price).toBe('76.00');
    expect(bySku(p, 'A')).toMatchObject({
      price_adjustment: '0.00',
      hide: false,
    });
    expect(bySku(p, 'B')).toMatchObject({
      price_adjustment: '11.00',
      hide: false,
    });
    expect(bySku(p, 'C')).toMatchObject({ price_adjustment: null, hide: true });
    expect(bySku(p, 'D')).toMatchObject({
      price_adjustment: '-31.00',
      hide: false,
    });
    expect(p.variants.every((v) => v.ledger === null)).toBe(true);
    expect(p.issues).toEqual([]);
  });

  it('a ledger variant without a shop row is unlinked and outside the base', () => {
    const p = plan(
      [
        variant('A', '2.00', { variant_id: null }),
        variant('B', '3.40'),
        variant('C', '3.40', { variant_id: 'gone' }),
      ],
      shopOf('0.00', [['B', '0.00']]),
    );
    expect(p.base_price).toBe('76.00');
    for (const sku of ['A', 'C']) {
      expect(bySku(p, sku)).toMatchObject({
        change: 'unlinked',
        price_adjustment: null,
        set_active: null,
        ledger: null,
        old_amount: null,
      });
      expect(p.issues).toContainEqual({
        code: 'PRICE_VARIANT_UNLINKED',
        ref: sku,
        word: null,
      });
    }
    // The rule price is still answered, for the import that links it.
    expect(bySku(p, 'A').target).toBe('45.00');
  });

  it('two ledger variants claiming one shop row: the second is unlinked', () => {
    const p = plan(
      [variant('A', '3.40'), variant('B', '3.90', { variant_id: 'v-A' })],
      shopOf('0.00', [['A', '0.00']]),
    );
    expect(bySku(p, 'A').change).toBe('first_price');
    expect(bySku(p, 'B').change).toBe('unlinked');
  });

  it('flags a target below cost x rate, without an amount', () => {
    // 3.40 -> 76 kr. Cost 6.87 x 11.05 = 75.9135 (not below); 6.88 x 11.05 =
    // 76.024 (below).
    const p = plan(
      [
        variant('A', '3.40', { cost: '6.87' }),
        variant('B', '3.40', { cost: '6.88' }),
        variant('C', '3.40', { cost: null }),
        variant('D', '3.40', { cost: 'x' }),
      ],
      shopOf('0.00', [
        ['A', '0.00'],
        ['B', '0.00'],
        ['C', '0.00'],
        ['D', '0.00'],
      ]),
    );
    expect(p.variants.map((v) => v.below_cost)).toEqual([
      false,
      true,
      false,
      false,
    ]);
  });

  it('a target exactly at cost x rate is not below cost', () => {
    // 10.00 -> 221 kr; cost 20 x 11.05 = 221 exactly; 20.0001 is above it.
    const p = plan(
      [
        variant('A', '10.00', { cost: '20' }),
        variant('B', '10.00', { cost: '20.0001' }),
      ],
      shopOf('0.00', [
        ['A', '0.00'],
        ['B', '0.00'],
      ]),
    );
    expect(p.variants.map((v) => v.below_cost)).toEqual([false, true]);
  });

  it('classifies up, down and same against the stored price', () => {
    const p = plan(
      [
        priced('A', '3.40', '70.00'),
        priced('B', '3.40', '80.00'),
        priced('C', '3.40', '76.00'),
      ],
      shopOf('70.00', [
        ['A', '0.00'],
        ['B', '10.00'],
        ['C', '6.00'],
      ]),
      {
        state: PRICED_STATE,
        policy: { ...POLICY, manual_prices: 'overwrite' },
      },
    );
    expect(bySku(p, 'A')).toMatchObject({ change: 'up', change_pct: '8.57' });
    expect(bySku(p, 'B')).toMatchObject({
      change: 'down',
      change_pct: '-5.00',
    });
    expect(bySku(p, 'C')).toMatchObject({ change: 'same', change_pct: '0.00' });
    expect(p.counts).toMatchObject({ up: 1, down: 1, same: 1 });
  });
});

describe('priceModel: a price typed by hand (section 5.3)', () => {
  const variants = () => [
    priced('A', '3.40', '76.00'),
    priced('B', '3.90', '87.00'),
  ];
  // The owner raised the product price by 10 kr: every variant moved.
  const edited = () =>
    shopOf('86.00', [
      ['A', '0.00'],
      ['B', '11.00'],
    ]);

  it('keep: the model is MANUAL and skipped whole', () => {
    const p = plan(variants(), edited(), { state: PRICED_STATE });
    expect(p.action).toBe('MANUAL');
    expect(p.writes).toBe(false);
    expect(p.base_price).toBeNull();
    expect(p.priced).toBe(false);
    for (const v of p.variants) {
      expect(v).toMatchObject({
        state: 'MANUAL',
        change: 'none',
        target: null,
        price_adjustment: null,
        set_active: null,
        hide: false,
        ledger: null,
      });
    }
    expect(p.issues).toEqual([
      { code: 'PRICE_MANUAL', ref: 'M1', word: 'keep' },
    ]);
    expect(p.next_state).toEqual(PRICED_STATE);
    expect(p.public_change).toBe(false);
  });

  it('keep: an unpriced variant of a manual model is not hidden', () => {
    const p = plan(
      [...variants(), variant('C', null)],
      shopOf('86.00', [
        ['A', '0.00'],
        ['B', '11.00'],
        ['C', '0.00'],
      ]),
      { state: PRICED_STATE },
    );
    expect(bySku(p, 'C')).toMatchObject({
      state: 'UNPRICED',
      hide: false,
      set_active: null,
      change: 'none',
    });
  });

  it('overwrite: the rule price is written and the edit is reported', () => {
    const p = plan(variants(), edited(), {
      state: PRICED_STATE,
      policy: { ...POLICY, manual_prices: 'overwrite' },
    });
    expect(p.action).toBe('PRICE');
    expect(p.base_price).toBe('76.00');
    expect(p.base_price_changed).toBe(true);
    expect(bySku(p, 'A')).toMatchObject({ state: 'PRICED', change: 'down' });
    expect(p.issues).toEqual([
      { code: 'PRICE_MANUAL', ref: 'M1', word: 'overwrite' },
    ]);
  });

  it('a single variant edit makes the model manual', () => {
    const p = plan(
      variants(),
      shopOf('76.00', [
        ['A', '0.00'],
        ['B', '12.00'],
      ]),
      { state: PRICED_STATE },
    );
    expect(p.action).toBe('MANUAL');
  });

  it('not manual: the stored prices equal the recorded ones to the cent', () => {
    const p = plan(
      variants(),
      shopOf('76.00', [
        ['A', '0.00'],
        ['B', '11.00'],
      ]),
      { state: { ...PRICED_STATE, base_price: '76.00' } },
    );
    expect(p.action).toBe('UNCHANGED');
    expect(p.issues).toEqual([]);
  });

  it('not manual: the same absolute price on another base / adjustment split', () => {
    const p = plan(
      variants(),
      shopOf('70.00', [
        ['A', '6.00'],
        ['B', '17.00'],
      ]),
      { state: PRICED_STATE },
    );
    expect(p.issues).toEqual([]);
    // The split is put right: a write, not a manual model.
    expect(p.action).toBe('PRICE');
    expect(p.counts.same).toBe(2);
  });

  it('not manual: an edited price of an inactive variant', () => {
    const p = plan(
      variants(),
      shopOf('76.00', [
        ['A', '0.00'],
        ['B', '99.00', false],
      ]),
      { state: PRICED_STATE },
    );
    expect(p.action).toBe('PRICE');
    expect(bySku(p, 'B').price_adjustment).toBe('11.00');
  });

  it('not manual: a variant without a recorded price, or a model never priced', () => {
    // The import created B with the resolver's price; nothing was recorded.
    const fresh = plan(
      [priced('A', '3.40', '76.00'), variant('B', '3.90')],
      shopOf('76.00', [
        ['A', '0.00'],
        ['B', '30.00'],
      ]),
      { state: PRICED_STATE },
    );
    expect(fresh.action).toBe('PRICE');
    expect(bySku(fresh, 'B').change).toBe('first_price');
    // No model state: REPRICE never priced it, there is nothing to compare.
    const never = plan(variants(), edited(), { state: null });
    expect(never.action).toBe('PRICE');
  });

  it('not manual: a stored price that already equals the rule price', () => {
    // B was deleted and created again by the import after its base moved
    // from 3.90 to 4.40: it carries the resolver's 98, the ledger still 87.
    const p = plan(
      [
        priced('A', '3.40', '76.00'),
        priced('B', '4.40', '87.00', {
          last: {
            sale_amount: '87.00',
            sale_base: '4.40',
            sale_state: 'PRICED',
            sale_rule_version: VERSION,
            pending: null,
          },
        }),
      ],
      shopOf('76.00', [
        ['A', '0.00'],
        ['B', '22.00'],
      ]),
      { state: PRICED_STATE },
    );
    expect(p.issues).toEqual([]);
    expect(bySku(p, 'B')).toMatchObject({ state: 'PRICED', target: '98.00' });
  });

  it('release: the released state makes the next plan write the rule prices', () => {
    const marked: ModelPriceState = {
      ...PRICED_STATE,
      base_price: '76.00',
      manual: { at: '2026-12-09T10:00:00.000Z', run_id: 'r1' },
      zero_guard: {
        at: '2026-12-01T10:00:00.000Z',
        run_id: 'r0',
        status_before: 'PUBLISHED',
      },
    };
    // The mark alone keeps the model manual, even with matching prices.
    const sticky = plan(
      variants(),
      shopOf('76.00', [
        ['A', '0.00'],
        ['B', '11.00'],
      ]),
      { state: marked },
    );
    expect(sticky.action).toBe('MANUAL');
    expect(sticky.next_state).toEqual(marked);

    const released = releasedModelPriceState(marked);
    expect(released).toEqual({
      v: 1,
      rule_version: null,
      base_price: null,
      manual: null,
      zero_guard: marked.zero_guard,
    });
    const first = inputOf(variants(), edited(), { state: released });
    const p = priceModel(first);
    expect(p.action).toBe('PRICE');
    expect(p.base_price).toBe('76.00');
    expect(p.next_state.rule_version).toBe(VERSION);
    const again = priceModel(applyPlan(first, p));
    expect(again.action).toBe('UNCHANGED');
  });

  it('overwrite drops a stored manual mark', () => {
    const p = plan(
      variants(),
      shopOf('76.00', [
        ['A', '0.00'],
        ['B', '11.00'],
      ]),
      {
        state: { ...PRICED_STATE, manual: { at: 'x', run_id: null } },
        policy: { ...POLICY, manual_prices: 'overwrite' },
      },
    );
    expect(p.next_state.manual).toBeNull();
    expect(p.action).toBe('PRICE');
  });
});

describe('priceModel: the hold (section 8.3)', () => {
  // Priced at 76 from 4.00 EUR... the stored price is what stays, so any
  // number serves: the hold looks at the base alone.
  const held = (
    base: string,
    over: Partial<PriceModelInput> = {},
    pending: PendingMark | null = null,
  ) =>
    plan(
      [
        priced('A', '4.00', '89.00', { base }, pending),
        priced('B', '3.40', '76.00'),
      ],
      shopOf('76.00', [
        ['A', '13.00'],
        ['B', '0.00'],
      ]),
      { state: PRICED_STATE, ...over },
    );

  it('holds a supplier change above 15 %, up or down', () => {
    // 4.00 -> 6.00 is +50 %: 6.00 x 22.1 = 132.6 -> 133.
    const up = held('6.00');
    expect(bySku(up, 'A')).toMatchObject({
      state: 'HELD',
      change: 'held',
      target: '89.00',
      price_adjustment: null,
      set_active: null,
      hide: false,
      held: { old_amount: '89.00', new_amount: '133.00', change_pct: '49.44' },
    });
    // The ledger keeps the base the stored price stands on.
    expect(bySku(up, 'A').ledger).toMatchObject({
      sale_amount: '89.00',
      sale_base: '4.00',
      sale_state: 'HELD',
      sale_rule_version: VERSION,
    });
    expect(up.issues).toEqual([{ code: 'PRICE_HELD', ref: 'A', word: null }]);
    expect(up.counts.held).toBe(1);
    expect(up.base_price).toBe('76.00');
    // 4.00 -> 2.00 is -50 %: 2.00 x 22.1 -> 45.
    const down = held('2.00');
    expect(bySku(down, 'A')).toMatchObject({
      state: 'HELD',
      target: '89.00',
      held: { old_amount: '89.00', new_amount: '45.00', change_pct: '-49.44' },
    });
  });

  it('above 15 %, not at 15.00', () => {
    // 4.00 x 1.15 = 4.60 exactly.
    expect(bySku(held('4.60'), 'A').state).toBe('PRICED');
    expect(bySku(held('4.6001'), 'A').state).toBe('HELD');
    // 4.00 x 0.85 = 3.40 exactly.
    expect(bySku(held('3.40'), 'A').state).toBe('PRICED');
    expect(bySku(held('3.3999'), 'A').state).toBe('HELD');
  });

  it('the hold limit comes from the policy', () => {
    const p = held('4.20', { policy: { ...POLICY, hold_pct: 4 } });
    expect(bySku(p, 'A').state).toBe('HELD');
    expect(bySku(held('4.20'), 'A').state).toBe('PRICED');
  });

  it('a rule change alone is never held', () => {
    const rules: ModelRules = {
      rule: { ...RULES.rule, multiplier: '4' },
      alt: [],
    };
    const p = held('4.00', { rules, rule_version: VERSION + 1 });
    // 4.00 x 4 x 11.05 = 176.8 -> 177.
    expect(bySku(p, 'A')).toMatchObject({ state: 'PRICED', target: '177.00' });
  });

  it('a first price is never held', () => {
    const p = plan([variant('A', '400.00')], shopOf('0.00', [['A', '0.00']]));
    expect(bySku(p, 'A')).toMatchObject({
      state: 'PRICED',
      change: 'first_price',
    });
  });

  it('an approved proposal is priced while the base is the approved one', () => {
    const p = held('6.00', {}, { status: 'APPROVED', base: '6.0000' });
    expect(bySku(p, 'A')).toMatchObject({
      state: 'PRICED',
      target: '133.00',
      held: null,
      change: 'up',
    });
    expect(bySku(p, 'A').ledger).toMatchObject({
      sale_amount: '133.00',
      sale_base: '6',
      sale_state: 'PRICED',
    });
  });

  it('an approval for another base is evaluated again', () => {
    const p = held('7.00', {}, { status: 'APPROVED', base: '6.00' });
    expect(bySku(p, 'A').state).toBe('HELD');
    expect(p.issues).toEqual([{ code: 'PRICE_HELD', ref: 'A', word: null }]);
  });

  it('a rejected proposal keeps the old price until the base moves again', () => {
    const same = held('6.00', {}, { status: 'REJECTED', base: '6.00' });
    expect(bySku(same, 'A')).toMatchObject({ state: 'HELD', target: '89.00' });
    // Known and decided: no issue again.
    expect(same.issues).toEqual([]);
    const moved = held('6.50', {}, { status: 'REJECTED', base: '6.00' });
    expect(bySku(moved, 'A').state).toBe('HELD');
    expect(moved.issues).toEqual([
      { code: 'PRICE_HELD', ref: 'A', word: null },
    ]);
    // Back inside the limit: priced by the rule (4.40 -> 98).
    const back = held('4.40', {}, { status: 'REJECTED', base: '6.00' });
    expect(bySku(back, 'A')).toMatchObject({
      state: 'PRICED',
      target: '98.00',
    });
  });

  it('a waiting proposal is not reported twice', () => {
    const p = held('6.00', {}, { status: 'PENDING', base: '6.00' });
    expect(bySku(p, 'A').state).toBe('HELD');
    expect(bySku(p, 'A').held).not.toBeNull();
    expect(p.issues).toEqual([]);
  });

  it('approve_held prices every held variant', () => {
    const p = held('6.00', { approve_held: true });
    expect(bySku(p, 'A')).toMatchObject({ state: 'PRICED', target: '133.00' });
    expect(p.counts.held).toBe(0);
  });

  it('a held variant is a no-op on the second plan and stays held', () => {
    const first = inputOf(
      [
        priced('A', '4.00', '89.00', { base: '6.00' }),
        priced('B', '3.40', '76.00'),
      ],
      shopOf('76.00', [
        ['A', '13.00'],
        ['B', '0.00'],
      ]),
      { state: PRICED_STATE },
    );
    const p = priceModel(first);
    expect(p.action).toBe('PRICE');
    const again = priceModel(applyPlan(first, p));
    expect(bySku(again, 'A').state).toBe('HELD');
    expect(again.writes).toBe(false);
    expect(again.action).toBe('UNCHANGED');
  });

  it('a held variant whose base moves again writes the new proposal, once', () => {
    // Held at 89 (priced from 4.00), a proposal for 6.00 was rejected, and
    // the supplier's base is now 7.00: 7.00 x 22.1 = 154.7 -> 155.
    const moved = inputOf(
      [
        priced(
          'A',
          '4.00',
          '89.00',
          { base: '7.00' },
          { status: 'REJECTED', base: '6.00' },
        ),
        priced('B', '3.40', '76.00'),
      ],
      shopOf('76.00', [
        ['A', '13.00'],
        ['B', '0.00'],
      ]),
      { state: { ...PRICED_STATE, base_price: '76.00' } },
    );
    moved.variants[0].last.sale_state = 'HELD';
    const p = priceModel(moved);
    const a = bySku(p, 'A');
    expect(a).toMatchObject({
      state: 'HELD',
      target: '89.00',
      price_adjustment: null,
      set_active: null,
      held: { old_amount: '89.00', new_amount: '155.00', change_pct: '74.16' },
    });
    // Neither the shop row nor the ledger row of the variant changes ...
    expect(a.ledger).toBeNull();
    expect(bySku(p, 'B').ledger).toBeNull();
    expect(p.base_price_changed).toBe(false);
    // ... yet the plan is a write: the pending row must follow the base.
    expect(p.issues).toEqual([{ code: 'PRICE_HELD', ref: 'A', word: null }]);
    expect(p.writes).toBe(true);
    expect(p.action).toBe('PRICE');
    expect(p.public_change).toBe(false);
    expect(p.index_change).toBe(false);
    // Once the proposal is on the list the next plan writes nothing.
    const again = priceModel(applyPlan(moved, p));
    expect(bySku(again, 'A').state).toBe('HELD');
    expect(again.issues).toEqual([]);
    expect(again.writes).toBe(false);
    expect(again.action).toBe('UNCHANGED');
  });

  it('a held variant with no row on the pending list gets one', () => {
    // The row was removed (retention, a rolled back table): held, no mark.
    const lost = inputOf(
      [priced('A', '4.00', '89.00', { base: '6.00' })],
      shopOf('89.00', [['A', '0.00']]),
      { state: { ...PRICED_STATE, base_price: '89.00' } },
    );
    lost.variants[0].last.sale_state = 'HELD';
    const p = priceModel(lost);
    expect(bySku(p, 'A').ledger).toBeNull();
    expect(p.writes).toBe(true);
    const again = priceModel(applyPlan(lost, p));
    expect(again.writes).toBe(false);
  });

  it('a held price below the new cost is flagged', () => {
    const p = plan(
      [priced('A', '4.00', '89.00', { base: '6.00', cost: '9.00' })],
      shopOf('89.00', [['A', '0.00']]),
      { state: PRICED_STATE },
    );
    // 9.00 x 11.05 = 99.45 > 89.
    expect(bySku(p, 'A')).toMatchObject({ state: 'HELD', below_cost: true });
  });

  it('a hidden variant whose price returns with a jump is held at its old price and shown', () => {
    const p = plan(
      [
        priced('A', '4.00', '89.00', {
          base: '8.00',
          sync_deactivated: true,
          last: {
            sale_amount: '89.00',
            sale_base: '4.00',
            sale_state: 'UNPRICED',
            sale_rule_version: VERSION,
            pending: null,
          },
        }),
      ],
      shopOf('89.00', [['A', '0.00', false]]),
      { state: PRICED_STATE },
    );
    expect(bySku(p, 'A')).toMatchObject({
      state: 'HELD',
      target: '89.00',
      set_active: true,
      change: 'held',
    });
  });
});

describe('priceModel: the zero guard (section 6)', () => {
  it('a published never-priced product goes back to draft', () => {
    // The owner published the draft by hand and switched the variants on.
    const p = plan(
      [variant('A', null), variant('B', null)],
      shopOf('0.00', [
        ['A', '0.00'],
        ['B', '0.00'],
      ]),
    );
    expect(p.zero_guard).toBe(true);
    expect(p.action).toBe('PRICE');
    expect(p.writes).toBe(true);
    expect(p.public_change).toBe(true);
    expect(p.index_change).toBe(true);
    expect(p.base_price).toBeNull();
    expect(p.issues).toContainEqual({
      code: 'PRICE_ZERO_UNPUBLISHED',
      ref: 'M1',
      word: null,
    });
  });

  it('fires with every variant already hidden when the "from" price is zero', () => {
    const p = plan(
      [variant('A', null, { last: { ...NEVER, sale_state: 'UNPRICED' } })],
      shopOf('0.00', [['A', '0.00', false]]),
    );
    expect(p.zero_guard).toBe(true);
    expect(p.action).toBe('PRICE');
  });

  it('does not fire on a draft, an archived or an already guarded product', () => {
    for (const status of [
      'DRAFT',
      'ARCHIVED',
      'PENDING_REVIEW',
      'REJECTED',
    ] as const) {
      const p = plan(
        [variant('A', null, { last: { ...NEVER, sale_state: 'UNPRICED' } })],
        shopOf('0.00', [['A', '0.00', false]], status),
      );
      expect(p.zero_guard).toBe(false);
      expect(p.action).toBe('UNPRICED');
    }
  });

  it('does not fire when the plan gives the product a price', () => {
    const p = plan(
      [variant('A', '3.40'), variant('B', null)],
      shopOf('0.00', [
        ['A', '0.00'],
        ['B', '0.00'],
      ]),
    );
    expect(p.zero_guard).toBe(false);
    expect(p.base_price).toBe('76.00');
  });

  it('fires for a manual model whose active prices are zero', () => {
    const p = plan(
      [priced('A', '3.40', '76.00')],
      shopOf('0.00', [['A', '0.00']]),
      { state: PRICED_STATE },
    );
    expect(bySku(p, 'A').state).toBe('MANUAL');
    expect(p.zero_guard).toBe(true);
    expect(p.action).toBe('PRICE');
    expect(bySku(p, 'A').price_adjustment).toBeNull();
    expect(p.base_price_changed).toBe(false);
  });

  it('never creates a mark: the planner has no clock', () => {
    const p = plan([variant('A', null)], shopOf('0.00', [['A', '0.00']]));
    expect(p.zero_guard).toBe(true);
    expect(p.next_state.zero_guard).toBeNull();
    expect(p.next_state.manual).toBeNull();
  });
});

describe('priceModel: privacy of the issues', () => {
  it('an issue names a code, a reference and a state word, never an amount', () => {
    const words = new Set<string | null>([
      null,
      'keep',
      'overwrite',
      'unparsed',
      ...SUPPLIER_PRICE_STATES,
    ]);
    const p = plan(
      [
        variant('A', '1234.5678', { cost: '777.7777' }),
        variant('B', '8765.4321', { price_state: 'currency' }),
        variant('C', '55.5555', { variant_id: null }),
        priced('D', '4.00', '89.00', { base: '99.1234' }),
        variant('E', '654321.9'),
      ],
      shopOf('89.00', [
        ['A', '0.00'],
        ['B', '0.00'],
        ['D', '0.00'],
        ['E', '0.00'],
      ]),
      { state: PRICED_STATE },
    );
    expect(p.issues.map((i) => i.code).sort()).toEqual([
      'PRICE_HELD',
      'PRICE_MISSING',
      'PRICE_OUT_OF_RANGE',
      'PRICE_VARIANT_UNLINKED',
    ]);
    for (const i of p.issues) {
      expect(PRICE_ISSUE_CODES).toContain(i.code);
      expect(['A', 'B', 'C', 'D', 'E', 'M1']).toContain(i.ref);
      expect(words.has(i.word)).toBe(true);
    }
    expect(JSON.stringify(p.issues)).not.toMatch(/\d\.\d/);
  });

  it('the plan repeats a base only in the ledger row, and no cost anywhere', () => {
    const p = plan(
      [variant('A', '1234.5678', { cost: '777.7777' })],
      shopOf('0.00', [['A', '0.00']]),
    );
    const { ledger, ...rest } = bySku(p, 'A');
    expect(ledger?.sale_base).toBe('1234.5678');
    const text = JSON.stringify({ ...p, variants: [rest] });
    expect(text).not.toContain('1234.5678');
    expect(JSON.stringify(p)).not.toContain('777.7777');
  });
});

describe('priceModel: properties', () => {
  // A small deterministic generator (mulberry32).
  function rng(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const BASES = [
    null,
    '0',
    '0.01',
    '0.95',
    '1.00',
    '1.06',
    '2',
    '3.13',
    '3.4',
    '3.90',
    '4.4',
    '4.5248',
    '4.5249',
    '7.69',
    '10.00',
    '21.5',
    '100',
    '999999',
    'x',
  ];
  const STATES: (SupplierPriceState | null)[] = [
    'ok',
    'ok',
    'ok',
    'ok',
    'ok',
    'zero',
    'empty',
    'currency',
    'unparsed',
    null,
  ];
  const RULE_CHOICES: ModelRules[] = [
    RULES,
    chooseRules(DEFAULT_RULE_SET, 'EUR', null) as ModelRules,
    {
      rule: {
        multiplier: '2',
        fx_rate: '11.6',
        round_step: '1',
        round_mode: 'up',
      },
      alt: [],
    },
    {
      rule: {
        multiplier: '0.5',
        fx_rate: '8',
        round_step: '5',
        round_mode: 'nearest',
      },
      alt: RULES.alt,
    },
    {
      rule: {
        multiplier: '0.0001',
        fx_rate: '0.000001',
        round_step: '0.05',
        round_mode: 'nearest',
      },
      alt: [],
    },
  ];
  const pick = <T>(next: () => number, list: readonly T[]): T =>
    list[Math.floor(next() * list.length)];

  function randomInput(next: () => number, i: number): PriceModelInput {
    const n = 1 + Math.floor(next() * 8);
    const variants: PricedVariantInput[] = [];
    const rows: ShopVariantPrice[] = [];
    for (let k = 0; k < n; k++) {
      const base = pick(next, BASES);
      const linked = next() < 0.9;
      variants.push({
        supplier_sku: `S${i}-${k}`,
        variant_id: linked ? `id-${i}-${k}` : null,
        base,
        cost: next() < 0.5 ? pick(next, BASES) : null,
        price_state: pick(next, STATES),
        wants_active: next() < 0.8,
        sync_deactivated: next() < 0.3,
        last: { ...NEVER },
      });
      if (linked) {
        rows.push({
          id: `id-${i}-${k}`,
          price_adjustment: (Math.floor(next() * 4000) / 100 - 10).toFixed(2),
          is_active: next() < 0.7,
        });
      }
    }
    // Now and then a shop variant no ledger row points at.
    if (next() < 0.15) {
      rows.push({
        id: `extra-${i}`,
        price_adjustment: '0.00',
        is_active: true,
      });
    }
    return {
      supplier_code: `M${i}`,
      variants,
      shop:
        next() < 0.08
          ? null
          : {
              product_id: `p-${i}`,
              base_price: (Math.floor(next() * 20000) / 100).toFixed(2),
              status: pick(next, [
                'PUBLISHED',
                'PUBLISHED',
                'DRAFT',
                'ARCHIVED',
              ] as const),
              variants: rows,
            },
      rules: pick(next, RULE_CHOICES),
      policy: {
        ...POLICY,
        manual_prices: next() < 0.5 ? 'keep' : 'overwrite',
        hold_pct: pick(next, [1, 15, 100]),
      },
      rule_version: 1,
      state: null,
      applied_status: null,
      approve_held: next() < 0.2,
    };
  }

  /** Every invariant one plan must hold against its input. */
  function check(input: PriceModelInput, p: ModelPricePlan): void {
    expect(p.writes).toBe(p.action === 'PRICE');
    expect(p.variants).toHaveLength(input.variants.length);
    expect(Object.values(p.counts).reduce((a, b) => a + b, 0)).toBe(
      input.variants.length,
    );
    for (const v of p.variants) {
      if (v.state === 'PRICED' || v.state === 'HELD') {
        // Never a zero or negative price.
        expect(v.target).not.toBeNull();
        expect(cents(v.target as string)).toBeGreaterThan(0);
        expect(v.hide).toBe(false);
      } else {
        expect(v.target).toBeNull();
      }
      if (v.state === 'UNPRICED') expect(v.set_active).not.toBe(true);
      expect((v.held !== null) === (v.state === 'HELD')).toBe(true);
    }
    for (const i of p.issues) {
      expect(String(i.word)).not.toMatch(/\d/);
    }
    if (p.action !== 'PRICE') {
      expect(p.zero_guard).toBe(false);
      expect(p.public_change).toBe(false);
      expect(p.index_change).toBe(false);
    }
    if (input.shop === null) {
      expect(p.action).toBe('SKIP');
      // base_price + adjustment equals the target of every priced variant.
      for (const v of p.variants) {
        if (v.target === null) continue;
        expect(
          cents(p.base_price as string) + cents(v.price_adjustment as string),
        ).toBe(cents(v.target));
      }
      return;
    }
    // After the write: base_price + price_adjustment equals the target of
    // every linked PRICED or HELD variant, and an unpriced variant kept its
    // absolute price.
    const before = absolutes(input.shop);
    const after = applyPlan(input, p);
    const afterAbs = absolutes(after.shop as ShopPriceState);
    const rowIds = new Set(input.shop.variants.map((r) => r.id));
    const seen = new Set<string>();
    const manual = p.variants.some((v) => v.state === 'MANUAL');
    for (const v of p.variants) {
      const id = v.variant_id;
      if (id === null || !rowIds.has(id) || seen.has(id)) continue;
      seen.add(id);
      if (v.change === 'unlinked') continue;
      if (v.target !== null) {
        expect(afterAbs.get(id)).toBe(cents(v.target));
      } else if (!manual || p.action !== 'PRICE') {
        expect(afterAbs.get(id)).toBe(before.get(id));
      }
    }
    // base_price is the lowest target that is active after the plan.
    const rowsAfter = new Map(
      (after.shop as ShopPriceState).variants.map((r) => [r.id, r]),
    );
    const linkedTargets = p.variants.filter(
      (v) => v.target !== null && v.change !== 'unlinked',
    );
    if (linkedTargets.length > 0) {
      const active = linkedTargets.filter(
        (v) => rowsAfter.get(v.variant_id as string)?.is_active,
      );
      const pool = active.length > 0 ? active : linkedTargets;
      expect(cents(p.base_price as string)).toBe(
        Math.min(...pool.map((v) => cents(v.target as string))),
      );
    } else {
      expect(p.base_price).toBeNull();
      expect(p.base_price_changed).toBe(false);
    }
    // The plan is a diff: the same plan again writes nothing.
    const again = priceModel(after);
    expect(again.writes).toBe(false);
    expect(['UNCHANGED', 'UNPRICED', 'MANUAL']).toContain(again.action);
    expect(again.variants.map((v) => [v.state, v.target])).toEqual(
      p.variants.map((v) => [v.state, v.target]),
    );
  }

  it('holds for 1500 generated models, and again after a supplier and an owner change', () => {
    const next = rng(20261209);
    let checked = 0;
    let secondRound = 0;
    const actions = new Set<string>();
    const states = new Set<string>();
    for (let i = 0; i < 1500; i++) {
      const input = randomInput(next, i);
      const p = priceModel(input);
      check(input, p);
      checked += 1;
      actions.add(p.action);
      if (input.shop === null) continue;

      // Round two: from the written state, the supplier moves some bases and
      // the owner edits a price now and then; another rule set version.
      const written = applyPlan(input, p);
      const shop = written.shop as ShopPriceState;
      const moved: PriceModelInput = {
        ...written,
        rule_version: next() < 0.5 ? 1 : 2,
        rules: next() < 0.5 ? written.rules : pick(next, RULE_CHOICES),
        approve_held: false,
        variants: written.variants.map((v) => ({
          ...v,
          base: next() < 0.4 ? pick(next, BASES) : v.base,
          price_state: next() < 0.2 ? pick(next, STATES) : v.price_state,
          last: {
            ...v.last,
            pending:
              v.last.pending && next() < 0.5
                ? {
                    status: pick(next, ['APPROVED', 'REJECTED'] as const),
                    base: v.last.pending.base,
                  }
                : v.last.pending,
          },
        })),
        shop:
          next() < 0.25 && shop.variants.length > 0
            ? {
                ...shop,
                variants: shop.variants.map((r, k) =>
                  k === 0
                    ? {
                        ...r,
                        price_adjustment: (
                          cents(r.price_adjustment) / 100 +
                          7
                        ).toFixed(2),
                      }
                    : r,
                ),
              }
            : shop,
      };
      const q = priceModel(moved);
      check(moved, q);
      secondRound += 1;
      actions.add(q.action);
      for (const v of q.variants) states.add(v.state);
    }
    expect(checked).toBe(1500);
    expect(secondRound).toBeGreaterThan(1300);
    // The generator reaches every action and every state.
    expect([...actions].sort()).toEqual([
      'MANUAL',
      'PRICE',
      'SKIP',
      'UNCHANGED',
      'UNPRICED',
    ]);
    expect([...states].sort()).toEqual([
      'HELD',
      'MANUAL',
      'PRICED',
      'UNPRICED',
    ]);
  });
});
