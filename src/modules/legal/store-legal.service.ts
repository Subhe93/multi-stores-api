import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, StaticPageType, StoreStatus, StoreType } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { RevalidationService } from '../../common/revalidation/revalidation.service';
import { sanitizeCreatorHtml } from '../../common/html/creator-html';
import {
  isUniqueViolation,
  uniqueStaticPageSlug,
  withSlugRetry,
} from '../../common/slug/wp-slug';
import { StoreAppsService } from '../store-apps/store-apps.service';
import { MarketsContextService } from '../markets/markets-context.service';
import type { MarketContext } from '../markets/market-context';
import {
  StorefrontGateService,
  type StorefrontViewer,
} from '../storefront/storefront-gate.service';
import { loadPublicHost } from '../stores/storefront-hosts';
import {
  PLATFORM_CONTACT_EMAIL,
  platformSellerDetails,
} from './platform-seller';
import {
  STORE_LEGAL_KIND,
  STORE_LEGAL_PAGE_SLUG,
  STORE_LEGAL_SLUGS,
  fillStoreTemplate,
  hasTemplate,
  isStoreLegalSlug,
  pickTemplate,
  type StoreLegalSlug,
  type StoreTemplateContext,
  type TemplateLocale,
} from './store-templates/store-templates';
import {
  loadStoreLegalRows,
  pickPageTitle,
  resolveLegalPage,
} from './store-templates/store-legal-resolver';

/** Section key of the builder's rich-text section (web theme registry). */
const RICH_TEXT_SECTION_KEY = 'rich-text';

const DEFAULT_STOREFRONT_URL = 'http://localhost:3003';

/** Store fields the legal reads need. */
const STORE_SELECT = {
  id: true,
  slug: true,
  name: true,
  status: true,
  store_type: true,
  trader_details: true,
  custom_domain: true,
  // `translations[locale].name`: the localized store name (storefront <title>).
  theme_config: true,
  // Public tracker ids: the privacy template names a vendor only when set.
  ga4_measurement_id: true,
  meta_pixel_id: true,
  tiktok_pixel_id: true,
  clarity_project_id: true,
  gtm_container_id: true,
  gtm_mode: true,
  // Whether GA4 / Meta / TikTok wait for consent (the privacy intro sentence).
  consent_required: true,
  language_config: {
    select: { primary_locale: true, secondary_locales: true },
  },
} as const satisfies Prisma.StoreSelect;

/** Tracker ids of a store (public ids, never secrets). */
type LegalTrackingIds = {
  ga4_measurement_id?: string | null;
  meta_pixel_id?: string | null;
  tiktok_pixel_id?: string | null;
  clarity_project_id?: string | null;
  /** Google Tag Manager (M188): named only while the mode is 'live'. */
  gtm_container_id?: string | null;
  gtm_mode?: string | null;
  /** false = GA4 / Meta / TikTok load without consent (Clarity never does). */
  consent_required?: boolean | null;
};

interface LegalStore extends LegalTrackingIds {
  id: string;
  slug: string;
  name: string;
  status: StoreStatus;
  store_type: StoreType;
  trader_details: unknown;
  custom_domain: string | null;
  theme_config?: unknown;
  language_config: {
    primary_locale: string;
    secondary_locales: string[];
  } | null;
}

export interface StoreLegalListRow {
  slug: StoreLegalSlug;
  title: string;
  /** MARKETPLACE stores always get 'template' (filled with Namez AB). */
  source: 'store_page' | 'template';
  /** The own page's slug (its `/{page_slug}` URL) when source='store_page'. */
  page_slug: string | null;
}

export type StoreLegalPagePayload =
  | {
      source: 'store_page';
      title: string;
      page_slug: string;
      page_system: 'v2' | 'legacy';
      updated_at: Date;
    }
  | {
      source: 'template';
      title: string;
      content: string;
      /** Locale the template is written in (after fallback). */
      locale: TemplateLocale;
      updated_at: null;
    };

export interface CreatorLegalPageRow {
  slug: StoreLegalSlug;
  kind: StaticPageType;
  title: string;
  state: 'published' | 'draft' | 'none';
  page_id: string | null;
  page_system: 'v2' | 'legacy' | null;
  uses_template: boolean;
  storefront_path: string;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

/**
 * Store legal pages (plans/store-legal-pages/SPEC.md). On a storefront,
 * `/legal/{slug}` shows the store's own page when it has a published one,
 * else a default template filled with the store's trader details.
 * MARKETPLACE stores (Namez AB is the seller of record) always show the same
 * templates filled with the platform company as the seller; the creator can
 * not override them. The platform's own LegalPage texts (ShopsDoor-merchant
 * terms) are only shown on the platform domain.
 */
@Injectable()
export class StoreLegalService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly revalidation: RevalidationService,
    private readonly config: ConfigService,
    // Optional and trailing so lean unit wiring works without them.
    @Optional() private readonly storeApps?: StoreAppsService,
    @Optional() private readonly markets?: MarketsContextService,
    @Optional() private readonly gate?: StorefrontGateService,
  ) {}

  // ── Public storefront reads ─────────────────────────────

  /** GET /storefront/:storeSlug/legal — the 4 rows in fixed order. */
  async storefrontList(
    storeSlug: string,
    opts: StorefrontLegalOptions = {},
  ): Promise<StoreLegalListRow[]> {
    const store = await this.publicStore(storeSlug, opts.viewer);
    const { locale } = await this.requestContext(store, opts);
    if (store.store_type === StoreType.MARKETPLACE) {
      return STORE_LEGAL_SLUGS.map((slug) => ({
        slug,
        title: pickTemplate(slug, locale)?.title || slug,
        source: 'template' as const,
        page_slug: null,
      }));
    }
    const rows = await loadStoreLegalRows(this.prisma, store.id);
    return STORE_LEGAL_SLUGS.map((slug) => {
      const resolved = resolveLegalPage(slug, rows);
      const template = pickTemplate(slug, locale)?.title || slug;
      if (resolved.state === 'published' && resolved.page?.slug) {
        return {
          slug,
          title:
            pickPageTitle(
              resolved.page.titles,
              this.titleLocales(store, locale),
            ) || template,
          source: 'store_page' as const,
          page_slug: resolved.page.slug,
        };
      }
      return {
        slug,
        title: template,
        source: 'template' as const,
        page_slug: null,
      };
    });
  }

  /** GET /storefront/:storeSlug/legal/:slug — see StoreLegalPagePayload. */
  async storefrontPage(
    storeSlug: string,
    slug: string,
    opts: StorefrontLegalOptions = {},
  ): Promise<StoreLegalPagePayload> {
    if (!isStoreLegalSlug(slug)) throw this.legalNotFound();
    const store = await this.publicStore(storeSlug, opts.viewer);
    const { locale, market } = await this.requestContext(store, opts);
    if (store.store_type === StoreType.MARKETPLACE) {
      return this.templatePayload(store, slug, locale, market);
    }
    const rows = await loadStoreLegalRows(this.prisma, store.id);
    const resolved = resolveLegalPage(slug, rows);
    if (
      resolved.state === 'published' &&
      resolved.page?.slug &&
      resolved.system
    ) {
      return {
        source: 'store_page',
        title:
          pickPageTitle(
            resolved.page.titles,
            this.titleLocales(store, locale),
          ) ||
          pickTemplate(slug, locale)?.title ||
          slug,
        page_slug: resolved.page.slug,
        page_system: resolved.system,
        updated_at: resolved.page.updated_at,
      };
    }
    return this.templatePayload(store, slug, locale, market);
  }

  /**
   * The filled default template of a slug (INDEPENDENT fallback /
   * MARKETPLACE). `market` is the market the request is served on: its
   * public host becomes `{{store.url}}`.
   */
  private async templatePayload(
    store: LegalStore,
    slug: StoreLegalSlug,
    locale: string,
    market: MarketContext | null,
  ): Promise<StoreLegalPagePayload> {
    const template = pickTemplate(slug, locale);
    if (!template) throw this.legalNotFound();
    const ctx = await this.templateContext(store, template.locale, market);
    return {
      source: 'template',
      title: template.title,
      content: sanitizeCreatorHtml(fillStoreTemplate(template.html, ctx)) ?? '',
      locale: template.locale,
      updated_at: null,
    };
  }

  // ── Creator ─────────────────────────────────────────────

  /** GET /stores/my/legal-pages */
  async creatorList(userId: string): Promise<{
    store_type: StoreType;
    pages: CreatorLegalPageRow[];
  }> {
    const store = await this.ownStore(userId);
    const rows = await loadStoreLegalRows(this.prisma, store.id);
    const primary = store.language_config?.primary_locale || 'en';
    const marketplace = store.store_type === StoreType.MARKETPLACE;
    return {
      store_type: store.store_type,
      pages: STORE_LEGAL_SLUGS.map((slug) => {
        const resolved = resolveLegalPage(slug, rows);
        const title =
          (resolved.page &&
            pickPageTitle(resolved.page.titles, [primary, 'en'])) ||
          pickTemplate(slug, primary)?.title ||
          slug;
        return {
          slug,
          kind: STORE_LEGAL_KIND[slug],
          title,
          state: resolved.state,
          page_id: resolved.page?.id ?? null,
          page_system: resolved.system,
          // MARKETPLACE storefronts always show the platform-seller template,
          // which the creator can not replace: no own page is in play, so
          // uses_template (= "the default template stands in for your own
          // page") stays false; the dashboard shows one info line instead.
          uses_template: !marketplace && resolved.state !== 'published',
          storefront_path: `/legal/${slug}`,
        };
      }),
    };
  }

  /**
   * POST /stores/my/legal-pages/:slug/from-template: a DRAFT v2 STATIC page
   * of the slug's kind with one rich-text section holding the filled
   * template, per store locale that has a template (the primary locale
   * falls back to English). 409 LEGAL_PAGE_EXISTS when a v2 page of the
   * kind exists; 400 LEGAL_PAGES_PLATFORM for MARKETPLACE stores.
   */
  async createFromTemplate(
    userId: string,
    slug: string,
  ): Promise<{ page_id: string }> {
    if (!isStoreLegalSlug(slug)) throw this.legalNotFound();
    const store = await this.ownStore(userId);
    if (store.store_type === StoreType.MARKETPLACE) {
      throw new BadRequestException({
        code: 'LEGAL_PAGES_PLATFORM',
        message: 'Marketplace stores use the platform legal pages',
      });
    }
    const kind = STORE_LEGAL_KIND[slug];
    const existing = await this.existingV2(store.id, kind);
    if (existing) throw this.pageExists(existing.id);

    const primary = store.language_config?.primary_locale || 'en';
    const locales = [
      primary,
      ...(store.language_config?.secondary_locales ?? []).filter(
        (l) => l && l !== primary,
      ),
    ];
    const contents: { locale: string; title: string; html: string }[] = [];
    for (const locale of locales) {
      const template =
        hasTemplate(slug, locale) || locale === primary
          ? pickTemplate(slug, locale)
          : null;
      if (!template) continue;
      const ctx = await this.templateContext(store, template.locale);
      contents.push({
        locale,
        title: template.title,
        html: sanitizeCreatorHtml(fillStoreTemplate(template.html, ctx)) ?? '',
      });
    }

    let pageId: string;
    try {
      pageId = await withSlugRetry(() =>
        this.prisma.$transaction(
          async (tx) => {
            const page = await tx.page.create({
              data: {
                store_id: store.id,
                type: 'STATIC',
                static_kind: kind,
                slug: await uniqueStaticPageSlug(
                  tx,
                  store.id,
                  STORE_LEGAL_PAGE_SLUG[slug],
                ),
                status: 'DRAFT',
                translations: {
                  create: contents.map((c) => ({
                    locale: c.locale,
                    title: c.title,
                  })),
                },
              },
              select: { id: true },
            });
            await tx.pageSection.create({
              data: {
                page_id: page.id,
                section_key: RICH_TEXT_SECTION_KEY,
                sort_order: 0,
                settings: { width: 'normal' },
                translations: {
                  create: contents.map((c) => ({
                    locale: c.locale,
                    content: { html: c.html },
                  })),
                },
              },
            });
            return page.id;
          },
          { timeout: 30_000 },
        ),
      );
    } catch (err) {
      // A concurrent create of the same kind won the (store, type, kind) index.
      if (isUniqueViolation(err)) {
        const winner = await this.existingV2(store.id, kind);
        if (winner) throw this.pageExists(winner.id);
      }
      throw err;
    }
    void this.revalidation.revalidateStoreById(store.id).catch(() => undefined);
    return { page_id: pageId };
  }

  // ── Helpers ─────────────────────────────────────────────

  private legalNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'STORE_LEGAL_PAGE_NOT_FOUND',
      message: 'Legal page not found',
    });
  }

  private storeNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'STOREFRONT_STORE_NOT_FOUND',
      message: 'Store not found',
    });
  }

  private pageExists(pageId: string): ConflictException {
    return new ConflictException({
      code: 'LEGAL_PAGE_EXISTS',
      message: 'A page of this kind already exists',
      page_id: pageId,
    });
  }

  private existingV2(storeId: string, kind: StaticPageType) {
    return this.prisma.page.findFirst({
      where: {
        store_id: storeId,
        type: 'STATIC',
        static_kind: kind,
      },
      select: { id: true },
    });
  }

  /**
   * The store of a public read, with the storefront gate: unknown and
   * SUSPENDED → 404; a non-LIVE store only for its owner / an admin.
   */
  private async publicStore(
    storeSlug: string,
    viewer?: StorefrontViewer | null,
  ): Promise<LegalStore> {
    const store = (await this.prisma.store.findUnique({
      where: { slug: storeSlug },
      select: STORE_SELECT,
    })) as LegalStore | null;
    if (!store || store.status === StoreStatus.SUSPENDED) {
      throw this.storeNotFound();
    }
    const open = this.gate
      ? await this.gate.allows(store, viewer)
      : store.status === StoreStatus.LIVE;
    if (!open) throw this.storeNotFound();
    return store;
  }

  private async ownStore(userId: string): Promise<LegalStore> {
    const store = (await this.prisma.store.findFirst({
      where: { creator: { user_id: userId } },
      select: STORE_SELECT,
    })) as LegalStore | null;
    if (!store) {
      throw new NotFoundException({
        code: 'STORE_NOT_FOUND',
        message: 'Store not found',
      });
    }
    return store;
  }

  /**
   * Market and locale of a public read. Market: `?market=` / `?preview=1`
   * (same rules as GET /storefront/:slug), else the default market; null
   * without the markets app. Locale: `?locale=`, else the market's default
   * locale, else the store's primary locale.
   */
  private async requestContext(
    store: LegalStore,
    opts: StorefrontLegalOptions,
  ): Promise<{ locale: string; market: MarketContext | null }> {
    const market = this.markets
      ? await (opts.preview && opts.market
          ? this.markets.resolve(store.id, opts.market, { preview: true })
          : this.markets.resolve(store.id, opts.market))
      : null;
    // Kept as sent (e.g. `pt-BR`): every lookup matches case-insensitively.
    const requested = str(opts.locale);
    const locale =
      requested ||
      market?.defaultLocale ||
      store.language_config?.primary_locale ||
      'en';
    return { locale, market };
  }

  /** Title lookup order of a store page: request locale, primary, en. */
  private titleLocales(store: LegalStore, locale: string): string[] {
    return [locale, store.language_config?.primary_locale || 'en', 'en'];
  }

  /**
   * Placeholder values of a store's templates (see templates.data.ts). The
   * legal name falls back to the store name so the seller is never blank
   * (older stores may lack trader details); optional values are wrapped in
   * `data-if` in the templates. MARKETPLACE stores get the platform company
   * as the trader (platformSellerContext); `seller.is_independent` /
   * `seller.is_platform` pick the matching sentences.
   *
   * `{{store.name}}` is the store's name in `locale` (theme translations, as
   * the storefront <title>), else Store.name; `{{store.url}}` is the public
   * origin of `market` (the market the page is served on), else the store's
   * public origin as before.
   */
  private async templateContext(
    store: Pick<
      LegalStore,
      | 'id'
      | 'slug'
      | 'name'
      | 'store_type'
      | 'trader_details'
      | 'custom_domain'
      | 'theme_config'
    > &
      LegalTrackingIds,
    locale: string,
    market: MarketContext | null = null,
  ): Promise<StoreTemplateContext> {
    const storeUrl = await this.storeUrl(store, market);
    const storeName = localizedStoreName(store, locale);
    if (store.store_type === StoreType.MARKETPLACE) {
      return {
        ...platformSellerContext(
          { name: storeName, url: storeUrl },
          await this.platformContactEmail(),
          locale,
        ),
        ...trackingTemplateContext(store),
        'store.slug': str(store.slug),
      };
    }
    const t = (store.trader_details ?? {}) as Record<string, unknown>;
    return {
      ...trackingTemplateContext(store),
      'trader.legal_name': str(t.legal_name) || str(store.name),
      'trader.org_number': str(t.org_number),
      'trader.vat_number': str(t.vat_number),
      'trader.address': formatTraderAddress(t, locale),
      'trader.email': str(t.support_email),
      'trader.phone': str(t.phone),
      'store.name': storeName,
      'store.url': storeUrl,
      'store.slug': str(store.slug),
      'seller.is_independent': '1',
      'seller.is_platform': '',
    };
  }

  /** PlatformConfig.support_email, else the platform's public contact address. */
  private async platformContactEmail(): Promise<string> {
    const cfg = await this.prisma.platformConfig
      .findFirst({ select: { support_email: true } })
      .catch(() => null);
    return str(cfg?.support_email) || PLATFORM_CONTACT_EMAIL;
  }

  /**
   * The public origin of the market being served: a non-default market's
   * ACTIVE primary host (namez.shop); else (default market, no markets app,
   * or a preview of a market without an ACTIVE host) the store's public
   * host, else the slug subdomain.
   */
  private async storeUrl(
    store: Pick<LegalStore, 'id' | 'slug' | 'custom_domain'>,
    market: MarketContext | null = null,
  ): Promise<string> {
    const marketHost = marketPublicHost(market);
    if (marketHost) return `https://${marketHost}`;
    const host = await loadPublicHost(
      { prisma: this.prisma, storeApps: this.storeApps ?? null },
      store,
    ).catch(() => null);
    if (host) return `https://${host}`;
    const base = (
      this.config.get<string>('STOREFRONT_URL') || DEFAULT_STOREFRONT_URL
    ).replace(/\/$/, '');
    try {
      const url = new URL(base);
      return `${url.protocol}//${store.slug}.${url.host}`;
    } catch {
      return '';
    }
  }
}

export interface StorefrontLegalOptions {
  locale?: string;
  market?: string;
  preview?: boolean;
  viewer?: StorefrontViewer | null;
}

/**
 * Public host of a non-default market: its primary host when ACTIVE (a
 * preview context may name a not-yet-active primary, which is skipped).
 * Null for the default market: the store's public host already is its host.
 */
export function marketPublicHost(market: MarketContext | null): string | null {
  if (!market || market.isDefault) return null;
  const primary = market.primaryHostname?.trim().toLowerCase();
  if (!primary) return null;
  const active = market.hostnames.some(
    (h) => h.trim().toLowerCase() === primary,
  );
  return active ? primary : null;
}

/**
 * The store's name in `locale`: `theme_config.translations[locale].name`
 * (what the storefront layout uses for its <title>; the key is matched
 * exactly, then case-insensitively, then by base language), else Store.name.
 */
export function localizedStoreName(
  store: { name: string; theme_config?: unknown },
  locale: string,
): string {
  const fallback = str(store.name);
  const cfg = store.theme_config;
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return fallback;
  const translations = (cfg as Record<string, unknown>).translations;
  if (
    !translations ||
    typeof translations !== 'object' ||
    Array.isArray(translations)
  ) {
    return fallback;
  }
  const map = translations as Record<string, unknown>;
  const nameOf = (key: string | undefined): string => {
    const entry = key === undefined ? undefined : map[key];
    return entry && typeof entry === 'object'
      ? str((entry as Record<string, unknown>).name)
      : '';
  };
  const wanted = str(locale).toLowerCase();
  if (!wanted) return fallback;
  const keys = Object.keys(map);
  const base = wanted.split('-')[0];
  return (
    nameOf(keys.find((k) => k === locale)) ||
    nameOf(keys.find((k) => k.toLowerCase() === wanted)) ||
    nameOf(keys.find((k) => k.toLowerCase() === base)) ||
    fallback
  );
}

/**
 * `tracking.*` flags of the privacy template: '1' for every tracker whose id
 * the store has set, '' otherwise, so the cookie section names a vendor only
 * when that store actually loads it (after consent).
 */
export function trackingTemplateContext(
  store: LegalTrackingIds,
): StoreTemplateContext {
  const flag = (v: string | null | undefined) =>
    typeof v === 'string' && v.trim() !== '' ? '1' : '';
  const ctx = {
    'tracking.ga4': flag(store.ga4_measurement_id),
    'tracking.meta': flag(store.meta_pixel_id),
    'tracking.tiktok': flag(store.tiktok_pixel_id),
    'tracking.clarity': flag(store.clarity_project_id),
    // GTM preview only reaches testers, so the public text names it when live.
    'tracking.gtm':
      store.gtm_mode === 'live' ? flag(store.gtm_container_id) : '',
  };
  const any = Object.values(ctx).some(Boolean);
  // consent_required=false loads GA4 / Meta / TikTok on visit (StoreTracking);
  // Clarity always waits for Analytics consent. The intro sentence must say so.
  const ungated =
    store.consent_required === false &&
    Boolean(
      ctx['tracking.ga4'] || ctx['tracking.meta'] || ctx['tracking.tiktok'],
    );
  // Consent v2 categories, '1' when offered AND gated: Analytics = GA4 (unless
  // consent_required is off) or Clarity (always gated); Marketing = Meta /
  // TikTok (unless consent_required is off) or GTM (always gated, it carries
  // Google Ads conversions).
  const consentRequired = store.consent_required !== false;
  const analytics =
    Boolean(ctx['tracking.clarity']) ||
    (consentRequired && Boolean(ctx['tracking.ga4']));
  const marketing =
    Boolean(ctx['tracking.gtm']) ||
    (consentRequired &&
      Boolean(ctx['tracking.meta'] || ctx['tracking.tiktok']));
  return {
    ...ctx,
    'tracking.any': any ? '1' : '',
    'tracking.gated': any && !ungated ? '1' : '',
    'tracking.ungated': ungated ? '1' : '',
    'tracking.analytics': analytics ? '1' : '',
    'tracking.marketing': marketing ? '1' : '',
  };
}

/**
 * Template values of a MARKETPLACE store: Namez AB is the seller (and the
 * GDPR controller); the store name / URL stay the influencer store's own.
 * VAT number and phone stay empty (no platform fields for them).
 */
export function platformSellerContext(
  store: { name: string; url: string },
  email: string,
  locale: string,
): StoreTemplateContext {
  const seller = platformSellerDetails(email);
  return {
    'trader.legal_name': seller.legal_name,
    'trader.org_number': seller.org_number,
    'trader.vat_number': seller.vat_number,
    'trader.address': formatTraderAddress(seller, locale),
    'trader.email': seller.support_email,
    'trader.phone': seller.phone,
    'store.name': store.name,
    'store.url': store.url,
    'seller.is_independent': '',
    'seller.is_platform': '1',
  };
}

/**
 * One-line postal address of the trader: line 1, line 2, "postal code
 * city", country name in `locale` (ISO2 code when Intl has no name).
 */
export function formatTraderAddress(
  t: Record<string, unknown>,
  locale: string,
): string {
  const country = str(t.country).toUpperCase();
  let countryName = country;
  if (country) {
    try {
      countryName =
        new Intl.DisplayNames([locale, 'en'], { type: 'region' }).of(country) ||
        country;
    } catch {
      countryName = country;
    }
  }
  const city = [str(t.postal_code), str(t.city)].filter(Boolean).join(' ');
  return [str(t.address_line1), str(t.address_line2), city, countryName]
    .filter(Boolean)
    .join(', ');
}
