// The one price function of a quote request (plans/namez-business/
// PHASE6-DESIGN.md, section 3.4). Pure: no database, no settings read.
//
// Preview and submit both call `priceQuote`. Without a band (`NO_BAND`) the
// unit price is the listed price. Phase 7 passes a `BandResolver` built from
// the settings on the shared band function (catalog-quote-bands.ts); the
// stored columns (`list_unit_price`, `unit_price`, `tier_label`, `tier_pct`,
// `pricing`) carry what a band produces. Line totals use the shared
// `quoteLineTotal`, the function the storefront totals a line with.
import { quoteLineTotal } from '@multi-stores/core/quote-bands';
import { roundMoney } from '../../common/money/currency.util';

/** One line as read from the database: what is asked for and its listed price. */
export interface QuoteLineBase {
  variant_id: string;
  product_id: string;
  quantity: number;
  /** Listed unit price in the request currency, before any band. */
  list_unit_price: number;
}

/** What a band may look at: the whole basket (plan 11: bands count on it). */
export interface BandContext {
  totalPieces: number;
  piecesByProduct: ReadonlyMap<string, number>;
  currency: string;
}

export interface BandResult {
  /** Discount in percent, 0 to 100. */
  pct: number;
  /** Label of the band as shown to the customer, null without one. */
  label: string | null;
  /** Unit price after the band. */
  unit_price: number;
}

/** The band seam: `bandResolverFrom` (catalog-quote-bands.ts) builds one from the settings. */
export type BandResolver = (
  line: QuoteLineBase,
  ctx: BandContext,
) => BandResult;

/** No band: the unit price is the listed price. */
export const NO_BAND: BandResolver = (line) => ({
  pct: 0,
  label: null,
  unit_price: line.list_unit_price,
});

export interface PricedQuoteLine extends QuoteLineBase {
  unit_price: number;
  tier_pct: number;
  tier_label: string | null;
  line_total: number;
}

export interface QuotePricingInfo {
  /** Version of the price function that produced the snapshot. */
  v: 1;
  band: 'none' | 'tiers';
}

/** Whether listed prices hold tax (the store's tax pricing mode). */
export type QuoteTaxMode = 'INCLUSIVE' | 'EXCLUSIVE';

/**
 * Tax pricing mode of a store, as the storefront payload reports it for a
 * store that taxes its own orders (`buildTaxContext`, INDEPENDENT branch:
 * the app requires an independent store). Null for any other store, so no
 * VAT note is printed rather than a guessed one. This is NOT the display
 * toggle `display_prices_incl_tax`.
 */
export function quoteTaxModeOf(store: {
  store_type: string;
  tax_pricing_mode?: string | null;
}): QuoteTaxMode | null {
  if (store.store_type !== 'INDEPENDENT') return null;
  return store.tax_pricing_mode === 'EXCLUSIVE' ||
    store.tax_pricing_mode === 'INCLUSIVE'
    ? store.tax_pricing_mode
    : null;
}

/** The tax mode kept in the `pricing` snapshot of a stored request. */
export function quoteTaxModeOfSnapshot(pricing: unknown): QuoteTaxMode | null {
  const mode =
    pricing && typeof pricing === 'object'
      ? (pricing as { tax_mode?: unknown }).tax_mode
      : null;
  return mode === 'EXCLUSIVE' || mode === 'INCLUSIVE' ? mode : null;
}

export interface PricedQuote {
  lines: PricedQuoteLine[];
  total_pieces: number;
  estimated_total: number;
  pricing: QuotePricingInfo;
}

const validPrice = (n: unknown): n is number =>
  typeof n === 'number' && Number.isFinite(n) && n >= 0;

/**
 * Prices the lines of a request. The order of the lines is kept. Totals are
 * sums of rounded line totals in the request currency; no tax is computed.
 */
export function priceQuote(
  lines: readonly QuoteLineBase[],
  opts: { currency: string; band?: BandResolver },
): PricedQuote {
  const band = opts.band ?? NO_BAND;
  const piecesByProduct = new Map<string, number>();
  let totalPieces = 0;
  for (const line of lines) {
    totalPieces += line.quantity;
    piecesByProduct.set(
      line.product_id,
      (piecesByProduct.get(line.product_id) ?? 0) + line.quantity,
    );
  }
  const ctx: BandContext = {
    totalPieces,
    piecesByProduct,
    currency: opts.currency,
  };
  let total = 0;
  const priced = lines.map((line): PricedQuoteLine => {
    const list = roundMoney(line.list_unit_price, opts.currency);
    const result = band({ ...line, list_unit_price: list }, ctx);
    // A resolver can lower a price, never invent a negative or broken one.
    const unit = validPrice(result.unit_price)
      ? roundMoney(result.unit_price, opts.currency)
      : list;
    const pct =
      validPrice(result.pct) && result.pct <= 100
        ? Math.round(result.pct * 100) / 100
        : 0;
    const lineTotal = quoteLineTotal(unit, line.quantity, opts.currency);
    total += lineTotal;
    return {
      variant_id: line.variant_id,
      product_id: line.product_id,
      quantity: line.quantity,
      list_unit_price: list,
      unit_price: unit,
      tier_pct: pct,
      tier_label: result.label ?? null,
      line_total: lineTotal,
    };
  });
  return {
    lines: priced,
    total_pieces: totalPieces,
    estimated_total: roundMoney(total, opts.currency),
    pricing: { v: 1, band: band === NO_BAND ? 'none' : 'tiers' },
  };
}
