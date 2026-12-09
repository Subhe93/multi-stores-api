import { createHash } from 'node:crypto';
import { DEFAULT_RULE_SET } from './pricing.constants';
import type {
  ModelPricePlan,
  ModelRules,
  PriceModelInput,
  PricedVariantInput,
} from './pricing.types';
import { createPlanDigest } from './digest';
import { priceModel } from './price-planner';
import { chooseRules } from './rule-set';

// The plan digest (PHASE3-DESIGN 7.5): stable across two plans of the same
// rows, different after one base change.

const RULES = chooseRules(DEFAULT_RULE_SET, 'SEK', null) as ModelRules;

function variant(sku: string, base: string | null): PricedVariantInput {
  return {
    supplier_sku: sku,
    variant_id: `v-${sku}`,
    base,
    cost: null,
    price_state: base === null ? 'empty' : 'ok',
    wants_active: true,
    sync_deactivated: false,
    last: {
      sale_amount: null,
      sale_base: null,
      sale_state: null,
      sale_rule_version: null,
      pending: null,
    },
  };
}

function model(code: string, bases: (string | null)[]): PriceModelInput {
  const variants = bases.map((b, i) => variant(`${code}-${i}`, b));
  return {
    supplier_code: code,
    variants,
    shop: {
      product_id: `p-${code}`,
      base_price: '0.00',
      status: 'DRAFT',
      variants: variants.map((v) => ({
        id: v.variant_id as string,
        price_adjustment: '0.00',
        is_active: true,
      })),
    },
    rules: RULES,
    policy: { ...DEFAULT_RULE_SET.policy },
    rule_version: 1,
    state: null,
    applied_status: null,
    approve_held: false,
  };
}

function digestOf(plans: ModelPricePlan[], version = 1): string {
  const digest = createPlanDigest(version);
  for (const plan of plans) digest.add(plan);
  return digest.hex();
}

const MODELS = [
  model('A', ['3.40', '3.90', null]),
  model('B', ['1.00']),
  model('C', ['10.00', '20.00']),
];
const plans = (): ModelPricePlan[] => MODELS.map((m) => priceModel(m));

describe('createPlanDigest', () => {
  it('is a sha256 in lower-case hex, the same for two plans of the same rows', () => {
    const first = digestOf(plans());
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(digestOf(plans())).toBe(first);
  });

  it('hex() can be read twice; a closed digest takes no more plans', () => {
    const digest = createPlanDigest(1);
    digest.add(plans()[0]);
    const hex = digest.hex();
    expect(digest.hex()).toBe(hex);
    expect(() => digest.add(plans()[1])).toThrow();
  });

  it('an empty selection has a digest too, by rule set version', () => {
    expect(digestOf([], 1)).toMatch(/^[0-9a-f]{64}$/);
    expect(digestOf([], 2)).not.toBe(digestOf([], 1));
  });

  it('changes with the rule set version', () => {
    expect(digestOf(plans(), 2)).not.toBe(digestOf(plans(), 1));
  });

  it('changes after one base change', () => {
    const moved = [...MODELS];
    moved[1] = model('B', ['2.00']);
    expect(digestOf(moved.map((m) => priceModel(m)))).not.toBe(
      digestOf(plans()),
    );
  });

  it('changes when a variant loses its price or a model is left out', () => {
    const lost = [...MODELS];
    lost[2] = model('C', ['10.00', null]);
    expect(digestOf(lost.map((m) => priceModel(m)))).not.toBe(
      digestOf(plans()),
    );
    expect(digestOf(plans().slice(0, 2))).not.toBe(digestOf(plans()));
  });

  it('changes when only the state of a variant changes', () => {
    const base = plans();
    const held = plans();
    held[0] = {
      ...held[0],
      variants: held[0].variants.map((v, i) =>
        i === 0 ? { ...v, state: 'HELD' } : v,
      ),
    };
    expect(digestOf(held)).not.toBe(digestOf(base));
  });

  it('does not depend on the order of the variants inside a model', () => {
    const shuffled = plans().map((p) => ({
      ...p,
      variants: [...p.variants].reverse(),
    }));
    expect(digestOf(shuffled)).toBe(digestOf(plans()));
  });

  it('depends on the order of the models (the run feeds them in key order)', () => {
    expect(digestOf([...plans()].reverse())).not.toBe(digestOf(plans()));
  });

  it('is unchanged by a write of the same plan: what it reads is the outcome', () => {
    // After the apply the shop rows hold the planned prices; the plan of
    // the same rows has the same targets, states and base prices.
    const before = plans();
    const after = MODELS.map((m, i) => {
      const p = before[i];
      return priceModel({
        ...m,
        shop: {
          ...(m.shop as NonNullable<PriceModelInput['shop']>),
          base_price: p.base_price ?? '0.00',
          variants: (
            m.shop as NonNullable<PriceModelInput['shop']>
          ).variants.map((row) => {
            const v = p.variants.find((x) => x.variant_id === row.id);
            return {
              ...row,
              price_adjustment: v?.price_adjustment ?? row.price_adjustment,
              is_active: v?.set_active ?? row.is_active,
            };
          }),
        },
      });
    });
    expect(digestOf(after)).toBe(digestOf(before));
  });

  it('reads sale prices and states only: the documented lines', () => {
    const p = priceModel(model('A', ['3.40', '3.90', null]));
    const expected = createHash('sha256')
      .update('["reprice-plan-v1",7]\n', 'utf8')
      .update(
        '["A","76.00",[["A-0","76.00","PRICED"],["A-1","87.00","PRICED"],["A-2",null,"UNPRICED"]]]\n',
        'utf8',
      )
      .digest('hex');
    expect(digestOf([p], 7)).toBe(expected);
  });
});
