import { toStripeAmount } from '../../../common/money/currency.util';
import {
  formatOptionValues,
  optionDisplayEntries,
  snapshotEntriesFor,
  type VariantOptionLabels,
} from '../../../common/catalog/variant-option-labels';
import {
  addedTaxMinor,
  allocateLargestRemainder,
  clampRateBp,
  includedTaxMinor,
} from '../../../common/money/tax.util';
import type {
  KustomAdditionalCheckbox,
  KustomAddress,
  KustomCheckoutPayload,
  KustomCheckoutUpdateResponse,
  KustomCustomer,
  KustomCustomerType,
  KustomMerchantUrls,
  KustomOrderLine,
  KustomShippingOption,
} from './kustom.client';
import type { BuyerType, CompanySnapshot } from '../../b2b/b2b.types';
import {
  addonNamesText,
  orderAddonsOf,
  type PricedAddon,
} from '../../designer/designer-addons';

import { PLATFORM_TERMS_PATH } from './store-terms';
import {
  orderLineRequiresShipping,
  orderRequiresShipping,
} from '../../../common/shipping/requires-shipping';
/**
 * Pure functions that turn one of our orders — or a not-yet-ordered checkout
 * session — into the Kustom checkout payload. Nothing here touches the
 * database or the network, so the mapping can be unit-tested and reused for
 * the create, update and callback responses alike.
 */

type Translation = { locale: string; title: string };

export type KustomTaxPricingMode = 'INCLUSIVE' | 'EXCLUSIVE';

export interface KustomOrderItemInput {
  id: string;
  quantity: number;
  unit_price: unknown; // Prisma Decimal or number
  total_price: unknown; // Prisma Decimal or number
  /**
   * Tax of the line as the tax engine computed it: effective rate (basis
   * points) and the amount (major units) AFTER the order discount share was
   * taken off the line. An OrderItem row carries both; a quote item too.
   */
  tax_rate_bp?: number | null;
  tax_amount?: unknown;
  product?: { translations?: Translation[] } | null;
  custom_product?: { translations?: Translation[] } | null;
  variant?: { sku?: string | null; options?: unknown } | null;
  /**
   * M159: the order line's options in the buyer's language (OrderItem
   * column); used when its locale matches the session locale.
   */
  variant_options_display?: unknown;
  /**
   * M159: live option labels of the session locale (a quote item, which
   * has no order snapshot yet). Null / absent = canonical text.
   */
  option_labels?: VariantOptionLabels | null;
  /**
   * Designer app (M5.5): the line's add-ons, already inside `unit_price`;
   * named in the line name. A quote item carries them directly, an order
   * item through its frozen design.
   */
  designer_addons?: Pick<PricedAddon, 'label' | 'qty' | 'type'>[] | null;
  design?: { price_breakdown?: unknown } | null;
  /**
   * The line's snapshot (an OrderItem column, or the quote item's key):
   * only the literal `false` makes the line a `digital` one.
   */
  requires_shipping?: boolean | null;
}

export interface KustomAddressInput {
  full_name: string;
  line1: string;
  line2?: string | null;
  city: string;
  state?: string | null;
  postal_code: string;
  country_code: string;
  phone?: string | null;
  /** M175: the "c/o" line of the address; sent to Kustom when set. */
  care_of?: string | null;
}

/** The amounts every line builder needs; an Order row satisfies it. */
export interface KustomLinesInput {
  currency: string;
  shipping_cost: unknown;
  discount_amount: unknown;
  /** INCLUSIVE: tax inside; EXCLUSIVE: tax already added on top. */
  total: unknown;
  items: KustomOrderItemInput[];
  /** Defaults to INCLUSIVE (every amount already contains its tax). */
  tax_pricing_mode?: KustomTaxPricingMode | null;
  /** Tax of the shipping line (major units) and its rate. */
  shipping_tax_amount?: unknown;
  shipping_tax_rate_bp?: number | null;
}

/**
 * b2b app: the company snapshot of an order (D4), all null / absent for a
 * person. An Order row satisfies it; a session passes its own snapshot.
 */
export interface KustomCompanyInput {
  customer_type?: BuyerType | null;
  company_name?: string | null;
  org_number?: string | null;
  vat_number?: string | null;
  buyer_reference?: string | null;
}

export interface KustomOrderInput extends KustomLinesInput, KustomCompanyInput {
  id: string;
  order_number: string;
  subtotal: unknown;
  /** Snapshotted method name; becomes the shipping line's name when set. */
  shipping_method_name?: string | null;
  address: KustomAddressInput;
  customer: {
    phone?: string | null;
    user?: { email?: string | null } | null;
  };
  /**
   * The order's snapshot (`Order.requires_shipping`): only the literal
   * `false` drops the shipping address section and prefill.
   */
  requires_shipping?: boolean | null;
}

export interface KustomMapperContext {
  storeSlug: string;
  /** Verified custom domain of the store, when it has one. */
  customDomain?: string | null;
  /** Store content locale, e.g. 'sv', 'en'. */
  primaryLocale: string | null | undefined;
  /** Store terms page path (`/<slug>`); null/undefined → the platform page. */
  termsPath?: string | null;
  /** STOREFRONT_URL, no trailing slash needed. */
  storefrontBase: string;
  /**
   * Terms checkbox (M190): the absolute terms URL of the store's checkbox
   * setting. Wins over `termsPath`; null/undefined leaves the URL as it was.
   */
  termsUrl?: string | null;
  /** PUBLIC_API_URL, no trailing slash needed. */
  apiBase: string;
  pushToken: string;
  /**
   * b2b app: `options.allowed_customer_types`, set only when the store
   * accepts company purchases. Undefined leaves the payload as it always was.
   */
  allowedCustomerTypes?: KustomCustomerType[];
}

// ── Locale ──────────────────────────────────────────────────────────────────

// Kustom's core markets each have one canonical checkout locale. When the
// customer ships to one of them, that locale wins over the store language:
// it selects the market-specific payment methods (Swish, invoice, ...).
const COUNTRY_LOCALES: Record<string, string> = {
  SE: 'sv-SE',
  NO: 'nb-NO',
  FI: 'fi-FI',
  DK: 'da-DK',
  DE: 'de-DE',
  AT: 'de-AT',
  NL: 'nl-NL',
  GB: 'en-GB',
  US: 'en-US',
  CH: 'de-CH',
  ES: 'es-ES',
  FR: 'fr-FR',
  BE: 'nl-BE',
  PL: 'pl-PL',
};

// Store content locale → RFC 1766 checkout locale. Arabic has no Kustom
// locale, so it falls back to British English like any unknown language.
const LANGUAGE_LOCALES: Record<string, string> = {
  en: 'en-GB',
  sv: 'sv-SE',
  de: 'de-DE',
  fr: 'fr-FR',
  tr: 'tr-TR',
  nb: 'nb-NO',
  no: 'nb-NO',
  da: 'da-DK',
  fi: 'fi-FI',
  nl: 'nl-NL',
  es: 'es-ES',
  pl: 'pl-PL',
};

export function resolveKustomLocale(
  primaryLocale: string | null | undefined,
  countryCode: string | null | undefined,
): string {
  const country = (countryCode ?? '').toUpperCase();
  if (COUNTRY_LOCALES[country]) return COUNTRY_LOCALES[country];
  const lang = (primaryLocale ?? 'en').toLowerCase().split(/[-_]/)[0];
  return LANGUAGE_LOCALES[lang] ?? 'en-GB';
}

// ── Names / addresses ───────────────────────────────────────────────────────

function pickTitle(
  translations: Translation[] | undefined,
  locale: string,
): string {
  if (!translations?.length) return '';
  return (
    translations.find((t) => t.locale === locale)?.title ||
    translations.find((t) => t.locale === 'en')?.title ||
    translations[0].title ||
    ''
  );
}

function variantLabel(options: unknown): string {
  if (!options || typeof options !== 'object') return '';
  return Object.values(options as Record<string, unknown>)
    .filter((v) => typeof v === 'string' && v)
    .join(' / ');
}

/**
 * M159: the chosen options in the line's language: the order snapshot when
 * it was taken in `locale`, else the live labels of a quote item, else the
 * canonical values (exactly today's text).
 */
function translatedVariantLabel(
  item: KustomOrderItemInput,
  locale: string,
): string {
  const options = item.variant?.options;
  if (!options || typeof options !== 'object') return '';
  const snap = snapshotEntriesFor(item.variant_options_display, locale);
  const entries =
    snap ??
    (item.option_labels
      ? optionDisplayEntries(options, item.option_labels)
      : null);
  if (!entries) return variantLabel(options);
  return formatOptionValues(entries.filter((e) => e.value !== ''));
}

/** Display name of a line: translated title plus the chosen variant, if any. */
export function resolveItemName(
  item: KustomOrderItemInput,
  locale: string,
): string {
  const title =
    pickTitle(item.custom_product?.translations, locale) ||
    pickTitle(item.product?.translations, locale) ||
    'Item';
  const variant = translatedVariantLabel(item, locale);
  const base = variant ? `${title} (${variant})` : title;
  // M5.5: "Poster (A3) + Dubbelsidig, Poster × 2" for designed lines with
  // add-ons; every other line keeps its name.
  const addons = addonNamesText(
    item.designer_addons ?? orderAddonsOf(item.design?.price_breakdown),
    locale,
  );
  // Kustom caps line names at 255 characters.
  return (addons ? `${base} + ${addons}` : base).slice(0, 255);
}

/** Split "Anna Maria Svensson" into given/family the way Kustom expects. */
export function splitFullName(fullName: string): {
  given_name: string;
  family_name: string;
} {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { given_name: '', family_name: '' };
  if (parts.length === 1) return { given_name: parts[0], family_name: '' };
  return {
    given_name: parts.slice(0, -1).join(' '),
    family_name: parts[parts.length - 1],
  };
}

/** Longest buyer name stored (Order.buyer_name is VARCHAR(200)). */
export const BUYER_NAME_MAX_LENGTH = 200;

/**
 * M175: the name of the person who BOUGHT, as stored on Order.buyer_name:
 * the name on Kustom's billing address, else (no billing name reported) the
 * one on the shipping address. Null when Kustom reported no name at all.
 */
export function kustomBuyerName(
  billing:
    | { given_name?: string | null; family_name?: string | null }
    | null
    | undefined,
  shipping?:
    | { given_name?: string | null; family_name?: string | null }
    | null
    | undefined,
): string | null {
  const nameOf = (
    a:
      | { given_name?: string | null; family_name?: string | null }
      | null
      | undefined,
  ) =>
    [a?.given_name, a?.family_name]
      .map((p) => (typeof p === 'string' ? p.trim() : ''))
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .slice(0, BUYER_NAME_MAX_LENGTH)
      .trim();
  return nameOf(billing) || nameOf(shipping) || null;
}

/** Longest "c/o" value stored (Address.care_of is VARCHAR(120)). */
export const CARE_OF_MAX_LENGTH = 120;

/**
 * M175: the "c/o" line of a Kustom address as stored on Address.care_of:
 * trimmed, capped at the column length, null when absent or blank.
 */
export function kustomCareOf(
  address: { care_of?: string | null } | null | undefined,
): string | null {
  const raw = address?.care_of;
  if (typeof raw !== 'string') return null;
  return raw.trim().slice(0, CARE_OF_MAX_LENGTH).trim() || null;
}

export function buildKustomAddress(
  order: Pick<KustomOrderInput, 'address' | 'customer'> & KustomCompanyInput,
): KustomAddress {
  const a = order.address;
  const { given_name, family_name } = splitFullName(a.full_name);
  const email = order.customer.user?.email ?? undefined;
  const phone = a.phone || order.customer.phone || undefined;
  const address: KustomAddress = {
    given_name,
    family_name,
    street_address: a.line1,
    postal_code: a.postal_code,
    city: a.city,
    country: a.country_code.toUpperCase(),
  };
  if (a.line2) address.street_address2 = a.line2;
  if (a.state) address.region = a.state;
  if (email) address.email = email;
  if (phone) address.phone = phone;
  // M175: a stored "c/o" line goes back to Kustom, so the address the
  // shopper confirms in the iframe keeps it (documented address field).
  const careOf = kustomCareOf(a);
  if (careOf) address.care_of = careOf;
  // b2b app: organisation fields, only on a company purchase (Kustom API
  // reference names: organization_name, buyer_reference).
  if (isCompany(order)) {
    if (order.company_name) address.organization_name = order.company_name;
    if (order.buyer_reference) address.buyer_reference = order.buyer_reference;
  }
  return address;
}

function isCompany(input: KustomCompanyInput): boolean {
  return input.customer_type === 'COMPANY';
}

/**
 * b2b app: the `customer` object of a company purchase - Kustom renders the
 * organisation flow by default and prefills the org number (and VAT id when
 * one was given). Undefined for a person, so the key is never sent.
 */
export function buildKustomCustomer(
  input: KustomCompanyInput,
): KustomCustomer | undefined {
  if (!isCompany(input)) return undefined;
  const customer: KustomCustomer = { type: 'organization' };
  if (input.org_number) {
    customer.organization_registration_id = input.org_number;
  }
  if (input.vat_number) customer.vat_id = input.vat_number;
  return customer;
}

/** The company snapshot of a session as the mapper input ({} = person). */
export function companyInputOf(
  buyerType: BuyerType | null | undefined,
  company: CompanySnapshot | null | undefined,
): KustomCompanyInput {
  if (buyerType !== 'COMPANY') return {};
  return {
    customer_type: 'COMPANY',
    company_name: company?.company_name ?? null,
    org_number: company?.org_number ?? null,
    vat_number: company?.vat_number ?? null,
    buyer_reference: company?.buyer_reference ?? null,
  };
}

// ── Lines / amounts ─────────────────────────────────────────────────────────

/**
 * Kustom validates `total_amount == quantity * unit_price - total_discount_amount`
 * on every line. Our stored unit/total prices are independently rounded to two
 * decimals, so derive the two from the line total: any rounding gap becomes a
 * (non-negative) line discount, or a bumped unit price when the total is the
 * larger one — the line total is what the customer actually pays.
 */
function consistentLineAmounts(
  unitMinor: number,
  totalMinor: number,
  quantity: number,
): { unit_price: number; total_amount: number; total_discount_amount: number } {
  const qty = Math.max(1, quantity);
  let unit = unitMinor;
  if (unit * qty < totalMinor) unit = Math.ceil(totalMinor / qty);
  return {
    unit_price: unit,
    total_amount: totalMinor,
    total_discount_amount: unit * qty - totalMinor,
  };
}

function pricingModeOf(order: Pick<KustomLinesInput, 'tax_pricing_mode'>) {
  return order.tax_pricing_mode === 'EXCLUSIVE' ? 'EXCLUSIVE' : 'INCLUSIVE';
}

export interface KustomLineOptions {
  /** Name of the shipping line, e.g. the selected option's localized name. */
  shippingName?: string;
}

/**
 * Order lines from the priced items. Every line carries the tax the engine
 * computed for it (rate + amount): Kustom checks each line's tax against
 * its rate, so the order discount — which the engine allocated across the
 * lines before taxing them — is applied here the same way, as the line's
 * `total_discount_amount` (same largest-remainder split, same shares),
 * rather than as a separate negative line that could not carry one rate.
 * In EXCLUSIVE mode the line amounts sent are gross (net + tax) because
 * Kustom prices are tax inclusive by definition; the order total already
 * includes the tax in that mode.
 */
export function buildKustomOrderLines(
  order: KustomLinesInput,
  locale: string,
  opts: KustomLineOptions = {},
): KustomOrderLine[] {
  const cur = order.currency;
  const exclusive = pricingModeOf(order) === 'EXCLUSIVE';
  const minor = (v: unknown) => toStripeAmount(Number(v ?? 0), cur);

  const lineTotals = order.items.map((item) => minor(item.total_price));
  const discountMinor = Math.min(
    minor(order.discount_amount),
    lineTotals.reduce((s, x) => s + x, 0),
  );
  const shares = allocateLargestRemainder(discountMinor, lineTotals);

  const lines: KustomOrderLine[] = order.items.map((item, i) => {
    const taxMinor = minor(item.tax_amount);
    const rate = clampRateBp(item.tax_rate_bp ?? 0);
    const totalMinor = lineTotals[i] - shares[i] + (exclusive ? taxMinor : 0);
    // The unit price must be on the same footing as the line total: gross
    // in EXCLUSIVE mode, else `quantity * unit_price` undershoots the gross
    // total and the unit gets bumped (or a phantom discount appears).
    const netUnitMinor = minor(item.unit_price);
    const unitMinor = exclusive
      ? netUnitMinor + addedTaxMinor(netUnitMinor, rate)
      : netUnitMinor;
    const amounts = consistentLineAmounts(unitMinor, totalMinor, item.quantity);
    return {
      // A line that requires no shipping (service / digital product).
      type: orderLineRequiresShipping(item) ? 'physical' : 'digital',
      reference: (item.variant?.sku || item.id).slice(0, 64),
      name: resolveItemName(item, locale),
      quantity: item.quantity,
      quantity_unit: 'pcs',
      ...amounts,
      tax_rate: rate,
      total_tax_amount: taxMinor,
    };
  });

  const shippingTax = minor(order.shipping_tax_amount);
  const shippingMinor =
    minor(order.shipping_cost) + (exclusive ? shippingTax : 0);
  if (shippingMinor > 0) {
    lines.push({
      type: 'shipping_fee',
      reference: 'shipping',
      name: (opts.shippingName || 'Shipping').slice(0, 255),
      quantity: 1,
      unit_price: shippingMinor,
      total_amount: shippingMinor,
      total_discount_amount: 0,
      tax_rate: clampRateBp(order.shipping_tax_rate_bp ?? 0),
      total_tax_amount: shippingTax,
    });
  }

  // Kustom also requires order_amount == sum(total_amount). The order total is
  // the authoritative figure (it is what validation and push compare against),
  // so absorb any leftover rounding in a one-off, untaxed adjustment line.
  const orderMinor = minor(order.total);
  const linesMinor = lines.reduce((s, l) => s + l.total_amount, 0);
  const gap = orderMinor - linesMinor;
  if (gap !== 0) {
    lines.push({
      type: gap > 0 ? 'surcharge' : 'discount',
      reference: 'rounding',
      name: 'Rounding adjustment',
      quantity: 1,
      unit_price: gap,
      total_amount: gap,
      total_discount_amount: 0,
      tax_rate: 0,
      total_tax_amount: 0,
    });
  }

  return lines;
}

/** `order_tax_amount` is the sum of the lines, never recomputed from the total. */
export function sumKustomTax(lines: KustomOrderLine[]): number {
  return lines.reduce((s, l) => s + l.total_tax_amount, 0);
}

// ── Shipping options ────────────────────────────────────────────────────────

/**
 * A shipping method priced for one destination, as the shipping module
 * quotes it (ShippingService.quoteForItems, one entry per ShippingMethod).
 */
export interface ShippingQuoteOption {
  /** The ShippingMethod id — what the order stores as shipping_method_id. */
  id: string;
  name: string;
  /** Overrides the "<min>–<max> days" text, e.g. "Pick up in store". */
  description?: string;
  type: 'delivery' | 'pickup';
  /** Major units. */
  cost: number;
  estimated_days?: { min: number; max: number } | null;
}

// "business days" per store content locale, singular and plural; the
// storefront shows the same words (web checkout.businessDays).
const BUSINESS_DAYS: Record<string, { one: string; other: string }> = {
  en: { one: 'business day', other: 'business days' },
  sv: { one: 'arbetsdag', other: 'arbetsdagar' },
  de: { one: 'Werktag', other: 'Werktage' },
  fr: { one: 'jour ouvrable', other: 'jours ouvrables' },
  tr: { one: 'iş günü', other: 'iş günü' },
  ar: { one: 'يوم عمل', other: 'أيام عمل' },
  ku: { one: 'roja kar', other: 'rojên kar' },
};

function baseLanguage(locale: string | null | undefined): string {
  return (locale ?? 'en').toLowerCase().split(/[-_]/)[0];
}

/** "3–7 arbetsdagar" / "3 business days" in the given locale (English fallback). */
export function formatEstimatedDays(
  days: { min: number; max: number } | null | undefined,
  locale: string | null = 'en',
): string | undefined {
  if (!days) return undefined;
  const words = BUSINESS_DAYS[baseLanguage(locale)] ?? BUSINESS_DAYS.en;
  if (days.min === days.max) {
    return `${days.min} ${days.min === 1 ? words.one : words.other}`;
  }
  return `${days.min}–${days.max} ${words.other}`;
}

// A number (or range) followed by a day word in any storefront language:
// "2–4 arbetsdagar", "1-3 days", "3 Werktage", "2 à 4 jours", "2-4 iş günü",
// "٣ أيام", "2–4 rojên kar". Matching is deliberately loose: a false positive only drops the
// extra estimate line, a false negative shows a second delivery time.
const DELIVERY_TIME_IN_NAME =
  /[0-9\u0660-\u0669]+\s*(?:(?:[–—-]|to|till|bis|à|ile)\s*[0-9\u0660-\u0669]+\s*)?(?:business\s+|working\s+|iş\s+)?(?:days?|dag(?:ar)?|arbetsdag(?:ar)?|vardag(?:ar)?|werktag(?:e|en)?|tag(?:e|en)?|jours?|gün|roj(?:a|ên|an)?|يوم|أيام)/i;

/** True when a shipping method's own name already states a delivery time. */
export function nameStatesDeliveryTime(
  name: string | null | undefined,
): boolean {
  return Boolean(name) && DELIVERY_TIME_IN_NAME.test(name as string);
}

/**
 * Second line of a Kustom shipping option: an explicit description (pickup
 * text) wins; otherwise the estimated days in the session locale, unless the
 * method name already carries a delivery time ("Standardfrakt (Skickas inom
 * 2–4 arbetsdagar)") — a second, differently worded range would contradict it.
 */
export function shippingOptionDescription(
  q: Pick<ShippingQuoteOption, 'name' | 'description' | 'estimated_days'>,
  locale: string | null = 'en',
): string | undefined {
  if (q.description) return q.description;
  if (nameStatesDeliveryTime(q.name)) return undefined;
  return formatEstimatedDays(q.estimated_days, locale);
}

/**
 * Kustom `shipping_options` for a set of quotes. The selected id (what the
 * customer picked in the iframe) is preselected when it is still offered,
 * else the first option — Kustom needs exactly one preselected entry.
 * Pickup methods are flagged `PickUpStore`, everything else `Home`, so the
 * iframe can label them accordingly. `taxRateBp` is the shipping tax rate
 * the engine resolved for the order; in EXCLUSIVE mode the option price
 * sent is gross (cost + tax) since Kustom prices include tax.
 */
export function buildKustomShippingOptions(
  quotes: ShippingQuoteOption[],
  currency: string,
  taxRateBp: number,
  selectedId?: string | null,
  pricingMode: KustomTaxPricingMode = 'INCLUSIVE',
  locale: string | null = 'en',
): KustomShippingOption[] {
  const preselectedId = quotes.some((q) => q.id === selectedId)
    ? selectedId
    : quotes[0]?.id;
  const rate = clampRateBp(taxRateBp);
  return quotes.map((q) => {
    const net = toStripeAmount(q.cost, currency);
    const tax =
      pricingMode === 'EXCLUSIVE'
        ? addedTaxMinor(net, rate)
        : includedTaxMinor(net, rate);
    const price = pricingMode === 'EXCLUSIVE' ? net + tax : net;
    const option: KustomShippingOption = {
      id: q.id,
      name: q.name.slice(0, 255),
      price,
      tax_rate: rate,
      tax_amount: tax,
      preselected: q.id === preselectedId,
      shipping_method: q.type === 'pickup' ? 'PickUpStore' : 'Home',
    };
    const description = shippingOptionDescription(q, locale);
    if (description) option.description = description.slice(0, 255);
    return option;
  });
}

// ── URLs ────────────────────────────────────────────────────────────────────

/**
 * Base URL of the store pages Kustom redirects the customer back to. The
 * customer's session lives in localStorage, i.e. per origin, so the redirect
 * must land on the origin they shopped on: the custom domain when the store
 * has one, otherwise the platform `/store/{slug}` path (which the storefront
 * proxy redirects to the store subdomain, query string included).
 */
export function resolveStoreBase(
  storefrontBase: string,
  storeSlug: string,
  customDomain?: string | null,
): string {
  const domain = (customDomain ?? '')
    .trim()
    .replace(/^https?:\/\//, '')
    .replace(/\/$/, '');
  if (domain) return `https://${domain}`;
  return `${storefrontBase.replace(/\/$/, '')}/store/${storeSlug}`;
}

function apiBaseOf(ctx: { apiBase: string }): string {
  return `${ctx.apiBase.replace(/\/$/, '')}/api`;
}

/**
 * Merchant URLs exactly as agreed in API-CONTRACT.md. `{checkout.order.id}` is
 * a literal placeholder Kustom substitutes with its own checkout id.
 */
export function buildKustomMerchantUrls(
  orderId: string,
  ctx: KustomMapperContext,
): KustomMerchantUrls {
  const base = resolveStoreBase(
    ctx.storefrontBase,
    ctx.storeSlug,
    ctx.customDomain,
  );
  const api = apiBaseOf(ctx);
  const oid = encodeURIComponent(orderId);
  const token = encodeURIComponent(ctx.pushToken);
  return {
    // The store's own published terms page when it has one, else the
    // platform legal page every storefront mirrors under /legal/{slug}.
    // M190: the terms URL of the store's checkbox setting wins over both.
    terms: ctx.termsUrl || `${base}${ctx.termsPath ?? PLATFORM_TERMS_PATH}`,
    checkout: `${base}/checkout/kustom?orderId=${oid}`,
    confirmation: `${base}/checkout/kustom/confirmation?orderId=${oid}&kustom_order_id={checkout.order.id}`,
    push: `${api}/payments/kustom/push?order_id=${oid}&token=${token}&kustom_order_id={checkout.order.id}`,
    validation: `${api}/payments/kustom/validation?order_id=${oid}&token=${token}`,
  };
}

// ── Payload (order-first flow) ──────────────────────────────────────────────

/** Full create/update body for `/checkout/v3/orders`. */
export function buildKustomCheckoutPayload(
  order: KustomOrderInput,
  ctx: KustomMapperContext,
): KustomCheckoutPayload {
  const country = order.address.country_code.toUpperCase();
  const contentLocale = (ctx.primaryLocale ?? 'en').toLowerCase();
  const locale = resolveKustomLocale(ctx.primaryLocale, country);
  const address = buildKustomAddress(order);
  const lines = buildKustomOrderLines(order, contentLocale, {
    shippingName: order.shipping_method_name ?? undefined,
  });
  const customer = buildKustomCustomer(order);
  // Nothing to ship: no shipping address section in the iframe and no
  // shipping prefill; the billing address is the order's only address.
  const requiresShipping = orderRequiresShipping(order);

  return {
    purchase_country: country,
    purchase_currency: order.currency.toUpperCase(),
    locale,
    order_amount: toStripeAmount(Number(order.total), order.currency),
    order_tax_amount: sumKustomTax(lines),
    order_lines: lines,
    // Reference1 is what push/validation verify against; reference2 is the
    // human-readable number shown in the Kustom merchant portal.
    merchant_reference1: order.id,
    merchant_reference2: order.order_number,
    merchant_urls: buildKustomMerchantUrls(order.id, ctx),
    // Prefill both with what the customer typed on our checkout page; they may
    // still change the shipping address inside the iframe.
    billing_address: address,
    ...(requiresShipping ? { shipping_address: address } : {}),
    // b2b app: both keys are absent (not undefined) without the app.
    ...(customer ? { customer } : {}),
    options: {
      auto_capture: false,
      allow_separate_shipping_address: requiresShipping,
      // Fail the purchase when our validation callback cannot answer in
      // time: stock and order state must be confirmed before Kustom
      // authorizes money, never assumed.
      require_validate_callback_success: true,
      ...(ctx.allowedCustomerTypes
        ? { allowed_customer_types: ctx.allowedCustomerTypes }
        : {}),
    },
  };
}

/** Minor-unit total we expect Kustom to authorize for this order. */
export function expectedKustomAmount(order: {
  total: unknown;
  currency: string;
}): number {
  return toStripeAmount(Number(order.total), order.currency);
}

// ── Payload (session-first flow, API-CONTRACT-B.md) ─────────────────────────

export interface KustomSessionMapperContext {
  storeSlug: string;
  customDomain?: string | null;
  primaryLocale: string | null | undefined;
  /** Store terms page path (`/<slug>`); null/undefined → the platform page. */
  termsPath?: string | null;
  /**
   * Terms checkbox (M190), from the session's own snapshot: the absolute
   * terms URL (wins over `termsPath`) and the required checkbox shown above
   * the pay button. Both absent for a session without a snapshot, whose
   * payload is then exactly what it always was.
   */
  termsUrl?: string | null;
  termsCheckbox?: KustomAdditionalCheckbox | null;
  storefrontBase: string;
  apiBase: string;
  sessionId: string;
  /**
   * Storefront secret: returned to the browser, so it only authenticates the
   * storefront-facing endpoints and the confirmation redirect URL.
   */
  token: string;
  /**
   * Server-side secret: only ever placed in the merchant URLs Kustom calls
   * (push, validation, address_update, shipping_option_update). Never
   * returned to the storefront.
   */
  callbackToken: string;
  /** b2b app: see KustomMapperContext.allowedCustomerTypes. */
  allowedCustomerTypes?: KustomCustomerType[];
}

/** A priced checkout session: the quote plus what Kustom should prefill. */
export interface KustomSessionInput extends KustomLinesInput {
  /** ISO 3166-1 alpha-2 country the purchase is made in. */
  purchaseCountry: string;
  /**
   * Markets app: every country the market ships to. With more than one, the
   * shopper may pick any of them inside the iframe (`shipping_countries`);
   * absent outside a market so the payload stays unchanged.
   */
  shippingCountries?: string[];
  /** `merchant_reference1` — the session id until the order exists. */
  reference: string;
  reference2?: string;
  email?: string | null;
  phone?: string | null;
  /** Prefilled billing/shipping address (logged-in customers). */
  address?: KustomAddressInput | null;
  /** Options to offer for the current destination; empty until known. */
  shippingOptions: ShippingQuoteOption[];
  selectedShippingId?: string | null;
  /** Session content locale (shopper's language); the shipping option
   *  texts follow it. Absent = the store primary locale. */
  locale?: string | null;
  /** b2b app: the buyer type the session runs as (absent = person). */
  buyerType?: BuyerType | null;
  /** b2b app: the company prefill of a COMPANY session, if any was given. */
  company?: CompanySnapshot | null;
  /**
   * From the quote (`quote.requires_shipping !== false`): only the literal
   * `false` drops the shipping address section and prefill. Absent = the
   * session requires shipping.
   */
  requiresShipping?: boolean;
}

/**
 * Merchant URLs of the session-first flow, all keyed by session id. The
 * confirmation page (opened in the shopper's browser) carries the storefront
 * token; the four server-to-server callbacks carry the callback token only.
 */
export function buildKustomSessionMerchantUrls(
  ctx: KustomSessionMapperContext,
): KustomMerchantUrls {
  const base = resolveStoreBase(
    ctx.storefrontBase,
    ctx.storeSlug,
    ctx.customDomain,
  );
  const api = `${apiBaseOf(ctx)}/payments/kustom/checkout`;
  const sid = encodeURIComponent(ctx.sessionId);
  const token = encodeURIComponent(ctx.token);
  const callback = encodeURIComponent(ctx.callbackToken);
  const auth = `session_id=${sid}&token=${callback}`;
  return {
    terms: ctx.termsUrl || `${base}${ctx.termsPath ?? PLATFORM_TERMS_PATH}`,
    checkout: `${base}/checkout?kustom_session=${sid}`,
    confirmation: `${base}/checkout/kustom/confirmation?session=${sid}&token=${token}&kustom_order_id={checkout.order.id}`,
    push: `${api}/push?${auth}&kustom_order_id={checkout.order.id}`,
    validation: `${api}/validation?${auth}`,
    address_update: `${api}/address-update?${auth}`,
    shipping_option_update: `${api}/shipping-option-update?${auth}`,
  };
}

/**
 * Amounts, lines and shipping options of a session — the body of an
 * address_update / shipping_option_update response, and the money part of
 * the create/update payload. The selected option's cost is already inside
 * `total` / `shipping_cost` (the quote priced it), so the shipping_fee line
 * simply mirrors it.
 */
export function buildKustomSessionAmounts(
  input: KustomSessionInput,
  ctx: KustomSessionMapperContext,
): KustomCheckoutUpdateResponse {
  const contentLocale = (ctx.primaryLocale ?? 'en').toLowerCase();
  const shippingOptions = buildKustomShippingOptions(
    input.shippingOptions,
    input.currency,
    clampRateBp(input.shipping_tax_rate_bp ?? 0),
    input.selectedShippingId,
    pricingModeOf(input),
    input.locale ?? ctx.primaryLocale ?? 'en',
  );
  const selected = shippingOptions.find((o) => o.preselected);
  const lines = buildKustomOrderLines(input, contentLocale, {
    shippingName: selected?.name,
  });
  return {
    order_amount: toStripeAmount(Number(input.total), input.currency),
    order_tax_amount: sumKustomTax(lines),
    order_lines: lines,
    shipping_options: shippingOptions,
    purchase_currency: input.currency.toUpperCase(),
  };
}

/** Full create/update body for a session-first checkout. */
export function buildKustomSessionPayload(
  input: KustomSessionInput,
  ctx: KustomSessionMapperContext,
): KustomCheckoutPayload {
  const amounts = buildKustomSessionAmounts(input, ctx);
  const country = input.purchaseCountry.toUpperCase();
  const company = companyInputOf(input.buyerType, input.company);
  let address: KustomAddress | undefined;
  if (input.address) {
    address = buildKustomAddress({
      address: input.address,
      customer: { phone: input.phone, user: { email: input.email } },
      ...company,
    });
  } else if (input.email) {
    address = { email: input.email, country };
  }
  // b2b app: a company session with an email-only prefill (logged-in
  // customer without a saved address) still prefills the organisation name
  // / reference. Never invents an address: updates send no prefill at all,
  // and a partial billing_address could clobber what the shopper typed.
  if (isCompany(company) && address && !input.address) {
    const org: KustomAddress = { ...address };
    if (company.company_name) org.organization_name = company.company_name;
    if (company.buyer_reference) org.buyer_reference = company.buyer_reference;
    if (org.organization_name || org.buyer_reference) address = org;
  }
  const customer = buildKustomCustomer(company);
  // Nothing to ship: no shipping address section and no shipping prefill.
  const requiresShipping = orderRequiresShipping({
    requires_shipping: input.requiresShipping,
  });

  const payload: KustomCheckoutPayload = {
    purchase_country: country,
    purchase_currency: amounts.purchase_currency,
    locale: resolveKustomLocale(ctx.primaryLocale, country),
    order_amount: amounts.order_amount,
    order_tax_amount: amounts.order_tax_amount,
    order_lines: amounts.order_lines,
    merchant_reference1: input.reference,
    merchant_urls: buildKustomSessionMerchantUrls(ctx),
    options: {
      auto_capture: false,
      allow_separate_shipping_address: requiresShipping,
      require_validate_callback_success: true,
      // b2b app: absent without the app, so the payload stays identical.
      ...(ctx.allowedCustomerTypes
        ? { allowed_customer_types: ctx.allowedCustomerTypes }
        : {}),
      // Terms checkbox (M190): absent without a session snapshot.
      ...(ctx.termsCheckbox
        ? { additional_checkboxes: [ctx.termsCheckbox] }
        : {}),
    },
  };
  if (input.reference2) payload.merchant_reference2 = input.reference2;
  const shippingCountries = [
    ...new Set(
      (input.shippingCountries ?? [])
        .map((c) => c.trim().toUpperCase())
        .filter((c) => /^[A-Z]{2}$/.test(c)),
    ),
  ];
  if (shippingCountries.length > 1) {
    // The purchase country must be one of them.
    if (!shippingCountries.includes(country))
      shippingCountries.unshift(country);
    payload.shipping_countries = shippingCountries;
  }
  if (address) {
    payload.billing_address = address;
    if (requiresShipping) payload.shipping_address = address;
  }
  if (customer) payload.customer = customer;
  // Omitted (not an empty array) until a destination is known.
  if (amounts.shipping_options.length) {
    payload.shipping_options = amounts.shipping_options;
  }
  return payload;
}
