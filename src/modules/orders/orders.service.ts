import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Inject,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import {
  buildOptionsDisplaySnapshot,
  labelsForLocale,
  type VariantOptionLabels,
} from '../../common/catalog/variant-option-labels';
import { randomBytes, randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import {
  storeNotLive,
  type PreLiveViewerCheck,
} from '../../common/stores/store-gate';
import { isOwnKeyTestMode } from '../payments/payment-route';
import {
  CommissionStatus,
  FulfillerType,
  Prisma,
  FulfillmentStatus,
  OrderStatus,
  PaymentMethod,
  PricingType,
  ProductStatus,
  ShippingMethodType,
  StoreStatus,
  StoreType,
  TaxPricingMode,
  UserRole,
} from '@prisma/client';
import {
  CreateOrderDto,
  UpdateOrderStatusDto,
  UpdateFulfillmentDto,
} from './dto/order.dto';
import { SecurityAuditService } from '../security/security-audit.service';
import type { RequestMeta } from '../security/request-meta';
import {
  deletableReason,
  ADMIN_STOCK_RETURN_STATUSES,
  STOCK_RELEASED_PAYMENT_STATUSES,
  STOCK_RELEASED_STATUSES,
  STOCK_RETAKEN_MARKER,
  STOCK_RETURNED_MARKER,
  orderHoldsStock,
  trashActorLabel,
  withoutDeletedBy,
  type TrashActor,
  type BulkTrashResult,
} from './order-trash';
import { PromotionsService } from '../promotions/promotions.service';
import {
  ShippingService,
  type QuotedShippingMethod,
} from '../shipping/shipping.service';
import { MailService } from '../mail/mail.service';
import { InvoiceTriggersService } from '../invoices/invoice-triggers.service';
import { MetaConversionsService } from '../meta-capi/meta-conversions.service';
import type { TrackingContext } from '../meta-capi/tracking-context';
import { RevalidationService } from '../../common/revalidation/revalidation.service';
import { ReviewsService } from '../reviews/reviews.service';
import {
  isStockMoveVisible,
  loadedStockBefore,
  netStockMoves,
  type StockMove,
} from './stock-visibility';
import { computeBundlePricing } from '../bundles/bundle-pricing.util';
import {
  currencyDecimals,
  fromStripeAmount,
  resolveOrderCurrency,
  roundMoney,
  toStripeAmount,
} from '../../common/money/currency.util';
import { splitProviderShares } from '../../common/money/provider-share.util';
import { effectiveCodEnabled } from '../stores/cod-policy';
import { allocateLargestRemainder } from '../../common/money/tax.util';
import { MarketsContextService } from '../markets/markets-context.service';
import {
  MarketPricingService,
  type MarketPriceMap,
} from '../markets/market-pricing.service';
import type { MarketContext } from '../markets/market-context';
import type { QuoteMarketInfo } from '../markets/market.types';
import {
  marketAllowsMethod,
  marketPaymentMethodNotAllowed,
  paymentMethodOfOrder,
} from '../markets/payment-methods';
import { normalizeHostname } from '../../common/domains/reserved-hosts';
import {
  TaxService,
  exemptNetPrices,
  netOfRate,
  taxStoreSelect,
  type ExemptNetPricesResult,
  type TaxComputeResult,
  type TaxDestination,
  type TaxLine,
  type TaxLineInput,
  type TaxStoreFields,
  deriveNetTotals,
} from '../taxes/tax.service';
import {
  bundleUnitBelowFloor,
  loadPriceFloorSetup,
} from '../custom-products/price-floor';
import { computeMarketplaceCommission } from './marketplace-commission';
import { forBuyer } from './buyer-order-view';
import {
  ORDER_TERMS_ACCEPTANCE_OPT_IN,
  buildTermsAcceptance,
  publicTermsAcceptance,
  termsNotAccepted,
  type TermsAcceptance,
} from '../../common/terms-acceptance/terms-acceptance';
import {
  termsCheckboxOf,
  type TermsCheckboxSettings,
} from '../stores/checkout-settings';
import {
  INTERNAL_NOTE_CLEARED,
  INTERNAL_NOTE_MAX,
  INTERNAL_NOTE_TIMELINE_STATUS,
  INTERNAL_NOTE_UPDATED,
  ORDER_INTERNAL_NOTE_OPT_IN,
  internalNoteActorLabel,
  internalNoteChange,
  internalNoteStampMatches,
  normalizeInternalNote,
  withInternalNoteFlag,
  withoutInternalNote,
  withoutInternalNoteRows,
  type InternalNoteView,
} from './order-internal-note';
import { forProvider } from './provider-order-view';
import {
  CUSTOM_LINE_STOCK_ENV,
  customLineHoldsStock,
  lineStockTarget,
  parseCustomLineStockSince,
} from './custom-line-stock';
import {
  couponBelowProviderCost,
  couponBelowProviderCostError,
} from '../promotions/coupon-provider-floor';
import { resolveVariantImage } from '../../common/catalog/variant-image.util';
import {
  isKustomEnabledForStore,
  kustomCreatorSelect,
  type KustomCreatorFields,
} from '../payments/kustom/kustom.eligibility';
import { resolveStoreBase } from '../payments/kustom/kustom.mapper';
import {
  type CartLineLike,
  type NormalizedCartLine,
  normalizeCartLine,
} from '../cart/cart-line';
import { B2B_COMPANY_NOT_ALLOWED, B2bService } from '../b2b/b2b.service';
import {
  cartRequiresShipping,
  fulfilmentRunsShippedHooks,
  lineRequiresShipping,
  orderRequiresShipping,
  type ShippingFlagSource,
} from '../../common/shipping/requires-shipping';
import {
  assertLineLimits,
  lineLimitOf,
  type LineLimit,
} from '../cart/max-per-order';
import type {
  B2bTotals,
  BuyerType,
  CompanySnapshot,
  QuoteTaxExemption,
  TaxExemptReason,
} from '../b2b/b2b.types';
import { B2bTaxExemptionService } from '../b2b/b2b-tax-exemption.service';
import {
  PersonalizationCoreService,
  type LineContext,
  type OrderValueRow,
  type UploadRef,
} from '../../common/personalization/personalization-core.service';
import type { NormalizedValues } from '@multi-stores/core/personalization/rules';
import { CustomerUploadsService } from '../customer-uploads/customer-uploads.service';
import {
  assertAmountFits,
  assertPriceEvaluated,
  PersonalizationService,
  type ActiveVariantsCache,
} from '../personalization/personalization.service';
import { personalizationInvalid } from '../personalization/personalization-runtime';
import type {
  PFieldDef,
  PLine,
  PResult,
} from '@multi-stores/core/personalization/types';
import { ProductionTriggersService } from '../production/production-triggers.service';
import {
  isProductionFilter,
  productionWhere,
} from '../production/production-where';
import {
  DesignerCartService,
  type DesignerLine,
  type DesignerLineMode,
} from '../designer/designer-cart.service';
import {
  convertAddonLines,
  type PricedAddon,
} from '../designer/designer-addons';
import { backTextRowsOf } from '../designer/designer-back';
import { assertCustomerStore } from '../../common/customers/customer-store';
import {
  LineUnavailableError,
  cartItemsUnavailable,
  isLineUnavailable,
  unavailableEntry,
  type UnavailableCartItem,
} from './cart-items-availability';
import {
  DESIGNER_TRIGGERS_PORT,
  type DesignerTriggersPort,
} from '../../common/ports/designer-triggers.port';
import {
  AB_ATTRIBUTION_PORT,
  type AbAttributionPort,
} from '../../common/ports/ab-attribution.port';
import {
  CATALOG_MODE_PORT,
  type CatalogModePort,
} from '../../common/ports/catalog-mode.port';
import {
  customerVatEvidence,
  decideTaxExemption,
  type ExemptionInputs,
  type TaxExemptionDecision,
} from '../b2b/reverse-charge';

// Callback run after an order's status becomes SHIPPED. Registered by payment
// providers that capture on shipment (Kustom); see registerShippedHook.
type ShippedHook = (orderId: string) => Promise<void>;

// Callback run when a COD order is created (M191: push to the store owner's
// phones). Registered by OrderPushService; see registerNewOrderPush.
type NewOrderPushHook = (orderId: string) => Promise<unknown>;

/**
 * The relations resolveOrderItemImage() reads from an order line. Every
 * read path includes a superset of these (all fields optional so partial
 * includes still type-check).
 */
interface OrderItemImageSource {
  custom_product?: {
    mockup_images?: { url: string }[] | null;
    product?: {
      variant_option_config?: unknown;
      images?: { url: string }[] | null;
    } | null;
  } | null;
  variant?: {
    product?: {
      variant_option_config?: unknown;
      images?: { url: string }[] | null;
    } | null;
    options?: unknown;
    images?: { url: string }[] | null;
  } | null;
  product?: {
    variant_option_config?: unknown;
    images?: { url: string }[] | null;
  } | null;
}

/**
 * An order line as create() accumulates it before order.create(). Its
 * custom field values are created nested (`custom_field_values.create`,
 * M4.0 K8), inside the same insert as the order.
 */
type PendingOrderItem = Prisma.OrderItemUncheckedCreateWithoutOrderInput;

/** A variant `options` value worth snapshotting (`{name: value}`). */
function isOptionMap(v: Prisma.JsonValue | null): v is Prisma.JsonObject {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** The store columns order pricing depends on. */
interface OrderStoreContext extends TaxStoreFields {
  id: string;
  slug: string;
  creator_id: string;
  store_type: StoreType;
  currency: string | null;
  cod_enabled: boolean;
  is_active: boolean;
  /** Store content locale; shipping method names are snapshotted in it. */
  primary_locale: string | null;
  creator: KustomCreatorFields;
  /** Markets app: the market the order is priced in; null when the app is off. */
  market: MarketContext | null;
  /** b2b app: whether it is in effect (the `b2b` response block is emitted). */
  b2bEnabled: boolean;
  /** b2b app: the buyer type this request runs as (PERSON when the app is off). */
  buyerType: BuyerType;
  /** Personalization app (M4.1 D2): in effect for the store (false when off). */
  personalizationEnabled: boolean;
  /**
   * FIXES-1 item 4: the store is not LIVE and the owner / an admin is
   * testing its checkout through the ACTIVE own Stripe key in TEST mode.
   * The order is created with `is_test`.
   */
  preLiveTest: boolean;
  /**
   * Terms checkbox (M190): the store's enabled checkbox (links + version)
   * and the store's own domain for relative links; null when the store does
   * not require acceptance.
   */
  termsCheckbox: {
    settings: TermsCheckboxSettings;
    customDomain: string | null;
  } | null;
}

/**
 * Owner pre-live checkout (FIXES-1 item 4): who may order on a store that is
 * not LIVE, and with which payment method.
 */
export interface PreLiveOrderInput {
  /** Viewer check of the request (X-Storefront-Viewer); absent = public. */
  viewer?: PreLiveViewerCheck;
  /** Order creation: the requested method (only STRIPE qualifies). */
  paymentMethod?: PaymentMethod;
}

/** A stock reservation to apply atomically right before the order row. */
type StockOp = { kind: 'product' | 'variant'; id: string; qty: number };

/** What priceLine() decides for one line. */
interface PricedLine {
  unitPrice: number;
  originalUnitPrice: number | null;
  providerBasePrice: number;
  fulfillerId: string;
  fulfillerType: 'PROVIDER' | 'CREATOR';
  stockOp: StockOp | null;
  /** Tax class / exemption of the product behind the line. */
  taxClassId: string | null;
  taxExempt: boolean;
  /**
   * Personalization app (M4.1): the evaluator result of an app line (its
   * canonical values and snapshot lines); null on the M4.0 path.
   */
  personalization: PResult | null;
  /** Per-unit personalization delta in the order currency (0 = none). */
  personalizationAmount: number;
  /**
   * Designer app (M5.5): the line's add-ons in the order currency (per
   * unit) and their sum, already inside `unitPrice`. Empty / 0 without.
   */
  designerAddons: PricedAddon[];
  designerAddonsAmount: number;
  /**
   * Production app (M4.3): the variant's option map as sold, stored on the
   * line as `variant_options_snapshot` so the checklist never follows a
   * later edit of the ProductVariant row. Null for lines without a variant.
   */
  variantOptions: Prisma.JsonValue | null;
  /**
   * M159: the product whose translation rows hold the option display labels
   * of `variantOptions` (own product, or a custom product's base product);
   * null for lines without a variant.
   */
  labelsProductId: string | null;
  /**
   * Headless booking B2: the own product's per-order limit (summed over
   * every line of that product after the loop); null without one and on
   * custom-product lines.
   */
  limit: LineLimit | null;
  /**
   * False for a service / digital product (Shopify "Physical product" off):
   * the line gets no shipping rate and is snapshotted on the order line.
   * Decided by lineRequiresShipping() from the product (and, later, the
   * variant) behind the line.
   */
  requiresShipping: boolean;
  /**
   * QShot hand-off: required fields an app line still lacks. Only filled
   * when the caller allowed incomplete lines (quote with
   * `allow_incomplete_personalization`); always empty for an order.
   */
  missingFieldIds: string[];
}

/** What priceLine() needs to evaluate a line's personalization (M4.1). */
interface LinePersonalizationInput {
  ctx: LineContext;
  /** Raw values of the line (cart JSON or the request's customization). */
  raw: unknown;
  locale?: string | null;
  ref: { line_id?: string; line_index?: number };
  /** Active variants per product, shared by every line of the quote / order. */
  activeCache?: ActiveVariantsCache;
  /** M159: option labels per product, shared by every line of the order. */
  labelsCache?: OptionLabelsCache;
  /**
   * QShot hand-off (quote only): a line whose only problems are missing
   * required values is priced instead of rejected. Never set by create().
   */
  allowIncomplete?: boolean;
}

/** M159: option display labels per `productId|locale` (one read each). */
type OptionLabelsCache = Map<string, Promise<VariantOptionLabels | null>>;

type CouponValidation = {
  promotion_id: string;
  type: string;
  value: number;
  discount_amount: number;
  free_shipping: boolean;
};

export type ShippingQuote =
  | {
      available: true;
      /** Cost and days of the chosen method (0 / null when there is none). */
      cost: number;
      estimated_days: { min: number; max: number } | null;
      /** The method the order would use; null when nothing needs shipping. */
      method: QuotedShippingMethod | null;
      /** Every method offered for this destination. */
      methods: QuotedShippingMethod[];
    }
  | { available: false; message: string };

export interface OrderQuoteItem {
  product_id: string | null;
  variant_id: string | null;
  custom_product_id: string | null;
  bundle_offer_id: string | null;
  quantity: number;
  unit_price: number;
  original_unit_price: number | null;
  total_price: number;
  /** Effective tax rate (basis points), tax after the discount share, class. */
  tax_rate_bp: number;
  tax_amount: number;
  tax_class_key: string | null;
  /**
   * Designer app (M5.5): the add-ons priced into `unit_price` (order
   * currency, per unit). Absent on lines without add-ons.
   */
  designer_addons?: PricedAddon[];
  /**
   * Present (always `false`) only on a line that requires no shipping
   * (service / digital product). Absent = requires shipping.
   */
  requires_shipping?: false;
  /**
   * QShot hand-off: present (always `true`) only on a quote asked with
   * `allow_incomplete_personalization` for a line that still lacks
   * required values; `missing_field_ids` names them. The order rejects it.
   */
  personalization_incomplete?: true;
  missing_field_ids?: string[];
}

/** Everything an order from these lines would carry, without creating it. */
export interface OrderQuote {
  items: OrderQuoteItem[];
  subtotal: number;
  shipping_cost: number;
  discount_amount: number;
  /** INCLUSIVE: subtotal + shipping - discount; EXCLUSIVE: plus tax_total. */
  total: number;
  currency: string;
  /** Headline rate (highest on the order) and the tax total — compat. */
  tax_rate_bp: number;
  tax_amount: number;
  tax_lines: TaxLine[];
  tax_total: number;
  tax_pricing_mode: TaxPricingMode;
  tax_basis_country: string | null;
  shipping_tax_amount: number;
  shipping_tax_rate_bp: number;
  /** Null when no destination country was given (shipping not computed). */
  shipping: ShippingQuote | null;
  /** The chosen shipping method (what the order would snapshot). */
  shipping_method_id: string | null;
  shipping_method_name: string | null;
  shipping_method_type: ShippingMethodType | null;
  /**
   * Present (always `false`) only when no line requires shipping: there is
   * no shipping step, no method and no shipping cost. Absent = at least one
   * line requires shipping.
   */
  requires_shipping?: false;
  coupon: CouponValidation | null;
  /** Markets app: present only when a market context applied. */
  market?: QuoteMarketInfo;
  /** b2b app: present only when the app is enabled for the store. */
  b2b?: B2bTotals;
  /**
   * b2b app M2.5: present only while the app and reverse charge are on.
   * Non-null when the quote carries no VAT; item prices / subtotal are then
   * what the exempt buyer pays (net on INCLUSIVE stores with 'net' pricing).
   */
  tax_exempt_reason?: TaxExemptReason | null;
  tax_exemption?: QuoteTaxExemption;
}

/** What computeTotals decided about a tax exemption (b2b app, M2.5). */
interface TotalsExemption {
  decision: TaxExemptionDecision;
  /** Netted line prices; null when the amounts are unchanged. */
  net: ExemptNetPricesResult | null;
}

/** 409 of create() when the buyer expected reverse charge but none applies. */
export const B2B_REVERSE_CHARGE_NOT_CONFIRMED =
  'B2B_REVERSE_CHARGE_NOT_CONFIRMED';

export interface CreateOrderOptions {
  /**
   * Price these lines instead of the customer's cart, and leave the cart
   * untouched. Used by checkouts whose lines never lived in the server cart.
   */
  lines?: CartLineLike[];
  /**
   * b2b app: a company snapshot the caller already normalised (the Kustom
   * validation callback, leniently - Kustom validated the data itself and
   * the 3 s budget must not end in a B2B_* 400). Replaces the strict
   * validation of `dto.company`; only read when the buyer is COMPANY.
   */
  companySnapshot?: CompanySnapshot;
  /**
   * b2b app M2.5: reverse-charge inputs prepared by the caller (Kustom:
   * from the session's stored VIES evidence, never a live VIES call inside
   * the validation callback). Undefined = prepare live here; null = the app
   * or reverse charge is off.
   */
  exemptionInputs?: ExemptionInputs | null;
  /**
   * The snapshot comes from an interactive guest checkout (POST
   * /orders/guest), not from Kustom's timed validation callback: b2b
   * reverse charge is then decided live from the VAT number of the request
   * (as for a cart order), but without the customer's stored exemption.
   */
  guestCheckout?: boolean;
  /**
   * Designer app: design ids whose ownership the stored checkout session
   * verified (Kustom snapshot, `verifiedDesignIds(session.items)`). With
   * `lines`, only these designs are trusted; absent = none.
   */
  verifiedDesignIds?: readonly string[];
  /**
   * FIXES-1 item 4: the storefront viewer check of the request
   * (`X-Storefront-Viewer`); lets the owner / an admin place a TEST-key
   * Stripe order on a store that is not LIVE (created with `is_test`).
   */
  preLiveViewer?: PreLiveViewerCheck;
  /**
   * Browser context of the checkout request (optional `tracking` body field
   * plus client IP / user agent), stored on Order.tracking_context for the
   * server-side Meta Purchase event. Absent = the storefront sent none.
   */
  trackingContext?: TrackingContext | null;
  /**
   * Terms checkbox (M190): IP / user agent of the browser request, stored
   * with the acceptance the request carries (`dto.terms_accepted`).
   */
  requestMeta?: RequestMeta | null;
  /**
   * Terms checkbox (M190): an acceptance the caller already established on
   * the server (the Kustom validation callback, from the checkbox inside
   * the iframe). Replaces `dto.terms_accepted`; stored as given.
   */
  termsAcceptance?: TermsAcceptance | null;
}

function deriveCommissionStatus(orderStatus: OrderStatus): CommissionStatus {
  if (orderStatus === OrderStatus.DELIVERED) return CommissionStatus.COMPLETED;
  if (
    orderStatus === OrderStatus.CANCELLED ||
    orderStatus === OrderStatus.REFUNDED ||
    orderStatus === OrderStatus.RETURNED
  ) {
    return CommissionStatus.FAILED;
  }
  return CommissionStatus.PENDING;
}

// Map the overall order lifecycle onto the smaller per-item FulfillmentStatus enum
// so item badges don't get stuck on PENDING after the order advances.
// Terminal failure states (CANCELLED/REFUNDED/RETURNED) return null — we leave items
// alone there so the UI keeps the historical fulfillment context.
/**
 * Production app ship prompt (M5.4): the tracking a SHIPPED update carries
 * is written to the items it moves (the shipped email reads the first
 * item tracking number). Empty for every other update.
 */
function shipTracking(dto: UpdateOrderStatusDto): {
  tracking_number?: string;
  tracking_url?: string;
} {
  const number = dto.tracking_number?.trim();
  if (dto.status !== OrderStatus.SHIPPED || !number) return {};
  const url = dto.tracking_url?.trim();
  return { tracking_number: number, ...(url ? { tracking_url: url } : {}) };
}

/** Timeline note of a SHIPPED update that carries carrier / tracking. */
function shipNote(dto: UpdateOrderStatusDto): string | undefined {
  if (dto.status !== OrderStatus.SHIPPED) return undefined;
  const carrier = dto.carrier?.trim();
  const number = dto.tracking_number?.trim();
  if (!carrier && !number) return undefined;
  return `Shipped${carrier ? ` via ${carrier}` : ''}${number ? ` (${number})` : ''}`;
}

function deriveFulfillmentStatus(
  orderStatus: OrderStatus,
): FulfillmentStatus | null {
  switch (orderStatus) {
    case OrderStatus.PENDING:
      return FulfillmentStatus.PENDING;
    case OrderStatus.CONFIRMED:
      return FulfillmentStatus.PROCESSING;
    case OrderStatus.PROCESSING:
      return FulfillmentStatus.PROCESSING;
    case OrderStatus.MANUFACTURING:
      return FulfillmentStatus.MANUFACTURING;
    case OrderStatus.QUALITY_CHECK:
      return FulfillmentStatus.QUALITY_CHECK;
    case OrderStatus.SHIPPED:
      return FulfillmentStatus.SHIPPED;
    case OrderStatus.DELIVERED:
      return FulfillmentStatus.DELIVERED;
    default:
      return null;
  }
}

// Item statuses a fulfiller may not leave when moving items to `target`:
// shipped / delivered lines never go backwards.
function lockedFulfillmentStatuses(
  target: FulfillmentStatus,
): FulfillmentStatus[] {
  if (target === FulfillmentStatus.DELIVERED) return [];
  if (target === FulfillmentStatus.SHIPPED)
    return [FulfillmentStatus.DELIVERED];
  return [FulfillmentStatus.SHIPPED, FulfillmentStatus.DELIVERED];
}

/** Product columns no order read returns (see itemsWithProduct). */
const ORDER_PRODUCT_OMIT = { cost_price: true, external_ref: true } as const;

// Progress ranks used to derive an order's overall status from its items: the
// order reflects the *slowest* item (it's only SHIPPED once every item ships).
const FULFILLMENT_RANK: Record<FulfillmentStatus, number> = {
  [FulfillmentStatus.PENDING]: 0,
  [FulfillmentStatus.PROCESSING]: 1,
  [FulfillmentStatus.MANUFACTURING]: 2,
  // M4.3: QUALITY_CHECK is its own stage between MANUFACTURING and SHIPPED.
  // Legacy items left on MANUFACTURING (no data migration) still rank 2, and
  // the recompute is advance-only, so a QC order header is never pulled back.
  [FulfillmentStatus.QUALITY_CHECK]: 3,
  [FulfillmentStatus.SHIPPED]: 4,
  [FulfillmentStatus.DELIVERED]: 5,
};

// How long a card order may hold its stock reservation while unpaid. Stripe
// PaymentIntents are long-lived, so this is generous — it only has to be long
// enough that a genuine checkout (including 3-D Secure) can never hit it.
const ABANDONED_PAYMENT_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
// Kustom sessions stay open for 48 hours and the customer completes them in
// an iframe we do not control, so give them a longer window before their
// stock reservation is released. Validation rejects a released order, so a
// late completion can never oversell.
const ABANDONED_KUSTOM_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
// A Stripe order the sweep's live check kept (processing, 3DS pending,
// Stripe unreachable, own key revoked) is checked again after this long.
const SWEEP_RECHECK_MS = 15 * 60 * 1000;
const SWEEP_KEPT_MAX = 500;
// Hard cap of a Stripe order the live check keeps (3DS never finished,
// Stripe unreachable, own key revoked / removed): past this age it is
// released anyway; its intent is canceled first when it can still be read.
export const ABANDONED_STRIPE_MAX_AGE_MS = 48 * 60 * 60 * 1000; // 48 hours
// An order whose payment Stripe reported as processing (payment_processing_at:
// bank debits such as SEPA can take several business days) is kept up to this
// age, then released too. A payment that still succeeds afterwards lands
// through markOrderPaid's late-pay path (stock re-taken without going
// negative, coupon counted again), so releasing never loses the payment.
// SEPA Direct Debit can take up to 14 business days (Stripe docs); 21 calendar days covers it.
export const PROCESSING_PAYMENT_MAX_AGE_MS = 21 * 24 * 60 * 60 * 1000; // 21 days
// The customer's own stale orders released (awaited) before their checkout.
const OWN_STALE_ORDERS_MAX = 5;

/** Live decision of the abandonment sweep for one Stripe order. */
export type AbandonedPaymentDecision = 'paid' | 'keep' | 'fail';
export interface AbandonedPaymentCheckOptions {
  /** Past ABANDONED_STRIPE_MAX_AGE_MS: only paid / processing may keep it. */
  hardCap?: boolean;
  /** Past PROCESSING_PAYMENT_MAX_AGE_MS: only a succeeded payment keeps it. */
  processingExpired?: boolean;
}
export type AbandonedPaymentChecker = (
  order: {
    id: string;
    store_id: string | null;
    payment_route: string | null;
    stripe_account_id: string | null;
    stripe_payment_id: string | null;
    stripe_key_fingerprint: string | null;
  },
  opts?: AbandonedPaymentCheckOptions,
) => Promise<AbandonedPaymentDecision>;

/** Order fields the abandonment sweep reads. */
const SWEEP_ORDER_SELECT = {
  id: true,
  store_id: true,
  created_at: true,
  payment_method: true,
  payment_route: true,
  payment_processing_at: true,
  stripe_account_id: true,
  stripe_payment_id: true,
  stripe_key_fingerprint: true,
} as const satisfies Prisma.OrderSelect;

/**
 * Order line fields the stock return / re-take reads, in the one query it
 * already made: where the line's stock went (lineStockTarget) and the stock
 * before the move, for the storefront cache refresh only (StockMove.before);
 * the writes never depend on the loaded stock.
 */
const ORDER_ITEM_STOCK_SELECT = {
  product_id: true,
  variant_id: true,
  quantity: true,
  custom_product_id: true,
  variant_options_snapshot: true,
  order: { select: { created_at: true } },
  custom_product: {
    select: {
      product_id: true,
      product: { select: { stock_quantity: true, track_inventory: true } },
    },
  },
  variant: {
    select: {
      stock_quantity: true,
      product: { select: { creator_id: true } },
    },
  },
  product: {
    select: { stock_quantity: true, track_inventory: true, creator_id: true },
  },
} as const satisfies Prisma.OrderItemSelect;

/** Timeline note of a COD order marked paid on delivery (markCodCollected). */
export const COD_COLLECTED_NOTE =
  'Cash on delivery collected (marked paid on delivery)';

/** 409 of any status / fulfillment / payment move on a trashed order (M69). */
function orderDeleted(): ConflictException {
  return new ConflictException({
    code: 'ORDER_DELETED',
    message: 'This order was deleted. Restore it first.',
  });
}

/** 409 of a delete the guard refuses, with the reason for the UI (M69). */
function notDeletable(
  reason: 'paid' | 'invoiced' | 'paid_out',
): ConflictException {
  return new ConflictException({
    code: 'ORDER_NOT_DELETABLE',
    message:
      reason === 'invoiced'
        ? 'An invoiced order cannot be deleted; credit it instead.'
        : reason === 'paid_out'
          ? 'An order with payouts cannot be deleted.'
          : 'A paid order cannot be deleted; cancel or refund it instead.',
    reason,
  });
}

/** Ids a bulk trash call may name: deduplicated, blanks dropped. */
function uniqueIds(ids: string[]): string[] {
  return [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
}

const ORDER_STATUS_RANK: Record<string, number> = {
  PENDING: 0,
  CONFIRMED: 1,
  PROCESSING: 2,
  MANUFACTURING: 3,
  QUALITY_CHECK: 4,
  SHIPPED: 5,
  DELIVERED: 6,
};

// Map the slowest item's fulfillment stage to a candidate order status.
function fulfillmentStageToOrderStatus(rank: number): OrderStatus | null {
  switch (rank) {
    case 1:
      return OrderStatus.PROCESSING;
    case 2:
      return OrderStatus.MANUFACTURING;
    case 3:
      return OrderStatus.QUALITY_CHECK;
    case 4:
      return OrderStatus.SHIPPED;
    case 5:
      return OrderStatus.DELIVERED;
    default:
      return null; // 0 (PENDING): leave the pre-fulfillment status alone
  }
}

/**
 * Markets app: the UI locale recorded on a market order. Only a locale the
 * market serves is kept (emails, invoices and order pages read it); any
 * other value, or none, falls back to the market's default locale.
 */
export function marketOrderLocale(
  market: Pick<MarketContext, 'defaultLocale' | 'locales'>,
  requested: string | null | undefined,
): string {
  const served = [market.defaultLocale, ...market.locales].map((l) =>
    l.toLowerCase(),
  );
  const want = requested?.trim().toLowerCase().slice(0, 10);
  return want && served.includes(want)
    ? want
    : market.defaultLocale.toLowerCase();
}

@Injectable()
export class OrdersService implements OnModuleInit {
  private readonly logger = new Logger(OrdersService.name);
  // PaymentsModule imports OrdersModule, so a payment provider cannot be
  // injected here without a circular dependency. Providers that need to react
  // to shipment (Kustom captures the authorization then) register a callback
  // instead; it is invoked best-effort and can never block the transition.
  private readonly shippedHooks: ShippedHook[] = [];
  // M191 ShopsDoor Orders app: the push sender registers itself the same
  // way (the constructor's last parameter stays the catalog mode port).
  // Absent = no push is ever sent for a new COD order.
  private newOrderPush?: NewOrderPushHook;

  constructor(
    private prisma: PrismaService,
    private promotionsService: PromotionsService,
    private shippingService: ShippingService,
    private mail: MailService,
    private readonly taxService: TaxService,
    private readonly markets: MarketsContextService,
    private readonly marketPricing: MarketPricingService,
    private readonly config: ConfigService,
    private readonly b2b: B2bService,
    // M4.0 (C28): the personalization core and the customer uploads,
    // required (M5 A16: no fallback built on the fly; specs pass
    // `buildPersonalizationCore(prisma)`). Before the optional apps so the
    // positional spec constructors stay valid.
    private readonly core: PersonalizationCoreService,
    private readonly uploads: CustomerUploadsService,
    // Invoices app (M3 D5): optional and trailing, so positional test
    // constructors stay valid. Every trigger is a no-op without the app.
    @Optional() private readonly invoices?: InvoiceTriggersService,
    // b2b app M2.5 (reverse charge): optional and trailing for the same
    // reason. Absent = no exemption is ever applied.
    @Optional() private readonly b2bTax?: B2bTaxExemptionService,
    // M4.1 personalization app (C28): optional, before production. Absent
    // or app off = every line takes the M4.0 path.
    @Optional() private readonly personalization?: PersonalizationService,
    // M4.3 production app (C28): optional and trailing. Absent or app off =
    // no checklist work (one cached isEnabled per hook).
    @Optional() private readonly production?: ProductionTriggersService,
    // M4.2 designer app (C28): optional and trailing. Absent = no line is
    // ever a designer line and no designer trigger runs.
    @Optional() private readonly designerCart?: DesignerCartService,
    @Optional()
    @Inject(DESIGNER_TRIGGERS_PORT)
    private readonly designerTriggers?: DesignerTriggersPort,
    // Order trash (M69): security trail of delete / restore / test flag.
    // SecurityModule is global; optional so positional spec constructors
    // stay valid (no audit row is written without it).
    @Optional() private readonly audit?: SecurityAuditService,
    // Meta Conversions API: optional and trailing for the same reason.
    // Absent = no server-side Purchase event is ever sent.
    @Optional() private readonly metaConversions?: MetaConversionsService,
    // Storefront cache refresh after an order moved stock (the module is
    // global): optional and trailing for the same reason. Absent = no
    // refresh, the storefront's time-based revalidation catches up.
    @Optional() private readonly revalidation?: RevalidationService,
    // M171 reviews app: optional and trailing for the same reason. Absent =
    // no review is hidden when an order is trashed / flagged test.
    @Optional() private readonly reviews?: ReviewsService,
    // M181 A/B experiments: optional and trailing for the same reason.
    // Absent = a paid order is never counted for an experiment variant.
    @Optional()
    @Inject(AB_ATTRIBUTION_PORT)
    private readonly abAttribution?: AbAttributionPort,
    // catalog_quote app (Namez Business phase 6): optional and trailing for
    // the same reason. Absent = no store is ever refused for catalog mode.
    @Optional()
    @Inject(CATALOG_MODE_PORT)
    private readonly catalogMode?: CatalogModePort,
  ) {}

  /**
   * M171: an order that stopped being a real purchase (trashed, flagged
   * test) hides its reviews. Best effort, after the order write committed:
   * a failure is logged and never fails the order action.
   */
  private async hideOrderReviews(orderId: string): Promise<void> {
    if (!this.reviews) return;
    try {
      await this.reviews.hideForOrders([orderId]);
    } catch (err) {
      this.logger.warn(
        `Hiding the reviews of order ${orderId} failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /** Boot: read and log the imported-product stock cut-over once. */
  onModuleInit(): void {
    void this.customLineStockSince;
  }

  /** Parsed CUSTOM_LINE_STOCK_SINCE (undefined = not read yet). */
  private customLineStockSinceCache: Date | null | undefined;

  /**
   * The cut-over instant from which imported (custom product) lines take
   * and return the provider's stock (custom-line-stock.ts); null = off.
   * Read once (at boot, or on first use when the module hook did not run,
   * as in specs) and logged once.
   */
  private get customLineStockSince(): Date | null {
    if (this.customLineStockSinceCache !== undefined) {
      return this.customLineStockSinceCache;
    }
    let raw: string | undefined;
    try {
      const value: unknown = this.config.get<string>(CUSTOM_LINE_STOCK_ENV);
      raw = typeof value === 'string' ? value : undefined;
    } catch {
      raw = undefined;
    }
    const since = parseCustomLineStockSince(raw);
    if (since) {
      this.logger.log(`CustomLineStock: on since ${since.toISOString()}`);
    } else if (raw === undefined || raw.trim() === '') {
      this.logger.log(`CustomLineStock: off (${CUSTOM_LINE_STOCK_ENV} unset)`);
    } else {
      this.logger.warn(
        `CustomLineStock: off (invalid ${CUSTOM_LINE_STOCK_ENV})`,
      );
    }
    this.customLineStockSinceCache = since;
    return since;
  }

  /**
   * Storefront cache: an order moved stock and the write is COMMITTED (never
   * call this inside a transaction that can still roll back). Refreshes the
   * stores that show the affected products, but only for a change a buyer
   * can see (isStockChangeVisible), so an ordinary sale of a well-stocked
   * product keeps the store's cache. Fire-and-forget: never awaited by the
   * order / payment flow and never able to fail it.
   */
  private revalidateStockMoves(moves: StockMove[]): void {
    if (!this.revalidation || moves.length === 0) return;
    void this.refreshStoresOfStockMoves(this.revalidation, moves).catch(
      () => {},
    );
  }

  /**
   * One guarded read after the commit gives each moved row's stock as it is
   * now and the owner of its product; the stock before the move is the
   * current one minus the move. Read after the write so that concurrent
   * orders are seen: whichever commits last reads the final count. A stock
   * return also carries the stock its writer loaded before the write
   * (StockMove.before), which covers returns landing together. Never throws.
   */
  private async refreshStoresOfStockMoves(
    revalidation: RevalidationService,
    moves: StockMove[],
  ): Promise<void> {
    try {
      const net = netStockMoves(moves);
      const before = loadedStockBefore(moves);
      const owner = { id: true, creator_id: true, provider_id: true } as const;
      const variantIds = [...net.variant.keys()];
      const productIds = [...net.product.keys()];
      const variants = variantIds.length
        ? await this.prisma.productVariant.findMany({
            where: { id: { in: variantIds } },
            select: {
              id: true,
              stock_quantity: true,
              product: { select: owner },
            },
          })
        : [];
      const products = productIds.length
        ? await this.prisma.product.findMany({
            where: { id: { in: productIds } },
            select: { ...owner, track_inventory: true, stock_quantity: true },
          })
        : [];
      // One entry per product, however many of its rows moved.
      const affected = new Map<
        string,
        { id: string; creator_id: string | null; provider_id: string | null }
      >();
      for (const v of variants) {
        const now = v.stock_quantity;
        const delta = net.variant.get(v.id) ?? 0;
        if (
          now !== null &&
          isStockMoveVisible(now, delta, before.variant.get(v.id))
        ) {
          affected.set(v.product.id, v.product);
        }
      }
      for (const p of products) {
        const now = p.track_inventory ? p.stock_quantity : null;
        const delta = net.product.get(p.id) ?? 0;
        if (
          now !== null &&
          isStockMoveVisible(now, delta, before.product.get(p.id))
        ) {
          affected.set(p.id, {
            id: p.id,
            creator_id: p.creator_id,
            provider_id: p.provider_id,
          });
        }
      }
      for (const product of affected.values()) {
        // The creator's store, or every store reselling a provider product
        // (the service debounces per store slug: one POST per store). One
        // failing product does not stop the others.
        try {
          await revalidation.revalidateStoresOfProduct(product);
        } catch (err) {
          this.logger.warn(
            `Stock revalidation of product "${product.id}" failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    } catch (err) {
      this.logger.warn(
        `Stock revalidation skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Server-side Meta Purchase event for an order that just became confirmed
   * for the customer. Fire-and-forget, after the order's writes committed:
   * it is never awaited and can never fail (or slow) the order / payment
   * flow. The service itself decides whether anything is sent.
   */
  private reportPurchaseToMeta(orderId: string): void {
    if (!this.metaConversions) return;
    try {
      void this.metaConversions.sendPurchase(orderId).catch(() => {});
    } catch {
      // Never surfaced.
    }
  }

  /**
   * M191: push of a new COD order to the store owner's phones (ShopsDoor
   * Orders app). Fire-and-forget like the Meta report: never awaited, never
   * fails or slows the order flow. Paid orders (Stripe / Kustom) are pushed
   * as `paid_order` by their payment services instead.
   */
  private pushNewOrderToOwner(orderId: string): void {
    if (!this.newOrderPush) return;
    try {
      void this.newOrderPush(orderId).catch(() => {});
    } catch {
      // Never surfaced.
    }
  }

  /** Register the sender of the new COD order push (OrderPushService). */
  registerNewOrderPush(hook: NewOrderPushHook): void {
    this.newOrderPush = hook;
  }

  /**
   * A/B experiments (M181): the order just became paid, so its variant (if
   * a checkout attributed one) gets orders + 1 and the order total as
   * revenue. Fire-and-forget like the Meta report: never awaited, never
   * fails or slows the payment flow, and it only READS the order. The
   * service counts each order at most once (replayed webhooks included).
   */
  private reportPaidToAbTesting(orderId: string): void {
    if (!this.abAttribution) return;
    try {
      void this.abAttribution.onOrderPaid(orderId).catch(() => {});
    } catch {
      // Never surfaced.
    }
  }

  /**
   * Designer app (C29 step 2): per line, the validated designer line or
   * null. One cached isEnabled for a store without the app; without the
   * service injected every entry is null.
   */
  private async planDesignerLines(
    orderStore: OrderStoreContext,
    lines: NormalizedCartLine[],
    contexts: LineContext[],
    opts: {
      mode: DesignerLineMode;
      customerId?: string | null;
      tokens?: (string | null | undefined)[];
      refs: { line_id?: string; line_index?: number }[];
      verifiedDesignIds?: readonly string[] | null;
    },
  ): Promise<(DesignerLine | null)[]> {
    if (!this.designerCart) return lines.map(() => null);
    return this.designerCart.planLines(
      orderStore.id,
      lines.map((l, i) => ({
        product_id: l.custom_product_id
          ? null
          : (l.product_id ?? contexts[i]?.productId ?? null),
        custom_product_id: l.custom_product_id,
        variant_id: l.variant_id,
        design_id: l.design_id ?? null,
        design_token: opts.tokens?.[i] ?? null,
      })),
      {
        mode: opts.mode,
        customerId: opts.customerId,
        refs: opts.refs,
        verifiedDesignIds: opts.verifiedDesignIds,
      },
    );
  }

  /** Runs a designer trigger; a failure never breaks the order flow. */
  private async fireDesigner(
    fn: (t: DesignerTriggersPort) => Promise<void>,
  ): Promise<void> {
    if (!this.designerTriggers) return;
    try {
      await fn(this.designerTriggers);
    } catch (err) {
      this.logger.warn(
        `Designer trigger failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Register a callback to run once an order's status becomes SHIPPED. */
  registerShippedHook(hook: ShippedHook): void {
    this.shippedHooks.push(hook);
  }

  private async runShippedHooks(orderId: string): Promise<void> {
    for (const hook of this.shippedHooks) {
      try {
        await hook(orderId);
      } catch (err) {
        this.logger.warn(
          `Shipped hook failed for order ${orderId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  }

  // Reusable include for order items with full product details. The
  // nested product rows never carry the provider's confidential cost_price
  // or the importer identities (external_ref): a creator reading its orders
  // gets the provider's base product through its imported lines, and no
  // order reader needs either column.
  private readonly itemsWithProduct = {
    include: {
      product: {
        omit: ORDER_PRODUCT_OMIT,
        include: {
          translations: true,
          images: {
            take: 1,
            orderBy: [
              { is_featured: 'desc' as const },
              { sort_order: 'asc' as const },
            ],
          },
        },
      },
      variant: {
        omit: { external_ref: true },
        include: {
          // Images attached to this specific variant, used when resolving the
          // line's display image (see resolveOrderItemImage).
          images: true,
          product: {
            omit: ORDER_PRODUCT_OMIT,
            include: {
              translations: true,
              images: {
                take: 1,
                orderBy: [
                  { is_featured: 'desc' as const },
                  { sort_order: 'asc' as const },
                ],
              },
            },
          },
        },
      },
      custom_product: {
        include: {
          translations: true,
          mockup_images: { take: 1, orderBy: { sort_order: 'asc' as const } },
          product: {
            omit: ORDER_PRODUCT_OMIT,
            include: {
              translations: true,
              images: {
                take: 1,
                orderBy: [
                  { is_featured: 'desc' as const },
                  { sort_order: 'asc' as const },
                ],
              },
            },
          },
        },
      },
      custom_field_values: {
        // Field order first, then insert order (MULTI_IMAGE files keep theirs).
        orderBy: [{ sort_order: 'asc' as const }, { id: 'asc' as const }],
        include: {
          custom_field: { include: { translations: true } },
          // M4.0 WP-B: the private original behind a customer file value.
          upload: {
            select: {
              id: true,
              preview_url: true,
              original_name: true,
              mime: true,
              width: true,
              height: true,
              purged_at: true,
            },
          },
        },
      },
      bundle_offer: {
        include: {
          translations: true,
          bundle: { include: { translations: true } },
        },
      },
      // M4.2 designer: the frozen design of the line (proof image). The key
      // is removed again for lines without one (withItemImages).
      design: {
        select: {
          id: true,
          store_id: true,
          proof_key: true,
          files_purged_at: true,
          // M5.6 double-sided: the back proof + the frozen text rows (the
          // `back:` ones are shown); all null / unused on single-sided rows.
          back_mode: true,
          proof_back_key: true,
          text_values: true,
        },
      },
    },
  };

  /**
   * The image that represents an order line, resolved once here so the
   * storefront, the dashboard and the emails can't drift apart:
   * the creator's mockup (their design of this product) wins, then the image
   * for the option value the buyer chose (their colour), then the product's
   * own photo.
   *
   * Resolved live from the current catalogue, matching how every other order
   * image already behaves — changing a colour photo later also changes it on
   * past orders.
   */
  private resolveOrderItemImage(item: OrderItemImageSource): string | null {
    const mockup = item?.custom_product?.mockup_images?.[0]?.url;
    if (mockup) return mockup;

    const variantImage = resolveVariantImage({
      optionConfig:
        item?.variant?.product?.variant_option_config ??
        item?.product?.variant_option_config ??
        item?.custom_product?.product?.variant_option_config,
      variantOptions: item?.variant?.options,
      variantImages: item?.variant?.images,
    });
    if (variantImage) return variantImage;

    return (
      item?.product?.images?.[0]?.url ||
      item?.variant?.product?.images?.[0]?.url ||
      item?.custom_product?.product?.images?.[0]?.url ||
      null
    );
  }

  /**
   * Stamp every line of an order with its resolved display image. Also the
   * single choke point every order response passes through, so the Kustom
   * push token — a callback secret, useful to nobody outside the API — is
   * dropped here for every role.
   */
  private withItemImages<T extends { items?: unknown } | null>(order: T): T {
    const items = (order as { items?: unknown[] } | null)?.items;
    if (!order || !Array.isArray(items)) return order;
    const { kustom_push_token: _kt, ...rest } = order as {
      kustom_push_token?: string | null;
    };
    void _kt;
    return {
      ...rest,
      items: items.map((it) => {
        // M4.2 designer: a designed line shows its signed proof; lines
        // without a design lose the (null) relation key, so their shape is
        // exactly what it was before the app.
        const { design, ...line } = it as {
          design?: {
            id: string;
            store_id: string;
            proof_key: string | null;
            files_purged_at: Date | null;
            back_mode?: string | null;
            proof_back_key?: string | null;
            text_values?: unknown;
          } | null;
        };
        const proofUrl =
          design && this.designerCart
            ? this.designerCart.orderItemProofUrl(design)
            : null;
        // M5.6: a double-sided line adds its back (mode, signed back proof,
        // back texts); single-sided lines keep the exact `{id, proof_url}`.
        const back = design?.back_mode
          ? {
              back: {
                mode: design.back_mode,
                proof_url: this.designerCart
                  ? this.designerCart.orderItemBackProofUrl(design)
                  : null,
                texts: backTextRowsOf(design.back_mode, design.text_values),
              },
            }
          : {};
        return {
          ...line,
          image_url:
            proofUrl ?? this.resolveOrderItemImage(it as OrderItemImageSource),
          ...(design
            ? { design: { id: design.id, proof_url: proofUrl, ...back } }
            : {}),
        };
      }),
    } as T;
  }

  /**
   * b2b app M2.5: what a customer-facing response may show of the
   * reverse-charge evidence (no internal ids, requester, VIES address or
   * merchant notes). Orders without evidence are returned untouched.
   */
  private forCustomer<T>(order: T): T {
    if (!order || typeof order !== 'object') return order;
    // Who trashed an order is never shown to customers (M69).
    const stripped = withoutDeletedBy(order);
    const o = stripped as { vat_validation?: unknown };
    if (!o.vat_validation) return stripped;
    return {
      ...stripped,
      vat_validation: customerVatEvidence(o.vat_validation),
    } as T;
  }

  private generateOrderNumber(): string {
    const prefix = 'ORD';
    const timestamp = Date.now().toString(36).toUpperCase();
    const random = Math.random().toString(36).substring(2, 6).toUpperCase();
    return `${prefix}-${timestamp}-${random}`;
  }

  /**
   * The store an order is placed through. It drives the commission model, the
   * COD gate and — for independent stores — which account the customer is
   * charged on, so it must be resolved (and every line verified against it)
   * before any pricing happens; otherwise a client could attribute an order
   * to a store that sells none of these items.
   */
  private async loadOrderStore(
    storeId: string,
    marketKey?: string | null,
    buyerType?: string | null,
    /**
     * Market-preview host, quotes only: a DRAFT market prices the quote.
     * `create()` never passes it, so an order in a non-LIVE market is still
     * refused with MARKET_NOT_LIVE.
     */
    preview?: boolean,
    /** FIXES-1 item 4: owner pre-live checkout of a non-LIVE store. */
    preLive?: PreLiveOrderInput,
  ): Promise<OrderStoreContext> {
    const orderStore = await this.prisma.store.findUnique({
      where: { id: storeId },
      select: {
        ...taxStoreSelect,
        slug: true,
        creator_id: true,
        currency: true,
        cod_enabled: true,
        is_active: true,
        status: true,
        // Terms checkbox (M190): the setting and the domain of its links.
        checkout_settings: true,
        custom_domain: true,
        language_config: { select: { primary_locale: true } },
        creator: { select: kustomCreatorSelect },
      },
    });
    if (!orderStore) {
      throw new NotFoundException({
        code: 'ORDER_STORE_NOT_FOUND',
        message: 'Store not found',
      });
    }
    // Public gate (SPEC §3): is_active is derived from Store.status (LIVE).
    // FIXES-1 item 4: the owner / an admin may still test a TEST-key Stripe
    // checkout; everything else stays 409 STORE_NOT_LIVE.
    let preLiveTest = false;
    if (!orderStore.is_active) {
      preLiveTest = await this.preLiveTestAllowed(orderStore, preLive);
      if (!preLiveTest) throw storeNotLive();
    }
    const {
      language_config,
      status: _status,
      checkout_settings: checkoutSettings,
      custom_domain: customDomain,
      ...store
    } = orderStore;
    void _status;
    const termsSettings = termsCheckboxOf(checkoutSettings);
    // Markets app: null when off (every pricing step below then runs the
    // pre-markets code); 404 for an unknown or draft key (draft allowed for
    // a preview quote).
    const market =
      preview && marketKey
        ? await this.markets.resolve(orderStore.id, marketKey, {
            preview: true,
          })
        : await this.markets.resolve(orderStore.id, marketKey);
    // b2b app: PERSON unless the request asked for COMPANY and the store
    // accepts it (D1); the flag decides whether the `b2b` block is emitted.
    const b2bEnabled = await this.b2b.isEnabled(orderStore.id);
    // catalog_quote app: a store in catalog mode takes no orders (409
    // STORE_CATALOG_MODE). Synchronous peek at the app rows the line above
    // has just loaded: no query, no await; nothing happens without the app.
    this.catalogMode?.assertOrderable(orderStore.id);
    const resolvedBuyerType = b2bEnabled
      ? await this.b2b.resolveBuyerType(orderStore.id, buyerType)
      : 'PERSON';
    // Personalization app (M4.1): one cached flag; false without the app.
    const personalizationEnabled = this.personalization
      ? await this.personalization.isEnabled(orderStore.id)
      : false;
    return {
      ...store,
      primary_locale: language_config?.primary_locale ?? null,
      market,
      b2bEnabled,
      buyerType: resolvedBuyerType,
      personalizationEnabled,
      preLiveTest,
      termsCheckbox: termsSettings
        ? { settings: termsSettings, customDomain: customDomain ?? null }
        : null,
    };
  }

  /**
   * Terms checkbox (M190): what the order stores, or null for a store
   * without the checkbox (then `dto.terms_accepted` is ignored and nothing
   * is written). With it, the caller's server-side acceptance wins (Kustom
   * validation); else the request must carry `terms_accepted: true`, and
   * the links / version are read from the store settings now. Throws 400
   * CHECKOUT_TERMS_NOT_ACCEPTED otherwise. Pure apart from the clock.
   */
  private resolveTermsAcceptance(
    orderStore: OrderStoreContext,
    dto: CreateOrderDto,
    opts: CreateOrderOptions,
  ): TermsAcceptance | null {
    const checkbox = orderStore.termsCheckbox;
    if (!checkbox) return null;
    if (opts.termsAcceptance) return opts.termsAcceptance;
    if (dto.terms_accepted !== true) throw termsNotAccepted();
    const market = orderStore.market;
    // The host the shopper ordered on (markets app), else the store's own
    // domain, else the platform path: where a relative link is served.
    const host = market
      ? this.validatedHostname(market, orderStore.slug, dto.hostname)
      : checkbox.customDomain;
    return buildTermsAcceptance({
      settings: checkbox.settings,
      storeBase: resolveStoreBase(
        this.config.get<string>('STOREFRONT_URL') || 'http://localhost:3003',
        orderStore.slug,
        host,
      ),
      locale:
        (market ? marketOrderLocale(market, dto.locale) : null) ??
        dto.locale ??
        orderStore.primary_locale,
      source: 'checkbox',
      meta: opts.requestMeta ?? null,
    });
  }

  /**
   * FIXES-1 item 4: an order (or quote) on a store that is not LIVE is only
   * allowed for the owner / an admin viewer (same rule as the storefront
   * preview), paying by Stripe through the store's ACTIVE own key in TEST
   * mode. COD, Kustom, live keys, Connect and the platform account stay
   * refused. Cheap checks first; the viewer (token + DB) last. Never throws.
   */
  private async preLiveTestAllowed(
    store: { id: string; status: StoreStatus; store_type: StoreType },
    preLive: PreLiveOrderInput | undefined,
  ): Promise<boolean> {
    if (!preLive?.viewer) return false;
    if (
      preLive.paymentMethod !== undefined &&
      preLive.paymentMethod !== PaymentMethod.STRIPE
    ) {
      return false;
    }
    if (store.store_type !== StoreType.INDEPENDENT) return false;
    try {
      const keys = await this.prisma.storeStripeKeys.findUnique({
        where: { store_id: store.id },
        select: { status: true, livemode: true },
      });
      if (
        !isOwnKeyTestMode({ store_type: store.store_type, stripe_keys: keys })
      ) {
        return false;
      }
      return await preLive.viewer({ id: store.id, status: store.status });
    } catch {
      return false;
    }
  }

  /** The `b2b` response block (D3): display mode and net figures of a result. */
  private b2bTotals(tax: TaxComputeResult): B2bTotals {
    return {
      display_mode: tax.display_mode,
      net_items: tax.net_items,
      net_shipping: tax.net_shipping,
      net_total: tax.net_total,
    };
  }

  /**
   * The storefront host an order was placed on (markets app, D1). Never
   * trusted as sent: it is kept only when it is one of the market's own
   * ACTIVE hostnames or the store's platform subdomain; otherwise the
   * market's primary hostname (null = platform subdomain) is stored.
   * Public so the Kustom session-first flow stores the same value.
   */
  validatedHostname(
    market: MarketContext,
    storeSlug: string,
    hostname?: string | null,
  ): string | null {
    const host = hostname ? normalizeHostname(hostname) : '';
    if (host) {
      if (market.hostnames.includes(host)) return host;
      const base =
        this.config.get<string>('STOREFRONT_URL') || 'http://localhost:3003';
      try {
        if (host === `${storeSlug}.${new URL(base).hostname}`) return host;
      } catch {
        // Malformed base URL: fall through to the primary hostname.
      }
    }
    return market.primaryHostname;
  }

  // Thrown for every line that isn't part of this store's catalogue. The
  // message is deliberately generic — item ids are not echoed back, and a
  // foreign product is indistinguishable from an unpublished one.
  private rejectForeignItem(): never {
    throw new BadRequestException({
      code: 'ORDER_ITEM_NOT_SOLD_BY_STORE',
      message:
        'One of the items in your cart is not available in this store. Please refresh your cart and try again.',
    });
  }

  /**
   * Price one line exactly as the order will record it: the unit price the
   * customer pays, what the provider is owed, who fulfils it and whether stock
   * must be reserved. Shared by create() and quoteLines(), so a quote (a
   * Kustom checkout session) can never total differently from the order it
   * turns into.
   */
  private async priceLine(
    item: NormalizedCartLine,
    orderStore: OrderStoreContext,
    /** Market override rows of the whole order (loadPricesForLines). */
    marketRows: MarketPriceMap | null = null,
    /** M4.1: the line's personalization (evaluated for app lines only). */
    pz: LinePersonalizationInput | null = null,
    /** M5.5: the validated designer line (its add-ons are priced here). */
    designer: DesignerLine | null = null,
    /**
     * The moment the order is placed (create() passes the one it writes as
     * created_at): decides whether an imported line takes the provider's
     * stock (custom-line-stock.ts). Quotes take no stock either way.
     */
    placedAt: Date = new Date(),
  ): Promise<PricedLine> {
    const isIndependentStore = orderStore.store_type === StoreType.INDEPENDENT;
    let unitPrice = 0;
    let providerBasePrice = 0; // per-unit base owed to provider (0 for creator-only products)
    let fulfillerId = '';
    let fulfillerType: 'PROVIDER' | 'CREATOR' = 'PROVIDER';
    let stockOp: StockOp | null = null;
    let taxClassId: string | null = null;
    let taxExempt = false;
    // Own-product lines only (custom products never exist on independent
    // stores, the only ones with markets): what the market conversion needs.
    let marketInput: {
      product_id: string;
      variant_id: string | null;
      basePrice: number;
      adjustment: number;
    } | null = null;
    // Personalization app (D2): set only for this store creator's own
    // products (the branches below have checked ownership).
    let appProduct: {
      id: string;
      variant_option_config: unknown;
    } | null = null;
    let appVariantOptions: unknown = {};
    let variantOptions: Prisma.JsonValue | null = null;
    let labelsProductId: string | null = null;
    let limit: LineLimit | null = null;
    let requiresShipping = true;

    if (item.custom_product_id) {
      // Custom product (with or without a selected variant)
      const cp = await this.prisma.customProduct.findUnique({
        where: { id: item.custom_product_id },
        include: {
          product: true,
          selected_variants: item.variant_id
            ? { where: { variant_id: item.variant_id } }
            : true,
        },
      });
      // Deleted (FIXES-1 item 5): collected as CART_ITEMS_UNAVAILABLE.
      if (!cp) throw new LineUnavailableError();

      // The storefront lists a custom product only when it belongs to this
      // store's creator and is published — enforce the same rule here.
      if (
        cp.creator_id !== orderStore.creator_id ||
        cp.status !== ProductStatus.PUBLISHED
      ) {
        throw new LineUnavailableError();
      }

      let variant: { price_adjustment: any } | null = null;
      // A custom product inherits the flag from its base product.
      requiresShipping = lineRequiresShipping(cp.product);
      let variantStock: number | null = null;
      if (item.variant_id) {
        const variantRow = await this.prisma.productVariant.findUnique({
          where: { id: item.variant_id },
          select: {
            price_adjustment: true,
            product_id: true,
            options: true,
            stock_quantity: true,
          },
        });
        if (!variantRow) throw new LineUnavailableError();
        // The variant must belong to the custom product's base product,
        // otherwise its price adjustment would be borrowed from elsewhere.
        if (variantRow.product_id !== cp.product_id) {
          throw new LineUnavailableError();
        }
        variant = variantRow;
        variantStock = variantRow.stock_quantity;
        variantOptions = variantRow.options;
        labelsProductId = cp.product_id;
        // The variant row is passed for the later per-variant override.
        requiresShipping = lineRequiresShipping(
          cp.product,
          variantRow as ShippingFlagSource,
        );
      }
      const variantAdjustment = variant
        ? Number(variant.price_adjustment || 0)
        : 0;

      // Compute price based on pricing strategy
      switch (cp.pricing_type) {
        case PricingType.SINGLE:
          // Creator's final_price is THE customer price, regardless of variant
          unitPrice = Number(cp.final_price);
          break;
        case PricingType.PER_VARIANT: {
          if (variant) {
            const selected = cp.selected_variants.find(
              (sv) => sv.variant_id === item.variant_id,
            );
            unitPrice = selected?.custom_price
              ? Number(selected.custom_price)
              : Number(cp.product.base_price) + variantAdjustment;
          } else {
            // No variant chosen on a per-variant product — fall back to final_price
            unitPrice = Number(cp.final_price) || Number(cp.product.base_price);
          }
          break;
        }
        case PricingType.MARGIN:
          unitPrice =
            Number(cp.product.base_price) +
            variantAdjustment +
            Number(cp.margin_amount || 0);
          break;
      }

      // Provider base = their product's base price + variant adjustment (if provider exists)
      if (cp.product.provider_id) {
        providerBasePrice = Number(cp.product.base_price) + variantAdjustment;
      }

      // Provider fulfills the product, creator is the seller
      fulfillerId = cp.product.provider_id || cp.creator_id || '';
      fulfillerType = cp.product.provider_id ? 'PROVIDER' : 'CREATOR';
      taxClassId = cp.product.tax_class_id;
      taxExempt = cp.product.tax_exempt;
      // From the cut-over on, an imported line takes the stock of the base
      // variant / product it sells, with the own-product rules: a variant
      // tracks when its stock is set, a product when it tracks inventory.
      // The base row is shared by every store reselling it.
      if (customLineHoldsStock(placedAt, this.customLineStockSince)) {
        if (item.variant_id) {
          if (variantStock != null) {
            stockOp = {
              kind: 'variant',
              id: item.variant_id,
              qty: item.quantity,
            };
          }
        } else if (
          cp.product.track_inventory &&
          cp.product.stock_quantity != null
        ) {
          stockOp = { kind: 'product', id: cp.product_id, qty: item.quantity };
        }
      }
    } else if (item.variant_id) {
      const variant = await this.prisma.productVariant.findUnique({
        where: { id: item.variant_id },
        include: { product: true },
      });
      if (!variant) throw new LineUnavailableError();

      // A bare variant line sells the creator's own product: it must belong
      // to this store's creator and be published. This is what stops another
      // creator's product being checked out here — and, on an independent
      // store, charged to this store owner's Stripe account.
      if (
        variant.product.creator_id !== orderStore.creator_id ||
        variant.product.status !== ProductStatus.PUBLISHED ||
        !variant.is_active
      ) {
        throw new LineUnavailableError();
      }
      // Guard against a variant borrowed from a different product.
      if (item.product_id && variant.product_id !== item.product_id) {
        throw new LineUnavailableError();
      }

      unitPrice =
        Number(variant.product.base_price) + Number(variant.price_adjustment);
      appProduct = variant.product;
      limit = lineLimitOf(variant.product);
      requiresShipping = lineRequiresShipping(
        variant.product,
        variant as ShippingFlagSource,
      );
      appVariantOptions = variant.options;
      variantOptions = variant.options;
      labelsProductId = variant.product_id;
      marketInput = {
        product_id: variant.product_id,
        variant_id: variant.id,
        basePrice: Number(variant.product.base_price),
        adjustment: Number(variant.price_adjustment),
      };
      if (variant.product.provider_id) providerBasePrice = unitPrice;
      fulfillerId =
        variant.product.provider_id || variant.product.creator_id || '';
      fulfillerType = variant.product.provider_id ? 'PROVIDER' : 'CREATOR';
      taxClassId = variant.product.tax_class_id;
      taxExempt = variant.product.tax_exempt;
      // Variants track stock when stock_quantity is non-null.
      if (variant.stock_quantity != null) {
        stockOp = { kind: 'variant', id: variant.id, qty: item.quantity };
      }
    } else if (item.product_id) {
      const product = await this.prisma.product.findUnique({
        where: { id: item.product_id },
      });
      if (!product) throw new LineUnavailableError();

      // Same rule as the variant branch: only this store creator's own
      // published products are sellable here. Provider catalogue products
      // (creator_id null) are never sold directly — they reach a storefront
      // as a CustomProduct.
      if (
        product.creator_id !== orderStore.creator_id ||
        product.status !== ProductStatus.PUBLISHED
      ) {
        throw new LineUnavailableError();
      }

      unitPrice = Number(product.base_price);
      appProduct = product;
      limit = lineLimitOf(product);
      requiresShipping = lineRequiresShipping(product);
      marketInput = {
        product_id: product.id,
        variant_id: null,
        basePrice: unitPrice,
        adjustment: 0,
      };
      if (product.provider_id) providerBasePrice = unitPrice;
      fulfillerId = product.provider_id || product.creator_id || '';
      fulfillerType = product.provider_id ? 'PROVIDER' : 'CREATOR';
      taxClassId = product.tax_class_id;
      taxExempt = product.tax_exempt;
      // Only enforce when the seller actually tracks inventory for this product.
      if (product.track_inventory && product.stock_quantity != null) {
        stockOp = { kind: 'product', id: product.id, qty: item.quantity };
      }
    } else {
      // No product, variant or custom product on the line — nothing to price
      // or attribute. Never let it through as a free item with no fulfiller.
      this.rejectForeignItem();
    }

    // Independent stores never sell custom products (provider resells) — not
    // even creator-only ones (base product without a provider), which would
    // otherwise slip past the PROVIDER check below.
    if (isIndependentStore && item.custom_product_id) {
      throw new BadRequestException({
        code: 'ORDER_INDEPENDENT_STORE_CUSTOM_ITEM',
        message:
          'This store can only sell its own products. Please remove unavailable items from your cart.',
      });
    }

    // Independent stores are creator-only: reject any line fulfilled by a
    // provider (provider products, or custom products backed by a provider).
    if (isIndependentStore && fulfillerType === 'PROVIDER') {
      throw new BadRequestException({
        code: 'ORDER_INDEPENDENT_STORE_PROVIDER_ITEM',
        message:
          'This store can only sell its own products. Please remove supplier items from your cart.',
      });
    }

    // Markets app: the unit price in the market currency (override or
    // converted). A product hidden in this market is not sold here.
    if (orderStore.market && marketInput) {
      const marketPrice = await this.marketPricing.priceLine(
        orderStore.market,
        marketInput,
        marketRows,
      );
      if (marketPrice == null) this.rejectForeignItem();
      unitPrice = marketPrice;
    }

    // Personalization app (M4.1 D4, C29): app lines are evaluated here so
    // the cart, the quote (Kustom) and the order price them identically.
    // The per-unit delta (base currency) is converted like every base
    // amount and added after the market price, before the bundle discount.
    let personalization: PResult | null = null;
    let personalizationAmount = 0;
    let missingFieldIds: string[] = [];
    const appDefs = pz
      ? ((pz.ctx.allFields ?? pz.ctx.fields) as unknown as PFieldDef[])
      : [];
    if (
      pz &&
      appProduct &&
      this.personalization &&
      this.personalization.needsEvaluator(appDefs)
    ) {
      // The fields were loaded for the line's product (a variant-only line
      // resolves it from the variant): never evaluate another product's.
      if (pz.ctx.productId && pz.ctx.productId !== appProduct.id) {
        this.rejectForeignItem();
      }
      // Fail closed: with M4.1 config, an app state that could not be read
      // is a 503, never the app-off price (cached flag first).
      const appOn =
        orderStore.personalizationEnabled ||
        (await this.personalization.isEnabledStrict(orderStore.id));
      if (appOn) {
        await this.personalization.assertVariantChosen(
          appProduct.id,
          item.variant_id,
          pz.activeCache,
        );
        personalization = await this.personalization.evaluateLine({
          product: appProduct,
          variantOptions: appVariantOptions,
          defs: appDefs,
          raw: pz.raw,
          locale: pz.locale,
          primaryLocale: orderStore.primary_locale,
          activeCache: pz.activeCache,
          // M159: OPTION lines in the buyer's language (snapshot rows keep
          // the canonical primary-locale texts for staff / production).
          optionLabels: pz.labelsCache
            ? await this.optionLabelsFor(
                appProduct.id,
                pz.locale,
                orderStore.primary_locale,
                pz.labelsCache,
              )
            : null,
        });
        assertPriceEvaluated(personalization);
        if (!personalization.ok) {
          // Quote-only leniency: missing required values may pass (the
          // order still rejects them); any other problem throws as before.
          const onlyMissing =
            pz.allowIncomplete === true &&
            personalization.errors.every(
              (e) => e.code === 'CUSTOM_FIELD_REQUIRED',
            );
          if (!onlyMissing) {
            throw personalizationInvalid(personalization.errors, pz.ref);
          }
          missingFieldIds = [
            ...new Set(personalization.errors.map((e) => e.field_id)),
          ];
        }
        if (personalization.priceDeltaMinor > 0) {
          const delta = Number(personalization.priceDelta);
          personalizationAmount = orderStore.market
            ? this.marketPricing.convertMoney(orderStore.market, delta)
            : roundMoney(delta);
          unitPrice = roundMoney(unitPrice + personalizationAmount);
          // Every amount must fit its Decimal(10,2) column.
          assertAmountFits(
            personalizationAmount,
            unitPrice,
            this.lineTotal(unitPrice, item.quantity),
          );
        }
      }
    }

    // Designer app (M5.5): the design's add-ons (base currency, per unit,
    // priced by the server from the product's current config) are
    // converted like every base amount - each unit price, so "× 2" stays
    // exact - and added after the market price, before the bundle. They
    // share the line, hence the product's tax class.
    let designerAddons: PricedAddon[] = [];
    let designerAddonsAmount = 0;
    if (designer?.addons?.length) {
      const market = orderStore.market;
      const conv = convertAddonLines(
        designer.addons,
        market ? (a) => this.marketPricing.convertMoney(market, a) : null,
      );
      designerAddons = conv.lines;
      designerAddonsAmount = conv.total;
      unitPrice = roundMoney(unitPrice + designerAddonsAmount);
      assertAmountFits(
        designerAddonsAmount,
        unitPrice,
        this.lineTotal(unitPrice, item.quantity),
      );
    }

    // Apply bundle pricing if this cart line carries a bundle offer
    let originalUnitPrice: number | null = null;
    if (item.bundle_offer_id) {
      const offer = await this.prisma.bundleOffer.findUnique({
        where: { id: item.bundle_offer_id },
        include: { bundle: true },
      });
      if (!offer || offer.bundle.status !== 'ACTIVE') {
        throw new BadRequestException({
          code: 'ORDER_BUNDLE_OFFER_UNAVAILABLE',
          message: 'Bundle offer is no longer available',
        });
      }
      // A bundle offer only ever lowers the price, so an offer belonging to
      // another creator would be a straight discount on this store's goods.
      if (offer.bundle.creator_id !== orderStore.creator_id)
        this.rejectForeignItem();
      // A FIXED bundle discount is an amount in the base currency; in a
      // market it is converted like shipping and coupons (PERCENTAGE and
      // ITEM are currency-free).
      const discountValue =
        orderStore.market && offer.discount_type === 'FIXED'
          ? this.marketPricing.convertMoney(
              orderStore.market,
              Number(offer.discount_value),
            )
          : offer.discount_value;
      const pricing = computeBundlePricing(unitPrice, {
        quantity: offer.quantity,
        discount_type: offer.discount_type,
        discount_value: discountValue,
      });
      // Quantity must be a positive multiple of the bundle's cart quantity
      if (
        pricing.cartQuantity <= 0 ||
        item.quantity % pricing.cartQuantity !== 0
      ) {
        throw new BadRequestException(
          `Bundle requires quantity in multiples of ${pricing.cartQuantity}`,
        );
      }
      originalUnitPrice = unitPrice;
      unitPrice = pricing.effectiveUnitPrice;

      // Reject the order outright if the bundle discount would force a
      // sale below provider cost. The previous behaviour silently capped
      // the provider's payout — that was unfair to providers. With the
      // economic guard at attach/cart time this case should only trigger
      // when provider pricing changed after the line entered the cart.
      //
      // Same floor as attach time (CustomProductsService / BundlesService):
      // the gross customer price is compared to the gross floor. For a
      // marketplace custom product that is the provider base (net) plus VAT
      // at the highest rate the store sells at (loadPriceFloorSetup, rounded
      // up like minimumPriceMinor), so whatever the attach-time check let
      // through also passes here. Provider products sold as-is keep their
      // net base floor, exactly like their attach-time check.
      let floorRateBp = 0;
      let floorInclVat = false;
      if (
        providerBasePrice > 0 &&
        item.custom_product_id &&
        !isIndependentStore
      ) {
        const setup = await loadPriceFloorSetup(
          this.prisma,
          this.taxService,
          orderStore.creator_id,
        );
        floorRateBp = setup.rateBpFor({
          tax_class_id: taxClassId,
          tax_exempt: taxExempt,
        });
        floorInclVat = setup.pricesIncludeVat;
      }
      if (
        bundleUnitBelowFloor(
          unitPrice,
          providerBasePrice,
          floorRateBp,
          floorInclVat,
        )
      ) {
        throw new BadRequestException({
          code: 'ORDER_BUNDLE_BELOW_PROVIDER_COST',
          message:
            'Bundle pricing would sell this item below provider cost. Remove the bundle or adjust pricing.',
        });
      }
    }

    // Money is rounded at the source: every column is Decimal(10,2), so a
    // unit price such as 9.99 (or a bundle's effective price 33.33...) is
    // stored to two decimals here, and the line total below is rounded again
    // from the stored unit price. That keeps unit x quantity, the subtotal
    // and the order total exact in minor units - what the Kustom mapper
    // sends and later verifies (expectedKustomAmount) is the stored figure,
    // never a float that differs from it by a cent.
    return {
      unitPrice: roundMoney(unitPrice),
      originalUnitPrice:
        originalUnitPrice == null ? null : roundMoney(originalUnitPrice),
      providerBasePrice: roundMoney(providerBasePrice),
      fulfillerId,
      fulfillerType,
      stockOp,
      taxClassId,
      taxExempt,
      personalization,
      personalizationAmount,
      designerAddons,
      designerAddonsAmount,
      variantOptions,
      labelsProductId,
      limit,
      requiresShipping,
      missingFieldIds,
    };
  }

  /**
   * M159: option display labels of a product in `locale` (exact row, else
   * its base language). No read for the primary locale or without one.
   */
  private optionLabelsFor(
    productId: string | null,
    locale: string | null | undefined,
    primaryLocale: string | null | undefined,
    cache: OptionLabelsCache,
  ): Promise<VariantOptionLabels | null> {
    if (!productId || !locale || locale === primaryLocale) {
      return Promise.resolve(null);
    }
    const key = `${productId}|${locale}`;
    let hit = cache.get(key);
    if (!hit) {
      const base = locale.split(/[-_]/)[0];
      hit = this.prisma.productTranslation
        .findMany({
          where: {
            product_id: productId,
            locale: { in: [...new Set([locale, base])] },
          },
          select: { locale: true, variant_option_labels: true },
        })
        .then((rows) => labelsForLocale(rows, locale));
      cache.set(key, hit);
    }
    return hit;
  }

  /**
   * Personalization app (M4.1 C1): evaluator lines with their per-unit
   * `price_delta` in the order currency. In a market the converted line
   * total (`personalization_amount`) is split over the priced lines by
   * largest remainder, so the rows always sum exactly to it.
   */
  private orderCurrencyLines(
    lines: readonly PLine[],
    market: MarketContext | null,
    personalizationAmount: number,
  ): PLine[] {
    if (!market) return [...lines];
    const factor = 10 ** Math.min(2, currencyDecimals(market.currency));
    const shares = allocateLargestRemainder(
      Math.round(personalizationAmount * factor),
      lines.map((l) => l.price_delta_minor),
    );
    return lines.map((l, i) =>
      l.price_delta_minor > 0
        ? { ...l, price_delta: (shares[i] / factor).toFixed(2) }
        : l,
    );
  }

  /** The line total as the order stores it (rounded, never a float sum). */
  private lineTotal(unitPrice: number, quantity: number): number {
    return roundMoney(unitPrice * quantity);
  }

  /**
   * Shipping, coupon discount and the resulting total for already-priced
   * lines, applied in the order create() has always applied them: shipping
   * first (an unreachable destination stops everything), then the coupon
   * (validated only — the redemption is claimed by create() itself). With no
   * destination yet (a Kustom session before any address) shipping is
   * skipped and costs nothing.
   *
   * Shipping is quoted as the list of methods for the destination; the one
   * `shippingMethodId` names is used, else the cheapest offered (ties go to
   * the first by sort order). A stale id is rejected
   * (`ORDER_SHIPPING_METHOD_INVALID`) when `strictMethod` is set — what
   * create() wants — and silently replaced by the default otherwise, so a
   * Kustom session keeps a valid selection after the country changes.
   * Method names are resolved in `locale`, defaulting to the store's
   * primary locale (what the order snapshots).
   */
  private async computeTotals(input: {
    orderStore: OrderStoreContext;
    lines: NormalizedCartLine[];
    /** One entry per line: the priced total and the product's tax fields. */
    taxLines: TaxLineInput[];
    subtotal: number;
    providerBaseTotal: number;
    countryCode: string | null;
    /** State / postcode of the destination, for regional rates. */
    region?: string | null;
    postcode?: string | null;
    couponCode?: string | null;
    shippingMethodId?: string | null;
    strictMethod?: boolean;
    locale?: string | null;
    /**
     * b2b app M2.5: reverse-charge inputs (null / absent = off) and, per
     * line, the unit price and quantity behind `taxLines` (for netting).
     */
    exemptionInputs?: ExemptionInputs | null;
    unitLines?: { unit_price: number; quantity: number }[];
    /**
     * One entry per line: whether the line requires shipping
     * (PricedLine.requiresShipping). Absent = every line does.
     */
    shippingFlags?: boolean[];
  }): Promise<{
    /** False only when no line requires shipping (services / digital). */
    requiresShipping: boolean;
    shipping: ShippingQuote | null;
    shippingCost: number;
    shippingMethod: QuotedShippingMethod | null;
    discountAmount: number;
    total: number;
    couponValidation: CouponValidation | null;
    /**
     * False when the coupon is valid but changes nothing on this order (a
     * free-shipping code where the shipping was already free): shown as
     * applied, never claimed or recorded as a usage.
     */
    couponRedeemed: boolean;
    tax: TaxComputeResult;
    /** b2b app M2.5: null while the app or reverse charge is off. */
    exemption: TotalsExemption | null;
  }> {
    const { orderStore, lines, subtotal, providerBaseTotal } = input;
    // Markets app: shipping costs, free-shipping thresholds and fixed coupon
    // amounts are stored in the base currency and converted with the
    // market's rate (L1). `toBase` feeds base-currency comparisons; `convert`
    // brings their results back. Both are identity without a market.
    const market = orderStore.market;
    const toBase = (amount: number) =>
      market ? this.marketPricing.toBaseMoney(market, amount) : amount;
    const convert = (amount: number) =>
      market ? this.marketPricing.convertMoney(market, amount) : amount;
    // Where the goods go: what the tax basis reads (shipping = billing here,
    // the checkout collects one address). Null country = not known yet, the
    // engine then estimates with the registration country.
    const destination: TaxDestination = {
      country: input.countryCode,
      region: input.region ?? null,
      postcode: input.postcode ?? null,
    };
    // Tax context, rates and currency are loaded once (lazily: a path that
    // never taxes never loads them).
    let taxSetup: Promise<{
      ctx: Awaited<ReturnType<TaxService['contextFor']>>;
      data: Awaited<ReturnType<TaxService['loadTaxData']>>;
      currency: string;
    }> | null = null;
    const loadTaxSetup = () =>
      (taxSetup ??= (async () => {
        const ctx = await this.taxService.contextFor(orderStore);
        const data = await this.taxService.loadTaxData(ctx);
        const currency = resolveOrderCurrency(
          orderStore,
          (
            await this.prisma.platformConfig.findFirst({
              select: { default_currency: true },
            })
          )?.default_currency,
          market,
        );
        return { ctx, data, currency };
      })());

    // b2b app M2.5: reverse charge / customer exemption. Decided once, for
    // the destination, before the shipping quote so method costs can be
    // netted. Nothing below changes while the inputs are null.
    let exemption: TotalsExemption | null = null;
    let netting = false;
    const netItemLines = (input.unitLines ?? []).map((u, i) => ({
      unit_price: u.unit_price,
      quantity: u.quantity,
      tax_class_id: input.taxLines[i]?.tax_class_id ?? null,
      tax_exempt: input.taxLines[i]?.tax_exempt ?? false,
    }));
    if (input.exemptionInputs) {
      const { ctx, data, currency } = await loadTaxSetup();
      const decision = decideTaxExemption({
        ctx,
        destinationCountry: input.countryCode,
        buyerType: orderStore.buyerType,
        inputs: input.exemptionInputs,
      });
      let net: ExemptNetPricesResult | null = null;
      if (
        decision.reason &&
        input.unitLines &&
        ctx.pricingMode === TaxPricingMode.INCLUSIVE &&
        input.exemptionInputs.settings.reverse_charge_pricing === 'net'
      ) {
        net = exemptNetPrices({
          ctx,
          data,
          currency,
          lines: netItemLines,
          shippingCosts: [],
          discount_amount: 0,
          subtotal_gross: subtotal,
          pricing: 'net',
        });
        netting = true;
      }
      exemption = { decision, net };
    }

    const taxFor = async (shippingCost: number, discountAmount: number) => {
      const { ctx: baseCtx, data, currency } = await loadTaxSetup();
      // b2b app: the buyer type only sets the result's display_mode; an
      // exemption (M2.5) zeroes every rate.
      const ctx = {
        ...baseCtx,
        ...(orderStore.buyerType === 'COMPANY'
          ? { buyerType: orderStore.buyerType }
          : {}),
        ...(exemption?.decision.reason
          ? { exemption: { reason: exemption.decision.reason } }
          : {}),
      };
      const netLines = exemption?.net;
      return this.taxService.computeTaxes({
        ctx,
        data,
        currency,
        locale: input.locale ?? orderStore.primary_locale,
        lines: netLines
          ? input.taxLines.map((l, i) => ({
              ...l,
              amount: netLines.line_totals[i] ?? l.amount,
            }))
          : input.taxLines,
        shipping_cost: shippingCost,
        discount_amount: discountAmount,
        shipping: destination,
        billing: destination,
      });
    };
    const isIndependentStore = orderStore.store_type === StoreType.INDEPENDENT;
    const productIds = lines
      .map((item) => item.product_id || item.custom_product_id)
      .filter(Boolean) as string[];
    const totalItemCount = lines.reduce((sum, i) => sum + i.quantity, 0);
    // Lines that require no shipping (services / digital products) get no
    // rate: the shipping quote sees the shippable lines only (their profiles
    // and unit count) with the whole cart's subtotal. With every line
    // shippable these are the same values as above.
    const flags = input.shippingFlags ?? lines.map(() => true);
    const requiresShipping = cartRequiresShipping(flags);
    const shippableLines = lines.filter((_, i) => flags[i] !== false);
    const shippableProductIds = shippableLines
      .map((item) => item.product_id || item.custom_product_id)
      .filter(Boolean) as string[];
    const shippableItemCount = shippableLines.reduce(
      (sum, i) => sum + i.quantity,
      0,
    );

    // Quote every shipping method for the destination and pick one
    let shipping: ShippingQuote | null = null;
    let shippingCost = 0;
    let shippingMethod: QuotedShippingMethod | null = null;
    if (input.countryCode && !requiresShipping) {
      // Nothing to ship: the shipping service is not asked, no country is
      // unavailable and a requested method id is ignored (also when strict).
      shipping = {
        available: true,
        cost: 0,
        estimated_days: null,
        method: null,
        methods: [],
      };
    } else if (input.countryCode) {
      const quote = await this.shippingService.quoteForItems({
        product_ids: shippableProductIds,
        country_code: input.countryCode,
        item_count: shippableItemCount,
        subtotal: toBase(subtotal),
        locale: input.locale ?? orderStore.primary_locale ?? undefined,
        // The ids above are already the shippable LINES (decided with the
        // product and its variant in priceLine): the shipping service must
        // not filter them again by the product flag alone.
        lines_prefiltered: true,
      });
      if (market) {
        // Method costs are quoted in the base currency; present them in the
        // market's so the customer picks between converted prices.
        for (const m of quote.methods) m.cost = convert(m.cost);
      }
      if (netting && exemption?.net?.shipping_rate_bp) {
        // b2b app M2.5 (D5): an exempt company pays the method costs without
        // the registration-country VAT (after the market conversion).
        const { currency } = await loadTaxSetup();
        const rate = exemption.net.shipping_rate_bp;
        for (const m of quote.methods) {
          m.cost = netOfRate(m.cost, rate, currency);
        }
      }
      if (!quote.available) {
        const tax = await taxFor(0, 0);
        return {
          requiresShipping,
          shipping: {
            available: false,
            message: quote.message || 'Shipping not available to your country',
          },
          shippingCost: 0,
          shippingMethod: null,
          discountAmount: 0,
          total: tax.total,
          couponValidation: null,
          couponRedeemed: false,
          tax,
          exemption,
        };
      }
      const requested = input.shippingMethodId
        ? quote.methods.find((m) => m.id === input.shippingMethodId)
        : undefined;
      if (input.shippingMethodId && !requested && input.strictMethod) {
        throw new BadRequestException({
          code: 'ORDER_SHIPPING_METHOD_INVALID',
          message:
            'The selected shipping method is not available for your address. Please choose another one.',
        });
      }
      shippingMethod = requested ?? this.cheapestMethod(quote.methods);
      shippingCost = roundMoney(shippingMethod?.cost ?? 0);
      shipping = {
        available: true,
        cost: shippingCost,
        estimated_days: shippingMethod?.estimated_days ?? null,
        method: shippingMethod,
        methods: quote.methods,
      };
    }

    // Apply coupon discount
    let discountAmount = 0;
    let couponValidation: CouponValidation | null = null;
    let couponRedeemed = true;

    if (input.couponCode) {
      // The coupon's display texts belong to the cart endpoints only: they
      // are left out here so the quote's coupon block stays as it was.
      const { translations: _translations, ...validated } =
        await this.promotionsService.validateCoupon({
          coupon_code: input.couponCode,
          store_id: orderStore.id,
          subtotal: toBase(subtotal),
          item_count: totalItemCount,
          product_ids: productIds,
          line_totals: lines.map((item, i) => ({
            product_id: (item.product_id || item.custom_product_id) ?? '',
            amount: toBase(input.taxLines[i]?.amount ?? 0),
          })),
        });
      couponValidation = validated;

      discountAmount = roundMoney(convert(couponValidation.discount_amount));

      if (couponValidation.free_shipping) {
        // A code that only frees the shipping gives this order nothing when
        // the shipping is already free (threshold, pickup, nothing to ship):
        // it stays shown as applied but is not counted as a redemption.
        if (shippingCost <= 0 && discountAmount <= 0) couponRedeemed = false;
        shippingCost = 0;
      }

      // Cap discount so total never goes negative
      if (discountAmount > subtotal) {
        discountAmount = subtotal;
      }
    }

    // b2b app M2.5 (D5): the coupon was evaluated on the gross subtotal (the
    // same cart qualifies either way); the netted order gets the discount
    // scaled by subtotal_net / subtotal_gross.
    if (netting && exemption?.net && discountAmount > 0) {
      const { ctx, data, currency } = await loadTaxSetup();
      discountAmount = exemptNetPrices({
        ctx,
        data,
        currency,
        lines: netItemLines,
        shippingCosts: [],
        discount_amount: discountAmount,
        subtotal_gross: subtotal,
        pricing: 'net',
      }).discount_amount;
      // The quote's coupon block shows the same (net) amount the buyer gets.
      if (couponValidation) {
        couponValidation = {
          ...couponValidation,
          discount_amount: discountAmount,
        };
      }
    }

    // Taxes: the discount is allocated across the lines first, every line
    // and the shipping are taxed and rounded in minor units, and the total
    // comes back as the sum of those parts — in INCLUSIVE mode that is
    // exactly subtotal + shipping - discount, in EXCLUSIVE mode the tax is
    // added on top (what Stripe / COD / Kustom charge).
    const tax = await taxFor(shippingCost, discountAmount);

    // Reject rather than sell below provider cost — the same economic guard
    // the bundle path applies. Without it a percentage coupon silently
    // scales the provider's payout below the base price they are owed.
    // Marketplace VAT is the platform's (the seller's), so the discounted
    // revenue is compared net of VAT (net_items), like the split itself.
    // Only a coupon that actually lowers the revenue is judged (free
    // shipping / zero amount pass), against min(base, net without coupon).
    // The rule is shared with validate-coupon and the coupon preview.
    if (
      couponValidation &&
      (await couponBelowProviderCost({
        independent: isIndependentStore,
        discountAmount,
        providerBaseTotal,
        netItemsAfter: tax.net_items,
        netItemsBefore: async () => (await taxFor(shippingCost, 0)).net_items,
      }))
    ) {
      throw couponBelowProviderCostError();
    }

    const total = roundMoney(tax.total);
    return {
      requiresShipping,
      shipping,
      shippingCost,
      shippingMethod,
      discountAmount,
      total,
      couponValidation,
      couponRedeemed: couponValidation ? couponRedeemed : false,
      tax,
      exemption,
    };
  }

  /**
   * b2b app M2.5: the quote / response block of a reverse-charge decision.
   * Emitted only while the app and reverse charge are on (inputs non-null).
   */
  private quoteExemption(
    inputs: ExemptionInputs,
    exemption: TotalsExemption | null,
  ): {
    tax_exempt_reason: TaxExemptReason | null;
    tax_exemption: QuoteTaxExemption;
  } {
    const decision = exemption?.decision ?? null;
    const evidence =
      decision && decision.reason ? decision.evidence : inputs.vat;
    return {
      tax_exempt_reason: decision?.reason ?? null,
      tax_exemption: {
        reason: decision?.reason ?? null,
        vat_number: evidence?.vat_number || null,
        name: evidence?.valid ? evidence.name : null,
        checked_at: evidence?.checked_at ?? null,
        why: decision && !decision.reason ? decision.why : null,
      },
    };
  }

  /**
   * Default shipping method when the customer picked none: the cheapest
   * offered; among equally priced ones the first, i.e. the lowest sort order
   * (the shipping module quotes methods in that order).
   */
  private cheapestMethod(
    methods: QuotedShippingMethod[],
  ): QuotedShippingMethod | null {
    let best: QuotedShippingMethod | null = null;
    for (const m of methods) if (!best || m.cost < best.cost) best = m;
    return best;
  }

  /**
   * Price a set of lines for a store without creating anything: the same
   * per-line pricing, shipping and coupon logic as create(), so the numbers
   * are the ones an order from these lines would carry. Used by the
   * Kustom-first checkout, which must show — and later validate — the exact
   * total before an order exists. Throws the same errors as create() for
   * foreign / unavailable items and invalid coupons; an unreachable shipping
   * destination is reported, not thrown. `shippingMethodId` is honoured when
   * still offered and otherwise replaced by the first method (never thrown);
   * `locale` only changes the language of the method names.
   */
  async quoteLines(
    storeId: string,
    lines: CartLineLike[],
    opts: {
      countryCode: string | null;
      region?: string | null;
      postcode?: string | null;
      couponCode?: string | null;
      shippingMethodId?: string | null;
      locale?: string | null;
      /** Markets app: the market to price in (default market when omitted). */
      marketKey?: string | null;
      /** Market-preview host: price a DRAFT market (quotes only). */
      preview?: boolean;
      /** b2b app: 'COMPANY' for the company view (ignored while the app is off). */
      buyerType?: string | null;
      /** b2b app M2.5: the company's VAT number (COMPANY only). */
      vatNumber?: string | null;
      /** b2b app M2.5: logged-in shopper (customer exemptions). */
      userId?: string | null;
      /**
       * b2b app M2.5: inputs prepared by the caller (Kustom, from stored
       * evidence). Undefined = prepared here from the caches only.
       */
      exemptionInputs?: ExemptionInputs | null;
      /** Cart row ids, index-aligned with `lines` (logged-in cart quote). */
      lineIds?: (string | undefined)[];
      /**
       * Designer app: an order-bound quote (Kustom session pricing). Only
       * the designs the session verified, or owned by `customerId`, are
       * priced; anything else is 403 DESIGNER_DESIGN_FORBIDDEN.
       */
      designOwnership?: {
        customerId: string | null;
        verifiedDesignIds: readonly string[];
      } | null;
      /**
       * FIXES-1 item 4: viewer check of `POST /orders/quote`; the owner / an
       * admin may quote a non-LIVE store that has a TEST own key.
       */
      preLiveViewer?: PreLiveViewerCheck;
      /**
       * QShot hand-off: price lines that only lack required personalization
       * values and report them per item (`personalization_incomplete`,
       * `missing_field_ids`). Only `POST /orders/quote` sets it; Kustom and
       * create() stay strict.
       */
      allowIncomplete?: boolean;
    },
  ): Promise<OrderQuote> {
    const orderStore = await this.loadOrderStore(
      storeId,
      opts.marketKey,
      opts.buyerType,
      opts.preview,
      { viewer: opts.preLiveViewer },
    );
    const exemptionInputs =
      opts.exemptionInputs !== undefined
        ? opts.exemptionInputs
        : ((await this.b2bTax?.prepare(orderStore.id, {
            buyerType: orderStore.buyerType,
            vatNumber: opts.vatNumber ?? null,
            userId: opts.userId ?? null,
            mode: 'cached',
            source: 'quote',
          })) ?? null);
    const items = lines.map(normalizeCartLine);
    if (items.length === 0) {
      throw new BadRequestException({
        code: 'ORDER_CART_EMPTY',
        message: 'Cart is empty',
      });
    }

    let subtotal = 0;
    let providerBaseTotal = 0;
    const quotedItems: Omit<
      OrderQuoteItem,
      'tax_rate_bp' | 'tax_amount' | 'tax_class_key'
    >[] = [];
    const taxLines: TaxLineInput[] = [];
    // Per line: whether it requires shipping (same order as taxLines).
    const shippingFlags: boolean[] = [];
    const unitLines: { unit_price: number; quantity: number }[] = [];
    const marketRows = orderStore.market
      ? await this.marketPricing.loadPricesForLines(orderStore.market, items)
      : null;
    // M4.0 (K2): field rules of every line, batched (Kustom budget, W14).
    const fieldContexts = await this.core.loadContexts(items);
    // M4.2 designer (C29 step 2): price-only check of designer lines (the
    // token, when a guest line sends one, must match).
    const designerLines = await this.planDesignerLines(
      orderStore,
      items,
      fieldContexts,
      {
        mode: 'quote',
        ...(opts.designOwnership
          ? {
              customerId: opts.designOwnership.customerId,
              verifiedDesignIds: opts.designOwnership.verifiedDesignIds,
            }
          : {}),
        tokens: lines.map((l) => l.design_token),
        refs: items.map((_, index) => {
          const lineId = opts.lineIds?.[index];
          return lineId
            ? { line_id: lineId, line_index: index }
            : { line_index: index };
        }),
      },
    );
    // M4.1: active variants per product, one query per product per quote.
    const activeCache: ActiveVariantsCache = new Map();
    const unavailable: UnavailableCartItem[] = [];
    const quotedValues: {
      ctx: LineContext;
      values: NormalizedValues;
      ref: { line_id?: string; line_index: number };
    }[] = [];
    // B2: per-order limits, checked over all lines after the loop.
    const limitLines: { limit: LineLimit | null; quantity: number }[] = [];
    for (const [index, item] of items.entries()) {
      const lineId = opts.lineIds?.[index];
      const ref = lineId
        ? { line_id: lineId, line_index: index }
        : { line_index: index };
      // A designer line carries no field values (C29): no personalization
      // input, no field rules; its add-ons are priced in priceLine (M5.5).
      const designer = designerLines[index];
      // FIXES-1 item 5: a deleted / unpublished / foreign line is collected
      // and every such line answered in one CART_ITEMS_UNAVAILABLE.
      let priced: PricedLine;
      try {
        priced = await this.priceLine(
          item,
          orderStore,
          marketRows,
          designer
            ? null
            : {
                ctx: fieldContexts[index],
                raw: item.custom_fields,
                locale: opts.locale,
                ref,
                activeCache,
                ...(opts.allowIncomplete ? { allowIncomplete: true } : {}),
              },
          designer,
        );
      } catch (err) {
        if (!isLineUnavailable(err)) throw err;
        unavailable.push(unavailableEntry({ ...item, id: lineId ?? null }));
        continue;
      }
      // M4.0 lines: field rules here (app lines were checked in priceLine).
      let missingFieldIds = priced.missingFieldIds;
      let lineValues: NormalizedValues;
      if (designer) lineValues = {};
      else if (priced.personalization) {
        // M4.1: an app line's values come from the evaluator (priceLine).
        lineValues = priced.personalization.values as NormalizedValues;
      } else if (opts.allowIncomplete) {
        const checked = this.core.assertLineAllowMissing(
          item.custom_fields,
          fieldContexts[index],
          opts.locale,
          ref,
        );
        lineValues = checked.values;
        missingFieldIds = checked.missingFieldIds;
      } else {
        lineValues = this.core.assertLine(
          item.custom_fields,
          fieldContexts[index],
          opts.locale,
          ref,
        );
      }
      quotedValues.push({ ctx: fieldContexts[index], values: lineValues, ref });
      limitLines.push({ limit: priced.limit, quantity: item.quantity });
      const totalPrice = this.lineTotal(priced.unitPrice, item.quantity);
      unitLines.push({ unit_price: priced.unitPrice, quantity: item.quantity });
      const providerBaseForItem = this.lineTotal(
        Math.min(priced.providerBasePrice, priced.unitPrice),
        item.quantity,
      );
      providerBaseTotal += providerBaseForItem;
      subtotal += totalPrice;
      quotedItems.push({
        product_id: item.product_id,
        variant_id: item.variant_id,
        custom_product_id: item.custom_product_id,
        bundle_offer_id: item.bundle_offer_id,
        quantity: item.quantity,
        unit_price: priced.unitPrice,
        original_unit_price: priced.originalUnitPrice,
        total_price: totalPrice,
        // M5.5: key only on lines with add-ons (G0 quote shape).
        ...(priced.designerAddons.length
          ? { designer_addons: priced.designerAddons }
          : {}),
        // Key only on lines that require no shipping.
        ...(priced.requiresShipping
          ? {}
          : { requires_shipping: false as const }),
        // Keys only on a hand-off line that still lacks required values.
        ...(missingFieldIds.length
          ? {
              personalization_incomplete: true as const,
              missing_field_ids: missingFieldIds,
            }
          : {}),
      });
      taxLines.push({
        amount: totalPrice,
        tax_class_id: priced.taxClassId,
        tax_exempt: priced.taxExempt,
      });
      shippingFlags.push(priced.requiresShipping);
    }
    if (unavailable.length) throw cartItemsUnavailable(unavailable);
    assertLineLimits(limitLines);
    // Customer files behind preview URLs must still be linkable to an order
    // of this store (same check as create); no query without preview URLs.
    await this.core.assertUploadsAvailable(
      quotedValues,
      orderStore.id,
      opts.locale,
    );
    subtotal = roundMoney(subtotal);
    providerBaseTotal = roundMoney(providerBaseTotal);

    const totals = await this.computeTotals({
      orderStore,
      lines: items,
      taxLines,
      subtotal,
      providerBaseTotal,
      countryCode: opts.countryCode,
      region: opts.region,
      postcode: opts.postcode,
      couponCode: opts.couponCode,
      shippingMethodId: opts.shippingMethodId,
      strictMethod: false,
      locale: opts.locale,
      exemptionInputs,
      unitLines,
      shippingFlags,
    });

    const platformConfig = await this.prisma.platformConfig.findFirst({
      select: { default_currency: true },
    });
    const currency = resolveOrderCurrency(
      orderStore,
      platformConfig?.default_currency,
      orderStore.market,
    );
    const { tax } = totals;
    // b2b app M2.5: an exempt company on a 'net' INCLUSIVE store is quoted
    // the netted line prices (what the order and Kustom will carry).
    const net = totals.exemption?.net;
    if (net) {
      quotedItems.forEach((item, i) => {
        item.unit_price = net.unit_prices[i];
        item.total_price = net.line_totals[i];
        if (item.original_unit_price != null) {
          item.original_unit_price = netOfRate(
            item.original_unit_price,
            net.line_rate_bp[i],
            currency,
          );
        }
      });
      subtotal = net.subtotal;
    }
    return {
      items: quotedItems.map((item, i) => ({
        ...item,
        tax_rate_bp: tax.items[i]?.tax_rate_bp ?? 0,
        tax_amount: tax.items[i]?.tax_amount ?? 0,
        tax_class_key: tax.items[i]?.tax_class_key ?? null,
      })),
      subtotal,
      shipping_cost: totals.shippingCost,
      discount_amount: totals.discountAmount,
      total: totals.total,
      currency,
      tax_rate_bp: tax.headline_rate_bp,
      tax_amount: tax.tax_total,
      tax_lines: tax.tax_lines,
      tax_total: tax.tax_total,
      tax_pricing_mode: tax.tax_pricing_mode,
      tax_basis_country: tax.tax_basis_country,
      shipping_tax_amount: tax.shipping_tax_amount,
      shipping_tax_rate_bp: tax.shipping_tax_rate_bp,
      shipping: totals.shipping,
      shipping_method_id: totals.shippingMethod?.id ?? null,
      shipping_method_name: totals.shippingMethod?.name ?? null,
      shipping_method_type: totals.shippingMethod?.type ?? null,
      // Key only when no line requires shipping.
      ...(totals.requiresShipping ? {} : { requires_shipping: false as const }),
      coupon: totals.couponValidation,
      ...(orderStore.market
        ? {
            market: {
              key: orderStore.market.key,
              currency: orderStore.market.currency,
              rate: orderStore.market.rate,
            },
          }
        : {}),
      ...(orderStore.b2bEnabled ? { b2b: this.b2bTotals(tax) } : {}),
      ...(exemptionInputs
        ? this.quoteExemption(exemptionInputs, totals.exemption)
        : {}),
    };
  }

  /**
   * `POST /orders/quote`: the full OrderQuote for explicit lines, or — with
   * no lines and a logged-in customer — for the server cart. Guests must
   * send lines. Nothing is reserved or claimed; the classic checkout calls
   * this once the address country is known to show the taxed total.
   */
  async quote(
    userId: string | null,
    dto: {
      store_id: string;
      lines?: CartLineLike[] | null;
      country_code?: string | null;
      region?: string | null;
      postcode?: string | null;
      shipping_method_id?: string | null;
      coupon_code?: string | null;
      locale?: string | null;
      market_key?: string | null;
      preview?: boolean;
      buyer_type?: string | null;
      vat_number?: string | null;
      allow_incomplete_personalization?: boolean;
    },
    /** FIXES-1 item 4: X-Storefront-Viewer check (owner pre-live quote). */
    preLiveViewer?: PreLiveViewerCheck,
  ): Promise<OrderQuote> {
    let lines: CartLineLike[] = dto.lines ?? [];
    let lineIds: (string | undefined)[] | undefined;
    if (userId) {
      // Per-store accounts: a customer quotes only in its own store
      // (403 CUSTOMER_STORE_MISMATCH); staff (no customer profile) are not
      // restricted.
      const customer = await this.prisma.customer.findUnique({
        where: { user_id: userId },
        select: {
          user: { select: { role: true, store_id: true } },
          ...(lines.length ? {} : { cart: { select: { items: true } } }),
        },
      });
      assertCustomerStore(customer?.user, dto.store_id);
      if (!lines.length) {
        lines =
          (customer as { cart?: { items: CartLineLike[] } | null } | null)?.cart
            ?.items ?? [];
        // Cart rows: personalization errors also name the row (line_id), so
        // the storefront can point at the product whatever the row order.
        lineIds = lines.map((l) => (l as { id?: string }).id);
      }
    }
    if (!lines.length) {
      throw new BadRequestException({
        code: 'ORDER_CART_EMPTY',
        message: 'Cart is empty',
      });
    }
    return this.quoteLines(dto.store_id, lines, {
      lineIds,
      countryCode: dto.country_code?.trim().toUpperCase() || null,
      region: dto.region ?? null,
      postcode: dto.postcode ?? null,
      couponCode: dto.coupon_code ?? null,
      shippingMethodId: dto.shipping_method_id ?? null,
      locale: dto.locale ?? null,
      marketKey: dto.market_key ?? null,
      preview: dto.preview === true,
      buyerType: dto.buyer_type ?? null,
      vatNumber: dto.vat_number ?? null,
      userId,
      ...(preLiveViewer ? { preLiveViewer } : {}),
      ...(dto.allow_incomplete_personalization === true
        ? { allowIncomplete: true }
        : {}),
    });
  }

  /**
   * Place an order for the customer's cart — or, when `opts.lines` is given,
   * for that snapshot instead (a Kustom-first checkout, whose lines never
   * lived in the server cart). With a snapshot the cart is neither required
   * nor emptied; everything else (pricing, stock, coupon, commission) is the
   * same path.
   */
  async create(
    userId: string,
    dto: CreateOrderDto,
    opts: CreateOrderOptions = {},
  ) {
    // Card orders reserve stock while they wait for payment. Nothing releases
    // that reservation when the buyer simply walks away — Stripe only reports
    // explicit failures — so sweep expired ones here. Doing it on the order
    // path keeps cleanup proportional to traffic without adding a scheduler.
    // A snapshot order (opts.lines) is created inside Kustom's 3 s validation
    // callback, where every extra query counts; the sweep runs on the next
    // cart checkout instead.
    if (!opts.lines) void this.releaseExpiredAwaitingPaymentOrders();

    const customer = await this.prisma.customer.findUnique({
      where: { user_id: userId },
      include: { user: { select: { role: true, store_id: true } } },
    });
    if (!customer)
      throw new NotFoundException({
        code: 'ORDER_CUSTOMER_NOT_FOUND',
        message: 'Customer not found',
      });
    // Per-store accounts: the order must be placed in the customer's own
    // store (403 CUSTOMER_STORE_MISMATCH).
    assertCustomerStore(customer.user, dto.store_id);
    // The customer's OWN expired orders still hold stock: release them
    // (awaited, bounded) before this checkout validates stock, so a buyer
    // retrying after an abandoned attempt is never blocked by themselves.
    // The global sweep above stays fire-and-forget. Skipped for a snapshot
    // order (Kustom's 3 s validation callback).
    if (!opts.lines) await this.releaseCustomerStaleOrders(customer.id);

    // Source of the lines: the caller's snapshot, else the customer's cart.
    let cart: { id: string } | null = null;
    let lines: NormalizedCartLine[];
    if (opts.lines) {
      lines = opts.lines.map(normalizeCartLine);
      if (lines.length === 0) {
        throw new BadRequestException({
          code: 'ORDER_CART_EMPTY',
          message: 'Cart is empty',
        });
      }
    } else {
      const loaded = await this.prisma.cart.findUnique({
        where: { customer_id: customer.id },
        include: { items: true },
      });
      if (!loaded || loaded.items.length === 0) {
        throw new BadRequestException({
          code: 'ORDER_CART_EMPTY',
          message: 'Cart is empty',
        });
      }
      cart = { id: loaded.id };
      lines = loaded.items;
    }

    // Calculate prices
    let subtotal = 0;
    let providerBaseTotal = 0; // what providers are owed (their base prices)
    const orderItems: PendingOrderItem[] = [];

    // Collected during the loop and decremented atomically before order.create.
    // Only items whose product/variant tracks inventory go in here — others are
    // treated as unlimited (consistent with track_inventory=false / null stock).
    const stockOps: StockOp[] = [];
    // One entry per order item, in order: what the tax engine needs per line.
    const taxLines: TaxLineInput[] = [];
    // Per line: whether it requires shipping (same order as taxLines).
    const shippingFlags: boolean[] = [];
    // b2b app M2.5: unit price and quantity per line (reverse-charge netting).
    const unitLines: { unit_price: number; quantity: number }[] = [];

    const orderStore = await this.loadOrderStore(
      dto.store_id,
      dto.market_key,
      dto.buyer_type,
      undefined,
      {
        viewer: opts.preLiveViewer,
        paymentMethod: dto.payment_method || PaymentMethod.COD,
      },
    );
    // catalog_quote app, gap F1: when the app read inside loadOrderStore
    // failed (nothing cached), its synchronous check could not refuse and a
    // card order has no payment-method refusal. Ask once more before the
    // first write (coupon claim, stock, order row). A cache hit for every
    // store whose rows were just read: no query. Unknown still never refuses.
    await this.catalogMode?.ensureOrderable(orderStore.id);
    const isIndependentStore = orderStore.store_type === StoreType.INDEPENDENT;
    // b2b app: a COMPANY request the store does not accept is refused rather
    // than silently placed as a person (the storefront showed net prices).
    if (dto.buyer_type === 'COMPANY' && orderStore.buyerType !== 'COMPANY') {
      throw new BadRequestException(B2B_COMPANY_NOT_ALLOWED);
    }

    const requestedPaymentMethod: PaymentMethod =
      dto.payment_method || PaymentMethod.COD;

    // Cash on delivery is opt-in per store (off by default) and never
    // available on a marketplace store (cod-policy.ts): reject COD orders
    // for stores that do not really offer it.
    if (
      requestedPaymentMethod === PaymentMethod.COD &&
      !effectiveCodEnabled(orderStore)
    ) {
      throw new BadRequestException({
        code: 'ORDER_COD_DISABLED',
        message:
          'Cash on delivery is not available for this store. Please pay by card.',
      });
    }

    // Kustom settles on the creator's own merchant account, so it is only
    // offered by independent stores whose creator finished the Kustom setup.
    if (
      requestedPaymentMethod === PaymentMethod.KUSTOM &&
      !isKustomEnabledForStore({
        ...orderStore,
        currency: resolveOrderCurrency(
          orderStore,
          (
            await this.prisma.platformConfig.findFirst({
              select: { default_currency: true },
            })
          )?.default_currency,
          orderStore.market,
        ),
      })
    ) {
      throw new BadRequestException({
        code: 'ORDER_KUSTOM_UNAVAILABLE',
        message:
          'Kustom Checkout is not available for this store. Please choose another payment method.',
      });
    }

    // M157: the request market may narrow the store's methods. A pure check
    // on loaded data, before any stock or coupon work. Covers cart orders,
    // guest orders and the Kustom session order (all come through here).
    const marketMethod = paymentMethodOfOrder(requestedPaymentMethod);
    if (!marketAllowsMethod(orderStore.market, marketMethod)) {
      throw marketPaymentMethodNotAllowed(marketMethod);
    }

    // Terms checkbox (M190): a store that requires acceptance takes no
    // order without it, whatever the payment method. Checked on loaded data
    // before any stock or coupon work; null for every other store.
    const termsAcceptance = this.resolveTermsAcceptance(orderStore, dto, opts);

    const marketRows = orderStore.market
      ? await this.marketPricing.loadPricesForLines(orderStore.market, lines)
      : null;
    // M4.0: field definitions + creator values of every line, batched; the
    // validated values per line feed the snapshot writer after the loop.
    const fieldContexts = await this.core.loadContexts(lines);
    // M4.2 designer (C29 step 2): designer lines are validated here (owner
    // and completeness). A stored checkout snapshot trusts only the designs
    // its session verified when it stored the lines.
    const designerLines = await this.planDesignerLines(
      orderStore,
      lines,
      fieldContexts,
      {
        mode: opts.lines ? 'snapshot' : 'order',
        customerId: customer.id,
        verifiedDesignIds: opts.lines ? (opts.verifiedDesignIds ?? []) : null,
        refs: lines.map((l, index) =>
          l.id ? { line_id: l.id } : { line_index: index },
        ),
      },
    );
    // M4.1: active variants per product, one query per product per order.
    const activeCache: ActiveVariantsCache = new Map();
    const labelsCache: OptionLabelsCache = new Map();
    const unavailable: UnavailableCartItem[] = [];
    const designerAddonsAt = new Map<
      number,
      { lines: PricedAddon[]; total: number }
    >();
    const lineValues: {
      ctx: LineContext;
      values: NormalizedValues;
      /** M4.1: snapshot lines of an app line (order currency). */
      lines?: PLine[];
    }[] = [];
    // B2: per-order limits, checked over all lines after the loop.
    const limitLines: { limit: LineLimit | null; quantity: number }[] = [];
    // One clock for the order: it decides whether imported lines take the
    // provider's stock and is written as the order's created_at, so a later
    // return (custom-line-stock.ts) reads the very moment that decided.
    const placedAt = new Date();
    for (const [index, item] of lines.entries()) {
      // M4.0 (§4): the line's personalization source: the per-item
      // customization of the request when present, else the cart row /
      // snapshot line's custom_fields. M4.1: evaluated inside priceLine
      // for app lines (never trusted, priced server-side).
      const dtoCustomization = item.id
        ? dto.item_customizations?.[item.id]
        : undefined;
      const rawValues = dtoCustomization?.custom_field_values?.length
        ? this.core.valuesFromLegacyDto(dtoCustomization.custom_field_values)
        : item.custom_fields;
      const lineRef = item.id ? { line_id: item.id } : { line_index: index };
      // M4.2: a designer line carries no field values (C29); its price is
      // the product's plus its add-ons (M5.5, priced in priceLine).
      const designer = designerLines[index];
      // FIXES-1 item 5: a deleted / unpublished / foreign line is collected
      // and every such line answered in one CART_ITEMS_UNAVAILABLE.
      let priced: PricedLine;
      try {
        priced = await this.priceLine(
          item,
          orderStore,
          marketRows,
          designer
            ? null
            : {
                ctx: fieldContexts[index],
                raw: rawValues,
                locale: dto.locale,
                ref: lineRef,
                activeCache,
                labelsCache,
              },
          designer,
          placedAt,
        );
      } catch (err) {
        if (!isLineUnavailable(err)) throw err;
        unavailable.push(unavailableEntry({ ...item, id: item.id ?? null }));
        continue;
      }
      const {
        unitPrice,
        originalUnitPrice,
        providerBasePrice,
        fulfillerId,
        fulfillerType,
      } = priced;
      // M159: buyer-language display snapshot of the sold options.
      const optionDisplay = isOptionMap(priced.variantOptions)
        ? buildOptionsDisplaySnapshot(
            priced.variantOptions,
            await this.optionLabelsFor(
              priced.labelsProductId,
              dto.locale,
              orderStore.primary_locale,
              labelsCache,
            ),
            dto.locale,
          )
        : null;
      if (priced.stockOp) stockOps.push(priced.stockOp);
      limitLines.push({ limit: priced.limit, quantity: item.quantity });
      // M5.5: the add-ons priced into the line (order currency), frozen
      // with its design below.
      if (priced.designerAddons.length) {
        designerAddonsAt.set(index, {
          lines: priced.designerAddons,
          total: priced.designerAddonsAmount,
        });
      }

      const totalPrice = this.lineTotal(unitPrice, item.quantity);
      // Defensive clamp kept for any non-bundle edge case; the bundle path is
      // already guaranteed safe above.
      const cappedProviderBase = Math.min(providerBasePrice, unitPrice);
      const providerBaseForItem = this.lineTotal(
        cappedProviderBase,
        item.quantity,
      );
      providerBaseTotal += providerBaseForItem;
      subtotal += totalPrice;
      taxLines.push({
        amount: totalPrice,
        tax_class_id: priced.taxClassId,
        tax_exempt: priced.taxExempt,
      });
      unitLines.push({ unit_price: unitPrice, quantity: item.quantity });
      shippingFlags.push(priced.requiresShipping);

      // M4.0: validated against the product's fields (unknown keys
      // dropped, creator values injected); M4.1 app lines: the evaluator's
      // canonical values and lines.
      lineValues.push(
        designer
          ? { ctx: fieldContexts[index], values: {} }
          : priced.personalization
            ? {
                ctx: fieldContexts[index],
                values: priced.personalization.values as NormalizedValues,
                lines: this.orderCurrencyLines(
                  priced.personalization.lines,
                  orderStore.market,
                  priced.personalizationAmount,
                ),
              }
            : {
                ctx: fieldContexts[index],
                values: this.core.assertLine(
                  rawValues,
                  fieldContexts[index],
                  dto.locale,
                  lineRef,
                ),
              },
      );

      orderItems.push({
        // An imported line sells its CustomProduct's base product; a
        // product_id sent with it is never stored (the stock return would
        // otherwise credit a product the client chose).
        product_id: item.custom_product_id ? null : item.product_id,
        variant_id: item.variant_id,
        custom_product_id: item.custom_product_id,
        bundle_offer_id: item.bundle_offer_id || null,
        quantity: item.quantity,
        unit_price: unitPrice,
        original_unit_price: originalUnitPrice,
        total_price: totalPrice,
        provider_base_amount: providerBaseForItem,
        fulfiller_type: fulfillerType,
        fulfiller_id: fulfillerId,
        customer_design_url: dtoCustomization?.customer_design_url,
        design_notes: dtoCustomization?.design_notes,
        // M4.1 (C3): per-unit delta; the key is absent (null) without one.
        ...(priced.personalizationAmount > 0
          ? { personalization_amount: priced.personalizationAmount }
          : {}),
        // M4.3: the option map as sold (production `opt:` checks read it,
        // never the live variant). Absent (null) for lines without one.
        ...(isOptionMap(priced.variantOptions)
          ? { variant_options_snapshot: priced.variantOptions }
          : {}),
        // M159: the same options in the buyer's language; absent (null)
        // when no label differs, so orders without labels are unchanged.
        ...(optionDisplay
          ? {
              variant_options_display:
                optionDisplay as unknown as Prisma.InputJsonValue,
            }
          : {}),
        // Snapshot as sold; the key is absent (column default true) on a
        // line that requires shipping.
        ...(priced.requiresShipping ? {} : { requires_shipping: false }),
      });
    }
    if (unavailable.length) throw cartItemsUnavailable(unavailable);
    assertLineLimits(limitLines);

    // M4.0 (K8, C19): snapshot rows built from the validated values and
    // created nested inside order.create below, so they can never be
    // matched to the wrong line nor written outside the insert. Lines
    // without values get no key at all (G0).
    const uploadsByUrl = await this.core.resolveUploads(
      lineValues,
      orderStore.id,
    );
    // M4.2 designer (D11, C19): each designed line freezes its design
    // (`items.create[].design.create`, same insert as the order, so the
    // order id is chosen here) and gets one `source:'DESIGN'` value row per
    // text. Orders without designer lines keep a database-generated id.
    const designIds: string[] = [];
    // Frozen at the state_version validated + snapshotted here (markOrdered).
    const designFreeze: { id: string; state_version: number }[] = [];
    let orderId: string | undefined;
    const designSnapshots = new Map<
      number,
      Awaited<ReturnType<DesignerCartService['snapshot']>>
    >();
    // M5.5: the order currency, resolved only when a line has add-ons
    // (their detail rows show amounts).
    const addonsCurrency = designerAddonsAt.size
      ? resolveOrderCurrency(
          orderStore,
          (
            await this.prisma.platformConfig.findFirst({
              select: { default_currency: true },
            })
          )?.default_currency,
          orderStore.market,
        )
      : null;
    for (const [index, designer] of designerLines.entries()) {
      if (!designer || !this.designerCart) continue;
      orderId ??= randomUUID();
      designIds.push(designer.design.id);
      designFreeze.push({
        id: designer.design.id,
        state_version: designer.design.state_version,
      });
      designSnapshots.set(
        index,
        await this.designerCart.snapshot(designer, {
          orderId,
          storeId: orderStore.id,
          locale: dto.locale,
          primaryLocale: orderStore.primary_locale,
          ...(designerAddonsAt.has(index)
            ? {
                addons: designerAddonsAt.get(index)!.lines,
                addonsTotal: designerAddonsAt.get(index)!.total,
                currency: addonsCurrency,
              }
            : {}),
        }),
      );
    }
    const attachUploadIds: string[] = [];
    // M5 A3: upload id → field + line, for the markAttached error body.
    const uploadRefs = new Map<string, UploadRef>();
    lineValues.forEach(({ ctx, values, lines: appLines }, index) => {
      const ref = lines[index].id
        ? { line_id: lines[index].id }
        : { line_index: index };
      const design = designSnapshots.get(index);
      if (design) orderItems[index].design = { create: design.create };
      const rows: OrderValueRow[] = this.core.buildOrderValues(
        ref,
        ctx,
        values,
        {
          uploads: uploadsByUrl,
          locale: dto.locale,
          // M4.1: app lines become grouped snapshot rows (C1/C19).
          ...(appLines ? { lines: appLines } : {}),
          ...(design ? { designTexts: design.designTexts } : {}),
        },
      );
      if (rows.length === 0) return;
      orderItems[index].custom_field_values = { create: rows };
      attachUploadIds.push(...this.core.uploadIdsOf(rows));
      this.core.uploadRefsOf(rows, ctx, ref, uploadRefs);
    });

    subtotal = roundMoney(subtotal);
    providerBaseTotal = roundMoney(providerBaseTotal);

    // Calculate shipping cost based on product profiles and destination
    const shippingAddress = await this.prisma.address.findUnique({
      where: { id: dto.address_id },
    });
    if (!shippingAddress)
      throw new NotFoundException({
        code: 'ORDER_SHIPPING_ADDRESS_NOT_FOUND',
        message: 'Shipping address not found',
      });

    // b2b app (D4/D8): the body's `company` object is the source of truth
    // for the order snapshot, validated for the destination country (format
    // only, D7) and written next to the market columns below. Empty for a
    // person, so the insert is identical to today's.
    const b2bColumns: Partial<CompanySnapshot> =
      orderStore.buyerType === 'COMPANY'
        ? (opts.companySnapshot ??
          this.b2b.validateCompany(
            dto.company,
            shippingAddress.country_code,
            await this.b2b.getSettings(orderStore.id),
          ))
        : {};

    // b2b app M2.5 (D8): reverse charge is decided by the server from the
    // VIES result it fetched itself (cache within 24 h, else live, 4 s) -
    // or, for a Kustom checkout, from the inputs the session already holds.
    // Null while the app or reverse charge is off. A snapshot checkout
    // (opts.lines, the Kustom validation callback) that passed no inputs
    // gets none: never a VIES call inside its time budget, and the same
    // (non-exempt) decision its session quote was priced with.
    const exemptionInputs =
      opts.exemptionInputs !== undefined
        ? opts.exemptionInputs
        : ((await this.b2bTax?.prepare(
            orderStore.id,
            opts.guestCheckout
              ? {
                  // Guest checkout: checked live on the VAT number typed
                  // for this order. No customer id: a stored exemption of
                  // the account behind the email is never applied to
                  // someone who only typed that email.
                  buyerType: orderStore.buyerType,
                  vatNumber: b2bColumns.vat_number ?? null,
                  customerId: null,
                  mode: 'live',
                  source: 'order',
                }
              : opts.lines
                ? {
                    buyerType: orderStore.buyerType,
                    vatNumber: null,
                    customerId: null,
                    mode: 'stored',
                    stored: null,
                  }
                : {
                    buyerType: orderStore.buyerType,
                    vatNumber: b2bColumns.vat_number ?? null,
                    customerId: customer.id,
                    mode: 'live',
                    source: 'order',
                  },
          )) ?? null);

    const totals = await this.computeTotals({
      orderStore,
      lines,
      taxLines,
      subtotal,
      providerBaseTotal,
      countryCode: shippingAddress.country_code,
      region: shippingAddress.state,
      postcode: shippingAddress.postal_code,
      couponCode: dto.coupon_code,
      shippingMethodId: dto.shipping_method_id ?? null,
      strictMethod: true,
      exemptionInputs,
      unitLines,
      shippingFlags,
    });

    if (totals.shipping && !totals.shipping.available) {
      throw new BadRequestException(
        totals.shipping.message || 'Shipping not available to your country',
      );
    }

    // b2b app M2.5 (D8): the buyer saw a VAT-free quote; never silently
    // charge VAT instead. Thrown before any stock or coupon is claimed.
    const exemptDecision = totals.exemption?.decision ?? null;
    if (
      dto.expect_reverse_charge &&
      exemptDecision?.reason !== 'REVERSE_CHARGE'
    ) {
      throw new ConflictException({
        code: B2B_REVERSE_CHARGE_NOT_CONFIRMED,
        message:
          'The VAT number could not be confirmed for reverse charge. Please review the updated total.',
        why: !exemptDecision
          ? 'APP_OFF'
          : exemptDecision.reason
            ? // VAT-free, but as a customer exemption, not reverse charge.
              'CUSTOMER_EXEMPT'
            : exemptDecision.why,
      });
    }
    // Netted prices of an exempt company ('net' pricing, INCLUSIVE store):
    // the order lines and subtotal carry what the buyer actually pays.
    const netPrices = totals.exemption?.net ?? null;
    if (netPrices) {
      const netCurrency = resolveOrderCurrency(
        orderStore,
        (
          await this.prisma.platformConfig.findFirst({
            select: { default_currency: true },
          })
        )?.default_currency,
        orderStore.market,
      );
      orderItems.forEach((item, i) => {
        item.unit_price = netPrices.unit_prices[i];
        item.total_price = netPrices.line_totals[i];
        if (item.original_unit_price != null) {
          item.original_unit_price = netOfRate(
            Number(item.original_unit_price),
            netPrices.line_rate_bp[i],
            netCurrency,
          );
        }
      });
      subtotal = netPrices.subtotal;
    }
    const exemptColumns =
      exemptDecision && exemptDecision.reason
        ? {
            tax_exempt_reason: exemptDecision.reason,
            vat_validation:
              exemptDecision.evidence as unknown as Prisma.InputJsonValue,
          }
        : {};
    // The snapshot number is the validated one (VIES evidence wins).
    if (
      exemptDecision?.reason &&
      exemptDecision.evidence.source === 'VIES' &&
      b2bColumns.vat_number
    ) {
      b2bColumns.vat_number = exemptDecision.evidence.vat_number;
    }

    const shippingCost = totals.shippingCost;
    // Snapshot of the chosen method (name in the store's primary locale).
    const shippingMethod = totals.shippingMethod;
    const discountAmount = totals.discountAmount;
    // Null when the coupon gave this order nothing (a free-shipping code on
    // an order whose shipping was already free): no slot is claimed and no
    // usage is recorded, so the usage limit is spent on real benefits only.
    const couponValidation = totals.couponRedeemed
      ? totals.couponValidation
      : null;
    // Set once a redemption slot has been reserved, so every failure path
    // below can hand it back instead of burning it on an order that never
    // came into existence.
    let redemptionClaimed: string | null = null;

    if (couponValidation) {
      // Claim the redemption now, atomically. validateCoupon only reads the
      // counter, so without this two concurrent checkouts both pass its limit
      // check and both redeem the last slot.
      const claim = await this.promotionsService.claimRedemption(
        couponValidation.promotion_id,
      );
      if (claim === 'exhausted') {
        throw new BadRequestException({
          code: 'PROMOTION_COUPON_USAGE_LIMIT_REACHED',
          message: 'Coupon usage limit reached',
        });
      }
      // Only a real reservation is releasable — unlimited coupons were never
      // incremented, so handing one back would corrupt the counter.
      if (claim === 'reserved')
        redemptionClaimed = couponValidation.promotion_id;
    }

    const total = totals.total;

    // Determine payment status based on method. Both online methods start
    // in awaiting_payment; Kustom additionally gets the random secret that is
    // embedded in its push/validation callback URLs.
    const paymentMethod = requestedPaymentMethod;
    const paymentStatus =
      paymentMethod === PaymentMethod.COD ? 'pending' : 'awaiting_payment';
    const kustomPushToken =
      paymentMethod === PaymentMethod.KUSTOM
        ? randomBytes(32).toString('hex')
        : undefined;

    // Order currency: an independent store may price in its own currency
    // (it charges on its own connected account); everything else uses the
    // platform default. Snapshotted onto the order so a later change to the
    // store never rewrites settled history.
    const platformConfig = await this.prisma.platformConfig.findFirst();
    const currency = resolveOrderCurrency(
      orderStore,
      platformConfig?.default_currency,
      orderStore.market,
    );
    // Markets app: which market, which storefront host (validated against the
    // market's own hostnames), which UI locale and which base->market rate
    // the prices were converted with. All null without the app.
    const market = orderStore.market;
    const marketColumns = market
      ? {
          market_id: market.id,
          hostname: this.validatedHostname(
            market,
            orderStore.slug,
            dto.hostname,
          ),
          locale: marketOrderLocale(market, dto.locale),
          fx_rate_snapshot: market.rate,
        }
      : {};
    // Tax snapshot: per line (class key, effective rate, amount after the
    // discount share), shipping, the itemized breakdown and the headline
    // rate / total for compatibility. Computed by the same engine as the
    // quote and the Kustom session, so Order.tax_amount always equals the
    // order_tax_amount Kustom is sent.
    const { tax } = totals;
    orderItems.forEach((item, i) => {
      item.tax_class_key = tax.items[i]?.tax_class_key ?? null;
      item.tax_rate_bp = tax.items[i]?.tax_rate_bp ?? 0;
      item.tax_amount = tax.items[i]?.tax_amount ?? 0;
    });

    // ── Stock: atomically decrement before creating the order. The conditional
    // updateMany (where stock_quantity >= qty) is race-safe — if two buyers
    // race for the last unit only one of their updates returns count===1, the
    // other gets count===0 and is rejected. Any already-decremented op gets
    // restored on failure so the order either fully succeeds or no stock moves.
    const decrementedStock: typeof stockOps = [];
    try {
      for (const op of stockOps) {
        const res =
          op.kind === 'variant'
            ? await this.prisma.productVariant.updateMany({
                where: { id: op.id, stock_quantity: { gte: op.qty } },
                data: { stock_quantity: { decrement: op.qty } },
              })
            : await this.prisma.product.updateMany({
                where: {
                  id: op.id,
                  track_inventory: true,
                  stock_quantity: { gte: op.qty },
                },
                data: { stock_quantity: { decrement: op.qty } },
              });
        if (res.count === 0) {
          throw new BadRequestException({
            code: 'ORDER_INSUFFICIENT_STOCK',
            message:
              'Sorry — one of the items in your cart just sold out. Please refresh and try again.',
          });
        }
        decrementedStock.push(op);
      }
    } catch (err) {
      // Storefront cache: the units taken so far were committed until this
      // hand-back (not awaited, never throws; nothing was taken = no-op).
      this.revalidateStockMoves(await this.restoreStock(decrementedStock));
      if (redemptionClaimed)
        await this.promotionsService.releaseRedemption(redemptionClaimed);
      throw err;
    }

    // Create order
    let order: Prisma.OrderGetPayload<{
      include: { items: true; timeline: true; address: true };
    }>;
    try {
      // M4.0: the order, its lines and their custom field values are one
      // insert. Uploads behind the values are marked attached in the same
      // transaction; an order without uploads keeps the single insert.
      const createOrder = (client: Prisma.TransactionClient) =>
        client.order.create({
          data: {
            ...(orderId ? { id: orderId } : {}),
            // The moment that decided the imported lines' stock (placedAt).
            created_at: placedAt,
            order_number: this.generateOrderNumber(),
            // FIXES-1: the owner's pre-live checkout is a test order.
            ...(orderStore.preLiveTest ? { is_test: true } : {}),
            customer_id: customer.id,
            address_id: dto.address_id,
            store_id: dto.store_id || undefined,
            subtotal,
            shipping_cost: shippingCost,
            discount_amount: discountAmount,
            total,
            currency,
            tax_rate_bp: tax.headline_rate_bp,
            tax_amount: tax.tax_total,
            tax_pricing_mode: tax.tax_pricing_mode,
            tax_basis_country: tax.tax_basis_country,
            tax_lines: tax.tax_lines as unknown as Prisma.InputJsonValue,
            shipping_tax_rate_bp: tax.shipping_tax_rate_bp,
            shipping_tax_amount: tax.shipping_tax_amount,
            shipping_method_id: shippingMethod?.id ?? null,
            shipping_method_name: shippingMethod?.name ?? null,
            shipping_method_type: shippingMethod?.type ?? null,
            // Snapshot: written only when no line requires shipping (the
            // column default is true).
            ...(totals.requiresShipping ? {} : { requires_shipping: false }),
            payment_method: paymentMethod,
            payment_status: paymentStatus,
            stripe_payment_id: dto.stripe_payment_intent_id,
            kustom_push_token: kustomPushToken,
            notes: dto.notes,
            ...(opts.trackingContext
              ? {
                  tracking_context:
                    opts.trackingContext as unknown as Prisma.InputJsonValue,
                }
              : {}),
            ...(termsAcceptance
              ? {
                  terms_acceptance:
                    termsAcceptance as unknown as Prisma.InputJsonValue,
                }
              : {}),
            ...marketColumns,
            ...b2bColumns,
            ...exemptColumns,
            items: { create: orderItems },
            timeline: {
              create: {
                status: 'PENDING',
                note: 'Order created',
                actor: 'system',
              },
            },
          },
          include: {
            // M4.2: designed lines answer with their proof and `design`
            // block like every read path (withItemImages); orders without
            // designs keep the plain items.
            items:
              designIds.length > 0
                ? {
                    include: {
                      design: {
                        select: {
                          id: true,
                          store_id: true,
                          proof_key: true,
                          files_purged_at: true,
                          back_mode: true,
                          proof_back_key: true,
                          text_values: true,
                        },
                      },
                    },
                  }
                : true,
            timeline: true,
            address: true,
          },
        });
      // M4.2: ordered designs are frozen in the same transaction (their
      // photos now follow the order's retention clock).
      order =
        attachUploadIds.length === 0 && designIds.length === 0
          ? await createOrder(this.prisma)
          : await this.prisma.$transaction(async (tx) => {
              const created = await createOrder(tx);
              if (attachUploadIds.length > 0) {
                // An upload purged (or claimed by another store) since the
                // quote rolls the order back, naming its field and line.
                const { unattachable } = await this.uploads.tryMarkAttached(
                  attachUploadIds,
                  orderStore.id,
                  tx,
                );
                if (unattachable.length > 0) {
                  throw this.core.uploadExpired(
                    uploadRefs.get(unattachable[0]),
                    dto.locale,
                  );
                }
              }
              if (designIds.length > 0) {
                await this.designerCart?.markOrdered(tx, designFreeze);
              }
              return created;
            });
    } catch (err) {
      console.error('[OrderCreate] Failed to create order:', err);
      // Order creation failed AFTER stock was decremented — restore so the
      // sold-out signal doesn't stick to a non-existent order. The same goes
      // for a storefront page cached in between (not awaited, never throws).
      this.revalidateStockMoves(await this.restoreStock(decrementedStock));
      if (redemptionClaimed)
        await this.promotionsService.releaseRedemption(redemptionClaimed);
      // Coded errors raised inside the transaction (markAttached:
      // CUSTOMER_UPLOAD_EXPIRED) keep their body.
      if (err instanceof HttpException) throw err;
      throw new BadRequestException(
        err instanceof Error ? err.message : 'Failed to create order',
      );
    }

    // Storefront cache: the order row is committed, so the stock it took is
    // final (a failed insert above handed it back, refreshed for that, and
    // never gets here). Not awaited; refreshes only the stores where a buyer
    // can see the change.
    this.revalidateStockMoves(
      decrementedStock.map((op) => ({
        kind: op.kind,
        id: op.id,
        delta: -op.qty,
      })),
    );

    // Production app (M4.3, X32): generate the checklist from the rows the
    // insert above just wrote. Best-effort, outside the transaction; a
    // no-op (one cached isEnabled) for stores without the app.
    await this.production?.onOrderCreated(order.id, order.store_id);

    // Record coupon usage
    if (couponValidation && dto.coupon_code) {
      try {
        await this.promotionsService.recordUsage(
          couponValidation.promotion_id,
          order.id,
          userId,
          discountAmount,
          redemptionClaimed === couponValidation.promotion_id,
        );
      } catch (err) {
        console.error('[OrderCreate] Failed to record promotion usage:', err);
      }
    }

    // Commission split. Independent stores take no platform commission and
    // have no provider share — the creator is the seller and keeps the full
    // order total (subtotal - discount + shipping). Marketplace stores: the
    // platform is the seller, so the order's VAT (lines + shipping) is
    // reserved for it first (vat_amount); the platform % and the provider /
    // creator split then run on the net merchandise revenue.
    let platformAmount = 0;
    let providerAmount = 0;
    let creatorAmount = 0;
    let vatAmount: number | null = null;
    if (isIndependentStore) {
      creatorAmount = total;
    } else {
      const commissionPercent = platformConfig
        ? Number(platformConfig.commission_value)
        : 15;
      const split = computeMarketplaceCommission({
        subtotal,
        discountAmount,
        netItems: tax.net_items,
        providerBaseTotal,
        commissionPercent,
      });
      platformAmount = split.platformAmount;
      providerAmount = split.providerAmount;
      creatorAmount = split.creatorAmount;
      vatAmount = roundMoney(tax.tax_total);
    }

    try {
      await this.prisma.orderCommission.create({
        data: {
          order_id: order.id,
          platform_amount: platformAmount,
          provider_amount: providerAmount,
          creator_amount: creatorAmount,
          vat_amount: vatAmount,
          currency,
        },
      });
    } catch (err) {
      console.error('[OrderCreate] Failed to create commission:', err);
      // Don't fail the order for commission errors
    }

    // Empty the cart. A snapshot order (opts.lines) never touched it, so the
    // customer keeps whatever is in their real cart.
    if (cart) {
      await this.prisma.cartItem.deleteMany({
        where: { cart_id: cart.id },
      });
    }

    // Order-related emails — best-effort, never blocks the order flow.
    // COD orders are real at creation, so we notify the customer and the
    // store owner now. Card orders wait for payment success (PaymentsService
    // dispatches both events once the Stripe payment is confirmed) so we
    // don't spam the owner about orders that may end up failing.
    if (paymentMethod === PaymentMethod.COD) {
      // A COD order is a confirmed purchase now (it is never "paid" online),
      // so the server-side Meta Purchase event goes out here.
      this.reportPurchaseToMeta(order.id);
      // M191: one push per COD order, behind the same guard as the owner
      // email but before the awaited steps below (invoice, print files, two
      // emails), so a slow mail provider never delays or loses it.
      this.pushNewOrderToOwner(order.id);
      // Invoices app (cod_issue_on='created'): issue before the confirmation
      // so the email can attach the invoice.
      await this.invoices?.onCodOrderCreated({
        id: order.id,
        store_id: order.store_id,
        payment_method: paymentMethod,
      });
      // Designer app (WP5 port): a COD order is payable now, so its print
      // files are requested. Only orders with designs reach the trigger.
      if (designIds.length > 0) {
        await this.fireDesigner((t) =>
          t.onCodOrderCreated({
            id: order.id,
            store_id: order.store_id,
            payment_method: paymentMethod,
          }),
        );
      }
      await this.mail.dispatchOrderEmail(order.id, 'order_confirmation');
      await this.mail.dispatchOrderEmail(order.id, 'new_order_owner');
    }

    // Same shaping as every read path: resolves item images and drops the
    // Kustom push token, which must never reach the customer's browser.
    // b2b app: the `b2b` block travels with the created order only when the
    // app is enabled (same rule as the quote).
    // The buyer never gets the provider amounts or catalogue internals
    // (forBuyer).
    const shaped = forBuyer(this.forCustomer(this.withItemImages(order)));
    return orderStore.b2bEnabled
      ? { ...shaped, b2b: this.b2bTotals(tax) }
      : shaped;
  }

  /**
   * Re-derive an unpaid order's commission split from the store's CURRENT
   * store_type. An admin can flip a store between MARKETPLACE and INDEPENDENT
   * while unpaid orders exist; without this, the commission row created at
   * order time would drive the wrong payout behaviour at payment time.
   * Paid orders are never touched — their ledger is settled history.
   */
  async recomputeCommissionForOrder(orderId: string): Promise<void> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        items: {
          select: { provider_base_amount: true, fulfiller_type: true },
        },
        commission: true,
      },
    });
    if (!order) return;
    // Settled history is never re-derived: a paid or refunded order, a COD
    // order whose cash was collected on delivery, or any order that already
    // has payout ledger rows keeps the split it was settled with.
    if (
      order.payment_status === 'paid' ||
      order.payment_status === 'refunded' ||
      order.status === OrderStatus.DELIVERED ||
      order.status === OrderStatus.REFUNDED ||
      order.status === OrderStatus.RETURNED
    )
      return;
    const payoutCount = await this.prisma.orderPayout.count({
      where: { order_id: order.id },
    });
    if (payoutCount > 0) return;

    const store = order.store_id
      ? await this.prisma.store.findUnique({
          where: { id: order.store_id },
          select: { store_type: true },
        })
      : null;
    const isIndependentStore = store?.store_type === StoreType.INDEPENDENT;

    let platformAmount = 0;
    let providerAmount = 0;
    let creatorAmount = 0;
    let vatAmount: number | null = null;
    if (isIndependentStore) {
      // Independent stores: no platform cut, no provider share — the creator
      // keeps the full order total (charged directly on their own account).
      creatorAmount = Number(order.total);
    } else {
      const platformConfig = await this.prisma.platformConfig.findFirst();
      const commissionPercent = platformConfig
        ? Number(platformConfig.commission_value)
        : 15;
      const subtotal = Number(order.subtotal);
      const providerBaseTotal = order.items.reduce(
        (sum, i) => sum + Number(i.provider_base_amount),
        0,
      );
      // Same inputs as create(): the net merchandise revenue comes from the
      // order's own tax snapshot (total - VAT - net shipping).
      const split = computeMarketplaceCommission({
        subtotal,
        discountAmount: Number(order.discount_amount),
        netItems: deriveNetTotals(order).net_items,
        providerBaseTotal,
        commissionPercent,
      });
      platformAmount = split.platformAmount;
      providerAmount = split.providerAmount;
      creatorAmount = split.creatorAmount;
      vatAmount = roundMoney(Number(order.tax_amount));
    }

    // Upsert: the row can legitimately be missing because commission creation
    // at order time is best-effort (failures are swallowed).
    await this.prisma.orderCommission.upsert({
      where: { order_id: order.id },
      create: {
        order_id: order.id,
        platform_amount: platformAmount,
        provider_amount: providerAmount,
        creator_amount: creatorAmount,
        vat_amount: vatAmount,
        currency: order.currency,
      },
      update: {
        platform_amount: platformAmount,
        provider_amount: providerAmount,
        creator_amount: creatorAmount,
        vat_amount: vatAmount,
      },
    });
  }

  async findByCustomer(userId: string, page = 1, limit = 20) {
    const customer = await this.prisma.customer.findUnique({
      where: { user_id: userId },
      include: { user: { select: { store_id: true } } },
    });
    if (!customer)
      throw new NotFoundException({
        code: 'ORDER_CUSTOMER_NOT_FOUND',
        message: 'Customer not found',
      });

    // Only this account's orders; defensively also only orders of its own
    // store (legacy orders without a store_id stay visible: they are the
    // customer's by customer_id).
    const storeId = customer.user?.store_id ?? null;
    // A trashed order is gone from "My orders" (M69).
    const where: Prisma.OrderWhereInput = storeId
      ? {
          customer_id: customer.id,
          deleted_at: null,
          OR: [{ store_id: storeId }, { store_id: null }],
        }
      : { customer_id: customer.id, deleted_at: null };
    const skip = (page - 1) * limit;
    const [data, total] = await Promise.all([
      this.prisma.order.findMany({
        where,
        skip,
        take: limit,
        include: { items: this.itemsWithProduct },
        orderBy: { created_at: 'desc' },
      }),
      this.prisma.order.count({ where }),
    ]);

    return {
      data: data.map((o) => forBuyer(this.forCustomer(this.withItemImages(o)))),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  async findByRole(
    userId: string,
    role: UserRole,
    page = 1,
    limit = 20,
    status?: OrderStatus,
    marketKey?: string,
    buyer?: string,
    production?: string,
    // Order trash (M69): the Deleted tab. Creators only — a provider never
    // sees trashed orders.
    deleted = false,
  ) {
    if (role === UserRole.PROVIDER) {
      return this.findByProvider(userId, page, limit, status);
    }
    if (role === UserRole.CREATOR) {
      return this.findByCreator(
        userId,
        page,
        limit,
        status,
        marketKey,
        buyer,
        production,
        deleted,
      );
    }
    return { data: [], meta: { total: 0, page, limit, totalPages: 0 } };
  }

  // Provider sees orders where their products are being fulfilled
  private async findByProvider(
    userId: string,
    page = 1,
    limit = 20,
    status?: OrderStatus,
  ) {
    const provider = await this.prisma.provider.findUnique({
      where: { user_id: userId },
    });
    if (!provider) {
      return { data: [], meta: { total: 0, page, limit, totalPages: 0 } };
    }

    const skip = (page - 1) * limit;
    const where = {
      items: { some: { fulfiller_id: provider.id } },
      deleted_at: null,
      ...(status ? { status } : {}),
    };

    const [data, total] = await Promise.all([
      this.prisma.order.findMany({
        where,
        skip,
        take: limit,
        include: {
          items: this.itemsWithProduct,
          address: true,
          customer: true,
          commission: true,
        },
        orderBy: { created_at: 'desc' },
      }),
      this.prisma.order.count({ where }),
    ]);

    return {
      data: data.map((o) => this.providerView(o, provider.id)),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  /**
   * One order of a provider's list: its own lines in full, the other
   * fulfillers' lines without catalogue internals or provider amounts, and
   * its own share of the commission (forProvider).
   */
  private providerView<O extends Parameters<typeof providerOrderShare>[0]>(
    order: O,
    providerId: string,
  ) {
    return forProvider(
      withoutDeletedBy(this.withItemImages(order)),
      providerId,
      providerOrderShare(order, providerId).my_share,
    );
  }

  // Creator sees orders placed through their store
  /**
   * b2b app: the `?buyer=` list filter. 'company' = orders placed as a
   * company; 'person' = everything else (pre-app rows have a null
   * customer_type). Any other value is ignored.
   */
  private buyerWhere(buyer?: string): Prisma.OrderWhereInput {
    if (buyer === 'company') return { customer_type: 'COMPANY' };
    if (buyer === 'person') {
      return {
        OR: [{ customer_type: null }, { customer_type: { not: 'COMPANY' } }],
      };
    }
    return {};
  }

  private async findByCreator(
    userId: string,
    page = 1,
    limit = 20,
    status?: OrderStatus,
    marketKey?: string,
    buyer?: string,
    production?: string,
    deleted = false,
  ) {
    const creator = await this.prisma.creator.findUnique({
      where: { user_id: userId },
      include: { store: true },
    });
    if (!creator?.store) {
      return { data: [], meta: { total: 0, page, limit, totalPages: 0 } };
    }

    const skip = (page - 1) * limit;
    const where: Prisma.OrderWhereInput = {
      store_id: creator.store.id,
      // Order trash (M69): the Deleted tab lists only trashed orders, every
      // other list only live ones.
      deleted_at: deleted ? { not: null } : null,
      ...(status ? { status } : {}),
      // Markets app: orders placed in one market (`?market=`).
      ...(marketKey ? { market: { key: marketKey } } : {}),
      ...this.buyerWhere(buyer),
    };
    // Production app (M4.3 §3.8): `?production=in_production|ready|
    // not_started`. Read only when the value is valid and the app is on, so
    // stores without the app keep ignoring the parameter.
    if (
      isProductionFilter(production) &&
      this.production &&
      (await this.production.isEnabled(creator.store.id))
    ) {
      // Merge: never overwrite an AND another filter may have set.
      const and = where.AND;
      where.AND = [
        ...(Array.isArray(and) ? and : and ? [and] : []),
        productionWhere(production),
      ];
    }

    const [data, total] = await Promise.all([
      this.prisma.order.findMany({
        where,
        skip,
        take: limit,
        include: {
          items: this.itemsWithProduct,
          address: true,
          customer: true,
          commission: true,
          market: this.marketRef,
        },
        // M187: the store owner's list carries the internal note (list icon).
        omit: ORDER_INTERNAL_NOTE_OPT_IN,
        orderBy: { created_at: 'desc' },
      }),
      this.prisma.order.count({ where }),
    ]);

    return {
      data: data.map((o) =>
        // Lists carry only the flag; the note text stays on the detail.
        withoutInternalNote(
          withInternalNoteFlag(withoutDeletedBy(this.withItemImages(o))),
        ),
      ),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  // Generic fulfiller lookup (used by /orders/fulfiller/:id endpoint).
  // The id comes from the URL, so a provider/creator may only ask for their
  // own — otherwise this returns a competitor's orders with full customer PII
  // and commission amounts. Admins may query any fulfiller.
  async findByFulfiller(
    fulfillerId: string,
    userId: string,
    role: UserRole,
    page = 1,
    limit = 20,
  ) {
    if (role !== UserRole.ADMIN) {
      const ownId = await this.resolveFulfillerId(userId, role);
      if (!ownId || ownId !== fulfillerId) {
        throw new ForbiddenException({
          code: 'ORDER_FULFILLER_FORBIDDEN',
          message: 'You can only view your own incoming orders',
        });
      }
    }

    const skip = (page - 1) * limit;
    const where = {
      items: { some: { fulfiller_id: fulfillerId } },
      deleted_at: null,
    };

    const [data, total] = await Promise.all([
      this.prisma.order.findMany({
        where,
        skip,
        take: limit,
        include: {
          items: this.itemsWithProduct,
          address: true,
          customer: true,
          commission: true,
        },
        orderBy: { created_at: 'desc' },
      }),
      this.prisma.order.count({ where }),
    ]);

    return {
      data: data.map((o) =>
        role === UserRole.ADMIN
          ? this.withItemImages(o)
          : role === UserRole.PROVIDER
            ? this.providerView(o, fulfillerId)
            : withoutDeletedBy(this.withItemImages(o)),
      ),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  // The market an order was placed in (markets app); null without the app.
  private readonly marketRef = {
    select: { key: true, name: true, currency: true },
  };

  async findById(id: string, userId?: string, role?: UserRole) {
    const order = await this.prisma.order.findUnique({
      where: { id },
      include: {
        items: this.itemsWithProduct,
        commission: true,
        timeline: { orderBy: { created_at: 'asc' } },
        address: true,
        // The account email and status live on the user row; the order
        // detail's customer card shows them (contact + blocked badge).
        customer: {
          include: { user: { select: { email: true, status: true } } },
        },
        payouts: { orderBy: { created_at: 'asc' } },
        // Order trash (M69): invoice / payout counts for the dashboard's
        // deletable pre-check (the API guard is the authority). Creator and
        // admin only; stripped for customers / providers below.
        _count: { select: { invoices: true, payouts: true } },
        market: this.marketRef,
      },
      // M187: the staff-only internal note is read here for the store owner
      // and admins; every other reader loses it below. M190: same for the
      // terms acceptance (the buyer keeps a projection without IP).
      omit: { ...ORDER_INTERNAL_NOTE_OPT_IN, ...ORDER_TERMS_ACCEPTANCE_OPT_IN },
    });

    if (!order)
      throw new NotFoundException({
        code: 'ORDER_NOT_FOUND',
        message: 'Order not found',
      });

    // Admin sees everything (full payment details + all payouts).
    if (role === UserRole.ADMIN) return this.withItemImages(order);

    // Everyone else must be part of the order: the owning customer, a
    // provider fulfilling one of its items, or the creator of its store.
    // Foreign orders get a 404 (not 403) so order ids are not enumerable.
    // A trashed order (M69) is gone for customers and providers; only the
    // owning creator (and admins above) may still open it, from the
    // Deleted tab.
    const canRead = order.deleted_at
      ? role === UserRole.CREATOR &&
        !!userId &&
        (await this.ownStoreId(userId)) === order.store_id &&
        !!order.store_id
      : await this.userCanReadOrder(order, userId, role);
    if (!canRead) {
      throw new NotFoundException({
        code: 'ORDER_NOT_FOUND',
        message: 'Order not found',
      });
    }

    // Everyone else: hide the customer's card/charge/receipt details, the
    // creator's connected-account id and who trashed the order, and scope
    // payouts to the requesting fulfiller (a provider/creator sees only
    // theirs).
    const {
      stripe_charge_id: _c,
      stripe_payment_id: _p,
      stripe_account_id: _a,
      card_brand: _b,
      card_last4: _l,
      receipt_url: _r,
      deleted_by: _db,
      internal_note: _in,
      internal_note_updated_at: _ina,
      internal_note_updated_by: _inb,
      terms_acceptance: termsAcceptanceRaw,
      payouts,
      ...safe
    } = order;
    // M190: the full terms acceptance (IP, user agent, hash) goes to the
    // owner of the order's store only (added with the note below). The
    // buyer and a creator fulfilling a foreign store's order get the
    // public projection, and only when the order has one, so orders
    // without it keep their shape. A provider gets nothing.
    const termsPublic = publicTermsAcceptance(termsAcceptanceRaw);
    const termsView: { terms_acceptance?: unknown } =
      termsPublic && role !== UserRole.PROVIDER
        ? { terms_acceptance: termsPublic }
        : {};
    void _in;
    void _ina;
    void _inb;
    // M187: the internal note goes back only to the owner of the order's
    // store (customers, providers and fulfilling creators of a foreign
    // store never get it).
    const noteView: Partial<InternalNoteView> = {};
    if (
      role === UserRole.CREATOR &&
      !!userId &&
      !!order.store_id &&
      (await this.ownStoreId(userId)) === order.store_id
    ) {
      noteView.internal_note = order.internal_note ?? null;
      noteView.internal_note_updated_at =
        order.internal_note_updated_at ?? null;
      noteView.internal_note_updated_by =
        order.internal_note_updated_by ?? null;
      termsView.terms_acceptance = termsAcceptanceRaw ?? null;
    }
    // A creator without the note (fulfilling a line of a foreign store's
    // order) does not learn that one exists either: drop its timeline rows.
    if (role === UserRole.CREATOR && !('internal_note' in noteView)) {
      safe.timeline = withoutInternalNoteRows(safe.timeline) ?? [];
    }
    void _c;
    void _p;
    void _a;
    void _b;
    void _l;
    void _r;
    void _db;

    let scopedPayouts: typeof payouts = [];
    let fulfillerId: string | null = null;
    if ((role === UserRole.PROVIDER || role === UserRole.CREATOR) && userId) {
      fulfillerId = await this.resolveFulfillerId(userId, role);
      scopedPayouts = payouts.filter((p) => p.recipient_id === fulfillerId);
    }

    // Kustom references are merchant-side bookkeeping: the owning creator
    // (whose Kustom account holds the money) keeps them; customers and
    // providers don't need them. The push token is removed for everyone
    // inside withItemImages.
    if (role !== UserRole.CREATOR) {
      const {
        kustom_order_id: _ko,
        kustom_capture_id: _kc,
        kustom_captured_at: _kd,
        _count: _cnt,
        ...customerSafe
      } = safe;
      void _cnt;
      void _ko;
      void _kc;
      void _kd;
      // Providers fulfil lines only: they keep the shipping contact but not
      // the buyer's account email / status.
      const customer =
        role === UserRole.PROVIDER && customerSafe.customer
          ? { ...customerSafe.customer, user: undefined }
          : customerSafe.customer;
      // Providers: their OWN share of the aggregate provider_amount (the
      // very split the transfers use) and the net shipping, so the earnings
      // breakdown adds up on multi-provider orders.
      const ownShare =
        role === UserRole.PROVIDER && fulfillerId
          ? providerOrderShare(order, fulfillerId)
          : null;
      const providerShare = ownShare ?? {};
      // Customers / providers: reverse-charge evidence without internals.
      const view = this.forCustomer(
        this.withItemImages({
          ...customerSafe,
          ...termsView,
          customer,
          payouts: scopedPayouts,
          ...providerShare,
        }),
      );
      // The buyer never gets the commission, the provider amounts or the
      // catalogue internals of the lines (forBuyer). A provider keeps them
      // for its own lines only: other providers' lines and amounts of a
      // shared order are not its business (forProvider).
      if (role === UserRole.CUSTOMER) return forBuyer(view);
      if (role === UserRole.PROVIDER) {
        return forProvider(view, fulfillerId, ownShare?.my_share ?? null);
      }
      return view;
    }
    // The buyer's account email / status go to the store's owner only: a
    // creator reading a foreign store's order as a fulfiller of one of its
    // items does not get them.
    if (safe.customer?.user && userId) {
      const creator = await this.prisma.creator.findUnique({
        where: { user_id: userId },
        select: { store: { select: { id: true } } },
      });
      const ownsStore =
        !!order.store_id && creator?.store?.id === order.store_id;
      if (!ownsStore) {
        return this.withItemImages({
          ...safe,
          ...termsView,
          customer: { ...safe.customer, user: undefined },
          payouts: scopedPayouts,
        });
      }
    }
    return this.withItemImages({
      ...safe,
      ...noteView,
      ...termsView,
      payouts: scopedPayouts,
    });
  }

  async findAll(
    page = 1,
    limit = 20,
    status?: OrderStatus,
    marketKey?: string,
    buyer?: string,
    // Order trash (M69): `?deleted=1` = only trashed orders (admin Deleted
    // tab); default = live orders only.
    deleted = false,
  ) {
    const skip = (page - 1) * limit;
    const where: Prisma.OrderWhereInput = {
      deleted_at: deleted ? { not: null } : null,
      ...(status ? { status } : {}),
      ...(marketKey ? { market: { key: marketKey } } : {}),
      ...this.buyerWhere(buyer),
    };
    const [data, total] = await Promise.all([
      this.prisma.order.findMany({
        skip,
        take: limit,
        where,
        include: {
          items: this.itemsWithProduct,
          customer: true,
          market: this.marketRef,
        },
        // M187: admins see the internal note (list icon).
        omit: ORDER_INTERNAL_NOTE_OPT_IN,
        orderBy: { created_at: 'desc' },
      }),
      this.prisma.order.count({ where }),
    ]);

    return {
      // Lists carry only the flag; the note text stays on the detail.
      data: data.map((o) =>
        withoutInternalNote(withInternalNoteFlag(this.withItemImages(o))),
      ),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  /**
   * Ownership check for reading a single order:
   * - CUSTOMER: only their own orders.
   * - PROVIDER: only orders containing items they fulfill.
   * - CREATOR: orders of their own store, or orders where they fulfill an item.
   * Admin is handled by the caller; any other case is denied.
   */
  private async userCanReadOrder(
    order: {
      customer: { user_id: string } | null;
      items: { fulfiller_id: string | null }[];
      store_id: string | null;
    },
    userId?: string,
    role?: UserRole,
  ): Promise<boolean> {
    if (!userId || !role) return false;

    if (role === UserRole.CUSTOMER) {
      return order.customer?.user_id === userId;
    }

    if (role === UserRole.PROVIDER) {
      const providerId = await this.resolveFulfillerId(userId, role);
      return (
        !!providerId && order.items.some((i) => i.fulfiller_id === providerId)
      );
    }

    if (role === UserRole.CREATOR) {
      const creator = await this.prisma.creator.findUnique({
        where: { user_id: userId },
        include: { store: true },
      });
      if (!creator) return false;
      if (creator.store && order.store_id === creator.store.id) return true;
      // Fallback: a creator fulfilling an item keeps access even when the
      // order was not placed through their store.
      return order.items.some((i) => i.fulfiller_id === creator.id);
    }

    return false;
  }

  /**
   * Resolve the fulfiller (provider/creator) profile id for a given user.
   * Returns null when the role doesn't have a fulfiller profile.
   */
  private async resolveFulfillerId(
    userId: string,
    userRole: UserRole,
  ): Promise<string | null> {
    if (userRole === UserRole.PROVIDER) {
      const provider = await this.prisma.provider.findUnique({
        where: { user_id: userId },
      });
      return provider?.id ?? null;
    }
    if (userRole === UserRole.CREATOR) {
      const creator = await this.prisma.creator.findUnique({
        where: { user_id: userId },
      });
      return creator?.id ?? null;
    }
    return null;
  }

  /**
   * Recompute an order's overall status from its items: it reflects the slowest
   * item (only SHIPPED once every item ships, DELIVERED once all are delivered).
   * Advance-only — never rolls a status backward — and leaves terminal states
   * (CANCELLED/REFUNDED/RETURNED) untouched.
   *
   * The one exception is an explicit quality-check reject (`qcReject`: a
   * fulfiller sent their QC lines back to MANUFACTURING): a QUALITY_CHECK
   * header then returns to MANUFACTURING, but only when no line remains at
   * QUALITY_CHECK or later.
   */
  private async recomputeOrderStatusFromItems(
    orderId: string,
    opts: { qcReject?: boolean } = {},
  ): Promise<{
    from: OrderStatus;
    to: OrderStatus;
    /** The order's snapshot (false = nothing on it needed shipping). */
    requiresShipping: boolean;
  } | null> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        status: true,
        store_id: true,
        payment_method: true,
        requires_shipping: true,
      },
    });
    if (!order) return null;
    const terminal: OrderStatus[] = [
      OrderStatus.CANCELLED,
      OrderStatus.REFUNDED,
      OrderStatus.RETURNED,
    ];
    if (terminal.includes(order.status)) return null;

    const items = await this.prisma.orderItem.findMany({
      where: { order_id: orderId },
      select: { fulfillment_status: true },
    });
    if (items.length === 0) return null;

    const ranks = items.map((i) => FULFILLMENT_RANK[i.fulfillment_status] ?? 0);
    const qcRank = FULFILLMENT_RANK[FulfillmentStatus.QUALITY_CHECK];
    const rejected =
      opts.qcReject === true &&
      order.status === OrderStatus.QUALITY_CHECK &&
      ranks.every((r) => r < qcRank);
    let candidate: OrderStatus | null;
    if (rejected) {
      // The single permitted step back (explicit QC reject).
      candidate = OrderStatus.MANUFACTURING;
    } else {
      candidate = fulfillmentStageToOrderStatus(Math.min(...ranks));
      if (!candidate) return null;
      // Advance only.
      if (
        (ORDER_STATUS_RANK[candidate] ?? 0) <=
        (ORDER_STATUS_RANK[order.status] ?? 0)
      ) {
        return null;
      }
    }

    await this.prisma.order.update({
      where: { id: orderId },
      data: { status: candidate },
    });
    await this.prisma.orderTimeline.create({
      data: {
        order_id: orderId,
        status: candidate,
        note: rejected
          ? 'Quality check rejected: back to manufacturing'
          : 'Auto-updated from item fulfillment',
        actor: 'system',
      },
    });
    await this.prisma.orderCommission.updateMany({
      where: { order_id: orderId },
      data: { status: deriveCommissionStatus(candidate) },
    });
    const requiresShipping = orderRequiresShipping(order);
    if (candidate === OrderStatus.SHIPPED) {
      await this.runShippedHooks(orderId);
    } else if (
      // An order that requires no shipping is fulfilled without ever being
      // SHIPPED: its fulfilment is its "shipment" (capture-on-shipment).
      fulfilmentRunsShippedHooks({
        requiresShipping,
        fromRank: ORDER_STATUS_RANK[order.status] ?? Infinity,
        shippedRank: ORDER_STATUS_RANK.SHIPPED,
        to: candidate,
      })
    ) {
      await this.runShippedHooks(orderId);
    }
    // Invoices app: before the callers dispatch the status email, so a
    // DELIVERED email can attach a COD invoice issued here.
    await this.invoices?.onStatusChanged(
      {
        id: orderId,
        store_id: order.store_id,
        payment_method: order.payment_method,
      },
      order.status,
      candidate,
    );
    // Cash on delivery is collected at the door (after the invoice, before
    // the callers' status email).
    if (candidate === OrderStatus.DELIVERED) {
      await this.markCodCollected({
        id: orderId,
        store_id: order.store_id,
        payment_method: order.payment_method,
      });
    }
    // Designer app (WP5 port): shipped / delivered dates for retention.
    await this.fireDesigner((t) =>
      t.onStatusChanged(
        {
          id: orderId,
          store_id: order.store_id,
          payment_method: order.payment_method,
        },
        order.status,
        candidate,
      ),
    );
    return { from: order.status, to: candidate, requiresShipping };
  }

  /**
   * A cash-on-delivery order of an INDEPENDENT store that was just
   * DELIVERED: the cash was collected at the door, so the order is paid
   * (as Shopify does with a manual payment). One conditional write, so a
   * repeated DELIVERED, a second fulfiller or a retry marks it once; a
   * timeline row PAID records it.
   *
   * It deliberately does not go through markOrderPaid: that would report
   * the purchase to Meta a second time and may move the order status.
   * Marketplace stores take no COD any more (stores/cod-policy.ts); their
   * historical COD orders keep the state they have. Orders delivered before
   * this existed are not backfilled.
   */
  private async markCodCollected(order: {
    id: string;
    store_id: string | null;
    payment_method: PaymentMethod | string | null;
  }): Promise<void> {
    if (order.payment_method !== PaymentMethod.COD || !order.store_id) return;
    const store = await this.prisma.store.findUnique({
      where: { id: order.store_id },
      select: { store_type: true },
    });
    if (store?.store_type !== StoreType.INDEPENDENT) return;
    const flip = await this.prisma.order.updateMany({
      where: {
        id: order.id,
        status: OrderStatus.DELIVERED,
        payment_method: PaymentMethod.COD,
        // A legacy COD order may carry no payment status at all.
        OR: [{ payment_status: null }, { payment_status: 'pending' }],
      },
      data: { payment_status: 'paid', paid_at: new Date() },
    });
    if (flip.count === 0) return;
    await this.prisma.orderTimeline.create({
      data: {
        order_id: order.id,
        status: 'PAID',
        note: COD_COLLECTED_NOTE,
        actor: 'system',
      },
    });
  }

  /**
   * Map a status transition to the matching customer email. Best-effort and
   * triggered ONLY when the status actually changes; no-ops for intermediate
   * states like PROCESSING/CONFIRMED where we don't want to spam the inbox.
   *
   * An order that requires no shipping (`requiresShipping: false`) never
   * gets the shipped email and gets `order_fulfilled` instead of
   * `order_delivered`. `notifyCustomer: false` (the "Send a notification to
   * the customer" checkbox) skips the SHIPPED / DELIVERED email only.
   */
  private async dispatchStatusEmail(
    orderId: string,
    from: OrderStatus,
    to: OrderStatus,
    note?: string,
    opts: { requiresShipping?: boolean; notifyCustomer?: boolean } = {},
  ): Promise<void> {
    if (from === to) return;
    const requiresShipping = opts.requiresShipping !== false;
    const silent = opts.notifyCustomer === false;
    switch (to) {
      case OrderStatus.SHIPPED: {
        if (silent || !requiresShipping) return;
        // Use the first non-empty tracking number found on any item.
        const item = await this.prisma.orderItem.findFirst({
          where: { order_id: orderId, tracking_number: { not: null } },
          select: { tracking_number: true, tracking_url: true },
        });
        await this.mail.dispatchOrderEmail(orderId, 'order_shipped', {
          trackingNumber: item?.tracking_number ?? undefined,
          trackingUrl: item?.tracking_url ?? undefined,
        });
        return;
      }
      case OrderStatus.DELIVERED:
        if (silent) return;
        await this.mail.dispatchOrderEmail(
          orderId,
          requiresShipping ? 'order_delivered' : 'order_fulfilled',
        );
        return;
      case OrderStatus.CANCELLED:
        await this.mail.dispatchOrderEmail(orderId, 'order_cancelled', {
          reason: note,
        });
        return;
      case OrderStatus.REFUNDED: {
        const o = await this.prisma.order.findUnique({
          where: { id: orderId },
          select: { total: true },
        });
        await this.mail.dispatchOrderEmail(orderId, 'order_refunded', {
          refundAmount: o ? Number(o.total) : undefined,
        });
        return;
      }
      default:
        return;
    }
  }

  /**
   * The admin's status write, with the stock that goes with it.
   *
   * - A live order that still holds its stock (orderHoldsStock) moved to
   *   CANCELLED / REFUNDED gives the stock back once. The status write is
   *   the claim: one conditional update inside a transaction that also
   *   writes the STOCK_RETURNED marker and the stock, so two requests (or a
   *   payment failure / refund landing at the same moment) cannot both
   *   return it. Every other return path reads the marker and skips.
   * - A CANCELLED / REFUNDED order whose stock the admin returned, moved
   *   back to a live status, takes it again where the stock still covers it
   *   (STOCK_RETAKEN; a shortfall is flagged like a late payment).
   * - Anything else is the plain status write it always was. RETURNED never
   *   moves stock.
   */
  private async adminSetStatus(
    order: {
      id: string;
      order_number: string;
      store_id: string | null;
      status: OrderStatus;
      payment_status: string | null;
    },
    next: OrderStatus,
    actorId: string,
  ): Promise<void> {
    const id = order.id;
    if (ADMIN_STOCK_RETURN_STATUSES.includes(next) && orderHoldsStock(order)) {
      const moves = await this.prisma.$transaction(async (tx) => {
        const claim = await tx.order.updateMany({
          where: {
            id,
            // A trashed order gave its stock back on delete (order trash).
            deleted_at: null,
            status: { notIn: [...STOCK_RELEASED_STATUSES] },
            // NOT IN drops NULL rows in SQL: name the NULL case.
            OR: [
              { payment_status: null },
              {
                payment_status: {
                  notIn: [...STOCK_RELEASED_PAYMENT_STATUSES],
                },
              },
            ],
          },
          data: { status: next },
        });
        if (claim.count === 0) return null;
        await tx.orderTimeline.create({
          data: {
            order_id: id,
            status: STOCK_RETURNED_MARKER,
            note: `Stock returned: order set to ${next} by an admin`,
            actor: actorId,
          },
        });
        return this.restoreOrderItemsStock(id, tx);
      });
      if (moves) {
        // Committed: refresh the storefront where a buyer can see the units.
        this.revalidateStockMoves(moves);
        return;
      }
      // Lost the claim (the order stopped holding stock meanwhile): plain
      // status write below, no stock.
    } else if (
      ADMIN_STOCK_RETURN_STATUSES.includes(order.status) &&
      !STOCK_RELEASED_STATUSES.includes(next)
    ) {
      // Back to a live status: only an order whose stock the admin returned
      // takes it again (an order cancelled before the markers existed, or
      // whose payment failed / was refunded, moves no stock, as before).
      const moved = await this.prisma.order.updateMany({
        where: { id, status: { in: [...ADMIN_STOCK_RETURN_STATUSES] } },
        data: { status: next },
      });
      if (moved.count > 0) {
        const fresh = await this.prisma.order.findUnique({
          where: { id },
          select: { payment_status: true },
        });
        const holdsAgain = !STOCK_RELEASED_PAYMENT_STATUSES.includes(
          fresh?.payment_status ?? '',
        );
        if (
          holdsAgain &&
          (await this.settleAdminStockReturn(id, true, actorId)) === 'retaken'
        ) {
          const short = await this.retakeOrderItemsStock(id);
          if (short.length) await this.flagStockShortfall(order, short);
        }
        return;
      }
    }
    await this.prisma.order.update({
      where: { id },
      data: { status: next },
    });
  }

  /**
   * True when the latest admin stock marker of the order is STOCK_RETURNED:
   * an admin cancel / refund already gave the stock back, so a failure or a
   * refund arriving afterwards must not give it back again.
   */
  private async adminStockReturned(
    orderId: string,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<boolean> {
    const last = await db.orderTimeline.findFirst({
      where: {
        order_id: orderId,
        status: { in: [STOCK_RETURNED_MARKER, STOCK_RETAKEN_MARKER] },
      },
      orderBy: { created_at: 'desc' },
      select: { status: true },
    });
    return last?.status === STOCK_RETURNED_MARKER;
  }

  /**
   * Decision for a path that would take an order's stock again (late
   * payment, reverted refund, admin moving the order back):
   * - 'none': no admin return stands; the caller does what it always did.
   * - 'returned': the admin returned the stock and the order is not live
   *   after this change: nothing to take.
   * - 'retaken': the admin returned the stock and the order is live again:
   *   the STOCK_RETAKEN marker is written here, under a per-order lock so
   *   two paths cannot both take, and the caller takes the stock.
   */
  private async settleAdminStockReturn(
    orderId: string,
    liveAfter: boolean,
    actor = 'system',
  ): Promise<'none' | 'returned' | 'retaken'> {
    if (!(await this.adminStockReturned(orderId))) return 'none';
    if (!liveAfter) return 'returned';
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`order_stock:${orderId}`}))`;
      const last = await tx.orderTimeline.findFirst({
        where: {
          order_id: orderId,
          status: { in: [STOCK_RETURNED_MARKER, STOCK_RETAKEN_MARKER] },
        },
        orderBy: { created_at: 'desc' },
        select: { status: true },
      });
      // Taken by a concurrent path meanwhile: nothing left to take.
      if (last?.status !== STOCK_RETURNED_MARKER) return 'returned' as const;
      await tx.orderTimeline.create({
        data: {
          order_id: orderId,
          status: STOCK_RETAKEN_MARKER,
          note: 'Stock taken again: the order is live again',
          actor,
        },
      });
      return 'retaken' as const;
    });
  }

  /**
   * Update an order's status.
   * - ADMIN: sets the order status directly and cascades it onto all items.
   * - PROVIDER/CREATOR: advances ONLY their own items' fulfillment to the mapped
   *   stage; the overall order status is then re-derived from all items. This is
   *   what makes mixed-fulfiller orders work — each side advances its own items
   *   and the order header follows the slowest item automatically.
   */
  async updateStatus(
    id: string,
    dto: UpdateOrderStatusDto,
    actorId: string,
    actorRole: UserRole,
  ) {
    const order = await this.prisma.order.findUnique({ where: { id } });
    if (!order)
      throw new NotFoundException({
        code: 'ORDER_NOT_FOUND',
        message: 'Order not found',
      });
    // Order trash (M69): a trashed order is frozen until it is restored.
    if (order.deleted_at) throw orderDeleted();

    if (actorRole === UserRole.ADMIN) {
      await this.adminSetStatus(order, dto.status, actorId);
      await this.prisma.orderTimeline.create({
        data: {
          order_id: id,
          status: dto.status,
          note: dto.note ?? shipNote(dto),
          actor: actorId,
        },
      });
      await this.prisma.orderCommission.updateMany({
        where: { order_id: id },
        data: { status: deriveCommissionStatus(dto.status) },
      });
      const nextFulfillment = deriveFulfillmentStatus(dto.status);
      if (nextFulfillment) {
        await this.prisma.orderItem.updateMany({
          where: { order_id: id },
          data: { fulfillment_status: nextFulfillment, ...shipTracking(dto) },
        });
      }
      if (
        dto.status === OrderStatus.SHIPPED &&
        order.status !== OrderStatus.SHIPPED
      ) {
        await this.runShippedHooks(id);
      } else if (
        // An order that requires no shipping is fulfilled without ever
        // being SHIPPED: its fulfilment is its "shipment".
        fulfilmentRunsShippedHooks({
          requiresShipping: orderRequiresShipping(order),
          fromRank: ORDER_STATUS_RANK[order.status] ?? Infinity,
          shippedRank: ORDER_STATUS_RANK.SHIPPED,
          to: dto.status,
        })
      ) {
        await this.runShippedHooks(id);
      }
      // Invoices app: issue (COD delivered) or credit (cancelled / refunded)
      // before the status email, so the document can be attached.
      await this.invoices?.onStatusChanged(order, order.status, dto.status);
      // Cash on delivery is collected at the door: after the invoice (its
      // snapshot is the one it always was), before the status email.
      if (dto.status === OrderStatus.DELIVERED) {
        await this.markCodCollected(order);
      }
      // Designer app (WP5 port): terminal / shipped bookkeeping of designs.
      await this.fireDesigner((t) =>
        t.onStatusChanged(order, order.status, dto.status),
      );
      await this.dispatchStatusEmail(id, order.status, dto.status, dto.note, {
        requiresShipping: orderRequiresShipping(order),
        notifyCustomer: dto.notify_customer,
      });
      return this.findById(id, actorId, actorRole);
    }

    // Provider/Creator — advance only their own items.
    const expectedType =
      actorRole === UserRole.PROVIDER
        ? FulfillerType.PROVIDER
        : FulfillerType.CREATOR;
    const fulfillerId = await this.resolveFulfillerId(actorId, actorRole);
    if (!fulfillerId) {
      throw new ForbiddenException({
        code: 'ORDER_FULFILLER_PROFILE_NOT_FOUND',
        message: 'Fulfiller profile not found for this user',
      });
    }

    const targetFulfillment = deriveFulfillmentStatus(dto.status);
    if (!targetFulfillment) {
      throw new BadRequestException('This status cannot be set by a fulfiller');
    }

    const ownWhere = {
      order_id: id,
      fulfiller_id: fulfillerId,
      fulfiller_type: expectedType,
    };
    const owned = await this.prisma.orderItem.count({ where: ownWhere });
    if (owned === 0) {
      throw new ForbiddenException({
        code: 'ORDER_NO_OWNED_ITEMS',
        message: 'You have no items to fulfill in this order',
      });
    }

    // Shipped / delivered items never move backwards (e.g. a QC reject to
    // MANUFACTURING only moves the lines that have not shipped yet).
    const locked = lockedFulfillmentStatuses(targetFulfillment);
    const res = await this.prisma.orderItem.updateMany({
      where: {
        ...ownWhere,
        ...(locked.length ? { fulfillment_status: { notIn: locked } } : {}),
      },
      data: { fulfillment_status: targetFulfillment, ...shipTracking(dto) },
    });
    // Every own line is already past the target: nothing to do.
    if (res.count === 0) return this.findById(id, actorId, actorRole);

    await this.prisma.orderTimeline.create({
      data: {
        order_id: id,
        status: dto.status,
        note:
          dto.note ??
          shipNote(dto) ??
          `${expectedType} items → ${targetFulfillment}`,
        actor: actorId,
      },
    });

    // An explicit "reject → back to MANUFACTURING" on a QC order may move
    // the header back (the only backwards step the recompute allows).
    const transition = await this.recomputeOrderStatusFromItems(id, {
      qcReject:
        order.status === OrderStatus.QUALITY_CHECK &&
        dto.status === OrderStatus.MANUFACTURING,
    });
    if (transition) {
      await this.dispatchStatusEmail(
        id,
        transition.from,
        transition.to,
        dto.note,
        {
          requiresShipping: transition.requiresShipping,
          notifyCustomer: dto.notify_customer,
        },
      );
    }
    return this.findById(id, actorId, actorRole);
  }

  async updateFulfillment(
    orderId: string,
    itemId: string,
    dto: UpdateFulfillmentDto,
    actorId: string,
    actorRole: UserRole,
  ) {
    // Per-item check: the actor must be the item's own fulfiller. Mixed orders
    // are fine here — each side updates only the items they actually fulfill.
    const item = await this.prisma.orderItem.findFirst({
      where: { id: itemId, order_id: orderId },
      select: {
        id: true,
        fulfiller_id: true,
        fulfiller_type: true,
        fulfillment_status: true,
        order: { select: { deleted_at: true } },
      },
    });
    if (!item)
      throw new NotFoundException({
        code: 'ORDER_ITEM_NOT_FOUND',
        message: 'Order item not found',
      });
    // Order trash (M69): no fulfillment moves on a trashed order.
    if (item.order?.deleted_at) throw orderDeleted();

    if (actorRole !== UserRole.ADMIN) {
      const expectedType =
        actorRole === UserRole.PROVIDER
          ? FulfillerType.PROVIDER
          : FulfillerType.CREATOR;
      const fulfillerId = await this.resolveFulfillerId(actorId, actorRole);
      if (
        !fulfillerId ||
        item.fulfiller_type !== expectedType ||
        item.fulfiller_id !== fulfillerId
      ) {
        throw new ForbiddenException({
          code: 'ORDER_FULFILLMENT_NOT_OWNED',
          message: 'You can only update fulfillment for items you fulfill',
        });
      }
      // A shipped / delivered line never moves backwards for a fulfiller.
      if (
        item.fulfillment_status &&
        lockedFulfillmentStatuses(dto.fulfillment_status).includes(
          item.fulfillment_status,
        )
      ) {
        throw new BadRequestException({
          code: 'ORDER_FULFILLMENT_BACKWARDS',
          message: 'A shipped or delivered item cannot be moved back',
        });
      }
    }

    // Blank strings are "not given" (keep the saved value), never a wipe.
    const trackingNumber = dto.tracking_number?.trim() || undefined;
    const trackingUrl = dto.tracking_url?.trim() || undefined;
    const carrier = dto.carrier?.trim() || undefined;

    const updated = await this.prisma.orderItem.update({
      where: { id: itemId, order_id: orderId },
      data: {
        fulfillment_status: dto.fulfillment_status,
        tracking_number: trackingNumber,
        tracking_url: trackingUrl,
      },
    });

    // A per-item shipment with carrier / tracking leaves a timeline trace,
    // like the order-level SHIPPED update does.
    if (
      dto.fulfillment_status === FulfillmentStatus.SHIPPED &&
      (carrier || trackingNumber)
    ) {
      // The entry carries the header's current status: one shipped line does
      // not make the whole order SHIPPED.
      const current = await this.prisma.order.findUnique({
        where: { id: orderId },
        select: { status: true },
      });
      await this.prisma.orderTimeline.create({
        data: {
          order_id: orderId,
          status: current?.status ?? OrderStatus.PROCESSING,
          note: `Item shipped${carrier ? ` via ${carrier}` : ''}${trackingNumber ? ` (${trackingNumber})` : ''}`,
          actor: actorId,
        },
      });
    }

    // Re-derive the overall order status from all items (slowest item wins).
    const transition = await this.recomputeOrderStatusFromItems(orderId);
    if (transition) {
      await this.dispatchStatusEmail(
        orderId,
        transition.from,
        transition.to,
        undefined,
        {
          requiresShipping: transition.requiresShipping,
          notifyCustomer: dto.notify_customer,
        },
      );
    }
    return updated;
  }

  // ── Payment status transitions (called from the payment providers) ───────────
  // All methods are idempotent: replaying the same webhook/push event leaves
  // the order untouched on the second pass. They return the order plus a
  // `changed` flag so the caller can decide whether to fire a notification.
  // `provider` only labels the timeline note ('Stripe' by default, 'Kustom'
  // for Kustom Checkout).

  async markOrderPaid(
    orderId: string,
    stripePaymentId?: string,
    provider = 'Stripe',
    /** Timeline note instead of "Payment confirmed via <provider>". */
    opts: { note?: string } = {},
  ) {
    const paidInclude = { customer: { select: { user_id: true } } } as const;
    let order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: paidInclude,
    });
    if (!order) return null;
    const RESTORE_NOTE = 'Restored: payment arrived';
    if (order.payment_status === 'paid') {
      // Paid AND trashed cannot happen (the delete claim is optimistic on
      // paid_at); should it ever, the paid order wins and comes back.
      if (order.deleted_at) {
        await this.untrashOrder(order.id, 'system', RESTORE_NOTE);
      }
      return { order, changed: false };
    }

    // Order trash (M69): a late payment on a trashed order restores it first
    // (the only automatic restore), then the payment lands as usual. The
    // delete handed the stock / coupon back exactly like a failure does, so
    // they are re-taken below.
    let wasDeleted = false;
    let flip = { count: 0 };
    for (let attempt = 0; attempt < 2; attempt++) {
      if (order.deleted_at) {
        wasDeleted = true;
        await this.untrashOrder(order.id, 'system', RESTORE_NOTE);
      }
      // Guard on payment_status so concurrent webhook deliveries can't both
      // flip the order (and double-insert a timeline row): only the first
      // wins. deleted_at null: a delete that landed between the read and
      // this flip is detected (0 rows) and undone below before retrying.
      flip = await this.prisma.order.updateMany({
        where: {
          id: orderId,
          payment_status: { not: 'paid' },
          deleted_at: null,
        },
        data: {
          payment_status: 'paid',
          paid_at: new Date(),
          // Move a freshly-placed order forward; never roll back a later
          // status.
          status:
            order.status === OrderStatus.PENDING
              ? OrderStatus.CONFIRMED
              : order.status,
          ...(stripePaymentId ? { stripe_payment_id: stripePaymentId } : {}),
        },
      });
      if (flip.count > 0) break;
      // 0 rows: paid by a concurrent delivery, or trashed meanwhile. Re-read
      // once; only a now-trashed, still-unpaid order is retried (restored
      // first), everything else is a no-op.
      const fresh = await this.prisma.order.findUnique({
        where: { id: orderId },
        include: paidInclude,
      });
      if (!fresh || fresh.payment_status === 'paid' || !fresh.deleted_at) {
        return { order: fresh ?? order, changed: false };
      }
      order = fresh;
    }
    if (flip.count === 0) return { order, changed: false };

    await this.prisma.orderTimeline.create({
      data: {
        order_id: orderId,
        status: 'PAID',
        note: opts.note ?? `Payment confirmed via ${provider}`,
        actor: 'system',
      },
    });

    // A previously-failed order had its stock restored (by the abandonment
    // sweep or a failure webhook) and its coupon handed back. Payment landing
    // afterwards means those units really did sell: take them back out where
    // the stock still covers them; a line it no longer covers is never
    // driven negative — the order stays paid, is flagged STOCK_SHORTFALL on
    // the timeline and the store owner is notified to resolve it.
    let stockShortfall = false;
    // A trashed order returned its stock on delete while it still held it
    // (orderHoldsStock is a function of status / payment_status, which a
    // trashed order cannot change, so it answers the same now as then).
    const stockReturned =
      order.payment_status === 'failed' ||
      (wasDeleted && orderHoldsStock(order));
    // An order an admin cancelled / refunded before the failure had its
    // stock returned by that cancel and stays cancelled: nothing to take.
    const statusAfter =
      order.status === OrderStatus.PENDING
        ? OrderStatus.CONFIRMED
        : order.status;
    if (
      stockReturned &&
      (await this.settleAdminStockReturn(
        orderId,
        !STOCK_RELEASED_STATUSES.includes(statusAfter),
      )) !== 'returned'
    ) {
      const short = await this.retakeOrderItemsStock(orderId);
      if (short.length) {
        stockShortfall = true;
        await this.flagStockShortfall(order, short);
      }
    } else if (
      !stockReturned &&
      !STOCK_RELEASED_STATUSES.includes(statusAfter) &&
      (await this.adminStockReturned(orderId))
    ) {
      // An admin cancel committed between the read above and the flip: it
      // returned the stock, and the flip then wrote the live status of the
      // stale read over CANCELLED. The paid order is live and must hold its
      // stock again. Read the status as it is now: a cancel that landed
      // after the flip keeps the order cancelled and its stock returned.
      const now = await this.prisma.order.findUnique({
        where: { id: orderId },
        select: { status: true },
      });
      if (
        now &&
        !STOCK_RELEASED_STATUSES.includes(now.status) &&
        (await this.settleAdminStockReturn(orderId, true)) === 'retaken'
      ) {
        const short = await this.retakeOrderItemsStock(orderId);
        if (short.length) {
          stockShortfall = true;
          await this.flagStockShortfall(order, short);
        }
      }
    }
    // The delete hands the coupon back whatever the stock did (also on a
    // CANCELLED order), so a restored order re-takes it regardless.
    if (stockReturned || wasDeleted) await this.retakeOrderCoupon(orderId);
    // The flip happened exactly once (guarded above): report the purchase to
    // Meta from the server (Stripe and Kustom both pay through here).
    this.reportPurchaseToMeta(orderId);
    // Same single moment for the A/B experiment counters (M181).
    this.reportPaidToAbTesting(orderId);
    return { order, changed: true, stockShortfall };
  }

  /**
   * Re-takes the stock of a failed order that got paid after all. Each line
   * is decremented only while the stock still covers it (conditional
   * update); the lines it no longer covers are returned (nothing taken).
   */
  private async retakeOrderItemsStock(
    orderId: string,
  ): Promise<{ name: string; quantity: number }[]> {
    const items = await this.prisma.orderItem.findMany({
      where: { order_id: orderId },
      select: {
        ...ORDER_ITEM_STOCK_SELECT,
        product: {
          select: { ...ORDER_ITEM_STOCK_SELECT.product.select, sku: true },
        },
      },
    });
    const since = this.customLineStockSince;
    const short: { name: string; quantity: number }[] = [];
    const moves: StockMove[] = [];
    for (const it of items) {
      try {
        // The row the return gave stock back to (lineStockTarget): an
        // imported line of an order before the cut-over gave none back.
        const target = lineStockTarget(it, it.order?.created_at, since);
        if (target?.kind === 'variant') {
          const taken = await this.prisma.productVariant.updateMany({
            where: {
              id: target.id,
              stock_quantity: { not: null, gte: it.quantity },
            },
            data: { stock_quantity: { decrement: it.quantity } },
          });
          if (taken.count === 0) {
            const v = await this.prisma.productVariant.findUnique({
              where: { id: target.id },
              select: { stock_quantity: true },
            });
            if (v && v.stock_quantity !== null) {
              short.push({ name: itemLabel(it), quantity: it.quantity });
            }
          } else {
            moves.push({
              kind: 'variant',
              id: target.id,
              delta: -it.quantity,
            });
          }
        } else if (target?.kind === 'product') {
          const taken = await this.prisma.product.updateMany({
            where: {
              id: target.id,
              track_inventory: true,
              stock_quantity: { not: null, gte: it.quantity },
            },
            data: { stock_quantity: { decrement: it.quantity } },
          });
          if (taken.count === 0) {
            const p = await this.prisma.product.findUnique({
              where: { id: target.id },
              select: { stock_quantity: true, track_inventory: true },
            });
            if (p && p.track_inventory && p.stock_quantity !== null) {
              short.push({ name: itemLabel(it), quantity: it.quantity });
            }
          } else {
            moves.push({
              kind: 'product',
              id: target.id,
              delta: -it.quantity,
            });
          }
        }
      } catch (err) {
        console.error('[StockRestore] order item re-take failed', it, err);
      }
    }
    // Storefront cache: the re-taken units are committed (no transaction).
    this.revalidateStockMoves(moves);
    return short;
  }

  /** Timeline flag + owner notification of a late-paid order short on stock. */
  private async flagStockShortfall(
    order: { id: string; order_number: string; store_id: string | null },
    short: { name: string; quantity: number }[],
  ) {
    const lines = short.map((l) => `${l.quantity} x ${l.name}`).join(', ');
    try {
      await this.prisma.orderTimeline.create({
        data: {
          order_id: order.id,
          status: 'STOCK_SHORTFALL',
          note: `Paid after it was released, but the stock no longer covers: ${lines}`,
          actor: 'system',
        },
      });
      if (!order.store_id) return;
      const store = await this.prisma.store.findUnique({
        where: { id: order.store_id },
        select: { creator: { select: { user_id: true } } },
      });
      if (!store?.creator) return;
      await this.prisma.notification.create({
        data: {
          user_id: store.creator.user_id,
          type: 'order_stock_shortfall',
          title: 'Paid order short on stock',
          body: `Order ${order.order_number} was paid after its reservation was released, and the stock no longer covers: ${lines}. Restock or refund the order.`,
          data: { order_id: order.id },
        },
      });
    } catch (err) {
      console.error(
        '[OrderPaid] Failed to flag stock shortfall',
        order.id,
        err,
      );
    }
  }

  /**
   * Hand back the coupon redemption an order consumed. create() records one
   * PromotionUsage row per order and counts the redemption (claimRedemption
   * for limited coupons, recordUsage for unlimited ones); when the order is
   * abandoned right after creation (a Kustom validation that failed after
   * create() succeeded) the slot must be freed or the coupon's usage limit
   * is burnt on an order that will never be paid.
   *
   * The PromotionUsage rows are KEPT (no per-customer rule reads them; they
   * are the audit trail): only usage_count goes back, once, guarded by
   * coupon_released_at. A late payment (markOrderPaid on the failed order)
   * finds the rows and counts the redemption again (retakeOrderCoupon), so a
   * paid order never ends up with an uncounted coupon. Idempotent and shared
   * with markOrderFailed's release.
   */
  async releaseOrderCoupon(orderId: string): Promise<void> {
    await this.releaseFailedOrderCoupon(orderId);
  }

  /**
   * A failed order hands its coupon redemption back (usage_count - 1) so a
   * limited coupon is not burnt by an order that will never be paid. The
   * PromotionUsage rows stay (audit + per-customer history), and the
   * coupon_released_at marker makes it run once and lets a late payment
   * take the redemption again (retakeOrderCoupon). Best effort.
   */
  private async releaseFailedOrderCoupon(orderId: string): Promise<void> {
    try {
      const usages = await this.prisma.promotionUsage.findMany({
        where: { order_id: orderId },
        select: { promotion_id: true },
      });
      if (!usages.length) return;
      const claimed = await this.prisma.order.updateMany({
        where: { id: orderId, coupon_released_at: null },
        data: { coupon_released_at: new Date() },
      });
      if (claimed.count !== 1) return;
      for (const usage of usages) {
        await this.promotionsService.releaseRedemption(usage.promotion_id);
      }
    } catch (err) {
      console.error('[OrderCoupon] Failed to release coupon for', orderId, err);
    }
  }

  /**
   * A released order was paid after all: count its redemption again. The
   * customer already paid the discounted price, so this is not limit-checked.
   */
  private async retakeOrderCoupon(orderId: string): Promise<void> {
    try {
      const reclaimed = await this.prisma.order.updateMany({
        where: { id: orderId, coupon_released_at: { not: null } },
        data: { coupon_released_at: null },
      });
      if (reclaimed.count !== 1) return;
      const usages = await this.prisma.promotionUsage.findMany({
        where: { order_id: orderId },
        select: { promotion_id: true },
      });
      for (const usage of usages) {
        await this.prisma.promotion.update({
          where: { id: usage.promotion_id },
          data: { usage_count: { increment: 1 } },
        });
      }
    } catch (err) {
      console.error('[OrderCoupon] Failed to re-take coupon for', orderId, err);
    }
  }

  /**
   * A paid-by-authorization order (Kustom) whose authorization was cancelled
   * or expired before anything was captured: no money ever moved, so the
   * order is cancelled, its stock returned and its commission written off.
   * Idempotent; refuses anything that was captured or is already terminal.
   */
  async markAuthorizationReleased(orderId: string, note: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { id: true, status: true, payment_status: true, store_id: true },
    });
    if (!order) return null;
    if (
      order.payment_status !== 'paid' ||
      order.status === OrderStatus.CANCELLED ||
      order.status === OrderStatus.REFUNDED ||
      order.status === OrderStatus.RETURNED ||
      order.status === OrderStatus.DELIVERED
    ) {
      return { changed: false };
    }
    const flip = await this.prisma.order.updateMany({
      where: { id: orderId, payment_status: 'paid' },
      data: { payment_status: 'failed', status: OrderStatus.CANCELLED },
    });
    if (flip.count === 0) return { changed: false };
    await this.prisma.orderTimeline.create({
      data: {
        order_id: orderId,
        status: 'PAYMENT_CANCELLED',
        note,
        actor: 'system',
      },
    });
    await this.prisma.orderCommission.updateMany({
      where: { order_id: orderId },
      data: { status: deriveCommissionStatus(OrderStatus.CANCELLED) },
    });
    this.revalidateStockMoves(await this.restoreOrderItemsStock(orderId));
    // Invoices app (L2): a released authorization always credits the
    // invoice in full (credit_on_cancel does not apply: nothing was captured).
    await this.invoices?.onAuthorizationReleased(order);
    // Designer app: the order is CANCELLED — its designs become terminal
    // (pending renders withdrawn, retention counts from now).
    await this.fireDesigner((t) =>
      t.onStatusChanged(order, order.status, OrderStatus.CANCELLED),
    );
    return { changed: true };
  }

  async markOrderFailed(
    orderId: string,
    reason = 'Stripe reported the payment failed',
  ) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { customer: { select: { user_id: true } } },
    });
    if (!order) return null;
    // Never override an already-paid order, and don't duplicate a failure.
    if (order.payment_status === 'paid' || order.payment_status === 'failed') {
      return { order, changed: false };
    }

    const flip = await this.prisma.order.updateMany({
      where: { id: orderId, payment_status: { notIn: ['paid', 'failed'] } },
      data: { payment_status: 'failed' },
    });
    if (flip.count === 0) return { order, changed: false };

    await this.prisma.orderTimeline.create({
      data: {
        order_id: orderId,
        status: 'PAYMENT_FAILED',
        note: reason,
        actor: 'system',
      },
    });
    // Failed payment → restock the order's items so the inventory isn't
    // permanently locked by an order that won't ship. Idempotent because
    // markOrderFailed only runs the flip once per order (guarded payment_status).
    // The returned units are committed here (no transaction): the storefront
    // cache is refreshed where a buyer can see them ("sold out" lifted).
    // Not when an admin cancel already returned them (STOCK_RETURNED): the
    // marker is written in the same transaction as that cancel, and the
    // cancel cannot claim an order whose payment already failed, so the
    // read after the flip above always sees it.
    if (!(await this.adminStockReturned(orderId))) {
      this.revalidateStockMoves(await this.restoreOrderItemsStock(orderId));
    }
    // ...and hand the coupon redemption back (taken again on a late payment).
    await this.releaseFailedOrderCoupon(orderId);
    // Designer app: nothing was bought — the order's designs become terminal
    // and the frozen designs editable / orderable again (a Kustom retry of
    // the same session re-orders them).
    await this.fireDesigner(async (t) => {
      await t.onPaymentFailed?.(order);
    });
    return { order, changed: true };
  }

  /**
   * The payment was fully refunded in Stripe — on the platform account, or on
   * an independent store's own account where the creator refunds directly and
   * we only ever learn about it through the connect webhook.
   *
   * Brings the order to the same place an admin-driven REFUNDED transition
   * would: terminal order status, commission written off, stock returned, the
   * customer emailed. Idempotent, and returns `changed` so the caller can skip
   * duplicate notifications on a replayed event.
   */
  async markOrderRefunded(orderId: string, provider = 'Stripe') {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { customer: { select: { user_id: true } } },
    });
    if (!order) return null;
    if (order.payment_status === 'refunded') return { order, changed: false };

    const flip = await this.prisma.order.updateMany({
      where: { id: orderId, payment_status: { not: 'refunded' } },
      data: {
        payment_status: 'refunded',
        // REFUNDED is terminal; recomputeOrderStatusFromItems and the
        // fulfilment paths both leave terminal states alone.
        status: OrderStatus.REFUNDED,
      },
    });
    if (flip.count === 0) return { order, changed: false };

    await this.prisma.orderTimeline.create({
      data: {
        order_id: orderId,
        status: 'REFUNDED',
        note: `Payment fully refunded via ${provider}`,
        actor: 'system',
      },
    });

    // Write off the commission so refunded money stops counting as earnings.
    await this.prisma.orderCommission.updateMany({
      where: { order_id: orderId },
      data: { status: deriveCommissionStatus(OrderStatus.REFUNDED) },
    });

    // The goods are coming back (or never shipped) — return them to stock.
    // Guarded by the flip above, so a replayed webhook cannot double-restock.
    // Not when an admin cancel / refund already returned them (see
    // markOrderFailed); an order cancelled before the marker existed has
    // none and is restocked here, as before.
    if (!(await this.adminStockReturned(orderId))) {
      this.revalidateStockMoves(await this.restoreOrderItemsStock(orderId));
    }

    // Invoices app: full credit note before the email, so it can be attached.
    await this.invoices?.onFullRefund(order);
    // Designer app (WP5 port): a refunded order is terminal for its designs.
    await this.fireDesigner((t) =>
      t.onStatusChanged(order, order.status, OrderStatus.REFUNDED),
    );

    // The customer paid us; they should hear about the refund from us, not
    // only from their bank statement. Skipped when the order was already
    // marked REFUNDED by an admin, since that transition emailed them
    // already — otherwise refunding in Stripe afterwards sends a duplicate.
    if (order.status !== OrderStatus.REFUNDED) {
      await this.mail.dispatchOrderEmail(orderId, 'order_refunded', {
        refundAmount: Number(order.total),
      });
    }

    return { order, changed: true };
  }

  /**
   * A partial refund: money went back but the order stands. Recorded on the
   * timeline so the creator and admin can see it, without touching payment
   * status, stock or commissions — those still reflect a live order.
   * Deduplicated on the note so a replayed event doesn't stack rows.
   *
   * `opts.cumulativeRefunded` (the provider's running refunded total, major
   * units) lets the invoices app issue the matching credit note; it runs even
   * when the timeline row is a duplicate, since the trigger is idempotent.
   * Callers pass `opts.storeId` from data they already loaded.
   */
  async recordPartialRefund(
    orderId: string,
    amountRefunded: number,
    currency: string,
    provider = 'Stripe',
    opts: { cumulativeRefunded?: number; storeId?: string | null } = {},
  ) {
    if (this.invoices && opts.cumulativeRefunded !== undefined) {
      const storeId =
        opts.storeId !== undefined
          ? opts.storeId
          : ((
              await this.prisma.order.findUnique({
                where: { id: orderId },
                select: { store_id: true },
              })
            )?.store_id ?? null);
      await this.invoices.onPartialRefund(
        { id: orderId, store_id: storeId, currency },
        opts.cumulativeRefunded,
      );
    }

    const note = `Partially refunded via ${provider}: ${amountRefunded} ${currency.toUpperCase()}`;
    // Several refund events of one refund (refund.created / updated,
    // charge.refunded, charge.refund.updated) arrive together: check + insert
    // under a per-order advisory lock so they cannot both add the row.
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`order_refund:${orderId}`}))`;
      const existing = await tx.orderTimeline.findFirst({
        where: { order_id: orderId, status: 'PARTIALLY_REFUNDED', note },
        select: { id: true },
      });
      if (existing) return { changed: false };
      await tx.orderTimeline.create({
        data: {
          order_id: orderId,
          status: 'PARTIALLY_REFUNDED',
          note,
          actor: 'system',
        },
      });
      return { changed: true };
    });
  }

  /**
   * A full refund that failed after it had moved the order to REFUNDED
   * (Stripe refund.failed): the money stayed with the merchant, so the order
   * is paid again. Undone: payment_status (back to paid), the order status
   * (the last status before the refund, CONFIRMED when unknown), the
   * commission status and the stock (re-taken without going negative; a
   * shortfall is flagged). NOT undone: the credit note the invoices app
   * issued, the refund email the customer got and the designer app's
   * terminal state — the owner is told to check those. Idempotent.
   */
  async revertRefund(orderId: string, note: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        order_number: true,
        store_id: true,
        status: true,
        payment_status: true,
      },
    });
    if (!order || order.payment_status !== 'refunded') {
      return { changed: false };
    }
    const refundedRow = await this.prisma.orderTimeline.findFirst({
      where: { order_id: orderId, status: 'REFUNDED' },
      orderBy: { created_at: 'desc' },
      select: { created_at: true },
    });
    const statuses = Object.values(OrderStatus) as string[];
    const before = await this.prisma.orderTimeline.findMany({
      where: {
        order_id: orderId,
        status: { in: statuses.filter((st) => st !== OrderStatus.REFUNDED) },
        ...(refundedRow ? { created_at: { lt: refundedRow.created_at } } : {}),
      },
      orderBy: { created_at: 'desc' },
      take: 1,
      select: { status: true },
    });
    const restored =
      (before[0]?.status as OrderStatus) ?? OrderStatus.CONFIRMED;
    const flip = await this.prisma.order.updateMany({
      where: { id: orderId, payment_status: 'refunded' },
      data: { payment_status: 'paid', status: restored },
    });
    if (flip.count === 0) return { changed: false };
    await this.prisma.orderTimeline.create({
      data: {
        order_id: orderId,
        status: 'REFUND_REVERTED',
        note,
        actor: 'system',
      },
    });
    await this.prisma.orderCommission.updateMany({
      where: { order_id: orderId },
      data: { status: deriveCommissionStatus(restored) },
    });
    // The refund path skipped the restock of an order whose stock an admin
    // cancel had already returned: such an order takes it again only when
    // this revert makes it live again (not when it goes back to CANCELLED).
    if (
      (await this.settleAdminStockReturn(
        orderId,
        !STOCK_RELEASED_STATUSES.includes(restored),
      )) !== 'returned'
    ) {
      const short = await this.retakeOrderItemsStock(orderId);
      if (short.length) await this.flagStockShortfall(order, short);
    }
    return { changed: true, status: restored };
  }

  /**
   * A payment-provider event worth a timeline trace without a state change
   * (payment processing, disputes). Deduplicated on status + note so a
   * replayed webhook doesn't stack rows.
   */
  async recordPaymentNote(orderId: string, status: string, note: string) {
    const existing = await this.prisma.orderTimeline.findFirst({
      where: { order_id: orderId, status, note },
      select: { id: true },
    });
    if (existing) return { changed: false };
    await this.prisma.orderTimeline.create({
      data: { order_id: orderId, status, note, actor: 'system' },
    });
    return { changed: true };
  }

  // Live payment check of the abandonment sweep, registered by
  // PaymentsService (no DI cycle: orders never imports payments).
  private abandonedPaymentChecker?: AbandonedPaymentChecker;
  // Orders the checker said to keep, rechecked only after SWEEP_RECHECK_MS
  // so they never starve the bounded batch (per instance, bounded size).
  private readonly sweepKept = new Map<string, number>();
  private sweepRunning = false;

  registerAbandonedPaymentChecker(fn: AbandonedPaymentChecker): void {
    this.abandonedPaymentChecker = fn;
  }

  /**
   * Cancel card orders that reserved stock and were never paid for, restoring
   * their inventory. An order still `awaiting_payment` past the window was
   * usually abandoned — the buyer closed the tab, or the client failed
   * between creating the order and confirming the card. Kustom sessions live
   * longer, but the same idea applies: a Kustom push arriving after the
   * sweep still lands, because markOrderPaid accepts a `failed` order and
   * re-takes its stock (without going negative).
   *
   * Async payments are never released blindly: an order flagged
   * `payment_processing_at` (payment_intent.processing) is skipped, and a
   * Stripe order with a PaymentIntent is checked live first through the
   * registered checker (succeeded -> paid, processing / requires_action ->
   * kept, own key revoked or Stripe unreachable -> kept, abandoned -> its
   * intent is canceled and the order failed).
   *
   * Deliberately bounded and best-effort: it runs on the checkout path, so
   * it is not awaited by the request, one run at a time per instance, and
   * never throws. `markOrderFailed` is idempotent, so a concurrent webhook
   * cannot double-restock.
   */
  private releaseExpiredAwaitingPaymentOrders(): Promise<void> {
    if (this.sweepRunning) return Promise.resolve();
    this.sweepRunning = true;
    return this.runAbandonedSweep().finally(() => {
      this.sweepRunning = false;
    });
  }

  /** WHERE of an awaiting order past its abandonment window. */
  private expiredAwaitingWhere(now: number): Prisma.OrderWhereInput {
    return {
      payment_status: 'awaiting_payment',
      // Order trash (M69): a trashed order already returned its stock.
      deleted_at: null,
      OR: [
        {
          payment_method: { not: PaymentMethod.KUSTOM },
          created_at: { lt: new Date(now - ABANDONED_PAYMENT_TTL_MS) },
        },
        {
          payment_method: PaymentMethod.KUSTOM,
          created_at: { lt: new Date(now - ABANDONED_KUSTOM_TTL_MS) },
        },
      ],
    };
  }

  private async runAbandonedSweep(): Promise<void> {
    try {
      const now = Date.now();
      for (const [id, until] of this.sweepKept) {
        if (until <= now) this.sweepKept.delete(id);
      }
      const kept = [...this.sweepKept.keys()].slice(0, SWEEP_KEPT_MAX);
      const notKept = kept.length ? { id: { notIn: kept } } : {};
      const stale = await this.prisma.order.findMany({
        where: {
          ...this.expiredAwaitingWhere(now),
          payment_processing_at: null,
          ...notKept,
        },
        select: SWEEP_ORDER_SELECT,
        orderBy: { created_at: 'asc' },
        take: 20,
      });
      // Payments Stripe reported as processing are only looked at once
      // they are past PROCESSING_PAYMENT_MAX_AGE_MS.
      const processing = await this.prisma.order.findMany({
        where: {
          payment_status: 'awaiting_payment',
          deleted_at: null,
          payment_processing_at: { not: null },
          created_at: { lt: new Date(now - PROCESSING_PAYMENT_MAX_AGE_MS) },
          ...notKept,
        },
        select: SWEEP_ORDER_SELECT,
        orderBy: { created_at: 'asc' },
        take: 10,
      });
      for (const order of [...stale, ...processing]) {
        await this.releaseAbandonedOrder(order, now);
      }
    } catch (err) {
      console.error('[OrderSweep] Failed to release abandoned orders', err);
    }
  }

  /**
   * The pre-checkout release of a customer's own expired unpaid orders, for
   * a caller that places a snapshot order (create() with `lines` skips it):
   * the guest checkout. Best effort, never throws.
   */
  releaseStaleOrdersOfCustomer(customerId: string): Promise<void> {
    return this.releaseCustomerStaleOrders(customerId);
  }

  /**
   * Awaited before a checkout: the same release for the customer's OWN
   * expired orders only (bounded), so their reserved stock is back before
   * the new order validates it. Best effort, never throws.
   */
  private async releaseCustomerStaleOrders(customerId: string): Promise<void> {
    try {
      const now = Date.now();
      const own = await this.prisma.order.findMany({
        where: {
          AND: [
            this.expiredAwaitingWhere(now),
            { customer_id: customerId },
            {
              OR: [
                { payment_processing_at: null },
                {
                  created_at: {
                    lt: new Date(now - PROCESSING_PAYMENT_MAX_AGE_MS),
                  },
                },
              ],
            },
          ],
        },
        select: SWEEP_ORDER_SELECT,
        orderBy: { created_at: 'asc' },
        take: OWN_STALE_ORDERS_MAX,
      });
      for (const order of own) {
        // Kept by a recent live check (3DS pending...): not rechecked yet.
        if ((this.sweepKept.get(order.id) ?? 0) > now) continue;
        await this.releaseAbandonedOrder(order, now);
      }
    } catch (err) {
      console.error('[OrderSweep] Failed to release own stale orders', err);
    }
  }

  /**
   * One expired order. A Stripe order with an intent is checked live first:
   * paid -> paid; kept -> rechecked after SWEEP_RECHECK_MS. Past the hard
   * caps (48 h, or 7 days for a processing payment) the checker cancels the
   * intent when it can and only a succeeded (or, before 7 days, processing)
   * payment keeps the order. Everything else is failed (stock restored,
   * coupon handed back; a late payment re-takes both).
   */
  private async releaseAbandonedOrder(
    order: {
      id: string;
      store_id: string | null;
      created_at: Date;
      payment_method: PaymentMethod;
      payment_route: string | null;
      payment_processing_at: Date | null;
      stripe_account_id: string | null;
      stripe_payment_id: string | null;
      stripe_key_fingerprint: string | null;
    },
    now: number,
  ): Promise<void> {
    const age = now - order.created_at.getTime();
    const processingExpired =
      !!order.payment_processing_at && age > PROCESSING_PAYMENT_MAX_AGE_MS;
    // A processing payment younger than its cap is never released.
    if (order.payment_processing_at && !processingExpired) return;
    const hardCap = age > ABANDONED_STRIPE_MAX_AGE_MS;
    if (
      order.payment_method === PaymentMethod.STRIPE &&
      order.stripe_payment_id &&
      this.abandonedPaymentChecker
    ) {
      // A failing checker keeps the order, except past the hard cap.
      let decision: AbandonedPaymentDecision = hardCap ? 'fail' : 'keep';
      try {
        decision = await this.abandonedPaymentChecker(order, {
          hardCap,
          processingExpired,
        });
      } catch (err) {
        console.error('[OrderSweep] Live check failed for', order.id, err);
      }
      if (decision !== 'fail') {
        if (decision === 'keep' && this.sweepKept.size < SWEEP_KEPT_MAX) {
          this.sweepKept.set(order.id, now + SWEEP_RECHECK_MS);
        }
        return;
      }
    }
    this.sweepKept.delete(order.id);
    await this.markOrderFailed(
      order.id,
      hardCap
        ? 'Payment was not completed within the maximum time; the order was released'
        : 'Payment was not completed in time; the order was released',
    );
  }

  /**
   * Restore stock for a list of operations recorded during order creation.
   * Best-effort: a failure in one restore is logged and does not stop the rest,
   * since this runs on the error path of order creation.
   *
   * Returns the rows it really handed back, for the storefront cache: the
   * decrement was committed for a moment, so a page rendered in between
   * may have cached "sold out" (or a lower count) for units that are back.
   */
  private async restoreStock(
    ops: { kind: 'product' | 'variant'; id: string; qty: number }[],
  ): Promise<StockMove[]> {
    const moves: StockMove[] = [];
    for (const op of ops) {
      try {
        if (op.kind === 'variant') {
          await this.prisma.productVariant.update({
            where: { id: op.id },
            data: { stock_quantity: { increment: op.qty } },
          });
        } else {
          await this.prisma.product.update({
            where: { id: op.id },
            data: { stock_quantity: { increment: op.qty } },
          });
        }
        moves.push({ kind: op.kind, id: op.id, delta: op.qty });
      } catch (err) {
        console.error('[StockRestore] failed for', op, err);
      }
    }
    return moves;
  }

  /**
   * Restore stock for every line of an already-created order — used when a
   * payment fails (or, in the future, when an order is cancelled). The
   * updateMany guards ensure untracked items are never written, so this is a
   * no-op for products/variants that don't track inventory.
   *
   * Returns the rows it really wrote, for the storefront cache refresh: the
   * caller passes them to revalidateStockMoves once the write is committed
   * (at once outside a transaction, after the commit inside one).
   */
  private async restoreOrderItemsStock(
    orderId: string,
    // Order trash (M69) runs it inside the delete transaction.
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<StockMove[]> {
    const items = await db.orderItem.findMany({
      where: { order_id: orderId },
      select: ORDER_ITEM_STOCK_SELECT,
    });
    const since = this.customLineStockSince;
    const moves: StockMove[] = [];
    for (const it of items) {
      try {
        // Only the row this line really took (imported lines of orders
        // before the cut-over took none: custom-line-stock.ts).
        const target = lineStockTarget(it, it.order?.created_at, since);
        if (target?.kind === 'variant') {
          const res = await db.productVariant.updateMany({
            where: { id: target.id, stock_quantity: { not: null } },
            data: { stock_quantity: { increment: it.quantity } },
          });
          if (res.count > 0) {
            moves.push({
              kind: 'variant',
              id: target.id,
              delta: it.quantity,
              before: it.variant?.stock_quantity,
            });
          }
        } else if (target?.kind === 'product') {
          const res = await db.product.updateMany({
            where: {
              id: target.id,
              track_inventory: true,
              stock_quantity: { not: null },
            },
            data: { stock_quantity: { increment: it.quantity } },
          });
          if (res.count > 0) {
            // The stock before the return: of the base product for an
            // imported line, of the line's own product otherwise.
            const loaded = it.custom_product_id
              ? it.custom_product?.product
              : it.product;
            moves.push({
              kind: 'product',
              id: target.id,
              delta: it.quantity,
              before: loaded?.track_inventory ? loaded.stock_quantity : null,
            });
          }
        }
      } catch (err) {
        console.error('[StockRestore] order item restore failed', it, err);
        // Inside a transaction a failed statement has aborted it: the claim
        // and the rows written so far roll back, so the caller must not go
        // on as if the order had been cancelled / deleted.
        if (db !== this.prisma) throw err;
      }
    }
    return moves;
  }

  // ── Order trash (M69, plans/order-trash/SPEC.md) ─────────────────────────
  // Soft delete by the store owner / an admin: the row stays (deleted_at /
  // deleted_by), leaves every list / count / stat and can be restored from
  // the Deleted tab. Paid real orders are never deleted (bookkeeping).

  /** The store a CREATOR owns (null for other roles / no store). */
  private async ownStoreId(userId: string): Promise<string | null> {
    const creator = await this.prisma.creator.findUnique({
      where: { user_id: userId },
      select: { store: { select: { id: true } } },
    });
    return creator?.store?.id ?? null;
  }

  /**
   * The order a trash action targets, with the counts the deletable guard
   * needs. ADMIN: any order; CREATOR: only orders of their own store. A
   * foreign / unknown id is a 404 (not 403) so ids are not enumerable.
   */
  private async loadTrashTarget(id: string, actor: TrashActor) {
    const notFound = () =>
      new NotFoundException({
        code: 'ORDER_NOT_FOUND',
        message: 'Order not found',
      });
    if (actor.role !== UserRole.ADMIN && actor.role !== UserRole.CREATOR) {
      throw notFound();
    }
    const order = await this.prisma.order.findUnique({
      where: { id },
      include: { _count: { select: { payouts: true, invoices: true } } },
    });
    if (!order) throw notFound();
    if (actor.role === UserRole.CREATOR) {
      const storeId = await this.ownStoreId(actor.id);
      if (!storeId || order.store_id !== storeId) throw notFound();
    }
    return order;
  }

  /**
   * DELETE /orders/:id. 409 ORDER_ALREADY_DELETED / ORDER_NOT_DELETABLE
   * (with `reason`). Returns the trashed order (carries deleted_at).
   */
  async deleteOrder(
    id: string,
    actor: TrashActor,
    reason?: string,
    meta?: RequestMeta,
  ) {
    await this.trashOne(id, actor, reason, meta);
    return this.findById(id, actor.id, actor.role);
  }

  /** POST /orders/:id/restore. 409 ORDER_NOT_DELETED. */
  async restoreOrder(id: string, actor: TrashActor, meta?: RequestMeta) {
    await this.restoreOne(id, actor, meta);
    return this.findById(id, actor.id, actor.role);
  }

  /**
   * POST /orders/bulk/delete: one transaction per order, so a non-deletable
   * (or foreign) order never blocks the others; each failure is reported
   * per id with its error code (and the not-deletable reason).
   */
  async bulkDeleteOrders(
    ids: string[],
    actor: TrashActor,
    reason?: string,
    meta?: RequestMeta,
  ): Promise<BulkTrashResult> {
    const deleted: string[] = [];
    const skipped: BulkTrashResult['skipped'] = [];
    for (const id of uniqueIds(ids)) {
      try {
        await this.trashOne(id, actor, reason, meta);
        deleted.push(id);
      } catch (err) {
        skipped.push(this.bulkSkip(id, err));
      }
    }
    return { deleted, skipped };
  }

  /** POST /orders/bulk/restore, same shape as the bulk delete. */
  async bulkRestoreOrders(
    ids: string[],
    actor: TrashActor,
    meta?: RequestMeta,
  ): Promise<BulkTrashResult> {
    const restored: string[] = [];
    const skipped: BulkTrashResult['skipped'] = [];
    for (const id of uniqueIds(ids)) {
      try {
        await this.restoreOne(id, actor, meta);
        restored.push(id);
      } catch (err) {
        skipped.push(this.bulkSkip(id, err));
      }
    }
    return { restored, skipped };
  }

  /** One skipped bulk entry from the per-order error (unknown → 500 code). */
  private bulkSkip(id: string, err: unknown): BulkTrashResult['skipped'][0] {
    if (err instanceof HttpException) {
      const res = err.getResponse() as { code?: string; reason?: string };
      const code =
        typeof res === 'object' && res?.code ? res.code : 'ORDER_TRASH_FAILED';
      const reason = typeof res === 'object' ? res?.reason : undefined;
      return {
        id,
        code,
        ...(reason
          ? { reason: reason as 'paid' | 'invoiced' | 'paid_out' }
          : {}),
      };
    }
    this.logger.error(
      `Order trash failed for ${id}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return { id, code: 'ORDER_TRASH_FAILED' };
  }

  /**
   * Trash one order: the guard, then (one transaction) the deleted_at /
   * deleted_by claim, the DELETED timeline row and the stock return when
   * the order still holds its stock. After the commit the coupon redemption
   * is handed back (idempotent on coupon_released_at) and the security
   * trail written. No email is sent.
   */
  private async trashOne(
    id: string,
    actor: TrashActor,
    reason?: string,
    meta?: RequestMeta,
  ): Promise<void> {
    const order = await this.loadTrashTarget(id, actor);
    if (order.deleted_at) {
      throw new ConflictException({
        code: 'ORDER_ALREADY_DELETED',
        message: 'This order is already deleted.',
      });
    }
    const blocked = deletableReason(order);
    if (blocked) throw notDeletable(blocked);

    const holdsStock = orderHoldsStock(order);
    const noteFor = (stockReturned: boolean) =>
      [reason?.trim() || null, stockReturned ? 'Stock was returned' : null]
        .filter(Boolean)
        .join(' — ');
    // Stock rows the delete transaction wrote (storefront cache refresh,
    // only after the commit).
    let stockMoves: StockMove[] = [];
    const claimed = await this.prisma.$transaction(async (tx) => {
      // The claim is the lock, optimistic on the guard columns: a concurrent
      // delete finds deleted_at set, and a payment that landed between the
      // guard and this write (paid_at / charge / capture / payment_status
      // changed) makes it miss too — the re-read below tells which.
      const flip = await tx.order.updateMany({
        where: {
          id: order.id,
          deleted_at: null,
          ...(order.is_test
            ? {}
            : {
                paid_at: null,
                stripe_charge_id: null,
                kustom_capture_id: null,
                payment_status: order.payment_status,
              }),
        },
        data: { deleted_at: new Date(), deleted_by: actor.id },
      });
      if (flip.count === 0) return false;
      // An admin cancel that committed after the read above already gave
      // the stock back (its marker is on the timeline): never twice.
      const returnsStock =
        holdsStock && !(await this.adminStockReturned(order.id, tx));
      await tx.orderTimeline.create({
        data: {
          order_id: order.id,
          status: 'DELETED',
          note: noteFor(returnsStock) || null,
          actor: trashActorLabel(actor),
        },
      });
      if (returnsStock) {
        stockMoves = await this.restoreOrderItemsStock(order.id, tx);
      }
      return true;
    });
    if (!claimed) {
      // Lost the race: either another delete won, or money arrived.
      const fresh = await this.prisma.order.findUnique({
        where: { id: order.id },
        include: { _count: { select: { payouts: true, invoices: true } } },
      });
      if (!fresh || fresh.deleted_at) {
        throw new ConflictException({
          code: 'ORDER_ALREADY_DELETED',
          message: 'This order is already deleted.',
        });
      }
      throw notDeletable(deletableReason(fresh) ?? 'paid');
    }
    // The transaction committed: the returned stock is visible now. A
    // rolled-back delete threw above and never gets here.
    this.revalidateStockMoves(stockMoves);
    if (!order.coupon_released_at) {
      await this.releaseFailedOrderCoupon(order.id);
    }
    await this.hideOrderReviews(order.id);
    await this.audit?.record({
      actor: { id: actor.id, email: actor.email, role: actor.role },
      action: 'order.deleted',
      targetType: 'order',
      targetId: order.id,
      targetLabel: order.order_number,
      fields: [
        `order_number: ${order.order_number}`,
        `total: ${Number(order.total)} ${order.currency}`,
        `is_test: ${order.is_test}`,
        `store_id: ${order.store_id ?? ''}`,
      ],
      meta,
    });
  }

  /** Restore one trashed order for an actor (409 ORDER_NOT_DELETED). */
  private async restoreOne(
    id: string,
    actor: TrashActor,
    meta?: RequestMeta,
  ): Promise<void> {
    const order = await this.loadTrashTarget(id, actor);
    if (!order.deleted_at) {
      throw new ConflictException({
        code: 'ORDER_NOT_DELETED',
        message: 'This order is not deleted.',
      });
    }
    // The delete returned the stock only while the order held it; the
    // restore never re-takes it (the owner adjusts inventory by hand).
    const note = orderHoldsStock(order)
      ? 'Restored. Stock was returned on delete; adjust manually.'
      : 'Restored.';
    const restored = await this.untrashOrder(
      order.id,
      trashActorLabel(actor),
      note,
    );
    if (!restored) {
      throw new ConflictException({
        code: 'ORDER_NOT_DELETED',
        message: 'This order is not deleted.',
      });
    }
    await this.audit?.record({
      actor: { id: actor.id, email: actor.email, role: actor.role },
      action: 'order.restored',
      targetType: 'order',
      targetId: order.id,
      targetLabel: order.order_number,
      fields: [`order_number: ${order.order_number}`],
      meta,
    });
  }

  /**
   * Clears deleted_at / deleted_by and writes the RESTORED timeline row, in
   * one transaction. False when the order was not deleted (a concurrent
   * restore, or the late-payment restore racing a manual one).
   */
  private async untrashOrder(
    orderId: string,
    actor: string,
    note: string,
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const flip = await tx.order.updateMany({
        where: { id: orderId, deleted_at: { not: null } },
        data: { deleted_at: null, deleted_by: null },
      });
      if (flip.count === 0) return false;
      await tx.orderTimeline.create({
        data: { order_id: orderId, status: 'RESTORED', note, actor },
      });
      return true;
    });
  }

  /**
   * PUT /orders/:id/test-flag (ADMIN): flag the doctor's early manual test
   * orders so they leave the statistics and become deletable, or undo it.
   * 409 ORDER_DELETED on a trashed order, 409 ORDER_INVOICED when flagging
   * an invoiced order as test (its invoice consumed a real number).
   */
  async setTestFlag(
    id: string,
    isTest: boolean,
    actor: TrashActor,
    meta?: RequestMeta,
  ) {
    const order = await this.prisma.order.findUnique({
      where: { id },
      include: { _count: { select: { invoices: true } } },
    });
    if (!order) {
      throw new NotFoundException({
        code: 'ORDER_NOT_FOUND',
        message: 'Order not found',
      });
    }
    if (order.deleted_at) throw orderDeleted();
    if (isTest && order._count.invoices > 0) {
      throw new ConflictException({
        code: 'ORDER_INVOICED',
        message: 'An invoiced order cannot be marked as test.',
      });
    }
    if (order.is_test !== isTest) {
      await this.prisma.order.update({
        where: { id },
        data: { is_test: isTest },
      });
      await this.prisma.orderTimeline.create({
        data: {
          order_id: id,
          status: 'TEST_FLAG',
          note: isTest ? 'Marked as test' : 'Test flag removed',
          actor: trashActorLabel(actor),
        },
      });
      if (isTest) await this.hideOrderReviews(id);
      await this.audit?.record({
        actor: { id: actor.id, email: actor.email, role: actor.role },
        action: 'order.test_flag',
        targetType: 'order',
        targetId: order.id,
        targetLabel: order.order_number,
        fields: [`is_test: ${order.is_test} → ${isTest}`],
        meta,
      });
    }
    return this.findById(id, actor.id, actor.role);
  }

  /**
   * PUT /orders/:id/internal-note (M187): set, change or clear the order's
   * staff-only internal note. CREATOR: only orders of their own store, like
   * the trash actions (a foreign / unknown id is a 404 ORDER_NOT_FOUND);
   * ADMIN: any order. 409 ORDER_DELETED on a trashed order, 400
   * ORDER_NOTE_TOO_LONG past INTERNAL_NOTE_MAX, 409 ORDER_NOTE_CHANGED when
   * `expectedUpdatedAt` (when given) is no longer the stored stamp. A save
   * that changes nothing writes nothing. The timeline row and the audit
   * record never carry the note text.
   */
  async updateInternalNote(
    id: string,
    rawNote: string | null | undefined,
    expectedUpdatedAt: string | null | undefined,
    actor: TrashActor,
    meta?: RequestMeta,
  ): Promise<InternalNoteView> {
    const notFound = () =>
      new NotFoundException({
        code: 'ORDER_NOT_FOUND',
        message: 'Order not found',
      });
    if (actor.role !== UserRole.ADMIN && actor.role !== UserRole.CREATOR) {
      throw notFound();
    }
    const order = await this.prisma.order.findUnique({
      where: { id },
      select: {
        id: true,
        order_number: true,
        store_id: true,
        deleted_at: true,
        internal_note: true,
        internal_note_updated_at: true,
        internal_note_updated_by: true,
      },
    });
    if (!order) throw notFound();
    if (actor.role === UserRole.CREATOR) {
      const storeId = await this.ownStoreId(actor.id);
      if (!storeId || order.store_id !== storeId) throw notFound();
    }
    if (order.deleted_at) throw orderDeleted();

    const next = normalizeInternalNote(rawNote);
    if (next !== null && next.length > INTERNAL_NOTE_MAX) {
      throw new BadRequestException({
        code: 'ORDER_NOTE_TOO_LONG',
        message: `The internal note can be at most ${INTERNAL_NOTE_MAX} characters.`,
        params: { max: INTERNAL_NOTE_MAX },
      });
    }
    const stored = order.internal_note_updated_at ?? null;
    const changedMeanwhile = () =>
      new ConflictException({
        code: 'ORDER_NOTE_CHANGED',
        message:
          'Someone else changed the internal note. Reload the order and try again.',
      });
    if (!internalNoteStampMatches(expectedUpdatedAt, stored)) {
      throw changedMeanwhile();
    }

    const current: InternalNoteView = {
      internal_note: order.internal_note ?? null,
      internal_note_updated_at: stored,
      internal_note_updated_by: order.internal_note_updated_by ?? null,
    };
    const change = internalNoteChange(current.internal_note, next);
    if (!change) return current;

    const label = internalNoteActorLabel(actor);
    const updated: InternalNoteView = {
      internal_note: next,
      internal_note_updated_at: new Date(),
      internal_note_updated_by: label,
    };
    await this.prisma.$transaction(async (tx) => {
      // Compare-and-set on the stamp: a concurrent save between the read
      // above and this write loses with 409 instead of being overwritten.
      const res = await tx.order.updateMany({
        where: { id, internal_note_updated_at: stored },
        data: updated,
      });
      if (res.count !== 1) throw changedMeanwhile();
      await tx.orderTimeline.create({
        data: {
          order_id: id,
          status: INTERNAL_NOTE_TIMELINE_STATUS,
          note:
            change === 'cleared'
              ? INTERNAL_NOTE_CLEARED
              : INTERNAL_NOTE_UPDATED,
          actor: trashActorLabel(actor),
        },
      });
    });
    await this.audit?.record({
      actor: { id: actor.id, email: actor.email, role: actor.role },
      action: 'order.internal_note',
      targetType: 'order',
      targetId: order.id,
      targetLabel: order.order_number,
      fields: [`internal_note: ${change}`],
      meta,
    });
    return updated;
  }
}

/** Owner-facing label of an order line in a shortfall note (SKU or id). */
function itemLabel(it: {
  product_id: string | null;
  variant_id: string | null;
  product?: { sku: string | null } | null;
}): string {
  return it.product?.sku || it.variant_id || it.product_id || 'item';
}

/**
 * A provider's view of an order's money: `my_share` is this provider's part
 * of the aggregate provider_amount, split exactly like the Stripe transfers
 * (PaymentsService.issueOrderTransfers, splitProviderShares); `net_shipping`
 * is the shipping excl. VAT (kept by the platform, not part of any share).
 * Null my_share when the order has no commission row yet.
 */
export function providerOrderShare(
  order: {
    currency: string | null;
    total: unknown;
    tax_amount?: unknown;
    shipping_cost?: unknown;
    shipping_tax_amount?: unknown;
    tax_pricing_mode?: TaxPricingMode | null;
    commission?: { provider_amount: unknown } | null;
    items: {
      fulfiller_type: FulfillerType | string;
      fulfiller_id: string;
      provider_base_amount: unknown;
    }[];
  },
  providerId: string,
): { my_share: number | null; net_shipping: number } {
  const currency = order.currency || 'EUR';
  const net_shipping = deriveNetTotals(order, currency).net_shipping;
  if (!order.commission) return { my_share: null, net_shipping };
  const pool = toStripeAmount(
    Number(order.commission.provider_amount),
    currency,
  );
  const providerItems = order.items.filter(
    (i) => i.fulfiller_type === FulfillerType.PROVIDER,
  );
  const minor = splitProviderShares(pool, providerItems).get(providerId) ?? 0;
  return { my_share: fromStripeAmount(minor, currency), net_shipping };
}
