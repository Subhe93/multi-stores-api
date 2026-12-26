import {
  BadGatewayException,
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PaymentMethod, Prisma, StoreType, UserRole } from '@prisma/client';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { PrismaService } from '../../../prisma/prisma.service';
import { CryptoService } from '../../../common/crypto/crypto.service';
import {
  fromStripeAmount,
  resolveStoreCurrency,
  toStripeAmount,
} from '../../../common/money/currency.util';
import { OrdersService } from '../../orders/orders.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { MailService } from '../../mail/mail.service';
import { InvoiceTriggersService } from '../../invoices/invoice-triggers.service';
import { DesignerTriggersService } from '../../designer/designer-triggers.service';
import { RevalidationService } from '../../../common/revalidation/revalidation.service';
import {
  KustomAddress,
  KustomApiError,
  KustomClient,
  KustomCredentials,
  KustomEnvironment,
  KustomCheckoutOrder,
  KustomCheckoutPayload,
  KustomManagementOrder,
} from './kustom.client';
import {
  buildKustomCheckoutPayload,
  expectedKustomAmount,
  kustomBuyerName,
  kustomCareOf,
  resolveStoreBase,
} from './kustom.mapper';
import {
  isKustomCurrencySupported,
  isKustomEnabledForStore,
  kustomCreatorSelect,
} from './kustom.eligibility';
import { UpdateKustomSettingsDto } from './dto/kustom.dto';
import {
  termsCheckboxOf,
  type TermsCheckboxSettings,
} from '../../stores/checkout-settings';
import {
  ORDER_TERMS_ACCEPTANCE_OPT_IN,
  publicTermsAcceptance,
  readTermsAcceptance,
  termsNotAccepted,
} from '../../../common/terms-acceptance/terms-acceptance';
import { MarketsContextService } from '../../markets/markets-context.service';
import type { MarketContext } from '../../markets/market-context';
import {
  marketAllowsMethod,
  marketPaymentMethodNotAllowed,
} from '../../markets/payment-methods';
import { B2bService } from '../../b2b/b2b.service';
import {
  TaxService,
  type TaxDestination,
  type TaxLineInput,
} from '../../taxes/tax.service';

import { resolveStoreTermsPath } from './store-terms';
import { StoreAppsService } from '../../store-apps/store-apps.service';
import { OrderPushService } from '../../devices/order-push.service';
import { loadPublicHost } from '../../stores/storefront-hosts';
import { storeHandlingDays } from '../../stores/merchant-policies';
// Kustom order statuses (Order Management API) that mean the money is
// authorized on the creator's account and the order may be treated as paid.
const PAID_STATUSES = new Set(['AUTHORIZED', 'PART_CAPTURED', 'CAPTURED']);

/** When a store wants its Kustom authorizations captured. */
type KustomCaptureMode = 'on_shipment' | 'immediate';

const CHECKOUT_COMPLETE = 'checkout_complete';

/** Billing address of a live Kustom order, shaped for the dashboard; null when absent. */
function liveBillingAddress(a: KustomAddress | undefined) {
  if (!a?.street_address && !a?.city && !a?.postal_code) return null;
  const s = (v: string | undefined) => (v && v.trim() ? v.trim() : null);
  return {
    full_name:
      [a.given_name, a.family_name].filter(Boolean).join(' ').trim() || null,
    company_name: s(a.organization_name),
    care_of: s(a.care_of),
    line1: s(a.street_address),
    line2: s(a.street_address2),
    postal_code: s(a.postal_code),
    city: s(a.city),
    region: s(a.region),
    country_code: a.country ? a.country.toUpperCase().slice(0, 2) : null,
    phone: s(a.phone),
    email: s(a.email),
  };
}

/** What createSession loads: the order with everything the payload needs. */
const sessionOrderInclude = {
  items: {
    include: {
      product: { include: { translations: true } },
      custom_product: {
        include: {
          translations: true,
          // Tax class / exemption of a custom product live on the product
          // behind it (what OrdersService.priceLine reads).
          product: { select: { tax_class_id: true, tax_exempt: true } },
        },
      },
      variant: { select: { sku: true, options: true } },
      // M5.5: the frozen add-ons of a designed line (named on its line).
      design: { select: { price_breakdown: true } },
    },
  },
  address: true,
  customer: { include: { user: { select: { email: true } } } },
} satisfies Prisma.OrderInclude;

type SessionOrder = Prisma.OrderGetPayload<{
  include: typeof sessionOrderInclude;
}>;

/** Who is asking for a capture/refund; null means an internal caller. */
interface Actor {
  userId: string;
  role: UserRole;
}

/** M157: Kustom refused the currency (not enabled on the merchant account). */
export const KUSTOM_CURRENCY_NOT_ENABLED = 'KUSTOM_CURRENCY_NOT_ENABLED';

/** What toHttpException may log about the request (never credentials). */
export interface KustomErrorContext {
  storeId?: string;
  currency?: string;
  country?: string;
}

/**
 * Kustom answers `400 BAD_VALUE` with a message naming `purchase_currency`
 * when the merchant account has no contract for the currency, e.g.
 * "Bad value: purchase_currency (no configured currencies for order billing
 * country: DE)".
 */
export function isKustomCurrencyNotEnabled(err: KustomApiError): boolean {
  return (
    err.status === 400 &&
    err.errorCode === 'BAD_VALUE' &&
    err.errorMessages.some((m) => /purchase_currency/i.test(m))
  );
}

export interface StoreContext {
  id: string;
  slug: string;
  /**
   * Host merchant / redirect URLs use (null = slug URL): the store's public
   * host (storefront-hosts), overlaid by withMarket with the market host.
   */
  customDomain: string | null;
  store_type: StoreType;
  is_active: boolean;
  primaryLocale: string | null;
  /** Store name for customer-facing messages (welcome mail of a guest checkout). */
  name: string;
  /** The store's own published terms page (`/<slug>`), else null → platform page. */
  termsPath: string | null;
  /**
   * Terms checkbox (M190): the store's enabled checkbox (links + version);
   * null / absent when the store does not require acceptance.
   */
  termsCheckbox?: TermsCheckboxSettings | null;
  /**
   * Resolved presentment currency (store override or platform default; the
   * order's / market's currency once a market overlay applied).
   */
  currency: string;
  creator: {
    id: string;
    kustom_enabled: boolean;
    kustom_merchant_id: string | null;
    kustom_shared_secret: string | null;
    kustom_environment: string;
  };
  /** Markets app: the market the order / session belongs to; null when off. */
  market: MarketContext | null;
  /**
   * M178: handling days of the store's merchant policies. Absent when not
   * configured. Added to a delivery method's transit days in the shipping
   * option text, so the customer sees one total delivery time.
   */
  handlingDays?: { min: number; max: number };
}

/** What an order or checkout session knows about the market it was placed in. */
export interface StoreContextMarketOverlay {
  market: MarketContext;
  /** The storefront host it was placed on (already validated, null = platform). */
  hostname?: string | null;
  /** The UI locale it was placed in. */
  locale?: string | null;
  /** The snapshotted currency (orders); defaults to the market currency. */
  currency?: string | null;
}

/**
 * Apply a market to a store context (M1-DESIGN §3.5): redirect/merchant URLs
 * go to the host the shopper was on (else the market's primary host, else
 * the store's public host — ctx.customDomain, see publicHostOf), the checkout language follows the order /
 * market locale, and the currency is the one the order or market is priced
 * in. Without a market the context is returned untouched.
 */
export function withMarket(
  ctx: StoreContext,
  overlay: StoreContextMarketOverlay | null | undefined,
): StoreContext {
  if (!overlay) return ctx;
  const { market } = overlay;
  return {
    ...ctx,
    customDomain:
      overlay.hostname ?? market.primaryHostname ?? ctx.customDomain,
    primaryLocale: overlay.locale ?? market.defaultLocale ?? ctx.primaryLocale,
    currency: (overlay.currency ?? market.currency).toUpperCase(),
    market,
  };
}

/**
 * Kustom Checkout (former Klarna Checkout) for INDEPENDENT stores.
 *
 * Order-first, like Stripe: our order exists (payment_method KUSTOM,
 * awaiting_payment) before the Kustom session is created for it. Payment is
 * only authorized at checkout; it is captured when the order ships (via the
 * OrdersService shipped hook) or manually — or, when the store chose
 * `kustom_capture_mode = immediate`, right after the purchase is confirmed.
 * Kustom's push notification is not
 * signed, so every money decision re-reads the order from Kustom with the
 * creator's own credentials and cross-checks our order id and total.
 */
@Injectable()
export class KustomService implements OnModuleInit {
  private readonly logger = new Logger(KustomService.name);

  constructor(
    private config: ConfigService,
    private prisma: PrismaService,
    private crypto: CryptoService,
    private orders: OrdersService,
    private notifications: NotificationsService,
    private mail: MailService,
    private revalidation: RevalidationService,
    private taxService: TaxService,
    private markets: MarketsContextService,
    private b2b: B2bService,
    // Invoices app (M3 D5): optional; no-op without the app.
    @Optional() private readonly invoices?: InvoiceTriggersService,
    // Designer app (M4.2 WP5): optional; no-op without the app.
    @Optional() private readonly designerTriggers?: DesignerTriggersService,
    // Optional and last: the store's public host for merchant URLs (the
    // markets app is treated as off without it, e.g. in lean unit wiring).
    @Optional() private readonly storeApps?: StoreAppsService,
    // M191 ShopsDoor Orders app: optional and last. Absent = no push is
    // ever sent to the store owner's phones.
    @Optional() private readonly orderPush?: OrderPushService,
  ) {}

  /**
   * Public host merchant / redirect URLs fall back to when the order or
   * session has no market host: markets app off -> legacy custom_domain;
   * on -> default LIVE market's primary host (custom_domain only as a
   * fallback, it may be a retired host). Null = slug URL.
   */
  private publicHostOf(store: {
    id: string;
    custom_domain: string | null;
  }): Promise<string | null> {
    return loadPublicHost(
      { prisma: this.prisma, storeApps: this.storeApps },
      store,
    );
  }

  // OrdersService cannot inject this service (PaymentsModule imports
  // OrdersModule), so capture-on-shipment is wired as a callback.
  onModuleInit(): void {
    this.orders.registerShippedHook((orderId) =>
      this.captureOnShipped(orderId),
    );
  }

  // ── Credentials / store context ─────────────────────────────────────────

  private async resolvePartnerId(): Promise<string | null> {
    const cfg = await this.prisma.platformConfig.findFirst({
      select: { kustom_partner_id: true },
    });
    return cfg?.kustom_partner_id || null;
  }

  /** Store + creator Kustom fields by id. Public for the session-first flow. */
  async loadStoreContext(storeId: string | null): Promise<StoreContext | null> {
    if (!storeId) return null;
    return this.toStoreContext({ id: storeId });
  }

  /** Same as loadStoreContext, keyed by the storefront slug. */
  async loadStoreContextBySlug(slug: string): Promise<StoreContext | null> {
    if (!slug) return null;
    return this.toStoreContext({ slug });
  }

  private async toStoreContext(
    where: { id: string } | { slug: string },
  ): Promise<StoreContext | null> {
    const store = await this.prisma.store.findUnique({
      where,
      select: {
        id: true,
        slug: true,
        name: true,
        custom_domain: true,
        store_type: true,
        is_active: true,
        currency: true,
        language_config: { select: { primary_locale: true } },
        merchant_policies: true,
        // Terms checkbox (M190).
        checkout_settings: true,
        creator: {
          select: {
            id: true,
            kustom_environment: true,
            ...kustomCreatorSelect,
          },
        },
      },
    });
    if (!store) return null;
    const platformConfig = await this.prisma.platformConfig.findFirst({
      select: { default_currency: true },
    });
    const handlingDays = storeHandlingDays(store.merchant_policies);
    return {
      id: store.id,
      slug: store.slug,
      name: store.name,
      // The store's public host; a market overlay (withMarket) puts the
      // order / session host or the market's primary host first.
      customDomain: await this.publicHostOf(store),
      store_type: store.store_type,
      is_active: store.is_active,
      primaryLocale: store.language_config?.primary_locale ?? null,
      termsPath: await resolveStoreTermsPath(this.prisma, store.id),
      termsCheckbox: termsCheckboxOf(store.checkout_settings),
      currency: resolveStoreCurrency(store, platformConfig?.default_currency),
      creator: store.creator,
      market: null,
      ...(handlingDays ? { handlingDays } : {}),
    };
  }

  /**
   * Store context for an existing order: with the markets app, the order's
   * own market, host, locale and currency overlay the store defaults.
   */
  async loadOrderContext(order: {
    store_id: string | null;
    market_id: string | null;
    hostname: string | null;
    locale: string | null;
    currency: string;
  }): Promise<StoreContext | null> {
    const ctx = await this.loadStoreContext(order.store_id);
    if (!ctx || !order.market_id) return ctx;
    const market = await this.markets.byId(ctx.id, order.market_id);
    if (!market) return ctx;
    return withMarket(ctx, {
      market,
      hostname: order.hostname,
      locale: order.locale,
      currency: order.currency,
    });
  }

  /**
   * Credentials of the creator who owns the store. Only presence of merchant
   * id + secret is required here (not the `enabled` toggle or store status):
   * an order that was already paid through Kustom must stay manageable —
   * capture, refund, push — even after the creator switches Kustom off.
   */
  async credentialsFor(
    creator: StoreContext['creator'],
  ): Promise<KustomCredentials | null> {
    const secret = this.crypto.decrypt(creator.kustom_shared_secret);
    if (!creator.kustom_merchant_id || !secret) return null;
    return {
      merchantId: creator.kustom_merchant_id,
      sharedSecret: secret,
      environment: this.normalizeEnvironment(creator.kustom_environment),
      partnerId: await this.resolvePartnerId(),
    };
  }

  private normalizeEnvironment(
    value: string | null | undefined,
  ): KustomEnvironment {
    return value === 'production' ? 'production' : 'playground';
  }

  /** Client for an existing order's store, or a 400 when the creds are gone. */
  private async clientForStore(
    storeId: string | null,
  ): Promise<{ ctx: StoreContext; client: KustomClient }> {
    const ctx = await this.loadStoreContext(storeId);
    const creds = ctx ? await this.credentialsFor(ctx.creator) : null;
    if (!ctx || !creds) {
      throw new BadRequestException({
        code: 'KUSTOM_NOT_CONFIGURED',
        message: 'Kustom Checkout is not configured for this store.',
      });
    }
    return { ctx, client: new KustomClient(creds) };
  }

  urls(): { storefrontBase: string; apiBase: string } {
    return {
      storefrontBase:
        this.config.get<string>('STOREFRONT_URL') || 'http://localhost:3003',
      apiBase:
        this.config.get<string>('PUBLIC_API_URL') || 'http://localhost:3001',
    };
  }

  /**
   * Kustom calls the push/validation URLs itself and redirects the customer
   * to the storefront URLs, so all of them must be public https addresses.
   * A localhost or http base is rejected by Kustom with an opaque
   * "BAD_VALUE: push" — fail here with a message that names the fix instead.
   * Shared with the session-first flow (KustomCheckoutService).
   */
  requirePublicUrls(): { storefrontBase: string; apiBase: string } {
    const bases = this.urls();
    const isPublicHttps = (value: string) =>
      /^https:\/\/[^/\s]+/i.test(value) &&
      !/localhost|127\.0\.0\.1/i.test(value);
    const bad: string[] = [];
    if (!isPublicHttps(bases.apiBase)) bad.push('PUBLIC_API_URL');
    if (!isPublicHttps(bases.storefrontBase)) bad.push('STOREFRONT_URL');
    if (bad.length) {
      this.logger.error(
        `Kustom checkout blocked: ${bad.join(' and ')} must be public https URL(s) (api=${bases.apiBase}, storefront=${bases.storefrontBase})`,
      );
      throw new BadRequestException({
        code: 'KUSTOM_CALLBACK_URL_INVALID',
        message:
          'Kustom Checkout is not fully configured on the server (callback URLs are not public https). Please choose another payment method.',
      });
    }
    return bases;
  }

  /**
   * Turn a Kustom failure into the HTTP error the caller should see: 4xx from
   * Kustom is a request/config problem (400 with Kustom's message), anything
   * else (network, timeout, 5xx) is an upstream outage (502).
   * M157: a 400 BAD_VALUE on purchase_currency (the currency is not enabled
   * on the merchant account) gets its own code and a warn log with the
   * context, so it can be found in the server log and the storefront can
   * offer another method.
   */
  toHttpException(
    err: unknown,
    action: string,
    context?: KustomErrorContext,
  ): Error {
    if (err instanceof KustomApiError && isKustomCurrencyNotEnabled(err)) {
      this.logger.warn(
        `Kustom refused purchase_currency (currency not enabled on the merchant account) while trying to ${action}` +
          ` [store=${context?.storeId ?? '?'} currency=${context?.currency ?? '?'} country=${context?.country ?? '?'}]`,
      );
      return new BadRequestException({
        code: KUSTOM_CURRENCY_NOT_ENABLED,
        message:
          'Kustom is not set up for this currency yet. Please choose another payment method.',
        ...(context?.currency ? { currency: context.currency } : {}),
      });
    }
    if (err instanceof KustomApiError) {
      this.logger.error(
        `Kustom error while trying to ${action}: ${err.message}`,
      );
      // 401 is always bad credentials. 403 is only that when Kustom sends no
      // business error code — otherwise it is a refused operation (e.g.
      // CAPTURE_NOT_ALLOWED) and the merchant must see Kustom's reason.
      if (err.status === 401 || (err.status === 403 && !err.errorCode)) {
        return new BadRequestException({
          code: 'KUSTOM_CREDENTIALS_REJECTED',
          message:
            'Kustom rejected the store credentials. Check the Kustom settings.',
        });
      }
      if (err.status === 403) {
        return new BadRequestException({
          code: 'KUSTOM_REFUSED',
          message: `Kustom refused to ${action}: ${err.message.replace(/^Kustom .*? failed with HTTP 403: /, '')}`,
        });
      }
      if (err.status === 409) {
        return new BadRequestException({
          code: 'KUSTOM_CONFLICT',
          message: `Kustom could not ${action}: ${
            err.errorCode ??
            'the amount exceeds what is still allowed for this order'
          }.`,
        });
      }
      if (err.status >= 400 && err.status < 500) {
        return new BadRequestException(`Kustom error: ${err.message}`);
      }
      return new BadGatewayException(`Kustom is unavailable (${action}).`);
    }
    const message = err instanceof Error ? err.message : String(err);
    this.logger.error(`Unexpected error while trying to ${action}: ${message}`);
    return err instanceof Error ? err : new Error(message);
  }

  /** Constant-time secret comparison; false for any missing side. */
  safeTokenEqual(stored: string | null | undefined, given: string): boolean {
    if (!stored || !given) return false;
    const a = Buffer.from(stored, 'utf8');
    const b = Buffer.from(given, 'utf8');
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  // ── Session (customer) ──────────────────────────────────────────────────

  /**
   * Create — or reuse — the Kustom checkout session for one of the customer's
   * own orders and return the HTML snippet to embed. Idempotent: an existing
   * incomplete session is returned as-is (updated first when our total
   * changed), an expired one is replaced, a completed one is finalised.
   */
  async createSession(userId: string, orderId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: sessionOrderInclude,
      // M190: the terms acceptance decides whether the iframe may open.
      omit: ORDER_TERMS_ACCEPTANCE_OPT_IN,
    });
    if (!order) throw new NotFoundException('Order not found');
    if (order.customer.user_id !== userId) {
      throw new ForbiddenException('You can only pay for your own orders');
    }
    if (order.payment_method !== PaymentMethod.KUSTOM) {
      throw new BadRequestException({
        code: 'KUSTOM_ORDER_NOT_KUSTOM',
        message: 'This order is not paid through Kustom.',
      });
    }
    if (order.payment_status === 'paid') {
      throw new BadRequestException({
        code: 'KUSTOM_ORDER_ALREADY_PAID',
        message: 'This order is already paid.',
      });
    }
    if (order.payment_status !== 'awaiting_payment') {
      throw new BadRequestException({
        code: 'KUSTOM_ORDER_NOT_PAYABLE',
        message: 'This order can no longer be paid. Please place a new order.',
      });
    }

    // Markets app: the order's market/host/locale drive the merchant URLs
    // and checkout language; without one this is the plain store context.
    const ctx = await this.loadOrderContext(order);
    const creds =
      ctx && isKustomEnabledForStore({ ...ctx, currency: order.currency })
        ? await this.credentialsFor(ctx.creator)
        : null;
    if (!ctx || !creds) {
      throw new BadRequestException({
        code: 'ORDER_KUSTOM_UNAVAILABLE',
        message: 'Kustom Checkout is not available for this store.',
      });
    }
    // M157: the order's own market (any status) may exclude Kustom. Refused
    // before any session is created or updated; an already completed
    // checkout is still finalised by the push callback (not gated).
    if (!marketAllowsMethod(ctx.market, 'kustom')) {
      throw marketPaymentMethodNotAllowed('kustom');
    }
    // Terms checkbox (M190): the pay button lives inside Kustom's iframe,
    // so a store that requires acceptance never opens it for an order that
    // carries none (the order was placed before the setting, or by a client
    // that skipped the checkbox). Nothing changes for other stores.
    const accepted = ctx.termsCheckbox
      ? readTermsAcceptance(order.terms_acceptance)
      : null;
    if (ctx.termsCheckbox && !accepted) throw termsNotAccepted();

    // Orders created before the token column existed (or by another path)
    // still need the callback secret before any URL is handed to Kustom.
    let pushToken = order.kustom_push_token;
    if (!pushToken) {
      pushToken = randomBytes(32).toString('hex');
      await this.prisma.order.update({
        where: { id: order.id },
        data: { kustom_push_token: pushToken },
      });
    }

    // Orders placed before the tax system existed carry no tax snapshot
    // (tax_lines is null; taxed orders store an array, possibly empty).
    // Kustom validates each line's tax against the order totals, so once the
    // store's tax context resolves a registration country the snapshot is
    // computed now, with the inputs create() would use, and persisted before
    // the payload is built — so payload, confirmation and capture all read
    // the same numbers. The local row is refreshed in place.
    if (order.tax_lines === null) {
      const refreshed = await this.backfillTaxSnapshot(
        order,
        ctx.primaryLocale,
      );
      if (refreshed) Object.assign(order, refreshed);
    }

    // b2b app: the order row carries the company snapshot (customer /
    // organisation fields); the iframe offers the company toggle only when
    // the store accepts company purchases (undefined otherwise).
    const payload = buildKustomCheckoutPayload(order, {
      storeSlug: ctx.slug,
      customDomain: ctx.customDomain,
      primaryLocale: ctx.primaryLocale,
      termsPath: ctx.termsPath,
      // M190: the terms link inside the iframe is the one the shopper
      // accepted on our checkout page.
      ...(accepted ? { termsUrl: accepted.terms_url } : {}),
      pushToken,
      ...this.requirePublicUrls(),
      allowedCustomerTypes: await this.b2b.kustomCustomerTypes(ctx.id),
    });
    const client = new KustomClient(creds);

    const errorContext: KustomErrorContext = {
      storeId: ctx.id,
      currency: order.currency,
      country: payload.purchase_country,
    };
    const existingSession = await this.loadExistingSession(
      order,
      client,
      payload,
      errorContext,
    );
    if (existingSession) return existingSession;

    let created: KustomCheckoutOrder;
    try {
      created = await client.createCheckout(payload);
    } catch (err) {
      throw this.toHttpException(
        err,
        'create the checkout session',
        errorContext,
      );
    }

    // Claim the session slot atomically. Two concurrent session requests for
    // the same order (double navigation, React strict mode) both reach this
    // point; only the first claim wins and the other must hand back the
    // winner's session — otherwise the customer could pay in a session we
    // never stored, and its push would be rejected forever.
    const claim = await this.prisma.order.updateMany({
      where: {
        id: order.id,
        OR: [
          { kustom_order_id: null },
          // Replacing a session we know has expired (loadExistingSession
          // returned null for a stored id) is also a legitimate claim.
          ...(order.kustom_order_id
            ? [{ kustom_order_id: order.kustom_order_id }]
            : []),
        ],
      },
      data: { kustom_order_id: created.order_id },
    });
    if (claim.count === 0) {
      const winner = await this.prisma.order.findUnique({
        where: { id: order.id },
        select: { kustom_order_id: true },
      });
      if (
        winner?.kustom_order_id &&
        winner.kustom_order_id !== created.order_id
      ) {
        this.logger.warn(
          `Order ${order.id}: discarding duplicate Kustom session ${created.order_id} in favour of ${winner.kustom_order_id}`,
        );
        const stored = await this.loadExistingSession(
          { ...order, kustom_order_id: winner.kustom_order_id },
          client,
          payload,
          errorContext,
        );
        if (stored) return stored;
      }
    }
    return {
      kustom_order_id: created.order_id,
      html_snippet: created.html_snippet ?? '',
      status: (created.status ?? '').toLowerCase(),
    };
  }

  /**
   * Tax backfill for a pre-tax-system order (tax_lines null): recompute the
   * snapshot with the same engine and inputs OrdersService.create() uses
   * (line totals + product tax class / exemption, shipping cost, discount,
   * address country / state / postcode, store pricing mode), persist it on
   * the order and its items, and return the reloaded row. Null — nothing
   * written — when the store has no registration country (its orders are
   * never taxed, exactly as create() would leave them) or the order has no
   * store. Order.total is deliberately left as the customer accepted it.
   */
  private async backfillTaxSnapshot(
    order: SessionOrder,
    locale: string | null,
  ): Promise<SessionOrder | null> {
    if (!order.store_id) return null;
    const taxCtx = await this.taxService.resolveStoreTaxContext(order.store_id);
    if (!taxCtx.taxCountry) return null;

    const data = await this.taxService.loadTaxData(taxCtx);
    const destination: TaxDestination = {
      country: order.address.country_code,
      region: order.address.state,
      postcode: order.address.postal_code,
    };
    const lines: TaxLineInput[] = order.items.map((item) => {
      const product = item.product ?? item.custom_product?.product ?? null;
      return {
        amount: Number(item.total_price),
        tax_class_id: product?.tax_class_id ?? null,
        tax_exempt: product?.tax_exempt ?? false,
      };
    });
    const tax = this.taxService.computeTaxes({
      ctx: taxCtx,
      data,
      currency: order.currency,
      locale,
      lines,
      shipping_cost: Number(order.shipping_cost),
      discount_amount: Number(order.discount_amount),
      shipping: destination,
      billing: destination,
    });

    await this.prisma.$transaction([
      this.prisma.order.update({
        where: { id: order.id },
        data: {
          tax_rate_bp: tax.headline_rate_bp,
          tax_amount: tax.tax_total,
          tax_pricing_mode: tax.tax_pricing_mode,
          tax_basis_country: tax.tax_basis_country,
          tax_lines: tax.tax_lines as unknown as Prisma.InputJsonValue,
          shipping_tax_rate_bp: tax.shipping_tax_rate_bp,
          shipping_tax_amount: tax.shipping_tax_amount,
        },
      }),
      ...order.items.map((item, i) =>
        this.prisma.orderItem.update({
          where: { id: item.id },
          data: {
            tax_class_key: tax.items[i]?.tax_class_key ?? null,
            tax_rate_bp: tax.items[i]?.tax_rate_bp ?? 0,
            tax_amount: tax.items[i]?.tax_amount ?? 0,
          },
        }),
      ),
    ]);
    this.logger.log(
      `Order ${order.id}: tax snapshot backfilled before the Kustom session (${tax.tax_pricing_mode}, ${tax.tax_lines.length} line(s))`,
    );
    return this.prisma.order.findUnique({
      where: { id: order.id },
      include: sessionOrderInclude,
    });
  }

  /**
   * Return the order's stored Kustom session when it is still usable:
   * incomplete (updated first when our total changed) or already completed
   * (finalised, so the storefront moves on to the confirmation page). Null
   * when there is no stored session or Kustom no longer knows it (expired).
   */
  private async loadExistingSession(
    order: {
      id: string;
      order_number: string;
      total: unknown;
      currency: string;
      kustom_order_id: string | null;
    },
    client: KustomClient,
    payload: KustomCheckoutPayload,
    errorContext?: KustomErrorContext,
  ): Promise<{
    kustom_order_id: string;
    html_snippet: string;
    status: string;
  } | null> {
    const kustomOrderId = order.kustom_order_id;
    if (!kustomOrderId) return null;

    let existing: KustomCheckoutOrder;
    try {
      existing = await client.getCheckout(kustomOrderId);
    } catch (err) {
      // 404 = the 48h session expired; anything else is a real failure.
      if (err instanceof KustomApiError && err.status === 404) {
        this.logger.warn(
          `Kustom session ${kustomOrderId} for order ${order.id} expired — creating a new one`,
        );
        return null;
      }
      throw this.toHttpException(err, 'load the checkout session');
    }

    const status = (existing.status ?? '').toLowerCase();
    if (status === CHECKOUT_COMPLETE) {
      // Paid in another tab: finalise now. Errors here must NOT be mistaken
      // for an expired session — a completed checkout is never recreated.
      try {
        await this.processCompletedCheckout(order, client, kustomOrderId);
      } catch (err) {
        throw this.toHttpException(err, 'verify the payment');
      }
      return {
        kustom_order_id: kustomOrderId,
        html_snippet: existing.html_snippet ?? '',
        status,
      };
    }

    if (existing.order_amount !== payload.order_amount) {
      let updated: KustomCheckoutOrder;
      try {
        updated = await client.updateCheckout(kustomOrderId, payload);
      } catch (err) {
        throw this.toHttpException(
          err,
          'update the checkout session',
          errorContext,
        );
      }
      return {
        kustom_order_id: kustomOrderId,
        html_snippet: updated.html_snippet ?? '',
        status: (updated.status ?? status).toLowerCase(),
      };
    }
    return {
      kustom_order_id: kustomOrderId,
      html_snippet: existing.html_snippet ?? '',
      status,
    };
  }

  // ── Confirmation (customer) ─────────────────────────────────────────────

  /**
   * Called by the confirmation page. Reads the checkout from Kustom; when it
   * is complete the order is marked paid (idempotent — the push may already
   * have done it), the shipping address synced and the order acknowledged.
   * Returns Kustom's confirmation snippet for the page to render.
   */
  async getConfirmation(userId: string, orderId: string) {
    const owner = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { customer: { select: { user_id: true } } },
    });
    if (!owner) throw new NotFoundException('Order not found');
    if (owner.customer.user_id !== userId) {
      throw new ForbiddenException('You can only confirm your own orders');
    }
    return this.confirmOrder(orderId);
  }

  /**
   * The confirmation processing itself, for a caller that has already
   * authorised access to the order (the customer above, or a session token
   * in the session-first flow).
   */
  async confirmOrder(orderId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        order_number: true,
        total: true,
        currency: true,
        status: true,
        payment_status: true,
        payment_method: true,
        kustom_order_id: true,
        store_id: true,
        // M190: shown on the confirmation page (public projection only).
        terms_acceptance: true,
      },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (
      order.payment_method !== PaymentMethod.KUSTOM ||
      !order.kustom_order_id
    ) {
      throw new BadRequestException({
        code: 'KUSTOM_SESSION_MISSING',
        message: 'This order has no Kustom checkout session.',
      });
    }

    const termsAcceptance = publicTermsAcceptance(order.terms_acceptance);
    const { client } = await this.clientForStore(order.store_id);
    let checkout: KustomCheckoutOrder;
    try {
      checkout = await client.getCheckout(order.kustom_order_id);
    } catch (err) {
      throw this.toHttpException(err, 'read the checkout');
    }
    const checkoutStatus = (checkout.status ?? '').toLowerCase();
    if (checkoutStatus === CHECKOUT_COMPLETE) {
      try {
        await this.processCompletedCheckout(
          order,
          client,
          order.kustom_order_id,
        );
      } catch (err) {
        throw this.toHttpException(err, 'verify the payment');
      }
    }

    const fresh = await this.prisma.order.findUnique({
      where: { id: order.id },
      select: { status: true, payment_status: true },
    });
    // Completed on Kustom's side but still unpaid here means the authorized
    // order did not match ours; tell the page so it asks for support instead
    // of waiting for a push that will never mark it paid.
    const mismatch =
      checkoutStatus === CHECKOUT_COMPLETE &&
      fresh?.payment_status !== 'paid' &&
      (await this.hasMismatch(order.id));
    return {
      order_id: order.id,
      order_number: order.order_number,
      kustom_order_id: order.kustom_order_id,
      status: fresh?.status ?? order.status,
      checkout_status: mismatch ? 'mismatch' : checkoutStatus,
      payment_status: fresh?.payment_status ?? order.payment_status,
      html_snippet:
        checkoutStatus === CHECKOUT_COMPLETE
          ? (checkout.html_snippet ?? null)
          : null,
      // M190: key present only for an order with a terms acceptance; never
      // the IP, the user agent or the hash.
      ...(termsAcceptance ? { terms_acceptance: termsAcceptance } : {}),
    };
  }

  // ── Push (Kustom → us) ──────────────────────────────────────────────────

  /**
   * Kustom's unsigned push. The URL carries our order id + the per-order
   * secret token; everything about the money is then re-read from Kustom with
   * the creator's credentials. Unknown order / bad token → 404 so the URL
   * space is not probeable; Kustom errors → 5xx so Kustom retries.
   */
  async handlePush(orderId: string, token: string, kustomOrderId: string) {
    if (!orderId || !token || !kustomOrderId) throw new NotFoundException();
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        order_number: true,
        total: true,
        currency: true,
        status: true,
        payment_status: true,
        payment_method: true,
        kustom_order_id: true,
        kustom_push_token: true,
        store_id: true,
        deleted_at: true,
      },
    });
    if (
      !order ||
      order.payment_method !== PaymentMethod.KUSTOM ||
      !this.safeTokenEqual(order.kustom_push_token, token)
    ) {
      throw new NotFoundException();
    }
    // Order trash (M69): the customer holds a live Klarna authorization, so a
    // push on a trashed order goes through the normal path — markOrderPaid
    // restores the order first ("Restored: payment arrived"), like Stripe.
    if (order.deleted_at) {
      this.logger.warn(
        `Kustom push for deleted order ${order.id} (${order.order_number}): the order is restored by the payment`,
      );
    }
    if (order.kustom_order_id && order.kustom_order_id !== kustomOrderId) {
      this.logger.warn(
        `Kustom push for order ${order.id} names checkout ${kustomOrderId} but we hold ${order.kustom_order_id}`,
      );
      throw new NotFoundException();
    }

    const ctx = await this.loadStoreContext(order.store_id);
    const creds = ctx ? await this.credentialsFor(ctx.creator) : null;
    if (!creds) {
      // Without credentials the push cannot be verified. Fail so Kustom keeps
      // retrying (48h) — the creator may restore the settings meanwhile.
      this.logger.error(
        `Kustom push for order ${order.id}: store credentials missing`,
      );
      throw new ServiceUnavailableException('Kustom credentials unavailable');
    }

    try {
      await this.processCompletedCheckout(
        order,
        new KustomClient(creds),
        kustomOrderId,
      );
    } catch (err) {
      throw this.toHttpException(err, 'process the push notification');
    }
    return { received: true };
  }

  // ── Validation (Kustom → us, before the purchase is approved) ───────────

  /**
   * Must answer within 3 s, so this is database-only: it never calls Kustom.
   * The posted body is only used for the amount comparison — approving it
   * does not mark anything paid; that still needs the verified push/confirm.
   */
  async handleValidation(
    orderId: string | undefined,
    token: string | undefined,
    body: unknown,
  ): Promise<{ ok: true } | { ok: false; redirectUrl: string }> {
    const { storefrontBase } = this.urls();
    // Send the customer back to the origin they shopped on (custom domain or
    // store subdomain) so their session is still there.
    // The Kustom page (not the cart checkout page, whose cart is already
    // emptied by order creation) reads `error` and reloads the session so the
    // customer can retry, or shows why the order is no longer payable.
    // With the markets app the order remembers the exact host (D1); that
    // wins over the store's legacy custom domain.
    // Without one, the store's public host (default market primary with the
    // app on, legacy custom domain with it off) — resolved only on reject
    // so the accepted path stays a single order + store read.
    const reject = async (
      store?: { id: string; slug: string; custom_domain: string | null } | null,
      hostname?: string | null,
    ) => ({
      ok: false as const,
      redirectUrl: store
        ? `${resolveStoreBase(storefrontBase, store.slug, hostname ?? (await this.publicHostOf(store)))}/checkout/kustom?orderId=${encodeURIComponent(orderId ?? '')}&error=kustom_validation`
        : `${storefrontBase.replace(/\/$/, '')}/?error=kustom_validation`,
    });
    if (!orderId || !token) return reject();

    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        total: true,
        currency: true,
        payment_status: true,
        payment_method: true,
        kustom_order_id: true,
        kustom_push_token: true,
        store_id: true,
        hostname: true,
        market_id: true,
      },
    });
    if (
      !order ||
      order.payment_method !== PaymentMethod.KUSTOM ||
      !this.safeTokenEqual(order.kustom_push_token, token)
    ) {
      return reject();
    }

    const store = order.store_id
      ? await this.prisma.store.findUnique({
          where: { id: order.store_id },
          select: {
            id: true,
            slug: true,
            custom_domain: true,
            is_active: true,
          },
        })
      : null;
    if (!store?.is_active) return reject(store, order.hostname);
    if (order.payment_status !== 'awaiting_payment')
      return reject(store, order.hostname);
    // M157: the order's market (any status; cached read) no longer allows
    // Kustom. Push, confirmation, capture and refund are not gated.
    if (order.market_id) {
      const market = await this.markets.byId(store.id, order.market_id);
      if (!marketAllowsMethod(market, 'kustom')) {
        this.logger.warn(
          `Kustom validation rejected for order ${order.id}: its market no longer allows Kustom`,
        );
        return reject(store, order.hostname);
      }
    }

    const b = (body && typeof body === 'object' ? body : {}) as {
      order_id?: unknown;
      order_amount?: unknown;
      purchase_currency?: unknown;
      merchant_reference1?: unknown;
    };
    if (
      typeof b.order_amount !== 'number' ||
      b.order_amount !== expectedKustomAmount(order)
    ) {
      this.logger.warn(
        `Kustom validation rejected for order ${order.id}: amount ${String(b.order_amount)} != ${expectedKustomAmount(order)}`,
      );
      return reject(store, order.hostname);
    }
    if (
      b.merchant_reference1 !== undefined &&
      b.merchant_reference1 !== order.id
    ) {
      return reject(store, order.hostname);
    }
    if (
      order.kustom_order_id &&
      typeof b.order_id === 'string' &&
      b.order_id !== order.kustom_order_id
    ) {
      return reject(store, order.hostname);
    }
    if (
      typeof b.purchase_currency === 'string' &&
      b.purchase_currency.toUpperCase() !== order.currency.toUpperCase()
    ) {
      return reject(store, order.hostname);
    }
    return { ok: true };
  }

  // ── Shared: verify with Kustom and mark paid ────────────────────────────

  /**
   * The one place an order becomes paid through Kustom. Reads the order from
   * the Order Management API, checks it is ours (merchant_reference1), is
   * authorized, and carries exactly our total in our currency — only then is
   * markOrderPaid called. Idempotent; safe for push, confirmation and session
   * to all race each other.
   */
  async processCompletedCheckout(
    order: {
      id: string;
      order_number: string;
      total: unknown;
      currency: string;
      kustom_order_id: string | null;
    },
    client: KustomClient,
    kustomOrderId: string,
  ): Promise<{ paid: boolean; changed: boolean }> {
    const live = await client.getOrder(kustomOrderId);

    // A session-first checkout was created before the order existed, so its
    // reference is the session id; accept it when that session is the one
    // this order came from.
    let viaSession = false;
    if (live.merchant_reference1 !== order.id) {
      const session =
        typeof live.merchant_reference1 === 'string'
          ? await this.prisma.kustomCheckoutSession.findFirst({
              where: { id: live.merchant_reference1, order_id: order.id },
              select: { id: true },
            })
          : null;
      if (!session) {
        await this.recordMismatch(
          order.id,
          `Kustom order ${kustomOrderId} belongs to reference ${String(live.merchant_reference1)}`,
        );
        return { paid: false, changed: false };
      }
      viaSession = true;
    }
    const status = (live.status ?? '').toUpperCase();
    if (!PAID_STATUSES.has(status)) {
      // Not (yet) authorized — e.g. CANCELLED/EXPIRED. Not a mismatch, just
      // nothing to do.
      this.logger.warn(
        `Ignoring Kustom order ${kustomOrderId} for order ${order.id}: status ${status}`,
      );
      return { paid: false, changed: false };
    }
    const expected = expectedKustomAmount(order);
    if (
      live.order_amount !== expected ||
      (live.purchase_currency ?? '').toUpperCase() !==
        order.currency.toUpperCase()
    ) {
      await this.recordMismatch(
        order.id,
        `Kustom authorized ${live.order_amount} ${String(live.purchase_currency)}, order total is ${expected} ${order.currency}`,
      );
      return { paid: false, changed: false };
    }

    if (!order.kustom_order_id) {
      await this.prisma.order.update({
        where: { id: order.id },
        data: { kustom_order_id: kustomOrderId },
      });
    }

    const result = await this.orders.markOrderPaid(
      order.id,
      undefined,
      'Kustom',
    );
    const changed = Boolean(result?.changed);

    // M191: push of the paid order to the store owner's phones. Before the
    // address sync, the invoice, the notification and the emails, so none of
    // them delays or loses it (the push only reads the number and total).
    // Behind the same `changed` guard as the emails (a replayed push /
    // confirmation never pushes twice). Fire-and-forget: never awaited,
    // never fails the payment flow.
    if (changed && result) {
      try {
        void this.orderPush
          ?.notifyOrder(order.id, 'paid_order')
          .catch(() => {});
      } catch {
        // Never surfaced.
      }
    }

    // Kustom is the truth for the delivery address and the organisation
    // details: store them before anything reads the order (the invoice
    // snapshot and the confirmation email both do).
    // Best-effort: a transient DB error here must never skip the invoice
    // or the confirmation / owner emails below.
    try {
      await this.syncShippingAddress(order.id, live);
      await this.fillCompanySnapshot(order.id, live);
      await this.syncBuyerName(order.id, live);
    } catch (err) {
      this.logger.warn(
        `Order ${order.id}: could not sync the Kustom address / organisation details: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    // Invoices app (L2: issue at authorization), before the confirmation
    // email so it can attach the invoice. Also on a replay (changed=false):
    // issuing is idempotent and heals a failed earlier attempt.
    if (result?.order) {
      await this.invoices?.onOrderPaid({
        id: order.id,
        store_id: result.order.store_id,
        payment_method: result.order.payment_method,
        payment_status: 'paid',
      });
      // Designer app: queue the print renders (enqueue only, never throws;
      // idempotent on a replayed push / confirmation).
      await this.designerTriggers?.onOrderPaid({
        id: order.id,
        store_id: result.order.store_id,
        payment_method: result.order.payment_method,
        payment_status: 'paid',
      });
    }

    if (changed && result) {
      await this.notifications.create(
        result.order.customer.user_id,
        'order_paid',
        'Payment received',
        `We received your payment for order ${result.order.order_number}.`,
        { order_id: order.id },
      );
      // Same emails Stripe's success path sends; best-effort inside MailService.
      await this.mail.dispatchOrderEmail(order.id, 'order_confirmation');
      await this.mail.dispatchOrderEmail(order.id, 'new_order_owner');
    }

    // Captured from the Kustom merchant portal already? Record it so the
    // shipped hook does not try (and fail) to capture a second time.
    if (status === 'CAPTURED') {
      await this.prisma.order.updateMany({
        where: { id: order.id, kustom_captured_at: null },
        data: { kustom_captured_at: new Date() },
      });
    }

    // Best-effort: label the Kustom order with the real order id/number so
    // the merchant portal shows it instead of the session id. Later reads
    // then match on order.id directly; a failure changes nothing here.
    if (viaSession) {
      try {
        await client.updateMerchantReferences(kustomOrderId, {
          merchant_reference1: order.id,
          merchant_reference2: order.order_number,
        });
      } catch (err) {
        this.logger.warn(
          `Could not update merchant references of Kustom order ${kustomOrderId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    try {
      await client.acknowledge(kustomOrderId);
    } catch (err) {
      this.logger.warn(
        `Could not acknowledge Kustom order ${kustomOrderId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    if (status !== 'CAPTURED') {
      await this.captureImmediatelyIfConfigured(order.id);
    }
    return { paid: true, changed };
  }

  /**
   * Stores set to `kustom_capture_mode = immediate` want the money taken as
   * soon as the purchase is confirmed rather than at shipment. Never throws:
   * the order is already paid, and a failed capture is retried by the
   * shipped hook or a manual click, exactly like the default mode.
   */
  private async captureImmediatelyIfConfigured(orderId: string): Promise<void> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { store_id: true, kustom_captured_at: true },
    });
    if (!order?.store_id || order.kustom_captured_at) return;
    const store = await this.prisma.store.findUnique({
      where: { id: order.store_id },
      select: { creator: { select: { kustom_capture_mode: true } } },
    });
    if (
      this.normalizeCaptureMode(store?.creator?.kustom_capture_mode) !==
      'immediate'
    ) {
      return;
    }
    try {
      await this.captureOrder(orderId, null);
      this.logger.log(`Order ${orderId}: Kustom payment captured immediately`);
    } catch (err) {
      this.logger.warn(
        `Order ${orderId}: immediate Kustom capture failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  private normalizeCaptureMode(
    value: string | null | undefined,
  ): KustomCaptureMode {
    return value === 'immediate' ? 'immediate' : 'on_shipment';
  }

  /**
   * A Kustom order that is authorized but does not match ours (wrong
   * reference, amount or currency) must never be marked paid — but it must
   * not vanish into the logs either: the money is held on the creator's
   * account. One timeline row (deduplicated) makes it visible in the order
   * views; the confirmation endpoint reports it as `mismatch`.
   */
  private async recordMismatch(orderId: string, detail: string) {
    this.logger.error(`Order ${orderId}: Kustom payment mismatch — ${detail}`);
    const note = `Kustom payment could not be matched to this order: ${detail}`;
    const existing = await this.prisma.orderTimeline.findFirst({
      where: { order_id: orderId, status: 'PAYMENT_MISMATCH', note },
      select: { id: true },
    });
    if (existing) return;
    await this.prisma.orderTimeline.create({
      data: {
        order_id: orderId,
        status: 'PAYMENT_MISMATCH',
        note,
        actor: 'system',
      },
    });
  }

  private async hasMismatch(orderId: string): Promise<boolean> {
    const row = await this.prisma.orderTimeline.findFirst({
      where: { order_id: orderId, status: 'PAYMENT_MISMATCH' },
      select: { id: true },
    });
    return Boolean(row);
  }

  /**
   * b2b app (D5 / L2): a shopper who switched to "organisation" inside the
   * iframe placed an order whose snapshot still says person. Kustom's order
   * is the truth, so the company columns are filled from it - only while
   * they are still empty, so a snapshot the checkout already wrote (with the
   * VAT number Kustom does not return) is never overwritten. Best-effort.
   */
  private async fillCompanySnapshot(
    orderId: string,
    live: KustomManagementOrder,
  ) {
    if (live.customer?.type !== 'organization') return;
    const str = (v: unknown, max: number) =>
      typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null;
    const billing = live.billing_address;
    try {
      await this.prisma.order.updateMany({
        where: { id: orderId, customer_type: null },
        data: {
          customer_type: 'COMPANY',
          company_name: str(billing?.organization_name, 200),
          org_number: str(live.customer.organization_registration_id, 32),
          vat_number: str(live.customer.vat_id, 32),
          buyer_reference: str(
            billing?.buyer_reference ?? billing?.reference,
            100,
          ),
        },
      });
    } catch (err) {
      this.logger.warn(
        `Order ${orderId}: could not store the Kustom organisation details: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * M175: the name of the person who bought, from Kustom's billing address
   * (the shopper may edit it inside the iframe). Written only when Kustom
   * reports one and it differs, so a replay is a no-op. Best-effort.
   */
  private async syncBuyerName(orderId: string, live: KustomManagementOrder) {
    const buyerName = kustomBuyerName(
      live.billing_address,
      live.shipping_address,
    );
    if (!buyerName) return;
    try {
      await this.prisma.order.updateMany({
        // A null column does not match `not`, so it is named explicitly.
        where: {
          id: orderId,
          OR: [{ buyer_name: null }, { buyer_name: { not: buyerName } }],
        },
        data: { buyer_name: buyerName },
      });
    } catch (err) {
      this.logger.warn(
        `Order ${orderId}: could not store the Kustom buyer name: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * The customer may change the shipping address inside the Kustom iframe.
   * When it differs from the address the order was placed with, a new
   * Address row is created for the customer and the order re-pointed to it;
   * the original row is left untouched (other orders may reference it).
   */
  private async syncShippingAddress(
    orderId: string,
    live: KustomManagementOrder,
  ) {
    const remote: KustomAddress | undefined =
      live.shipping_address ?? live.billing_address;
    if (
      !remote?.street_address ||
      !remote.city ||
      !remote.postal_code ||
      !remote.country
    ) {
      return;
    }
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { customer_id: true, address: true },
    });
    if (!order) return;

    const norm = (v: string | null | undefined) =>
      (v ?? '').trim().toLowerCase();
    const fullName = [remote.given_name, remote.family_name]
      .filter(Boolean)
      .join(' ')
      .trim();
    // M175: "c/o" of the same address object the street comes from.
    const careOf = kustomCareOf(remote);
    const current = order.address;
    const same =
      norm(current.full_name) === norm(fullName || current.full_name) &&
      norm(current.line1) === norm(remote.street_address) &&
      norm(current.line2) === norm(remote.street_address2) &&
      norm(current.city) === norm(remote.city) &&
      norm(current.postal_code) === norm(remote.postal_code) &&
      norm(current.country_code) === norm(remote.country) &&
      // A changed, added or removed "c/o" is a different delivery address.
      norm(current.care_of) === norm(careOf);
    if (same) return;

    try {
      const data = {
        customer_id: order.customer_id,
        label: 'Kustom',
        full_name: fullName || current.full_name,
        line1: remote.street_address,
        line2: remote.street_address2 || null,
        city: remote.city,
        // Kustom often omits the region; the stored one still applies while
        // the postcode and country are the same.
        state:
          remote.region ||
          (norm(current.postal_code) === norm(remote.postal_code) &&
          norm(current.country_code) === norm(remote.country)
            ? current.state
            : null) ||
          null,
        postal_code: remote.postal_code,
        country_code: remote.country.toUpperCase().slice(0, 2),
        phone: remote.phone || current.phone || null,
        care_of: careOf,
        // b2b app: the company columns of the row being replaced go with
        // the new one; Kustom's shipping address does not carry them.
        company_name: current.company_name ?? null,
        org_number: current.org_number ?? null,
        buyer_reference: current.buyer_reference ?? null,
        is_default: false,
      };
      // Push and confirmation can race here; reuse an identical row written
      // by the other caller instead of stacking duplicates on the customer.
      const existing = await this.prisma.address.findFirst({
        where: {
          customer_id: data.customer_id,
          label: data.label,
          full_name: data.full_name,
          line1: data.line1,
          line2: data.line2,
          city: data.city,
          postal_code: data.postal_code,
          country_code: data.country_code,
          care_of: data.care_of,
          company_name: data.company_name,
          org_number: data.org_number,
          buyer_reference: data.buyer_reference,
        },
        select: { id: true },
      });
      const address = existing ?? (await this.prisma.address.create({ data }));
      // Only repoint while the order still references the original address,
      // so the loser of the race does not overwrite the winner's row.
      await this.prisma.order.updateMany({
        where: { id: orderId, address_id: current.id },
        data: { address_id: address.id },
      });
      this.logger.log(`Order ${orderId}: shipping address updated from Kustom`);
    } catch (err) {
      this.logger.warn(
        `Could not sync Kustom shipping address for order ${orderId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  // ── Creator settings ────────────────────────────────────────────────────

  private async creatorForUser(userId: string) {
    const creator = await this.prisma.creator.findUnique({
      where: { user_id: userId },
      select: {
        id: true,
        kustom_environment: true,
        kustom_capture_mode: true,
        ...kustomCreatorSelect,
        store: { select: { id: true, store_type: true, currency: true } },
      },
    });
    if (!creator) throw new NotFoundException('Creator profile not found');
    const platformConfig = await this.prisma.platformConfig.findFirst({
      select: { default_currency: true },
    });
    return {
      ...creator,
      storeCurrency: resolveStoreCurrency(
        creator.store,
        platformConfig?.default_currency,
      ),
    };
  }

  private toSettings(
    creator: Awaited<ReturnType<KustomService['creatorForUser']>>,
  ) {
    const supported = creator.store?.store_type === StoreType.INDEPENDENT;
    const secretConfigured = Boolean(creator.kustom_shared_secret);
    const currencySupported = isKustomCurrencySupported(creator.storeCurrency);
    return {
      supported,
      enabled: creator.kustom_enabled,
      merchant_id: creator.kustom_merchant_id || null,
      // The secret is never returned, only whether one is stored.
      secret_configured: secretConfigured,
      environment: this.normalizeEnvironment(creator.kustom_environment),
      capture_mode: this.normalizeCaptureMode(creator.kustom_capture_mode),
      currency: creator.storeCurrency,
      currency_supported: currencySupported,
      ready:
        supported &&
        currencySupported &&
        creator.kustom_enabled &&
        Boolean(creator.kustom_merchant_id) &&
        secretConfigured,
    };
  }

  async getSettings(userId: string) {
    return this.toSettings(await this.creatorForUser(userId));
  }

  async updateSettings(userId: string, dto: UpdateKustomSettingsDto) {
    const creator = await this.creatorForUser(userId);
    const data: {
      kustom_merchant_id?: string | null;
      kustom_shared_secret?: string | null;
      kustom_environment?: string;
      kustom_enabled?: boolean;
      kustom_capture_mode?: KustomCaptureMode;
    } = {};
    // Only touch provided fields; an explicit empty string clears the value.
    if (dto.merchant_id !== undefined)
      data.kustom_merchant_id = dto.merchant_id.trim() || null;
    if (dto.shared_secret !== undefined) {
      data.kustom_shared_secret = this.crypto.encrypt(dto.shared_secret.trim());
    }
    if (dto.environment !== undefined)
      data.kustom_environment = dto.environment;
    if (dto.enabled !== undefined) data.kustom_enabled = dto.enabled;
    if (dto.capture_mode !== undefined)
      data.kustom_capture_mode = dto.capture_mode;

    await this.prisma.creator.update({ where: { id: creator.id }, data });
    // The storefront caches getStore (which carries kustom_enabled) per store,
    // so the checkout would keep offering — or hiding — Kustom until the
    // cache expired. Fire-and-forget, like the store settings endpoints.
    await this.revalidation.revalidateStoreByCreatorId(creator.id);
    return this.getSettings(userId);
  }

  /**
   * Probe the stored credentials against Kustom with a read of an order that
   * cannot exist: 404 proves the credentials were accepted, 401/403 that
   * they were not.
   */
  async testSettings(
    userId: string,
  ): Promise<{ ok: boolean; message: string }> {
    const creator = await this.creatorForUser(userId);
    const creds = await this.credentialsFor(creator);
    if (!creds) {
      return {
        ok: false,
        message: 'Enter a Merchant ID and shared secret first.',
      };
    }
    const client = new KustomClient(creds);
    try {
      await client.getCheckout('00000000-0000-0000-0000-000000000000');
      return {
        ok: true,
        message: `Connected to Kustom (${creds.environment}).`,
      };
    } catch (err) {
      if (err instanceof KustomApiError) {
        if (err.status === 404) {
          return {
            ok: true,
            message: `Connected to Kustom (${creds.environment}).`,
          };
        }
        if (err.status === 401 || err.status === 403) {
          return {
            ok: false,
            message:
              'Kustom rejected these credentials. Check the Merchant ID, secret and environment.',
          };
        }
        return { ok: false, message: err.message };
      }
      return {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // ── Capture / refund (creator or admin) ─────────────────────────────────

  /**
   * Load a Kustom order for management. A creator may only touch orders of
   * their own store; foreign orders are a 404 so ids are not enumerable.
   */
  private async loadManagedOrder(orderId: string, actor: Actor | null) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        order_number: true,
        total: true,
        currency: true,
        status: true,
        payment_status: true,
        payment_method: true,
        kustom_order_id: true,
        kustom_capture_id: true,
        kustom_captured_at: true,
        store_id: true,
      },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (actor && actor.role !== UserRole.ADMIN) {
      const creator = await this.prisma.creator.findUnique({
        where: { user_id: actor.userId },
        select: { store: { select: { id: true } } },
      });
      if (!creator?.store || creator.store.id !== order.store_id) {
        throw new NotFoundException('Order not found');
      }
    }
    if (
      order.payment_method !== PaymentMethod.KUSTOM ||
      !order.kustom_order_id
    ) {
      throw new BadRequestException({
        code: 'KUSTOM_ORDER_NOT_KUSTOM',
        message: 'This order was not paid through Kustom.',
      });
    }
    return { ...order, kustom_order_id: order.kustom_order_id };
  }

  /**
   * Kustom sends no push when an authorization is cancelled (portal) or
   * expires, so our order would stay "paid, awaiting capture" forever. When
   * a live read shows the authorization gone with nothing captured, bring
   * the order to CANCELLED / payment failed. Returns the sync applied.
   */
  private async syncReleasedAuthorization(
    order: {
      id: string;
      payment_status: string | null;
      kustom_captured_at: Date | null;
    },
    live: KustomManagementOrder,
  ): Promise<'authorization_released' | null> {
    const status = (live.status ?? '').toUpperCase();
    if (PAID_STATUSES.has(status)) return null;
    if ((live.captured_amount ?? 0) > 0 || order.kustom_captured_at)
      return null;
    if (order.payment_status !== 'paid') return null;
    const result = await this.orders.markAuthorizationReleased(
      order.id,
      `Kustom authorization ${status.toLowerCase() || 'released'} before capture; no money was taken`,
    );
    if (result?.changed) {
      this.logger.warn(
        `Order ${order.id}: Kustom authorization ${status} with nothing captured — order cancelled`,
      );
      return 'authorization_released';
    }
    return null;
  }

  /**
   * Live state of the order on Kustom's side, for the dashboard: lets the
   * merchant see whether the authorization is still open, captured elsewhere
   * (portal) or gone, without exposing credentials.
   */
  async getLiveStatus(orderId: string, actor: Actor) {
    const order = await this.loadManagedOrder(orderId, actor);
    const { client } = await this.clientForStore(order.store_id);
    let live: KustomManagementOrder;
    try {
      live = await client.getOrder(order.kustom_order_id);
    } catch (err) {
      throw this.toHttpException(err, 'read the order');
    }
    const money = (minor: number | undefined) =>
      fromStripeAmount(minor ?? 0, order.currency);
    const synced = await this.syncReleasedAuthorization(order, live);
    return {
      synced,
      kustom_order_id: order.kustom_order_id,
      status: (live.status ?? '').toUpperCase(),
      fraud_status: live.fraud_status ?? null,
      currency: order.currency,
      order_amount: money(live.order_amount),
      captured_amount: money(live.captured_amount),
      refunded_amount: money(live.refunded_amount),
      remaining_authorized_amount: money(live.remaining_authorized_amount),
      expires_at: live.expires_at ?? null,
      payment_method:
        live.initial_payment_method?.description ??
        live.initial_payment_method?.type ??
        null,
      // The order keeps only the shipping address; the billing address the
      // shopper entered in the Kustom iframe is read live for the order page.
      billing_address: liveBillingAddress(live.billing_address),
      captures: (live.captures ?? []).map((c) => ({
        capture_id: c.capture_id ?? null,
        amount: money(c.captured_amount),
      })),
      refunds: (live.refunds ?? []).map((r) => ({
        refund_id: r.refund_id ?? null,
        amount: money(r.refunded_amount),
      })),
    };
  }

  /** Capture the full authorized amount. Idempotent per order. */
  async captureOrder(orderId: string, actor: Actor | null = null) {
    const order = await this.loadManagedOrder(orderId, actor);
    if (order.kustom_captured_at) {
      return {
        captured: false,
        capture_id: order.kustom_capture_id ?? null,
        already_captured: true,
      };
    }
    if (order.payment_status !== 'paid') {
      throw new BadRequestException({
        code: 'KUSTOM_ORDER_NOT_AUTHORIZED',
        message:
          'The payment has not been authorized yet, so it cannot be captured.',
      });
    }

    const { client } = await this.clientForStore(order.store_id);
    const amount = expectedKustomAmount(order);
    let captureId: string | null = null;
    try {
      captureId = await client.capture(
        order.kustom_order_id,
        {
          captured_amount: amount,
          description: `Order ${order.order_number}`,
        },
        // One capture per order, so a retry after a timeout replays the same
        // key and Kustom deduplicates instead of capturing twice.
        `${order.id}:capture`,
      );
    } catch (err) {
      // Kustom refuses a second capture — it may already have been captured
      // from the merchant portal. Read the order to find out before failing.
      if (
        err instanceof KustomApiError &&
        (err.status === 403 || err.status === 409)
      ) {
        const live = await client
          .getOrder(order.kustom_order_id)
          .catch(() => null);
        if (live && (live.captured_amount ?? 0) >= amount) {
          await this.markCaptured(order.id, null, actor);
          return { captured: false, capture_id: null, already_captured: true };
        }
        // Nothing (or not enough) captured and Kustom still refuses: the
        // authorization is gone (cancelled / expired / released in the
        // portal). Say so instead of a generic error.
        if (live) {
          const status = (live.status ?? '').toUpperCase();
          const remaining = live.remaining_authorized_amount ?? 0;
          // Keep our order honest: a cancelled/expired authorization with
          // nothing captured means the customer was never charged.
          await this.syncReleasedAuthorization(order, live);
          throw new BadRequestException({
            code: 'KUSTOM_AUTHORIZATION_UNAVAILABLE',
            message: `Kustom cannot capture this order: status ${status || 'unknown'}, captured ${fromStripeAmount(live.captured_amount ?? 0, order.currency)} ${order.currency}, remaining authorized ${fromStripeAmount(remaining, order.currency)} ${order.currency}. Check the order in the Kustom portal.`,
          });
        }
      }
      throw this.toHttpException(err, 'capture the payment');
    }

    await this.markCaptured(order.id, captureId, actor);
    return { captured: true, capture_id: captureId, already_captured: false };
  }

  private async markCaptured(
    orderId: string,
    captureId: string | null,
    actor: Actor | null,
  ) {
    // Guarded: the shipped hook and a manual click can race, and the loser
    // must neither overwrite a real capture id with null nor add a second
    // timeline row.
    const flip = await this.prisma.order.updateMany({
      where: { id: orderId, kustom_captured_at: null },
      data: { kustom_capture_id: captureId, kustom_captured_at: new Date() },
    });
    if (flip.count === 0) return;
    await this.prisma.orderTimeline.create({
      data: {
        order_id: orderId,
        status: 'CAPTURED',
        note: 'Payment captured via Kustom',
        actor: actor?.userId ?? 'system',
      },
    });
  }

  /**
   * Shipped hook: capture the authorization once the goods leave. Safe for
   * any order — a no-op unless it is a paid, not-yet-captured Kustom order.
   * Never throws; a failure is logged and can be retried manually.
   */
  async captureOnShipped(orderId: string): Promise<void> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        payment_method: true,
        payment_status: true,
        kustom_order_id: true,
        kustom_captured_at: true,
      },
    });
    if (
      !order ||
      order.payment_method !== PaymentMethod.KUSTOM ||
      !order.kustom_order_id ||
      order.kustom_captured_at ||
      order.payment_status !== 'paid'
    ) {
      return;
    }
    try {
      await this.captureOrder(orderId, null);
      this.logger.log(`Order ${orderId}: Kustom payment captured on shipment`);
    } catch (err) {
      this.logger.warn(
        `Order ${orderId}: Kustom capture on shipment failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * Refund `amount` (major units; omitted = the whole order). Kustom can only
   * refund captured money, so a full refund of an uncaptured order releases
   * the authorization (cancel) instead. Our order state follows the same
   * paths the Stripe webhook uses.
   */
  async refundOrder(
    orderId: string,
    amountMajor: number | undefined,
    actor: Actor,
  ) {
    const order = await this.loadManagedOrder(orderId, actor);
    if (order.payment_status === 'refunded') {
      throw new BadRequestException({
        code: 'KUSTOM_ORDER_ALREADY_REFUNDED',
        message: 'This order is already refunded.',
      });
    }
    if (order.payment_status !== 'paid') {
      throw new BadRequestException({
        code: 'KUSTOM_ORDER_NOT_PAID',
        message: 'Only paid orders can be refunded.',
      });
    }

    const total = Number(order.total);
    const amount = amountMajor ?? total;
    if (!(amount > 0) || amount > total + 1e-6) {
      throw new BadRequestException({
        code: 'KUSTOM_REFUND_AMOUNT_INVALID',
        message: `The refund amount must be between 0 and ${total} ${order.currency}.`,
      });
    }
    const isFull = Math.abs(amount - total) < 0.005;
    const minor = toStripeAmount(amount, order.currency);
    const description = `Refund for order ${order.order_number}`;
    const { client } = await this.clientForStore(order.store_id);

    // Kustom is the ledger: bound the refund by what is actually captured
    // and not yet refunded there, so N partial refunds can never exceed the
    // capture and a capture made from the merchant portal is respected.
    let live: KustomManagementOrder;
    try {
      live = await client.getOrder(order.kustom_order_id);
    } catch (err) {
      throw this.toHttpException(err, 'read the order before refunding');
    }
    const capturedMinor = live.captured_amount ?? 0;
    const refundedMinor = live.refunded_amount ?? 0;
    const refundableMinor = capturedMinor - refundedMinor;
    const capturedOnKustom = capturedMinor > 0;

    try {
      if (!capturedOnKustom) {
        if (!isFull) {
          throw new BadRequestException({
            code: 'KUSTOM_CAPTURE_REQUIRED',
            message: 'Capture the payment before issuing a partial refund.',
          });
        }
        // Nothing captured: releasing the authorization is the refund.
        await client.cancel(order.kustom_order_id, `${order.id}:cancel`);
      } else {
        if (minor > refundableMinor) {
          throw new BadRequestException({
            code: 'KUSTOM_REFUND_EXCEEDS_CAPTURE',
            message: `Only ${fromStripeAmount(refundableMinor, order.currency)} ${order.currency} can still be refunded for this order.`,
          });
        }
        // Key = order + amount + how many refunds Kustom already holds: a
        // retry after a timeout replays the same key (deduplicated), while a
        // deliberate second refund of the same amount gets a new one.
        const refundCount = live.refunds?.length ?? 0;
        await client.refund(
          order.kustom_order_id,
          { refunded_amount: minor, description },
          `${order.id}:refund:${minor}:${refundCount}`,
        );
      }
    } catch (err) {
      if (err instanceof BadRequestException) throw err;
      throw this.toHttpException(err, 'refund the payment');
    }

    // A capture made outside our API (Kustom portal) is now known — record
    // it so the order view and the shipped hook stop treating it as open.
    if (capturedOnKustom && !order.kustom_captured_at) {
      await this.markCaptured(order.id, null, actor);
    }

    if (isFull) {
      await this.orders.markOrderRefunded(order.id, 'Kustom');
    } else {
      // Kustom's refunded_amount was read before this refund, so the
      // running total includes it (invoices app credit note).
      await this.orders.recordPartialRefund(
        order.id,
        amount,
        order.currency,
        'Kustom',
        {
          cumulativeRefunded: fromStripeAmount(
            refundedMinor + minor,
            order.currency,
          ),
          storeId: order.store_id,
        },
      );
    }
    return { refunded: true, amount };
  }
}
