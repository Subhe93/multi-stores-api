import type {
  NormalizedPrice,
  PriceState,
  PriceTiers,
} from './supplier-connector';

// From one row of a supplier price list to the two private ledger amounts
// (design section 4). Pure. Nothing here may reach a public answer, an issue
// text or a log line: the amounts are cost data of the store owner's account.

export interface PricePick {
  /** What the account pays at the chosen tier. */
  cost: string | null;
  /** Base of the sale price (confidential list by default). */
  base: string | null;
  state: PriceState;
}

type Tier = 'box' | 'pack' | 'unit';

/** The amount of a price family at a tier; a range list gives its range 1. */
function at(tiers: PriceTiers, tier: Tier): string | null {
  return tiers[tier] ?? tiers.ranges[0] ?? null;
}

const isZero = (amount: string) => /^0(\.0+)?$/.test(amount);

/**
 * `base`: 'confidential' takes the supplier's general trade list (its
 * recommended retail price is twice that), 'customer' the account's own
 * price. The cost is always the account's own price at the same tier.
 * A row in another currency than `expectedCurrency` yields no price.
 */
export function pickPrice(
  price: NormalizedPrice,
  opts: {
    base: 'confidential' | 'customer';
    tier: Tier;
    expectedCurrency: string;
  },
): PricePick {
  if (price.currency !== null && price.currency !== opts.expectedCurrency) {
    return { cost: null, base: null, state: 'currency' };
  }
  const cost = at(price.customer, opts.tier);
  const base = opts.base === 'confidential' ? at(price.conf, opts.tier) : cost;
  if (base === null) {
    return { cost, base: null, state: price.unparsed ? 'unparsed' : 'empty' };
  }
  return { cost, base, state: isZero(base) ? 'zero' : 'ok' };
}

const tiersJson = (t: PriceTiers): unknown =>
  t.ranges.length > 0
    ? t.ranges
    : t.box === null && t.pack === null && t.unit === null
      ? null
      : { box: t.box, pack: t.pack, unit: t.unit };

/** SupplierVariant.price_detail: every tier and range of one row. */
export function priceDetail(price: NormalizedPrice): Record<string, unknown> {
  return {
    kind: price.kind,
    type: price.type,
    shop: price.shop,
    outlet: price.outlet,
    pack_incr: price.pack_incr,
    units_incr: price.units_incr,
    ...(price.kind === 'range' ? { limits: price.limits } : {}),
    customer: tiersJson(price.customer),
    conf: tiersJson(price.conf),
    pvp_checked: price.pvp_checked,
  };
}
