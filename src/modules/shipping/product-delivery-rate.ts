import { ShippingMethodType } from '@prisma/client';

// The ONE rule that turns a shipping quote of a single product (one unit,
// one destination) into the figure published to search engines: the product
// page's JSON-LD `shippingDetails` (storefront shipping-rates read) and the
// Google feed's `g:shipping` both go through it, so the two cannot drift.
// Pure module: no Nest imports, no I/O.

/** The quote fields the rule reads (ShippingService quote / estimate). */
export interface DeliveryRateQuote {
  available: boolean;
  requires_shipping?: false;
  methods: {
    name?: string;
    type: ShippingMethodType;
    /** In the response currency (already converted for a market). */
    cost: number;
    estimated_days?: { min: number; max: number } | null;
  }[];
}

/** One destination's cheapest delivery rate (M161 B6). */
export interface ProductDeliveryRate {
  country: string;
  cost: number;
  min_days: number | null;
  max_days: number | null;
}

export type DeliveryRateOutcome =
  /** The product needs no shipping at all (service / digital product). */
  | { kind: 'no_shipping' }
  /** Nothing to publish: destination unavailable or no DELIVERY method. */
  | { kind: 'none' }
  | {
      kind: 'rate';
      rate: ProductDeliveryRate;
      /**
       * Display name of the chosen method; null for the implicit free rate
       * of a product without any shipping profile.
       */
      service: string | null;
    };

/**
 * Cheapest DELIVERY method of a one-unit quote for `country`:
 *  - `requires_shipping === false`: no shipping;
 *  - destination unavailable: nothing;
 *  - no method rows at all (no shipping profile): ships free, days unknown;
 *  - only non-delivery methods (pickup): nothing;
 *  - else the cheapest DELIVERY method, the first one winning a tie.
 */
export function cheapestDeliveryRate(
  quote: DeliveryRateQuote,
  country: string,
): DeliveryRateOutcome {
  if (quote.requires_shipping === false) return { kind: 'no_shipping' };
  if (!quote.available) return { kind: 'none' };
  // No method rows at all (no profile): the product ships free.
  if (quote.methods.length === 0) {
    return {
      kind: 'rate',
      rate: { country, cost: 0, min_days: null, max_days: null },
      service: null,
    };
  }
  const delivery = quote.methods.filter(
    (m) => m.type === ShippingMethodType.DELIVERY,
  );
  if (delivery.length === 0) return { kind: 'none' };
  const cheapest = delivery.reduce((a, b) => (b.cost < a.cost ? b : a));
  return {
    kind: 'rate',
    rate: {
      country,
      cost: cheapest.cost,
      min_days: cheapest.estimated_days?.min ?? null,
      max_days: cheapest.estimated_days?.max ?? null,
    },
    service: cheapest.name ?? null,
  };
}
