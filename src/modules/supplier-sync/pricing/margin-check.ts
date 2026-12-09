import { bandUnitPrice, type QuoteTier } from '@multi-stores/core/quote-bands';
import { toScaled } from './decimal-text';
import { MARGIN_MODEL_CODES_MAX, MARGIN_THIN_PCT } from './pricing.constants';
import type {
  CreateMarginCheckFn,
  MarginBlock,
  MarginVariantInput,
} from './pricing.types';

// Margin check of a REPRICE plan (PHASE3-DESIGN section 9.3): for each
// priced variant and each quantity band of the store, the band price at the
// band's lowest quantity against the account's cost at that quantity times
// the rule's rate.
//
// Report only, counts only: the block holds counts and model codes, never an
// amount and never a percentage of one variant. This file reads the private
// price detail it is handed (it does not query) and keeps nothing of it: a
// cost lives in a local variable for one comparison.
//
// The band price comes from the store's own band function, so the check sees
// the price a visitor is quoted.

const AMOUNT_PLACES = 4;
const FX_PLACES = 6;
// Band price in 1/100 against cost (10^4) x rate (10^6): scale 10^10.
const BAND_TO_COST_SCALE = 10n ** 8n;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** A positive amount of the detail at scale 10^4; null when there is none. */
function amount(v: unknown): bigint | null {
  const scaled = toScaled(v, AMOUNT_PLACES);
  return scaled !== null && scaled > 0n ? scaled : null;
}

const units = (n: unknown): number | null =>
  typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : null;

const highest = (values: (bigint | null)[]): bigint | null =>
  values.reduce<bigint | null>(
    (max, v) => (v !== null && (max === null || v > max) ? v : max),
    null,
  );

/**
 * The account's cost of one piece when `quantity` pieces are bought, at
 * scale 10^4; null when nothing usable is known. Where the facts leave a
 * choice, the higher cost is taken (the worst case for the margin).
 */
function costAt(variant: MarginVariantInput, quantity: number): bigint | null {
  const fallback = amount(variant.cost);
  const detail = isRecord(variant.detail) ? variant.detail : null;
  const customer = detail?.customer;

  // A range list (Stamina): the range whose limits contain the quantity.
  if (Array.isArray(customer)) {
    const prices = customer.map(amount);
    const limits = Array.isArray(detail?.limits) ? detail.limits : [];
    let index = prices.length - 1;
    for (let i = 0; i < prices.length - 1; i++) {
      const limit = units(limits[i]);
      // An unreadable limit: nothing says the quantity is beyond it.
      if (limit === null || quantity <= limit) {
        index = i;
        break;
      }
    }
    // An empty range takes the nearest smaller one (a higher price).
    for (let i = index; i >= 0; i--) {
      if (prices[i] !== null) return prices[i];
    }
    return fallback;
  }

  if (isRecord(customer)) {
    const tiers = {
      unit: amount(customer.unit),
      pack: amount(customer.pack),
      box: amount(customer.box),
    };
    const worst = highest([tiers.unit, tiers.pack, tiers.box]);
    // A fixed list of Stamina: its one price.
    if (String(variant.origin ?? '').toLowerCase() === 'stamina') {
      return fallback ?? worst;
    }
    // Roly: the tier the quantity implies, when both sizes are known and
    // sane; else the unit tier.
    const pack = units(variant.pack_units);
    const box = units(variant.box_units);
    let chosen = tiers.unit;
    if (pack !== null && box !== null && pack <= box) {
      chosen =
        quantity < pack ? tiers.unit : quantity < box ? tiers.pack : tiers.box;
    }
    return chosen ?? worst ?? fallback;
  }

  return fallback;
}

interface BandCount {
  checked: number;
  below_cost: number;
  thin: number;
}

export const createMarginCheck: CreateMarginCheckFn = ({ tiers, currency }) => {
  // No bands (the quote app is off, its table is unreadable or empty): there
  // is no band price to check.
  const bands: QuoteTier[] = Array.isArray(tiers) ? tiers : [];
  const ran = bands.length > 0;
  const byBand: BandCount[] = bands.map(() => ({
    checked: 0,
    below_cost: 0,
    thin: 0,
  }));
  const codes = new Set<string>();
  let checked = 0;
  let belowCost = 0;
  let thin = 0;

  const check = (variant: MarginVariantInput): void => {
    const listed = toScaled(variant.listed, 2);
    const fx = toScaled(variant.fx_rate, FX_PLACES);
    if (listed === null || listed <= 0n || fx === null || fx <= 0n) return;
    // 0 = fine, 1 = thin, 2 = below cost; -1 = no band could be compared.
    let worst = -1;
    for (let i = 0; i < bands.length; i++) {
      const band = bands[i];
      const cost = costAt(variant, band.min);
      if (cost === null) continue;
      const price = bandUnitPrice(Number(variant.listed), band.pct, currency);
      if (!Number.isFinite(price) || price <= 0) continue;
      const priceScaled = BigInt(Math.round(price * 100)) * BAND_TO_COST_SCALE;
      const costScaled = cost * fx;
      const verdict =
        priceScaled < costScaled
          ? 2
          : priceScaled * 100n < costScaled * BigInt(100 + MARGIN_THIN_PCT)
            ? 1
            : 0;
      byBand[i].checked += 1;
      if (verdict === 2) byBand[i].below_cost += 1;
      if (verdict === 1) byBand[i].thin += 1;
      if (verdict > worst) worst = verdict;
    }
    if (worst < 0) return;
    checked += 1;
    if (worst === 2) belowCost += 1;
    if (worst === 1) thin += 1;
    if (worst > 0) codes.add(variant.model_code);
  };

  return {
    add(variants) {
      if (!ran) return;
      for (const variant of variants) check(variant);
    },
    block(): MarginBlock {
      return {
        ran,
        checked,
        below_cost: belowCost,
        thin,
        by_band: bands.map((band, i) => ({
          min_qty: band.min,
          pct: band.pct,
          ...byBand[i],
        })),
        model_codes: [...codes].sort().slice(0, MARGIN_MODEL_CODES_MAX),
      };
    },
  };
};
