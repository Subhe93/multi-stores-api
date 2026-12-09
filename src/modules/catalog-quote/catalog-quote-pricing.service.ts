import { Injectable } from '@nestjs/common';
import { Prisma, ProductStatus } from '@prisma/client';
import {
  labelsForLocale,
  optionDisplayEntries,
  type OptionDisplayEntry,
} from '../../common/catalog/variant-option-labels';
import { resolveOrderCurrency } from '../../common/money/currency.util';
import { PrismaService } from '../../prisma/prisma.service';
import type { MarketContext } from '../markets/market-context';
import { MarketPricingService } from '../markets/market-pricing.service';
import type { QuoteLineBase } from './catalog-quote-pricing';

/** What the reads need of the store (loaded once per request by the caller). */
export interface QuoteStoreContext {
  id: string;
  creator_id: string;
  store_type: string;
  currency: string | null;
  primary_locale: string | null;
}

/** One requested line with everything the snapshot keeps. */
export interface ResolvedQuoteLine extends QuoteLineBase {
  title: string;
  product_slug: string | null;
  supplier_ref: string | null;
  model_ref: string | null;
  colour: string | null;
  size: string | null;
  options: OptionDisplayEntry[];
  image_url: string | null;
}

export interface ResolvedQuoteLines {
  currency: string;
  lines: ResolvedQuoteLine[];
  /** Variant ids of the request that cannot be requested (as the client sent them). */
  unavailable: string[];
}

const variantSelect = {
  id: true,
  product_id: true,
  sku: true,
  external_ref: true,
  is_active: true,
  price_adjustment: true,
  options: true,
  product: {
    select: {
      id: true,
      creator_id: true,
      status: true,
      base_price: true,
      sku: true,
      mpn: true,
      variant_option_config: true,
      translations: {
        select: {
          locale: true,
          title: true,
          slug: true,
          variant_option_labels: true,
        },
      },
      images: {
        select: {
          url: true,
          variant_id: true,
          sort_order: true,
          is_featured: true,
        },
        orderBy: [{ sort_order: 'asc' }, { id: 'asc' }],
      },
    },
  },
} satisfies Prisma.ProductVariantSelect;

const COLOUR_NAME = /colou?r|f[aä]rg|farbe|couleur|renk|kleur|لون/i;
const SIZE_NAME = /size|storlek|gr[oö](ß|ss)e|taille|beden|maat|مقاس/i;

/** `sup:<connector>:variant:<sku>` -> `<sku>`; anything else -> null. */
export function supplierSkuOf(externalRef: string | null): string | null {
  if (!externalRef) return null;
  const m = /^sup:[^:]+:variant:(.+)$/.exec(externalRef);
  return m ? m[1] : null;
}

const cut = (value: string | null | undefined, max: number): string | null => {
  const v = (value ?? '').trim();
  return v ? v.slice(0, max) : null;
};

/** Which option of a variant is the colour and which the size (display only). */
function colourAndSize(
  entries: readonly OptionDisplayEntry[],
  config: unknown,
): { colour: string | null; size: string | null } {
  const colourNames = new Set<string>();
  if (Array.isArray(config)) {
    for (const item of config as unknown[]) {
      if (item && typeof item === 'object') {
        const o = item as { name?: unknown; style?: unknown };
        if (typeof o.name === 'string' && o.style === 'color') {
          colourNames.add(o.name);
        }
      }
    }
  }
  const colour =
    entries.find((e) => colourNames.has(e.name)) ??
    entries.find((e) => COLOUR_NAME.test(e.name)) ??
    null;
  const rest = entries.filter((e) => e !== colour);
  const size =
    rest.find((e) => SIZE_NAME.test(e.name)) ??
    (colour && rest.length === 1 ? rest[0] : null);
  return {
    colour: cut(colour?.value_label, 120),
    size: cut(size?.value_label, 120),
  };
}

/**
 * The database side of the quote price: which of the requested variants may
 * be requested in this store, their listed unit price and their snapshot.
 *
 * Reads only. A fixed number of Prisma calls whatever the line count: one
 * variant read (with its product, translations and images), the platform
 * currency default, and with a market one price-row read.
 */
@Injectable()
export class CatalogQuotePricingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly marketPricing: MarketPricingService,
  ) {}

  async resolveLines(
    store: QuoteStoreContext,
    market: MarketContext | null,
    lines: readonly { variant_id: string; quantity: number }[],
    locale: string | null,
  ): Promise<ResolvedQuoteLines> {
    const ids = [...new Set(lines.map((l) => l.variant_id))];
    const [variants, platform] = await Promise.all([
      this.prisma.productVariant.findMany({
        where: { id: { in: ids } },
        select: variantSelect,
      }),
      this.prisma.platformConfig.findFirst({
        select: { default_currency: true },
      }),
    ]);
    const currency = resolveOrderCurrency(
      store,
      platform?.default_currency,
      market,
    );
    const byId = new Map(variants.map((v) => [v.id, v]));
    // Same ownership and status rule as a bare variant line of an order
    // (OrdersService.priceLine): the creator's own, published, active.
    const requestable = (v: (typeof variants)[number] | undefined) =>
      !!v &&
      v.is_active &&
      v.product.creator_id === store.creator_id &&
      v.product.status === ProductStatus.PUBLISHED;

    const marketRows = market
      ? await this.marketPricing.loadPrices(market.id, [
          ...new Set(
            variants.filter((v) => requestable(v)).map((v) => v.product_id),
          ),
        ])
      : null;

    const out: ResolvedQuoteLine[] = [];
    const unavailable: string[] = [];
    const wanted = locale || store.primary_locale;
    for (const line of lines) {
      const v = byId.get(line.variant_id);
      if (!v || !requestable(v)) {
        unavailable.push(line.variant_id);
        continue;
      }
      const basePrice = Number(v.product.base_price);
      const adjustment = Number(v.price_adjustment || 0);
      // The numbers the storefront product payload shows for the variant.
      const listed = market
        ? await this.marketPricing.priceLine(
            market,
            {
              product_id: v.product_id,
              variant_id: v.id,
              basePrice,
              adjustment,
            },
            marketRows,
          )
        : basePrice + adjustment;
      // Hidden in the market (or no rate for a fixed rule): not requestable.
      if (listed == null || !Number.isFinite(listed) || listed < 0) {
        unavailable.push(line.variant_id);
        continue;
      }
      const translations = v.product.translations;
      const translation =
        translations.find((t) => t.locale === wanted) ??
        translations.find((t) => t.locale === store.primary_locale) ??
        translations[0];
      const entries = optionDisplayEntries(
        v.options,
        // Labels only for another locale than the primary (canonical) one.
        wanted && wanted !== store.primary_locale
          ? labelsForLocale(translations, wanted)
          : null,
      );
      const images = v.product.images;
      const image =
        images.find((i) => i.variant_id === v.id) ??
        images.find((i) => i.is_featured) ??
        images[0];
      out.push({
        variant_id: v.id,
        product_id: v.product_id,
        quantity: line.quantity,
        list_unit_price: listed,
        title: (translation?.title ?? '').trim().slice(0, 300),
        product_slug: cut(translation?.slug, 300),
        supplier_ref: cut(supplierSkuOf(v.external_ref) ?? v.sku, 96),
        model_ref: cut(v.product.mpn ?? v.product.sku, 96),
        ...colourAndSize(entries, v.product.variant_option_config),
        options: entries,
        image_url: cut(image?.url, 1024),
      });
    }
    return { currency, lines: out, unavailable };
  }
}
