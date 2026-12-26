import {
  Injectable,
  Logger,
  NotFoundException,
  ConflictException,
  BadRequestException,
  ForbiddenException,
  Optional,
} from '@nestjs/common';
import { keepOwnerSettings } from '../themes/keep-owner-css';
import { STORE_COD_MARKETPLACE_NOT_ALLOWED } from './cod-policy';
import { resolveStoreCurrency } from '../../common/money/currency.util';
import { CorsOriginService } from '../../common/cors/cors-origin.service';
import { Prisma, StoreStatus, StoreType, UserRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { sanitizeTitle } from '@multi-stores/core/slug';
import { RevalidationService } from '../../common/revalidation/revalidation.service';
import { OrdersService } from '../orders/orders.service';
import { StoreAppsService } from '../store-apps/store-apps.service';
import { MarketsService } from '../markets/markets.service';
import { MarketsContextService } from '../markets/markets-context.service';
import { toMarketRoute } from '../markets/market-context';
import type { StoreByDomainResponse } from '../markets/market.types';
import { assertNotReviewPrimaryLocale } from '../markets/review-locale';
import { RedirectsService } from '../redirects/redirects.service';
import { isReservedDomain } from '../../common/domains/reserved-hosts';
import { isReservedStoreSlug } from '../../common/slug/reserved-store-slugs';
import {
  localSlugVerdict,
  normalizeStoreSlug,
  type SlugAvailability,
} from './slug-availability';
import { StoreLifecycleService } from './store-lifecycle.service';
import { CryptoService } from '../../common/crypto/crypto.service';
import {
  WITH_CAPI_TOKEN,
  ownerStorePayload,
  publicStoreRow,
} from './store-secrets';
import { stripBrandFromThemeConfig } from './theme-config';
import { loadStorefrontHosts, type StorefrontHosts } from './storefront-hosts';
import {
  assertExternalSiteNotPlatformHost,
  assertExternalSiteNotStoreHost,
} from './external-site-hosts';
import {
  changedExternalFields,
  changedExternalUrlKeys,
  normalizeCheckoutSettingsInput,
  readStoredCheckoutSettings,
  withStoredCheckoutSettings,
} from './checkout-settings';
import { validateMerchantPolicies } from './merchant-policies';
import { swapStoreImageAltsForPrimary } from '../../common/catalog/image-alt-translations';
import { ReauthService } from '../security/reauth.service';
import { SecurityAuditService } from '../security/security-audit.service';
import type { RequestMeta } from '../security/request-meta';
import { sanitizeCreatorHtml } from '../../common/html/creator-html';
import {
  CreateStoreDto,
  UpdateStoreDto,
  AdminUpdateStoreDto,
  UpdateThemeDto,
  UpdateThemeSelectionDto,
  UpdateLanguageDto,
} from './dto/store.dto';

// While the markets app is on, hostnames are managed per market (Markets
// page); the legacy custom_domain field is read-only there.
const STORE_CUSTOM_DOMAIN_MANAGED_BY_MARKETS = {
  code: 'STORE_CUSTOM_DOMAIN_MANAGED_BY_MARKETS',
  message: 'Domains are managed in Markets while the markets app is enabled.',
};

/**
 * A rename may not move a store onto a platform-reserved address (admin,
 * api, login, ...), the same rule as create. A store that already has such a
 * slug (created before the list existed) keeps it.
 */
function assertSlugNotReserved(slug: string, currentSlug?: string | null) {
  if (slug === currentSlug) return;
  if (isReservedStoreSlug(slug))
    throw new BadRequestException({
      code: 'STORE_SLUG_RESERVED',
      message: 'This store address is reserved by the platform',
    });
}

/** Same cap as the dashboard field and the storefront sanitizer. */
const CUSTOM_CSS_MAX_LENGTH = 20000;

@Injectable()
export class StoresService {
  private readonly logger = new Logger(StoresService.name);

  constructor(
    private prisma: PrismaService,
    private readonly revalidation: RevalidationService,
    private readonly ordersService: OrdersService,
    private readonly storeApps: StoreAppsService,
    private readonly markets: MarketsService,
    private readonly marketsContext: MarketsContextService,
    // M4.4 D17 / M5 B18: required (StoresModule imports RedirectsModule).
    private readonly redirects: RedirectsService,
    // Optional so lean unit wiring stays valid; StoresModule imports CorsModule.
    @Optional() private readonly corsOrigins?: CorsOriginService,
    // Store lifecycle (status, checklist); optional for the same reason.
    @Optional() private readonly lifecycle?: StoreLifecycleService,
    // Encrypts the Meta Conversions API token. CryptoModule is global;
    // optional and trailing so positional spec constructors stay valid.
    @Optional() private readonly crypto?: CryptoService,
    // Headless booking P3: step-up + audit for the external return URLs.
    // SecurityModule is global; optional/trailing for positional specs, and
    // a change that needs them fails closed when they are not wired.
    @Optional() private readonly reauth?: ReauthService,
    @Optional() private readonly securityAudit?: SecurityAuditService,
  ) {}

  /** Encrypts a secret store setting for storage (never stored in clear). */
  private readonly encryptSecret = (plain: string): string => {
    const encrypted = this.crypto?.encrypt(plain);
    if (!encrypted) throw new Error('CryptoService is not wired');
    return encrypted;
  };

  /**
   * Owner / admin store payload plus `effective_currency`: the currency the
   * store's orders are really priced in (resolveStoreCurrency). `currency`
   * stays the raw row value, which only an INDEPENDENT store edits; a
   * MARKETPLACE row may hold a stale one while its orders use the platform
   * currency, so the dashboard formats money in the effective value.
   */
  private async withEffectiveCurrency<
    T extends { store_type?: string | null; currency?: string | null },
  >(payload: T): Promise<T & { effective_currency: string }> {
    // Lean unit doubles carry no platformConfig delegate; the real client
    // always does.
    const delegate = (this.prisma as Partial<PrismaService>).platformConfig;
    const platform = await delegate?.findFirst({
      select: { default_currency: true },
    });
    return {
      ...payload,
      effective_currency: resolveStoreCurrency(
        payload,
        platform?.default_currency,
      ),
    };
  }

  private lifecycleOrThrow(): StoreLifecycleService {
    if (!this.lifecycle) {
      throw new Error('StoreLifecycleService is not wired');
    }
    return this.lifecycle;
  }

  /**
   * GET /stores/slug-available?slug= (creator): the same rules as `create`
   * (WP normalisation, pattern, reserved list, existing store) without
   * creating anything. Says only taken / reserved / invalid / free; nothing
   * about whose store it is or its status.
   */
  async slugAvailability(raw: string): Promise<SlugAvailability> {
    const slug = String(raw ?? '');
    const normalized = normalizeStoreSlug(slug);
    const local = localSlugVerdict(normalized);
    if (local) return { slug, normalized, available: false, reason: local };
    const existing = await this.prisma.store.findUnique({
      where: { slug: normalized },
      select: { id: true },
    });
    if (existing)
      return { slug, normalized, available: false, reason: 'taken' };
    return { slug, normalized, available: true };
  }

  async create(userId: string, dto: CreateStoreDto) {
    const creator = await this.prisma.creator.findUnique({
      where: { user_id: userId },
    });
    if (!creator)
      throw new NotFoundException({
        code: 'STORE_CREATOR_PROFILE_NOT_FOUND',
        message: 'Creator profile not found',
      });

    if (isReservedStoreSlug(dto.slug))
      throw new BadRequestException({
        code: 'STORE_SLUG_RESERVED',
        message: 'This store address is reserved by the platform',
      });

    const existing = await this.prisma.store.findUnique({
      where: { slug: dto.slug },
    });
    if (existing)
      throw new ConflictException({
        code: 'STORE_SLUG_TAKEN',
        message: 'Store slug already taken',
      });

    const { primary_locale, secondary_locales, ...storeData } = dto;
    // Store type: explicit, else from the sign-up card (onboarding profile).
    const profile = (creator.onboarding_profile ?? {}) as {
      account_kind?: string;
    };
    const store_type =
      storeData.store_type ??
      (profile.account_kind === 'marketplace'
        ? StoreType.MARKETPLACE
        : StoreType.INDEPENDENT);
    // Seeded page slugs go through the same WP rule as every page slug (a
    // new store has no pages yet, so they are unique as they are).
    const seedSlug = (slug: string) =>
      sanitizeTitle(slug, { locale: primary_locale || 'en' });

    const store = await this.prisma.store.create({
      data: {
        creator_id: creator.id,
        ...storeData,
        store_type,
        // New stores start as DRAFT (coming soon); is_active is derived.
        status: StoreStatus.DRAFT,
        is_active: false,
        ...(storeData.description !== undefined && {
          description: sanitizeCreatorHtml(storeData.description),
        }),
        language_config: {
          create: {
            primary_locale: primary_locale || 'en',
            secondary_locales: secondary_locales || [],
          },
        },
        // Automatically create the mandatory static pages
        static_pages: {
          create: [
            {
              type: 'ABOUT',
              slug: seedSlug('about'),
              is_required: true,
              sort_order: 1,
              status: 'DRAFT',
            },
            {
              type: 'CONTACT',
              slug: seedSlug('contact'),
              is_required: true,
              sort_order: 2,
              status: 'DRAFT',
            },
            {
              type: 'PRIVACY_POLICY',
              slug: seedSlug('privacy-policy'),
              is_required: true,
              sort_order: 3,
              status: 'DRAFT',
            },
            {
              type: 'TERMS',
              slug: seedSlug('terms'),
              is_required: true,
              sort_order: 4,
              status: 'DRAFT',
            },
            {
              type: 'SHIPPING_POLICY',
              slug: seedSlug('shipping-policy'),
              is_required: true,
              sort_order: 5,
              status: 'DRAFT',
            },
            {
              type: 'RETURN_POLICY',
              slug: seedSlug('return-policy'),
              is_required: true,
              sort_order: 6,
              status: 'DRAFT',
            },
          ],
        },
      },
      include: {
        language_config: true,
        static_pages: true,
        creator: { select: { display_name: true, avatar_url: true } },
      },
    });

    // Every store carries a default market (inert until the markets app is
    // enabled), created from the language config + store currency.
    await this.markets.ensureDefaultMarket(store.id);

    return ownerStorePayload(store);
  }

  /** Id of the signed-in creator's store (404 when they have none). */
  async findStoreIdByCreatorUser(userId: string): Promise<string> {
    const store = await this.prisma.store.findFirst({
      where: { creator: { user_id: userId } },
      select: { id: true },
    });
    if (!store)
      throw new NotFoundException({
        code: 'STORE_NOT_FOUND',
        message: 'Store not found',
      });
    return store.id;
  }

  async findByCreator(userId: string) {
    const creator = await this.prisma.creator.findUnique({
      where: { user_id: userId },
    });
    if (!creator)
      throw new NotFoundException({
        code: 'STORE_CREATOR_NOT_FOUND',
        message: 'Creator not found',
      });

    const store = await this.prisma.store.findUnique({
      where: { creator_id: creator.id },
      include: {
        language_config: true,
        static_pages: { include: { translations: true } },
        creator: {
          select: { display_name: true, avatar_url: true, bio: true },
        },
      },
      omit: WITH_CAPI_TOKEN,
    });
    if (!store)
      throw new NotFoundException({
        code: 'STORE_NOT_FOUND',
        message: 'Store not found',
      });
    const golive_checklist = this.lifecycle
      ? await this.lifecycle.checklist(store.id)
      : undefined;
    // The token itself never leaves: the owner gets `meta_capi_token_set`.
    return {
      ...(await this.withEffectiveCurrency(ownerStorePayload(store))),
      ...(await this.storefrontHostsOf(store)),
      ...(golive_checklist ? { golive_checklist } : {}),
    };
  }

  /**
   * Public host + every served host of a store, for dashboard links. A market
   * store's legacy custom_domain may be a retired host, so the default
   * market's primary domain wins over it (see storefront-hosts.ts).
   */
  private storefrontHostsOf(store: {
    id: string;
    custom_domain: string | null;
  }): Promise<StorefrontHosts> {
    return loadStorefrontHosts(
      { prisma: this.prisma, storeApps: this.storeApps },
      store,
    );
  }

  async findBySlug(slug: string) {
    const store = await this.prisma.store.findUnique({
      where: { slug },
      include: {
        language_config: true,
        static_pages: {
          where: { status: 'PUBLISHED' },
          include: { translations: true },
        },
        creator: {
          select: {
            display_name: true,
            avatar_url: true,
            bio: true,
            cover_url: true,
          },
        },
      },
    });
    if (!store)
      throw new NotFoundException({
        code: 'STORE_NOT_FOUND',
        message: 'Store not found',
      });
    // Public endpoint: no server-side tracking column travels.
    return publicStoreRow(store);
  }

  // Lightweight lookup used by the storefront proxy to resolve a custom CNAME
  // (e.g. shop.merchant.com) to its store slug. Returns only the slug so the
  // proxy can rewrite without pulling the full store payload — plus, for a
  // store with the markets app on, the market the host belongs to
  // (M1-DESIGN §3.2; market/markets are absent otherwise).
  async findSlugByCustomDomain(host: string): Promise<StoreByDomainResponse> {
    const res = await this.lookupCustomDomain(host);
    // M4.4 D17: `redirects_version` only when the store has active redirects
    // (cached per store); every other answer is byte-identical.
    const version = await this.redirects.versionFor(res.storeId);
    return version ? { ...res.body, redirects_version: version } : res.body;
  }

  private async lookupCustomDomain(
    host: string,
  ): Promise<{ storeId: string; body: StoreByDomainResponse }> {
    const normalized = host.trim().toLowerCase().split(':')[0];
    const notFound = () =>
      new NotFoundException({
        code: 'STORE_NOT_FOUND',
        message: 'Store not found',
      });

    // StoreDomain first. A row exists for every migrated custom_domain, so
    // with the app OFF the host is honoured only when it still equals the
    // legacy column (today's semantics); with the app ON the row must be
    // ACTIVE and its market LIVE. A row that is not servable falls through
    // to the legacy lookup below rather than blocking the host.
    const domain = await this.marketsContext.byHostname(normalized);
    if (domain && domain.store.is_active) {
      const defaultMarket = await this.marketsContext.resolve(domain.store_id);
      if (defaultMarket) {
        if (domain.status === 'ACTIVE' && domain.market.status === 'LIVE') {
          const market = await this.marketsContext.resolve(
            domain.store_id,
            domain.market.key,
          );
          const markets =
            (await this.marketsContext.listLive(domain.store_id)) ?? [];
          return {
            storeId: domain.store_id,
            body: {
              slug: domain.store.slug,
              ...(domain.redirect_to
                ? { redirect_to: domain.redirect_to }
                : {}),
              market: toMarketRoute(market ?? defaultMarket),
              markets,
              // M6.1: public host of a default market without its own row.
              custom_domain: domain.store.custom_domain ?? null,
            },
          };
        }
      } else if (domain.store.custom_domain?.toLowerCase() === normalized) {
        return { storeId: domain.store_id, body: { slug: domain.store.slug } };
      }
    }

    const store = await this.prisma.store.findUnique({
      where: { custom_domain: normalized },
      select: { id: true, slug: true, is_active: true },
    });
    if (!store || !store.is_active) throw notFound();
    return { storeId: store.id, body: { slug: store.slug } };
  }

  async update(userId: string, dto: UpdateStoreDto, meta?: RequestMeta) {
    const creator = await this.prisma.creator.findUnique({
      where: { user_id: userId },
    });
    if (!creator)
      throw new NotFoundException({
        code: 'STORE_CREATOR_NOT_FOUND',
        message: 'Creator not found',
      });

    if (dto.slug) {
      if (isReservedStoreSlug(dto.slug)) {
        const current = await this.prisma.store.findUnique({
          where: { creator_id: creator.id },
          select: { slug: true },
        });
        assertSlugNotReserved(dto.slug, current?.slug);
      }
      const conflict = await this.prisma.store.findFirst({
        where: { slug: dto.slug, creator_id: { not: creator.id } },
        select: { id: true },
      });
      if (conflict)
        throw new ConflictException({
          code: 'STORE_SLUG_TAKEN',
          message: 'Store slug already taken',
        });
    }

    const {
      is_active: toggleActive,
      current_password,
      totp_code,
      ...rest
    } = dto;
    // External return URLs (P3): a body that does not mention them keeps the
    // stored ones; the stored value is also the "before" of the change check.
    let storedCheckout: unknown = null;
    let checkoutStore: { id: string; custom_domain: string | null } | null =
      null;
    if (rest.checkout_settings !== undefined) {
      const row = await this.prisma.store.findUnique({
        where: { creator_id: creator.id },
        select: { id: true, custom_domain: true, checkout_settings: true },
      });
      storedCheckout = row?.checkout_settings ?? null;
      checkoutStore = row
        ? { id: row.id, custom_domain: row.custom_domain }
        : null;
      rest.checkout_settings = withStoredCheckoutSettings(
        rest.checkout_settings,
        storedCheckout,
      ) as UpdateStoreDto['checkout_settings'];
    }
    const data = normalizeStoreUpdate(
      rest as UpdateStoreDto,
      this.encryptSecret,
    );
    const externalChange =
      data.checkout_settings !== undefined
        ? this.externalReturnChange(storedCheckout, data.checkout_settings)
        : null;

    // The external site may not be a platform host or one of this store's
    // own hosts (the focused storefront redirects to it: that would loop).
    // Checked only when the site itself is new or changed, or the focused
    // storefront ends up on: a save of any other key (the stored site is
    // carried over into every body) must keep working for existing stores.
    // Refused like every other URL rule, before any re-auth or write.
    const nextExternal = readStoredCheckoutSettings(
      data.checkout_settings === undefined ||
        data.checkout_settings === Prisma.JsonNull
        ? null
        : data.checkout_settings,
    );
    const storedExternal = readStoredCheckoutSettings(storedCheckout);
    const externalHostCheck =
      Boolean(nextExternal.external_site_url) &&
      (nextExternal.external_site_url !== storedExternal.external_site_url ||
        nextExternal.external_focus === true);
    if (externalChange && checkoutStore && externalHostCheck) {
      assertExternalSiteNotPlatformHost(
        nextExternal.external_site_url as string,
      );
      await this.assertExternalSiteIsNotOwnHost(
        data.checkout_settings,
        checkoutStore,
        data.custom_domain,
      );
    }

    // A new or changed external site URL is an open-redirect target: the
    // owner confirms with the password (+ 2FA code when on) first,
    // before any other part of the update (e.g. the is_active toggle) runs.
    const actor = externalChange
      ? await this.verifyExternalReturnChange(
          userId,
          externalChange,
          { current_password, totp_code },
          meta,
        )
      : null;

    // "Store active" toggle: LIVE↔PAUSED through the lifecycle service only
    // (409 STORE_STATUS_TRANSITION otherwise); the column itself is derived.
    if (toggleActive !== undefined) {
      const current = await this.prisma.store.findUnique({
        where: { creator_id: creator.id },
        select: { id: true },
      });
      if (!current)
        throw new NotFoundException({
          code: 'STORE_NOT_FOUND',
          message: 'Store not found',
        });
      await this.lifecycleOrThrow().toggleActive(current.id, toggleActive);
    }

    // Only an independent store owns its presentment currency: it charges on
    // the creator's own connected account. A marketplace order is charged on
    // the platform account and split with transfers, so its currency has to
    // stay the platform's.
    if (data.currency) {
      const current = await this.prisma.store.findUnique({
        where: { creator_id: creator.id },
        select: { store_type: true },
      });
      if (current?.store_type !== StoreType.INDEPENDENT) {
        throw new BadRequestException({
          code: 'STORE_CURRENCY_MARKETPLACE_ONLY',
          message:
            'Only independent stores can set their own currency. Marketplace stores use the platform currency.',
        });
      }
    }

    // Cash on delivery is for independent stores only (cod-policy.ts).
    // Switching it off is always accepted.
    if (data.cod_enabled === true) {
      const current = await this.prisma.store.findUnique({
        where: { creator_id: creator.id },
        select: { store_type: true },
      });
      if (current?.store_type !== StoreType.INDEPENDENT) {
        throw new BadRequestException(STORE_COD_MARKETPLACE_NOT_ALLOWED);
      }
    }

    const own = await this.prisma.store.findUnique({
      where: { creator_id: creator.id },
      select: { id: true, slug: true, custom_domain: true },
    });
    if (
      data.custom_domain !== undefined &&
      own &&
      (await this.storeApps.isEnabled(own.id, 'markets'))
    ) {
      throw new BadRequestException(STORE_CUSTOM_DOMAIN_MANAGED_BY_MARKETS);
    }

    if (data.custom_domain) {
      if (isReservedDomain(data.custom_domain)) {
        throw new BadRequestException({
          code: 'STORE_CUSTOM_DOMAIN_RESERVED',
          message: 'This domain is reserved by the platform',
        });
      }
      const conflict = await this.prisma.store.findFirst({
        where: {
          custom_domain: data.custom_domain,
          creator_id: { not: creator.id },
        },
        select: { id: true },
      });
      if (
        conflict ||
        (await this.marketHostTaken(data.custom_domain, own?.id ?? null))
      )
        throw new ConflictException({
          code: 'STORE_CUSTOM_DOMAIN_TAKEN',
          message: 'Custom domain already in use',
        });
    }

    const dropRow =
      data.custom_domain !== undefined && own
        ? await this.mirrorRowToDrop(
            own.id,
            own.custom_domain,
            data.custom_domain ?? null,
          )
        : null;

    const store = await this.runStoreUpdate(() =>
      this.updateWithMirrorDrop(
        this.prisma.store.update({
          where: { creator_id: creator.id },
          data,
          include: { language_config: true },
          omit: WITH_CAPI_TOKEN,
        }),
        own?.id ?? '',
        dropRow,
      ),
    );

    // The default market prices in the store currency (read live through
    // the markets cache), so a currency change drops the cached contexts.
    if (data.currency !== undefined) this.marketsContext.invalidate(store.id);
    if (data.custom_domain !== undefined && own) {
      this.afterCustomDomainChange(
        own.id,
        own.custom_domain,
        data.custom_domain ?? null,
      );
    }

    if (externalChange && actor) {
      await this.recordExternalReturnChange(
        actor,
        { id: store.id, slug: store.slug },
        externalChange,
        meta,
      );
    }

    // The external site's cache endpoint is looked up by slug from a short
    // cache: a change of the external keys or of the slug drops that cache,
    // so the send below already uses the saved endpoint.
    if (externalChange || (own?.slug && own.slug !== store.slug))
      this.revalidation.forgetExternalRevalidateTargets();

    // A slug rename: the entries cached under the old slug must go too.
    if (own?.slug && own.slug !== store.slug)
      await this.revalidation.revalidateStoreBySlug(own.slug);
    await this.revalidation.revalidateStoreBySlug(store.slug);

    return this.withEffectiveCurrency(ownerStorePayload(store));
  }

  /**
   * The external-site keys an update changes (P3), or null when none: the
   * two URLs and the focused storefront switch (`external_focus`).
   * `requiresReauth` is true when a site URL is set or replaced; clearing it,
   * only touching return_url, or turning the focused storefront on or off
   * (the site URL already asked for the password) is audited without a
   * password prompt.
   */
  private externalReturnChange(
    stored: unknown,
    next: unknown,
  ): { fields: string[]; requiresReauth: boolean } | null {
    const before = readStoredCheckoutSettings(stored);
    const after = readStoredCheckoutSettings(
      next === Prisma.JsonNull ? null : next,
    );
    const fields = changedExternalFields(before, after);
    if (!fields.length) return null;
    return {
      fields,
      requiresReauth:
        changedExternalUrlKeys(before, after).includes('external_site_url') &&
        after.external_site_url !== null,
    };
  }

  /**
   * Refuses (`store_host_not_allowed`) an external site whose host, or its
   * `www.` twin, serves this very store: the custom domain (the one this
   * update sets, else the stored one) and the live market domains.
   */
  private async assertExternalSiteIsNotOwnHost(
    next: unknown,
    store: { id: string; custom_domain: string | null },
    nextCustomDomain: string | null | undefined,
  ): Promise<void> {
    const site = readStoredCheckoutSettings(
      next === Prisma.JsonNull ? null : next,
    ).external_site_url;
    if (!site) return;
    const customDomain =
      nextCustomDomain !== undefined ? nextCustomDomain : store.custom_domain;
    const { storefront_hosts } = await loadStorefrontHosts(
      { prisma: this.prisma, storeApps: this.storeApps },
      { id: store.id, custom_domain: customDomain },
    );
    assertExternalSiteNotStoreHost(site, [
      ...storefront_hosts,
      ...(store.custom_domain ? [store.custom_domain] : []),
    ]);
  }

  private async verifyExternalReturnChange(
    userId: string,
    change: { requiresReauth: boolean },
    input: { current_password?: string; totp_code?: string },
    meta?: RequestMeta,
  ): Promise<{ id: string; email: string; role: UserRole | null }> {
    if (!this.reauth || !this.securityAudit)
      throw new Error('ReauthService / SecurityAuditService is not wired');
    if (change.requiresReauth) {
      const user = await this.reauth.verify(userId, input, {
        purpose: 'checkout.external_return.updated',
        meta,
      });
      return { id: user.id, email: user.email, role: user.role };
    }
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, role: true },
    });
    return { id: userId, email: user?.email ?? '', role: user?.role ?? null };
  }

  /** Audit row + owner alert email for an external return URL change. */
  private async recordExternalReturnChange(
    actor: { id: string; email: string; role: UserRole | null },
    store: { id: string; slug: string },
    change: { fields: string[] },
    meta?: RequestMeta,
  ): Promise<void> {
    const audit = this.securityAudit;
    if (!audit) return;
    // The store row is already saved: an audit or alert failure is logged
    // (store + field names only) and never turns the change into a 500.
    try {
      await audit.record({
        actor,
        action: 'checkout.external_return.updated',
        targetType: 'store',
        targetId: store.id,
        targetLabel: store.slug,
        fields: change.fields,
        meta,
      });
    } catch (err) {
      this.logger.error(
        `checkout.external_return.updated audit row failed for store ${store.slug} (fields: ${change.fields.join(', ')}): ${(err as Error)?.message ?? err}`,
      );
    }
    if (actor.email) {
      try {
        audit.alert(
          [actor.email],
          'external_return_changed',
          { actorEmail: actor.email, fields: change.fields, meta },
          await audit.localeFor(actor.id),
        );
      } catch (err) {
        this.logger.error(
          `external_return_changed alert failed for store ${store.slug}: ${(err as Error)?.message ?? err}`,
        );
      }
    }
  }

  /**
   * Whether another store already claims `hostname` as a market host that
   * is VERIFIED or ACTIVE (a PENDING row does not block a legacy domain).
   */
  private async marketHostTaken(
    hostname: string,
    ownStoreId: string | null,
  ): Promise<boolean> {
    const row = await this.prisma.storeDomain.findFirst({
      where: {
        hostname,
        status: { in: ['VERIFIED', 'ACTIVE'] },
        ...(ownStoreId ? { store_id: { not: ownStoreId } } : {}),
      },
      select: { id: true },
    });
    return row !== null;
  }

  /**
   * Creator self-service: detach the store's legacy external domain (e.g.
   * after its DNS was removed). Allowed with the markets app on too — the
   * Markets rule only stops a creator from SETTING the legacy field there,
   * and a dead host must always be removable. Idempotent.
   */
  async removeCustomDomain(userId: string) {
    const store = await this.prisma.store.findFirst({
      where: { creator: { user_id: userId } },
      select: { id: true, slug: true, custom_domain: true },
    });
    if (!store)
      throw new NotFoundException({
        code: 'STORE_NOT_FOUND',
        message: 'Store not found',
      });
    return this.clearCustomDomain(store);
  }

  /** Admin variant of removeCustomDomain, by creator id. */
  async adminRemoveCustomDomain(creatorId: string) {
    const store = await this.prisma.store.findUnique({
      where: { creator_id: creatorId },
      select: { id: true, slug: true, custom_domain: true },
    });
    if (!store)
      throw new NotFoundException({
        code: 'STORE_NOT_FOUND',
        message: 'Store not found',
      });
    return this.clearCustomDomain(store);
  }

  private async clearCustomDomain(store: {
    id: string;
    slug: string;
    custom_domain: string | null;
  }) {
    const previous = store.custom_domain;
    if (previous) {
      const dropRow = await this.mirrorRowToDrop(store.id, previous, null);
      await this.updateWithMirrorDrop(
        this.prisma.store.update({
          where: { id: store.id },
          data: { custom_domain: null },
        }),
        store.id,
        dropRow,
      );
      this.afterCustomDomainChange(store.id, previous, null);
      await this.revalidation.revalidateStoreBySlug(store.slug);
    }
    // Market rows (app on) are owned by the Markets page and stay; tell the
    // dashboard when one of them still serves the removed host.
    const stillServedByMarket = previous
      ? (await this.prisma.storeDomain.findFirst({
          where: {
            store_id: store.id,
            hostname: previous.toLowerCase(),
            status: 'ACTIVE',
          },
          select: { id: true },
        })) !== null
      : false;
    return {
      removed: previous !== null,
      removed_domain: previous,
      custom_domain: null,
      still_served_by_market: stillServedByMarket,
      ...(await this.storefrontHostsOf({ id: store.id, custom_domain: null })),
    };
  }

  /**
   * The StoreDomain row to delete with a legacy custom_domain change (set,
   * replace or clear), or null. With the markets app off, the row mirroring
   * the old host (backfilled by the markets migration) is inert but would
   * resurrect the host once the app is enabled, and it keeps the hostname
   * claimed against other stores, so it goes with the legacy value. With the
   * app on (or unknown), rows belong to the Markets page and are never
   * touched here.
   */
  private async mirrorRowToDrop(
    storeId: string,
    previous: string | null,
    next: string | null,
  ): Promise<string | null> {
    const prev = normalizeHost(previous);
    if (!prev || prev === normalizeHost(next)) return null;
    const marketsOn = await this.storeApps
      .isEnabled(storeId, 'markets')
      .catch(() => true);
    return marketsOn ? null : prev;
  }

  /**
   * Runs the store update and the mirror-row delete in one transaction, so a
   * failed delete cannot leave an orphan row behind a cleared column (a
   * retry would see no previous domain and never clean it up).
   */
  private async updateWithMirrorDrop<T>(
    update: Prisma.PrismaPromise<T>,
    storeId: string,
    dropHostname: string | null,
  ): Promise<T> {
    if (!dropHostname) return update;
    const [updated] = await this.prisma.$transaction([
      update,
      this.prisma.storeDomain.deleteMany({
        where: { store_id: storeId, hostname: dropHostname },
      }),
    ]);
    return updated;
  }

  /**
   * Cache side effects of a legacy custom_domain change. Best effort: the
   * column is already saved, so a cache failure must not fail the request.
   */
  private afterCustomDomainChange(
    storeId: string,
    previous: string | null,
    next: string | null,
  ): void {
    const prev = normalizeHost(previous);
    const nxt = normalizeHost(next);
    if (prev === nxt) return;
    try {
      // The default market's public host may have been this legacy value.
      this.marketsContext.invalidate(storeId);
      // Drop a cached "allowed" for the old host and a cached "denied" for
      // the new one.
      if (prev) this.corsOrigins?.forget(prev);
      if (nxt) this.corsOrigins?.forget(nxt);
    } catch (err) {
      this.logger.warn(
        `Custom-domain cache invalidation failed for store ${storeId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  async findByCreatorId(creatorId: string) {
    const store = await this.prisma.store.findUnique({
      where: { creator_id: creatorId },
      include: {
        language_config: true,
        creator: { select: { display_name: true, avatar_url: true } },
      },
      omit: WITH_CAPI_TOKEN,
    });
    if (!store)
      throw new NotFoundException({
        code: 'STORE_NOT_FOUND',
        message: 'Store not found',
      });
    return this.withEffectiveCurrency(ownerStorePayload(store));
  }

  // Admin variant: may also change store_type (creators pick it only at creation).
  async adminUpdateByCreatorId(creatorId: string, dto: AdminUpdateStoreDto) {
    const store = await this.prisma.store.findUnique({
      where: { creator_id: creatorId },
      select: {
        id: true,
        slug: true,
        store_type: true,
        custom_domain: true,
        checkout_settings: true,
      },
    });
    if (!store)
      throw new NotFoundException({
        code: 'STORE_NOT_FOUND',
        message: 'Store not found',
      });

    const typeChanged =
      Boolean(dto.store_type) && dto.store_type !== store.store_type;
    // The store's own currency only makes sense while it charges on its own
    // account. Clear it on any switch so a later flip back to INDEPENDENT
    // cannot silently re-activate a currency nobody re-confirmed — and so the
    // marketplace phase never carries a stale value.
    if (typeChanged) (dto as UpdateStoreDto).currency = '';

    if (dto.slug) {
      assertSlugNotReserved(dto.slug, store.slug);
      const conflict = await this.prisma.store.findFirst({
        where: { slug: dto.slug, id: { not: store.id } },
        select: { id: true },
      });
      if (conflict)
        throw new ConflictException({
          code: 'STORE_SLUG_TAKEN',
          message: 'Store slug already taken',
        });
    }

    const {
      is_active: toggleActive,
      current_password: _password,
      totp_code: _totp,
      ...rest
    } = dto;
    // The external return URLs (P3) need the owner's own step-up and audit;
    // the admin path keeps the stored ones and may not change them.
    const storedCheckout: unknown = store.checkout_settings ?? null;
    if (rest.checkout_settings !== undefined) {
      rest.checkout_settings = withStoredCheckoutSettings(
        rest.checkout_settings,
        storedCheckout,
      ) as UpdateStoreDto['checkout_settings'];
    }
    const data = normalizeStoreUpdate(
      rest as UpdateStoreDto,
      this.encryptSecret,
    );
    if (
      data.checkout_settings !== undefined &&
      this.externalReturnChange(storedCheckout, data.checkout_settings)
    ) {
      throw new ForbiddenException({
        code: 'CHECKOUT_EXTERNAL_URL_OWNER_ONLY',
        message: 'Only the store owner can change the external website URLs',
      });
    }
    // Admin is_active: same LIVE↔PAUSED rule; other transitions go through
    // PUT /admin/stores/:id/status.
    if (toggleActive !== undefined) {
      await this.lifecycleOrThrow().toggleActive(store.id, toggleActive);
    }

    // Same rule as the creator path: only an independent store owns its
    // currency. Judged against the type the store will have AFTER this update.
    const effectiveType = dto.store_type ?? store.store_type;
    if (data.currency && effectiveType !== StoreType.INDEPENDENT) {
      throw new BadRequestException({
        code: 'STORE_CURRENCY_MARKETPLACE_ONLY',
        message:
          'Only independent stores can set their own currency. Marketplace stores use the platform currency.',
      });
    }

    // Cash on delivery is for independent stores only (cod-policy.ts),
    // judged against the type the store will have AFTER this update. A move
    // away from INDEPENDENT also writes the flag off, so a later move back
    // cannot silently re-activate it.
    if (effectiveType !== StoreType.INDEPENDENT) {
      if (data.cod_enabled === true) {
        throw new BadRequestException(STORE_COD_MARKETPLACE_NOT_ALLOWED);
      }
      if (typeChanged) data.cod_enabled = false;
    }

    if (
      data.custom_domain !== undefined &&
      (await this.storeApps.isEnabled(store.id, 'markets'))
    ) {
      throw new BadRequestException(STORE_CUSTOM_DOMAIN_MANAGED_BY_MARKETS);
    }

    if (data.custom_domain) {
      if (isReservedDomain(data.custom_domain)) {
        throw new BadRequestException({
          code: 'STORE_CUSTOM_DOMAIN_RESERVED',
          message: 'This domain is reserved by the platform',
        });
      }
      const conflict = await this.prisma.store.findFirst({
        where: { custom_domain: data.custom_domain, id: { not: store.id } },
        select: { id: true },
      });
      if (
        conflict ||
        (await this.marketHostTaken(data.custom_domain, store.id))
      )
        throw new ConflictException({
          code: 'STORE_CUSTOM_DOMAIN_TAKEN',
          message: 'Custom domain already in use',
        });
    }

    const dropRow =
      data.custom_domain !== undefined
        ? await this.mirrorRowToDrop(
            store.id,
            store.custom_domain,
            data.custom_domain ?? null,
          )
        : null;
    const updated = await this.runStoreUpdate(() =>
      this.updateWithMirrorDrop(
        this.prisma.store.update({
          where: { id: store.id },
          data,
          include: { language_config: true },
          omit: WITH_CAPI_TOKEN,
        }),
        store.id,
        dropRow,
      ),
    );

    if (data.currency !== undefined) this.marketsContext.invalidate(store.id);
    if (data.custom_domain !== undefined) {
      this.afterCustomDomainChange(
        store.id,
        store.custom_domain,
        data.custom_domain ?? null,
      );
    }

    // The commission split of an unpaid order is derived from the store type
    // at payment time — but COD orders are never "paid" through Stripe, so
    // without this sweep they would keep the old model's split forever.
    // Paid orders are settled history and are never touched (the recompute
    // itself refuses them).
    if (typeChanged) {
      const unpaid = await this.prisma.order.findMany({
        where: {
          store_id: store.id,
          payment_status: { not: 'paid' },
          deleted_at: null,
        },
        select: { id: true },
      });
      for (const order of unpaid) {
        try {
          await this.ordersService.recomputeCommissionForOrder(order.id);
        } catch (err) {
          this.logger.warn(
            `Store type switch: commission recompute failed for order ${order.id}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
      // Apps that need an independent store are switched off on a move away
      // from INDEPENDENT; nothing changes on the way back. The store row is
      // already updated, so a failure here is logged rather than surfaced.
      try {
        await this.storeApps.onStoreTypeChanged(
          store.id,
          dto.store_type as StoreType,
        );
      } catch (err) {
        this.logger.warn(
          `Store type switch: failed to sync store apps: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    // A slug rename: the entries cached under the old slug must go too
    // (and the by-slug cache of external site endpoints).
    if (store.slug && store.slug !== updated.slug) {
      this.revalidation.forgetExternalRevalidateTargets();
      await this.revalidation.revalidateStoreBySlug(store.slug);
    }
    await this.revalidation.revalidateStoreBySlug(updated.slug);

    return this.withEffectiveCurrency(ownerStorePayload(updated));
  }

  async updateTheme(userId: string, dto: UpdateThemeDto) {
    const creator = await this.prisma.creator.findUnique({
      where: { user_id: userId },
    });
    if (!creator)
      throw new NotFoundException({
        code: 'STORE_CREATOR_NOT_FOUND',
        message: 'Creator not found',
      });

    const store = await this.prisma.store.update({
      where: { creator_id: creator.id },
      data: { theme_config: dto.theme_config },
      omit: WITH_CAPI_TOKEN,
    });

    await this.revalidation.revalidateStoreBySlug(store.slug);

    return ownerStorePayload(store);
  }

  async updateThemeSelection(userId: string, dto: UpdateThemeSelectionDto) {
    const creator = await this.prisma.creator.findUnique({
      where: { user_id: userId },
    });
    if (!creator)
      throw new NotFoundException({
        code: 'STORE_CREATOR_NOT_FOUND',
        message: 'Creator not found',
      });

    const data: {
      theme_key?: string;
      theme_customizations?: Record<string, any>;
      theme_config?: Record<string, any>;
    } = {};
    if (dto.theme_key !== undefined) data.theme_key = dto.theme_key;
    if (dto.theme_customizations !== undefined) {
      // Store-wide custom CSS rides in this object; the dashboard caps it at
      // 20000 characters and the storefront sanitizes it, but a direct API
      // call must not be able to store anything else or anything bigger.
      const css = (dto.theme_customizations as { customCss?: unknown } | null)
        ?.customCss;
      if (
        css !== undefined &&
        (typeof css !== 'string' || css.length > CUSTOM_CSS_MAX_LENGTH)
      ) {
        throw new BadRequestException({
          code: 'STORE_CUSTOM_CSS_INVALID',
          message: `customCss must be a string of at most ${CUSTOM_CSS_MAX_LENGTH} characters`,
        });
      }
      data.theme_customizations = dto.theme_customizations;
    }

    // Applying a theme as a fresh preset: drop token overrides and strip brand
    // fields from theme_config so the chosen theme's colours/fonts take effect,
    // while keeping non-brand config (socials, contact, SEO, translations, header).
    if (dto.reset_customizations) {
      const store = await this.prisma.store.findUnique({
        where: { creator_id: creator.id },
      });
      // Token overrides go; the owner's custom CSS (content) and the store's
      // behaviour settings (motion, product.card) stay.
      data.theme_customizations = keepOwnerSettings(
        store?.theme_customizations,
      );
      data.theme_config = stripBrandFromThemeConfig(store?.theme_config);
    }

    const store = await this.prisma.store.update({
      where: { creator_id: creator.id },
      data,
      omit: WITH_CAPI_TOKEN,
    });

    await this.revalidation.revalidateStoreBySlug(store.slug);

    return ownerStorePayload(store);
  }

  // Creator-triggered manual cache flush from the dashboard. Reuses the same
  // revalidation path as automatic triggers, scoped to the caller's own store.
  async flushCache(
    userId: string,
  ): Promise<{ flushed: boolean; slug: string }> {
    const creator = await this.prisma.creator.findUnique({
      where: { user_id: userId },
    });
    if (!creator)
      throw new NotFoundException({
        code: 'STORE_CREATOR_NOT_FOUND',
        message: 'Creator not found',
      });

    const store = await this.prisma.store.findUnique({
      where: { creator_id: creator.id },
      select: { slug: true },
    });
    if (!store)
      throw new NotFoundException({
        code: 'STORE_NOT_FOUND',
        message: 'Store not found',
      });

    // Not debounced: the answer means the storefront was told.
    await this.revalidation.revalidateStoreBySlugNow(store.slug);
    return { flushed: true, slug: store.slug };
  }

  // Wraps Prisma.store.update so a unique-constraint race (P2002) on slug or
  // custom_domain is surfaced as a clean ConflictException instead of a 500.
  // The pre-flight findFirst checks above narrow the common case, but two
  // concurrent updates can still slip past them and hit the DB constraint.
  private async runStoreUpdate<T>(op: () => Promise<T>): Promise<T> {
    try {
      return await op();
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        const target = Array.isArray(err.meta?.target)
          ? (err.meta?.target as string[]).join(',')
          : typeof err.meta?.target === 'string'
            ? err.meta.target
            : '';
        const isDomain = target.includes('custom_domain');
        throw new ConflictException({
          code: isDomain ? 'STORE_CUSTOM_DOMAIN_TAKEN' : 'STORE_SLUG_TAKEN',
          message: isDomain
            ? 'Custom domain already in use'
            : 'Store slug already taken',
        });
      }
      throw err;
    }
  }

  /**
   * PUT /stores/my/merchant-policies (M170 C): handling time + return
   * policies of the caller's own store, validated by merchant-policies.ts
   * (400 MERCHANT_POLICIES_INVALID with `fields`). Nothing configured is
   * stored as SQL NULL. The product shipping-rates read (structured data) is
   * cached on the store tag, hence the revalidation.
   */
  async updateMerchantPolicies(userId: string, body: unknown) {
    const storeId = await this.findStoreIdByCreatorUser(userId);
    const value = validateMerchantPolicies(body);
    const updated = await this.prisma.store.update({
      where: { id: storeId },
      data: {
        merchant_policies: value
          ? (value as unknown as Prisma.InputJsonObject)
          : Prisma.DbNull,
      },
      select: { id: true, merchant_policies: true },
    });
    await this.revalidation.revalidateStoreById(storeId);
    return updated;
  }

  async updateLanguages(userId: string, dto: UpdateLanguageDto) {
    // A locale in review may be a secondary language only (400 otherwise).
    assertNotReviewPrimaryLocale(dto.primary_locale);

    const creator = await this.prisma.creator.findUnique({
      where: { user_id: userId },
    });
    if (!creator)
      throw new NotFoundException({
        code: 'STORE_CREATOR_NOT_FOUND',
        message: 'Creator not found',
      });

    const store = await this.prisma.store.findUnique({
      where: { creator_id: creator.id },
    });
    if (!store)
      throw new NotFoundException({
        code: 'STORE_NOT_FOUND',
        message: 'Store not found',
      });

    // Normalize: the secondary list must never contain the primary locale,
    // duplicates, or empty values — a duplicated primary makes single-language
    // stores render language switchers and breaks translate-target lists.
    const existing = await this.prisma.storeLanguageConfig.findUnique({
      where: { store_id: store.id },
      select: { primary_locale: true },
    });
    const effectivePrimary =
      dto.primary_locale ?? existing?.primary_locale ?? 'en';
    const normalized = {
      ...dto,
      ...(dto.secondary_locales
        ? {
            secondary_locales: Array.from(
              new Set(
                dto.secondary_locales.filter(
                  (l) => l && l !== effectivePrimary,
                ),
              ),
            ),
          }
        : {}),
    };

    const config = await this.prisma.storeLanguageConfig.upsert({
      where: { store_id: store.id },
      update: normalized,
      create: { store_id: store.id, ...normalized },
    });

    // M170 A: `ProductImage.alt_text` is the alt of the primary language.
    // When that language changes, an image with an alt for the new primary
    // language swaps the two, so no text is lost or shown under the wrong
    // language. A store without a config row was on the 'en' default.
    const previousPrimary = existing?.primary_locale || 'en';
    if (previousPrimary !== config.primary_locale) {
      await swapStoreImageAltsForPrimary(
        this.prisma,
        store.id,
        previousPrimary,
        config.primary_locale,
      );
    }

    // The default market mirrors the store's locales only while the markets
    // app is off; once it is on, the Markets page owns them (L8).
    if (!(await this.storeApps.isEnabled(store.id, 'markets'))) {
      await this.markets.mirrorLanguagesIntoDefault(
        store.id,
        config.primary_locale,
        config.secondary_locales,
      );
    }

    await this.revalidation.revalidateStoreById(store.id);

    return config;
  }
}

// Convert a custom_domain submitted from the dashboard into the canonical form
// stored in DB: trimmed/lowercased, with an empty string treated as "clear it"
// so Prisma stores NULL (the @unique index disallows duplicate empty strings).
// The DTO after normalization: the JSON column takes Prisma's typed null.
type StoreUpdateData = Omit<UpdateStoreDto, 'checkout_settings'> & {
  checkout_settings?: Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput;
};

/** Lower-case hostname without a trailing dot, or null when empty. */
function normalizeHost(host: string | null | undefined): string | null {
  return host?.trim().toLowerCase().replace(/\.$/, '') || null;
}

// Exported for unit tests only.
export function normalizeStoreUpdate(
  dto: UpdateStoreDto,
  encryptSecret: (plain: string) => string,
): StoreUpdateData {
  let out: StoreUpdateData = dto as StoreUpdateData;
  // "Field was sent" must be judged by value, not hasOwnProperty: the global
  // ValidationPipe (transform: true) materializes EVERY declared DTO property
  // on the instance, so hasOwnProperty is true even for fields the client
  // never sent — which turned every partial store update (e.g. a currency-only
  // save) into a silent NULL-wipe of custom_domain, and vice versa. JSON can't
  // carry undefined, so undefined reliably means "not provided".
  if (dto.custom_domain !== undefined) {
    const raw = (dto.custom_domain ?? '').trim().toLowerCase();
    out = { ...out, custom_domain: raw || null } as StoreUpdateData;
  }
  // An empty currency means "go back to the platform default", which is NULL.
  if (dto.currency !== undefined) {
    const raw = (dto.currency ?? '').trim().toUpperCase();
    out = { ...out, currency: raw || null } as StoreUpdateData;
  }
  // The description is rendered as HTML on the storefront home page.
  if (dto.description !== undefined) {
    out = {
      ...out,
      description: sanitizeCreatorHtml(dto.description),
    } as StoreUpdateData;
  }
  // Checkout behaviour (M5.1): validated here so a bad body is a 400 with a
  // coded error; an all-default object is stored as NULL so the storefront
  // payload of such a store stays byte-identical (G0).
  if (dto.checkout_settings !== undefined) {
    const normalized = normalizeCheckoutSettingsInput(dto.checkout_settings);
    out = {
      ...out,
      checkout_settings: normalized
        ? (normalized as unknown as Prisma.InputJsonValue)
        : Prisma.JsonNull,
    };
  }
  // Tracking ids: trimmed; an empty string (or null) clears the id so the
  // storefront stops loading that tracker. GA4 and TikTok ids are stored
  // upper-cased (their canonical form); the DTO accepts either case.
  if (dto.ga4_measurement_id !== undefined) {
    const raw = (dto.ga4_measurement_id ?? '').trim().toUpperCase();
    out = { ...out, ga4_measurement_id: raw || null };
  }
  if (dto.meta_pixel_id !== undefined) {
    const raw = (dto.meta_pixel_id ?? '').trim();
    out = { ...out, meta_pixel_id: raw || null };
  }
  if (dto.tiktok_pixel_id !== undefined) {
    const raw = (dto.tiktok_pixel_id ?? '').trim().toUpperCase();
    out = { ...out, tiktok_pixel_id: raw || null };
  }
  // Clarity project ids are lower-case in Clarity's own UI and tag URL.
  if (dto.clarity_project_id !== undefined) {
    const raw = (dto.clarity_project_id ?? '').trim().toLowerCase();
    out = { ...out, clarity_project_id: raw || null };
  }
  // Google Tag Manager (M188): container ids are upper-case (GTM-XXXX). A
  // mode other than off without an id is allowed; the storefront treats it
  // as off and the dashboard warns.
  if (dto.gtm_container_id !== undefined) {
    const raw = (dto.gtm_container_id ?? '').trim().toUpperCase();
    out = { ...out, gtm_container_id: raw || null };
  }
  // null (allowed by @IsOptional) resets to off; the column is NOT NULL.
  if (dto.gtm_mode !== undefined) {
    out = { ...out, gtm_mode: dto.gtm_mode ?? 'off' };
  }
  // Meta Conversions API token: stored encrypted only. Empty / null clears
  // it; undefined (not sent) keeps the stored one.
  if (dto.meta_capi_token !== undefined) {
    const raw = (dto.meta_capi_token ?? '').trim();
    out = { ...out, meta_capi_token: raw ? encryptSecret(raw) : null };
  }
  if (dto.meta_test_event_code !== undefined) {
    const raw = (dto.meta_test_event_code ?? '').trim();
    out = { ...out, meta_test_event_code: raw || null };
  }
  return out;
}
