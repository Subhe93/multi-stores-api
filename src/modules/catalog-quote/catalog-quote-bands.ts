// Quantity bands of a quote request on the server (plans/namez-business/
// PHASE7-DESIGN.md, section 3.5). Pure: no database, no settings read.
//
// The band itself is the shared function of @multi-stores/core/quote-bands,
// the one the storefront shows prices with. This file only adapts it to the
// `BandResolver` seam of `priceQuote` and describes the snapshot a stored
// request keeps. The tiers always come from the store's settings on the
// server, never from the request body.
import {
  bandFor,
  bandRoundStep,
  type QuoteTier,
  type QuoteTierScope,
} from '@multi-stores/core/quote-bands';
import {
  NO_BAND,
  type BandResolver,
  type PricedQuote,
  type QuoteTaxMode,
} from './catalog-quote-pricing';

/** The part of the settings a band needs. */
export interface QuoteBandSettings {
  tiers: readonly QuoteTier[];
  tier_scope: QuoteTierScope;
}

/**
 * The band resolver of a store's settings. Without tiers it is `NO_BAND`
 * itself, so `priceQuote` reports `band: 'none'`.
 */
export function bandResolverFrom(settings: QuoteBandSettings): BandResolver {
  const tiers = settings.tiers;
  if (!tiers.length) return NO_BAND;
  const perModel = settings.tier_scope === 'model';
  return (line, ctx) => {
    const pieces = perModel
      ? (ctx.piecesByProduct.get(line.product_id) ?? 0)
      : ctx.totalPieces;
    const band = bandFor(tiers, pieces, line.list_unit_price, ctx.currency);
    return { pct: band.pct, label: band.label, unit_price: band.unitPrice };
  };
}

/**
 * What a stored request (and the preview answer) says about how it was
 * priced. Version 2; a request stored before phase 7 keeps
 * `{ v: 1, band: 'none' }` and reads as before.
 */
export interface QuotePricingSnapshot {
  v: 2;
  band: 'none' | 'tiers';
  scope: QuoteTierScope;
  /** The bands in force when the request was priced (empty without bands). */
  tiers: QuoteTier[];
  /** Round step of a band price in the request currency. */
  round_step: number;
}

export function quotePricingSnapshot(
  priced: Pick<PricedQuote, 'pricing'>,
  settings: QuoteBandSettings,
  currency: string,
): QuotePricingSnapshot {
  const banded = priced.pricing.band === 'tiers';
  return {
    v: 2,
    band: banded ? 'tiers' : 'none',
    scope: settings.tier_scope,
    tiers: banded ? settings.tiers.map((t) => ({ ...t })) : [],
    round_step: bandRoundStep(currency),
  };
}

/** The snapshot as stored: with the store's tax pricing mode. */
export type StoredQuotePricing = QuotePricingSnapshot & {
  tax_mode: QuoteTaxMode | null;
};

/**
 * Band facts of a stored request for the mails and the owner views, read
 * from its `pricing` snapshot. Null for a request without bands (and for
 * every request stored before phase 7).
 */
export function quoteBandOfSnapshot(
  pricing: unknown,
): { scope: QuoteTierScope } | null {
  if (!pricing || typeof pricing !== 'object') return null;
  const p = pricing as { v?: unknown; band?: unknown; scope?: unknown };
  if (p.v !== 2 || p.band !== 'tiers') return null;
  return { scope: p.scope === 'model' ? 'model' : 'basket' };
}
