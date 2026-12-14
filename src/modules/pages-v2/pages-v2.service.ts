import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { PageType, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { RedirectsService } from '../redirects/redirects.service';
import {
  ROOT_ROUTE_RESERVED_SLUGS,
  isReservedPageSlug,
  isRootPageSlugServed,
  isUniqueViolation,
  resolveSlugBase,
  storeSlugLocale,
  titlesPrimaryFirst,
  uniqueV2PageSlug,
  withSlugRetry,
} from '../../common/slug/wp-slug';
import { rootPagePath } from '../../common/slug/slug-moves';
import { RevalidationService } from '../../common/revalidation/revalidation.service';
import { relinkPageMenuItems } from '../menus/page-menu-links';
import { StoreAppsService } from '../store-apps/store-apps.service';
import {
  CreatePageDto,
  CreateSectionDto,
  EnsureProductContentDto,
  PublishPageDto,
  ReorderSectionsDto,
  ReorderSectionTreeDto,
  UpdatePageDto,
  UpdateSectionDto,
} from './dto/pages.dto';
import {
  buildPageSnapshot,
  SECTION_READ_ORDER,
  SnapshotSourcePage,
} from './page-snapshot';
import {
  containersAllowedOnPage,
  depthUnder,
  isContainerSectionKey,
  layoutBlocksCopyError,
  layoutBlocksCreateError,
  layoutBlocksReorderError,
  MAX_SECTION_DEPTH,
  normalizeTreeReorder,
  PRODUCT_LAYOUT_APP_KEY,
  orderSectionsAsTree,
  SectionTreeError,
  subtreeIds,
  validateTreeReorder,
} from './section-tree';
import {
  isProductContentPage,
  isProductContentSlotKey,
  PRODUCT_CONTENT_APP_KEY,
  PRODUCT_CONTENT_KEPT_VERSIONS,
  ProductContentRuleError,
  productContentListError,
  productContentSectionError,
  sanitizeContentHeadings,
  sanitizeContentSection,
  slotSectionError,
} from './product-content.rules';
import {
  BLOG_APP_KEY,
  BLOG_TEMPLATE_SECTION_KEY,
  BlogTemplateType,
  blogTemplateSeedSettings,
  isBlogTemplateType,
} from './blog-templates';

/**
 * Default settings of the `product-listing` magic section. Used to seed both
 * the CATALOG_TEMPLATE and the COLLECTION_TEMPLATE on first ensure. Must stay
 * in parity with the section's `defaultSettings` in the web theme definition.
 */
const PRODUCT_LISTING_DEFAULT_SETTINGS = {
  show_hero: true,
  hero_height: 'auto',
  show_count: true,
  show_search: true,
  show_collections: true,
  show_sort: true,
  show_description: true,
  description_collapsed: true,
  description_lines: 3,
  show_back_link: true,
  show_long_description: true,
  long_description_position: 'below',
  long_description_collapsed: false,
  long_description_lines: 3,
  aspect: 'square',
  columns: 4,
  columns_tablet: 3,
  columns_mobile: 2,
};

/**
 * M6.6: STATIC and LANDING pages are both served at the store root
 * (`/<slug>`), so a slug must not shadow a storefront route segment.
 * The list lives in common/slug/wp-slug (ROOT_ROUTE_RESERVED_SLUGS); writes
 * no longer reject a reserved slug but suffix it like WP (`cart-2`), see
 * uniqueV2PageSlug.
 */
export const RESERVED_PAGE_SLUGS: ReadonlySet<string> =
  ROOT_ROUTE_RESERVED_SLUGS;

/** 400 PAGE_SLUG_RESERVED for a reserved root slug (compared lower-cased). */
export function assertSlugNotReserved(slug: string): void {
  if (isReservedPageSlug(slug)) {
    throw new BadRequestException({
      code: 'PAGE_SLUG_RESERVED',
      message: `"${slug}" is reserved for a storefront route`,
    });
  }
}

/** A page with the rows a publish snapshot is built from. */
export type PublishablePage = SnapshotSourcePage;

/**
 * The published snapshot of a page: its SEO/translations and the visible
 * sections in tree order, each with its `parent_id`. Hidden sections (and
 * everything inside a hidden container) are left out so the storefront never
 * renders them. Shared by `publish()` and the occasion conversion, which
 * publishes inside its own transaction.
 */
export function buildPublishSnapshot(page: PublishablePage) {
  return buildPageSnapshot(page, 'publish');
}

/** Writes the version row and points the page at it (status PUBLISHED). */
export async function publishPageTx(
  tx: Prisma.TransactionClient,
  pageId: string,
  snapshot: ReturnType<typeof buildPublishSnapshot>,
  label?: string | null,
) {
  const version = await tx.pageVersion.create({
    data: {
      page_id: pageId,
      label: label ?? null,
      snapshot: snapshot as unknown as Prisma.InputJsonValue,
      published_at: new Date(),
    },
  });
  await tx.page.update({
    where: { id: pageId },
    data: { status: 'PUBLISHED', published_version_id: version.id },
  });
  return version;
}

/**
 * Version retention of a PRODUCT_CONTENT page (M180): keeps the newest
 * `keep` versions (publishes and restore points alike) and deletes the
 * rest. Every id in `liveVersionIds` is kept whatever its age: the page's
 * `published_version_id` foreign key is ON DELETE SET NULL, so deleting the
 * live version row would silently unpublish the page. Returns the number of
 * rows deleted. Other page types keep their full history.
 */
export async function pruneProductContentVersionsTx(
  tx: Prisma.TransactionClient,
  pageId: string,
  liveVersionIds: readonly (string | null | undefined)[],
  keep: number = PRODUCT_CONTENT_KEPT_VERSIONS,
): Promise<number> {
  const live = liveVersionIds.filter(
    (id): id is string => typeof id === 'string' && id !== '',
  );
  // Without a known live version nothing is deleted.
  if (live.length === 0) return 0;
  const newest = await tx.pageVersion.findMany({
    where: { page_id: pageId },
    orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
    take: Math.max(1, keep),
    select: { id: true },
  });
  const keepIds = Array.from(new Set([...live, ...newest.map((v) => v.id)]));
  const res = await tx.pageVersion.deleteMany({
    where: { page_id: pageId, id: { notIn: keepIds } },
  });
  return res.count;
}

/** The owner product of a content page, as the builder shows it. */
export interface ProductContentOwner {
  kind: 'product' | 'custom_product';
  id: string;
  /** Storefront slug: primary-locale translation first, else any. */
  slug: string | null;
  titles: { locale: string; title: string }[];
}

/** Summary of a product's content page (status read, unpublish). */
export interface ProductContentPageSummary {
  id: string;
  /** PUBLISHED while a published version is live, else DRAFT. */
  status: 'PUBLISHED' | 'DRAFT';
  published_at: Date | null;
  /** Sections of the working draft, hidden ones included. */
  section_count: number;
}

export interface ProductContentStatus {
  app_enabled: boolean;
  template_published: boolean;
  page: ProductContentPageSummary | null;
}

@Injectable()
export class PagesV2Service {
  constructor(
    private prisma: PrismaService,
    private readonly revalidation: RevalidationService,
    // Old-slug 301s (WP `_wp_old_slug`); optional for positional tests.
    @Optional() private readonly redirects?: RedirectsService,
    // Per-store `product_layout` app (layout containers + product blocks).
    // Global module, always injected in the app; when absent (positional
    // tests) the flag reads as off.
    @Optional() private readonly storeApps?: StoreAppsService,
  ) {}

  // ── Helpers ─────────────────────────────────────────────

  /**
   * Resolve the creator's store id and assert ownership.
   * Used by every write endpoint that takes `pageId` so creators can't touch
   * another store's pages.
   */
  private async resolveCreatorStoreId(userId: string): Promise<string> {
    return (await this.resolveCreatorStore(userId)).storeId;
  }

  /** The caller's creator id and store id (404 when either is missing). */
  private async resolveCreatorStore(
    userId: string,
  ): Promise<{ creatorId: string; storeId: string }> {
    const creator = await this.prisma.creator.findUnique({
      where: { user_id: userId },
      select: { id: true },
    });
    if (!creator)
      throw new NotFoundException({
        code: 'PAGE_CREATOR_NOT_FOUND',
        message: 'Creator not found',
      });
    const store = await this.prisma.store.findUnique({
      where: { creator_id: creator.id },
      select: { id: true },
    });
    if (!store)
      throw new NotFoundException({
        code: 'PAGE_STORE_NOT_FOUND',
        message: 'Store not found',
      });
    return { creatorId: creator.id, storeId: store.id };
  }

  /**
   * The store's primary CONTENT locale — used to seed default titles for
   * lazily provisioned system pages so they never show up as "Untitled".
   */
  private async storePrimaryLocale(storeId: string): Promise<string> {
    const cfg = await this.prisma.storeLanguageConfig.findFirst({
      where: { store_id: storeId },
      select: { primary_locale: true },
    });
    return cfg?.primary_locale || 'en';
  }

  /**
   * Localized default titles for the provisioned system pages, keyed by
   * page type then locale. Falls back to English for unknown locales.
   * Public so other modules that provision system pages (themes) seed the
   * same titles.
   */
  defaultPageTitle(type: PageType, locale: string): string {
    const titles: Partial<Record<PageType, Record<string, string>>> = {
      [PageType.HOME]: {
        en: 'Home',
        ar: 'الرئيسية',
        de: 'Startseite',
        fr: 'Accueil',
        sv: 'Startsida',
        tr: 'Ana Sayfa',
      },
      [PageType.PRODUCT_TEMPLATE]: {
        en: 'Product page',
        ar: 'صفحة المنتج',
        de: 'Produktseite',
        fr: 'Page produit',
        sv: 'Produktsida',
        tr: 'Ürün sayfası',
      },
      [PageType.HEADER]: {
        en: 'Header',
        ar: 'الترويسة',
        de: 'Kopfzeile',
        fr: 'En-tête',
        sv: 'Sidhuvud',
        tr: 'Üst bilgi',
      },
      [PageType.FOOTER]: {
        en: 'Footer',
        ar: 'التذييل',
        de: 'Fußzeile',
        fr: 'Pied de page',
        sv: 'Sidfot',
        tr: 'Alt bilgi',
      },
      [PageType.CATALOG_TEMPLATE]: {
        en: 'All products',
        ar: 'كل المنتجات',
        de: 'Alle Produkte',
        fr: 'Tous les produits',
        sv: 'Alla produkter',
        tr: 'Tüm ürünler',
      },
      [PageType.COLLECTION_TEMPLATE]: {
        en: 'Collection page',
        ar: 'صفحة التصنيف',
        de: 'Kollektionsseite',
        fr: 'Page de collection',
        sv: 'Kollektionssida',
        tr: 'Koleksiyon sayfası',
      },
      // M185: blog builder templates.
      [PageType.BLOG_INDEX_TEMPLATE]: {
        en: 'Blog page',
        ar: 'صفحة المدونة',
        de: 'Blogseite',
        fr: 'Page du blog',
        sv: 'Bloggsida',
        tr: 'Blog sayfası',
      },
      [PageType.BLOG_POST_TEMPLATE]: {
        en: 'Blog post page',
        ar: 'صفحة المقال',
        de: 'Blogbeitragsseite',
        fr: 'Page d’article',
        sv: 'Inläggssida',
        tr: 'Blog yazısı sayfası',
      },
      [PageType.BLOG_CATEGORY_TEMPLATE]: {
        en: 'Blog category page',
        ar: 'صفحة تصنيف المدونة',
        de: 'Blog-Kategorieseite',
        fr: 'Page de catégorie du blog',
        sv: 'Bloggkategorisida',
        tr: 'Blog kategori sayfası',
      },
      [PageType.BLOG_TAG_TEMPLATE]: {
        en: 'Blog tag page',
        ar: 'صفحة وسم المدونة',
        de: 'Blog-Schlagwortseite',
        fr: 'Page d’étiquette du blog',
        sv: 'Bloggetikettsida',
        tr: 'Blog etiket sayfası',
      },
      [PageType.BLOG_AUTHOR_TEMPLATE]: {
        en: 'Blog author page',
        ar: 'صفحة كاتب المدونة',
        de: 'Blog-Autorenseite',
        fr: 'Page d’auteur du blog',
        sv: 'Bloggskribentsida',
        tr: 'Blog yazar sayfası',
      },
    };
    const byLocale = titles[type];
    return byLocale?.[locale] || byLocale?.en || 'Untitled';
  }

  private async assertPageBelongsToStore(
    pageId: string,
    storeId: string,
  ): Promise<{ type: PageType }> {
    const page = await this.prisma.page.findUnique({
      where: { id: pageId },
      select: { id: true, store_id: true, type: true },
    });
    if (!page)
      throw new NotFoundException({
        code: 'PAGE_NOT_FOUND',
        message: 'Page not found',
      });
    if (page.store_id !== storeId)
      throw new ForbiddenException({
        code: 'PAGE_FORBIDDEN',
        message: 'Not your page',
      });
    return { type: page.type };
  }

  private async assertSectionBelongsToStore(
    sectionId: string,
    storeId: string,
  ): Promise<{ pageId: string; pageType: PageType }> {
    const section = await this.prisma.pageSection.findUnique({
      where: { id: sectionId },
      select: {
        id: true,
        page_id: true,
        page: { select: { store_id: true, type: true } },
      },
    });
    if (!section)
      throw new NotFoundException({
        code: 'PAGE_SECTION_NOT_FOUND',
        message: 'Section not found',
      });
    if (section.page.store_id !== storeId)
      throw new ForbiddenException({
        code: 'PAGE_SECTION_FORBIDDEN',
        message: 'Not your section',
      });
    return { pageId: section.page_id, pageType: section.page.type };
  }

  // ── Pages CRUD ──────────────────────────────────────────

  async listByStore(userId: string) {
    const storeId = await this.resolveCreatorStoreId(userId);
    // A product's content page is not a store page: it is reached from the
    // product form only (pages list, menus, page switcher never show it).
    return this.prisma.page.findMany({
      where: { store_id: storeId, type: { not: PageType.PRODUCT_CONTENT } },
      include: { translations: true },
      orderBy: [{ type: 'asc' }, { sort_order: 'asc' }],
    });
  }

  async getById(userId: string, pageId: string) {
    const storeId = await this.resolveCreatorStoreId(userId);
    await this.assertPageBelongsToStore(pageId, storeId);
    const page = await this.prisma.page.findUnique({
      where: { id: pageId },
      include: {
        translations: true,
        sections: {
          include: { translations: true },
          orderBy: SECTION_READ_ORDER,
        },
      },
    });
    // Depth-first tree order (each section carries parent_id); identical to
    // sort_order order for a page without containers.
    if (page) page.sections = orderSectionsAsTree(page.sections);
    // A content page also names its product (builder title, back link and
    // live preview); other page types answer exactly as before.
    if (page && isProductContentPage(page.type)) {
      return { ...page, product: await this.productContentOwner(page) };
    }
    return page;
  }

  /** The product that owns a content page (null when the row has none). */
  private async productContentOwner(page: {
    store_id: string;
    product_id: string | null;
    custom_product_id: string | null;
  }): Promise<ProductContentOwner | null> {
    const primary = await this.storePrimaryLocale(page.store_id);
    const shape = (
      kind: ProductContentOwner['kind'],
      id: string,
      rows: { locale: string; title: string | null; slug: string | null }[],
    ): ProductContentOwner => ({
      kind,
      id,
      slug:
        rows.find((r) => r.locale === primary && r.slug)?.slug ??
        rows.find((r) => r.slug)?.slug ??
        null,
      titles: rows
        .filter((r) => !!r.title)
        .map((r) => ({ locale: r.locale, title: r.title as string })),
    });
    if (page.product_id) {
      const rows = await this.prisma.productTranslation.findMany({
        where: { product_id: page.product_id },
        select: { locale: true, title: true, slug: true },
      });
      return shape('product', page.product_id, rows);
    }
    if (page.custom_product_id) {
      const rows = await this.prisma.customProductTranslation.findMany({
        where: { custom_product_id: page.custom_product_id },
        select: { locale: true, title: true, slug: true },
      });
      return shape('custom_product', page.custom_product_id, rows);
    }
    return null;
  }

  /**
   * Whether the store's `product_content` app is in effect. Fails closed
   * like layoutBlocksEnabled: an unreadable app state counts as off.
   */
  private async productContentEnabled(storeId: string): Promise<boolean> {
    if (!this.storeApps) return false;
    const on = await this.storeApps.enabledOrUnknown(
      storeId,
      PRODUCT_CONTENT_APP_KEY,
    );
    return on === true;
  }

  /** 400 with the product-content rule's code (product-content.rules.ts). */
  private contentRuleError(err: ProductContentRuleError): BadRequestException {
    return new BadRequestException({
      code: err.code,
      message: err.message,
      ...(err.section_id ? { section_id: err.section_id } : {}),
    });
  }

  /**
   * Whether the store's `product_layout` app is in effect. Fails closed: an
   * unreadable app state (DB hiccup) or a missing StoreAppsService counts
   * as off, which only blocks new containers / product blocks.
   */
  private async layoutBlocksEnabled(storeId: string): Promise<boolean> {
    if (!this.storeApps) return false;
    const on = await this.storeApps.enabledOrUnknown(
      storeId,
      PRODUCT_LAYOUT_APP_KEY,
    );
    return on === true;
  }

  /** 400 with the tree error's code (section-tree.ts). */
  private treeError(err: SectionTreeError): BadRequestException {
    return new BadRequestException({
      code: err.code,
      message: err.message,
      ...(err.section_id ? { section_id: err.section_id } : {}),
    });
  }

  async create(userId: string, dto: CreatePageDto) {
    // A content page belongs to one product and is created only through
    // ensureProductContent (ownership and app checks live there).
    if (dto.type === PageType.PRODUCT_CONTENT) {
      throw new BadRequestException({
        code: 'PRODUCT_CONTENT_USE_ENSURE',
        message:
          'Product content pages are created from the product, not as a page',
      });
    }
    // M185: blog templates are singletons created only by ensureBlogTemplate
    // (app check and advisory lock live there).
    if (isBlogTemplateType(dto.type)) {
      throw new BadRequestException({
        code: 'BLOG_TEMPLATE_USE_ENSURE',
        message: 'Blog templates are created from the blog, not as a page',
      });
    }
    const storeId = await this.resolveCreatorStoreId(userId);

    // Slug rules per page type:
    // - HOME, PRODUCT_TEMPLATE, HEADER, FOOTER, CATALOG_TEMPLATE,
    //   COLLECTION_TEMPLATE: one per store, no slug.
    //   HEADER/FOOTER are storefront-wide chrome — rendered on every page.
    //   CATALOG_TEMPLATE serves /products, COLLECTION_TEMPLATE serves every
    //   /collections/[handle].
    //   The four BLOG_*_TEMPLATE types are slugless singletons too, but are
    //   refused above (created only by ensureBlogTemplate).
    // - STATIC and LANDING: require slug
    const slugless =
      dto.type === PageType.HOME ||
      dto.type === PageType.PRODUCT_TEMPLATE ||
      dto.type === PageType.HEADER ||
      dto.type === PageType.FOOTER ||
      dto.type === PageType.CATALOG_TEMPLATE ||
      dto.type === PageType.COLLECTION_TEMPLATE;
    if (slugless && dto.slug) {
      throw new BadRequestException(`${dto.type} page cannot have a slug`);
    }
    // WP page slug: sanitized with the store's content locale (from the
    // title when no slug is sent, else `page-<id8>`), then made unique among
    // the store's v2 pages with reserved and numeric slugs suffixed.
    let slugBase: string | null = null;
    if (!slugless) {
      const locale = await storeSlugLocale(this.prisma, { storeId });
      slugBase = resolveSlugBase({
        candidates: [
          dto.slug,
          ...titlesPrimaryFirst(dto.translations ?? [], locale),
        ],
        locale,
        prefix: 'page',
      }).slug;
    }
    if (dto.type === PageType.STATIC && !dto.static_kind) {
      throw new BadRequestException({
        code: 'PAGE_STATIC_KIND_REQUIRED',
        message: 'static_kind is required for STATIC pages',
      });
    }

    // (store_id, type, static_kind) is unique — catch duplicate singletons early.
    if (slugless) {
      const existing = await this.prisma.page.findFirst({
        where: { store_id: storeId, type: dto.type },
        select: { id: true },
      });
      if (existing)
        throw new ConflictException(`${dto.type} page already exists`);
    }

    try {
      return await withSlugRetry(async () =>
        this.prisma.page.create({
          data: {
            store_id: storeId,
            type: dto.type,
            static_kind: dto.static_kind ?? null,
            slug:
              slugBase !== null
                ? await uniqueV2PageSlug(this.prisma, storeId, slugBase)
                : null,
            sort_order: dto.sort_order ?? 0,
            translations: dto.translations
              ? { create: dto.translations.map((t) => ({ ...t })) }
              : undefined,
          },
          include: { translations: true },
        }),
      );
    } catch (err) {
      // After the slug retry only the (store, type, static_kind) singleton
      // can still collide.
      if (isUniqueViolation(err)) {
        throw new ConflictException({
          code: 'PAGE_SLUG_OR_KIND_EXISTS',
          message: 'A page with this slug or kind already exists',
        });
      }
      throw err;
    }
  }

  async update(userId: string, pageId: string, dto: UpdatePageDto) {
    const storeId = await this.resolveCreatorStoreId(userId);
    await this.assertPageBelongsToStore(pageId, storeId);

    const data: Prisma.PageUpdateInput = {};
    // WP page slug on edit: unchanged = kept as stored; else sanitized and
    // made unique (this page excluded). Slugless page types keep no slug.
    const current = await this.prisma.page.findUnique({
      where: { id: pageId },
      select: { slug: true, type: true, published_version_id: true },
    });
    // A content page has no slug, SEO or titles of its own, and only
    // publish / unpublish change its state.
    if (
      isProductContentPage(current?.type) &&
      (dto.status !== undefined ||
        dto.slug !== undefined ||
        dto.seo !== undefined ||
        dto.translations !== undefined)
    ) {
      throw new BadRequestException({
        code: 'PRODUCT_CONTENT_FIELD_NOT_EDITABLE',
        message:
          'Status, slug, SEO and titles cannot be edited on product content',
      });
    }
    let slugBase: string | null = null;
    if (dto.slug !== undefined && current) {
      if (
        current.type !== PageType.STATIC &&
        current.type !== PageType.LANDING
      ) {
        throw new BadRequestException(
          `${current.type} page cannot have a slug`,
        );
      }
      const locale = await storeSlugLocale(this.prisma, { storeId });
      const stored = await this.prisma.pageTranslation.findMany({
        where: { page_id: pageId },
        select: { locale: true, title: true },
      });
      const res = resolveSlugBase({
        candidates: [
          dto.slug,
          ...titlesPrimaryFirst(dto.translations ?? stored, locale),
        ],
        locale,
        stored: current.slug,
        prefix: 'page',
        id: pageId,
      });
      if (!res.keep) slugBase = res.slug;
    }
    if (dto.status !== undefined) data.status = dto.status;
    if (dto.sort_order !== undefined) data.sort_order = dto.sort_order;
    if (dto.seo !== undefined) data.seo = dto.seo as Prisma.InputJsonValue;

    const updated = await withSlugRetry(() =>
      this.prisma.$transaction(async (tx) => {
        if (dto.translations) {
          // Upsert per locale; deleteMany + create would invalidate references.
          for (const tr of dto.translations) {
            await tx.pageTranslation.upsert({
              where: { page_id_locale: { page_id: pageId, locale: tr.locale } },
              update: {
                title: tr.title,
                meta_title: tr.meta_title,
                meta_description: tr.meta_description,
              },
              create: {
                page_id: pageId,
                locale: tr.locale,
                title: tr.title,
                meta_title: tr.meta_title,
                meta_description: tr.meta_description,
              },
            });
          }
        }
        if (slugBase !== null)
          data.slug = await uniqueV2PageSlug(tx, storeId, slugBase, pageId);
        return tx.page.update({
          where: { id: pageId },
          data,
          include: { translations: true },
        });
      }),
    );
    // Old-slug 301 (WP `_wp_old_slug`) when a live page moved, unless the old
    // path is still served by another root page.
    if (
      this.redirects &&
      current?.slug &&
      current.published_version_id &&
      updated.slug &&
      updated.slug !== current.slug &&
      !(await isRootPageSlugServed(this.prisma, storeId, current.slug, {
        pageId,
      }))
    ) {
      await this.redirects.applySlugChangeRedirects(
        storeId,
        [{ from: rootPagePath(current.slug), to: rootPagePath(updated.slug) }],
        undefined,
        { localePrefixes: true },
      );
    }
    await this.releaseLivePagePath(storeId, updated);
    // Menu items that link this page carry its URL: point them at the new
    // slug so the header links it directly (not through the 301).
    const relinked =
      updated.slug && updated.slug !== current?.slug
        ? await relinkPageMenuItems(this.prisma, storeId, pageId, updated.slug)
        : 0;
    // Slug, status and SEO of a published page are served from the store
    // cache: refresh it like publish() does (Namez go-live Phase 3.2). The
    // slug is page-level routing (the storefront looks the page up by its
    // current slug, not by the snapshot), so the new URL serves right away
    // without a re-publish.
    if (updated.published_version_id || relinked > 0)
      await this.revalidation.revalidateStoreById(storeId);
    return updated;
  }

  async delete(userId: string, pageId: string) {
    const storeId = await this.resolveCreatorStoreId(userId);
    await this.assertPageBelongsToStore(pageId, storeId);
    const page = await this.prisma.page.findUnique({
      where: { id: pageId },
      select: { is_required: true, type: true },
    });
    if (
      page?.is_required ||
      page?.type === PageType.HOME ||
      page?.type === PageType.PRODUCT_TEMPLATE ||
      page?.type === PageType.HEADER ||
      page?.type === PageType.FOOTER ||
      page?.type === PageType.CATALOG_TEMPLATE ||
      page?.type === PageType.COLLECTION_TEMPLATE ||
      isBlogTemplateType(page?.type)
    ) {
      throw new BadRequestException({
        code: 'PAGE_CANNOT_BE_DELETED',
        message: 'This page cannot be deleted',
      });
    }
    const deleted = await this.prisma.page.delete({ where: { id: pageId } });
    if (deleted.published_version_id)
      await this.revalidation.revalidateStoreById(storeId);
    return deleted;
  }

  /**
   * Lazily provision a HOME page for the creator's store if one does not exist.
   * Used by the dashboard's builder route so creators don't see "page not found"
   * on first visit.
   */
  async ensureHomePage(userId: string) {
    const storeId = await this.resolveCreatorStoreId(userId);
    const existing = await this.prisma.page.findFirst({
      where: { store_id: storeId, type: PageType.HOME },
      include: { translations: true },
    });
    if (existing) return existing;
    const locale = await this.storePrimaryLocale(storeId);
    return this.prisma.page.create({
      data: {
        store_id: storeId,
        type: PageType.HOME,
        slug: null,
        is_required: true,
        translations: {
          create: [
            { locale, title: this.defaultPageTitle(PageType.HOME, locale) },
          ],
        },
      },
      include: { translations: true },
    });
  }

  /**
   * Same as ensureHomePage but for the (single) PRODUCT_TEMPLATE per store.
   * v1 supports one template; later phases may scope templates by category.
   *
   * On first creation we seed a sensible default layout so creators don't
   * stare at a blank canvas: gallery + details + add-to-cart + tabs. They can
   * still reorder, remove or extend any of these — the seed is just a starting
   * point.
   */
  async ensureProductTemplate(userId: string) {
    const storeId = await this.resolveCreatorStoreId(userId);
    const existing = await this.prisma.page.findFirst({
      where: { store_id: storeId, type: PageType.PRODUCT_TEMPLATE },
      include: { translations: true },
    });
    if (existing) return existing;

    // Seed with the single full-fidelity `product-page` section so a freshly
    // provisioned template matches the standalone storefront product design
    // 1:1 (gallery + price + bundles + variants + custom fields + shipping +
    // tabs). The older granular magic sections stay registered in the theme
    // for backward-compat with templates published before this change.
    const locale = await this.storePrimaryLocale(storeId);
    return this.prisma.page.create({
      data: {
        store_id: storeId,
        type: PageType.PRODUCT_TEMPLATE,
        slug: null,
        is_required: true,
        translations: {
          create: [
            {
              locale,
              title: this.defaultPageTitle(PageType.PRODUCT_TEMPLATE, locale),
            },
          ],
        },
        sections: {
          create: [
            {
              section_key: 'product-page',
              sort_order: 0,
              settings: {
                show_shipping: true,
                show_tabs: true,
                button_style: 'solid',
              } as Prisma.InputJsonValue,
            },
          ],
        },
      },
      include: { translations: true },
    });
  }

  /**
   * Lazy provisioning for the HEADER singleton. Seeds with a header-bar
   * section so the first visit shows something useful (logo + nav placeholder).
   */
  async ensureHeader(userId: string) {
    const storeId = await this.resolveCreatorStoreId(userId);
    const existing = await this.prisma.page.findFirst({
      where: { store_id: storeId, type: PageType.HEADER },
      include: { translations: true },
    });
    if (existing) return existing;

    const locale = await this.storePrimaryLocale(storeId);
    return this.prisma.page.create({
      data: {
        store_id: storeId,
        type: PageType.HEADER,
        slug: null,
        is_required: true,
        translations: {
          create: [
            { locale, title: this.defaultPageTitle(PageType.HEADER, locale) },
          ],
        },
        sections: {
          create: [
            {
              section_key: 'header-bar',
              sort_order: 0,
              settings: {
                show_logo: true,
                show_store_name: true,
                show_search: true,
                show_cart: true,
                show_account: true,
                show_locale: true,
                sticky: true,
              } as Prisma.InputJsonValue,
            },
          ],
        },
      },
      include: { translations: true },
    });
  }

  /**
   * Lazy provisioning for the FOOTER singleton. Seeds with a basic footer
   * (link columns + copyright) so the first visit isn't empty.
   */
  async ensureFooter(userId: string) {
    const storeId = await this.resolveCreatorStoreId(userId);
    const existing = await this.prisma.page.findFirst({
      where: { store_id: storeId, type: PageType.FOOTER },
      include: { translations: true },
    });
    if (existing) return existing;

    const locale = await this.storePrimaryLocale(storeId);
    return this.prisma.page.create({
      data: {
        store_id: storeId,
        type: PageType.FOOTER,
        slug: null,
        is_required: true,
        translations: {
          create: [
            { locale, title: this.defaultPageTitle(PageType.FOOTER, locale) },
          ],
        },
        sections: {
          create: [
            {
              section_key: 'footer-columns',
              sort_order: 0,
              settings: {} as Prisma.InputJsonValue,
            },
            {
              section_key: 'copyright-bar',
              sort_order: 1,
              settings: {} as Prisma.InputJsonValue,
            },
          ],
        },
      },
      include: { translations: true },
    });
  }

  /**
   * Lazy provisioning for the CATALOG_TEMPLATE singleton (serves /products).
   * Seeds with the single `product-listing` magic section so a freshly
   * provisioned template renders the same catalog body as the hardcoded
   * storefront route. Creators can add regular sections around it.
   */
  async ensureCatalogTemplate(userId: string) {
    return this.ensureListingTemplate(userId, PageType.CATALOG_TEMPLATE);
  }

  /**
   * Lazy provisioning for the COLLECTION_TEMPLATE singleton (serves every
   * /collections/[handle]). Same seed as the catalog template — the section
   * reads the current collection from the route-injected listing context.
   */
  async ensureCollectionTemplate(userId: string) {
    return this.ensureListingTemplate(userId, PageType.COLLECTION_TEMPLATE);
  }

  /**
   * Find-or-create for the two listing templates. Both are slugless,
   * required singletons seeded with one `product-listing` section carrying
   * PRODUCT_LISTING_DEFAULT_SETTINGS.
   */
  private async ensureListingTemplate(
    userId: string,
    type:
      | typeof PageType.CATALOG_TEMPLATE
      | typeof PageType.COLLECTION_TEMPLATE,
  ) {
    const storeId = await this.resolveCreatorStoreId(userId);
    return this.ensureTemplateSingleton(storeId, type, 'product-listing', {
      ...PRODUCT_LISTING_DEFAULT_SETTINGS,
    });
  }

  /**
   * M185: lazy provisioning of one blog template singleton (index, post,
   * category or tag). Needs the `blog` app in effect (fails closed: an
   * unreadable app state or a missing StoreAppsService counts as off).
   * Seeds the matching magic section (`blog-listing` / `blog-article`) with
   * its default settings; an existing row is returned unchanged.
   */
  async ensureBlogTemplate(userId: string, type: BlogTemplateType) {
    const storeId = await this.resolveCreatorStoreId(userId);
    if (!(await this.blogEnabled(storeId))) {
      throw new ForbiddenException({
        code: 'BLOG_APP_DISABLED',
        message: 'The blog app is not enabled for this store',
      });
    }
    return this.ensureTemplateSingleton(
      storeId,
      type,
      BLOG_TEMPLATE_SECTION_KEY[type],
      blogTemplateSeedSettings(type),
    );
  }

  /** Whether the store's `blog` app is in effect (fails closed). */
  private async blogEnabled(storeId: string): Promise<boolean> {
    if (!this.storeApps) return false;
    const on = await this.storeApps.enabledOrUnknown(storeId, BLOG_APP_KEY);
    return on === true;
  }

  /**
   * Find-or-create of a slugless, required template singleton seeded with
   * one magic section. Shared by the listing and blog templates.
   */
  private async ensureTemplateSingleton(
    storeId: string,
    type: PageType,
    sectionKey: string,
    settings: Record<string, unknown>,
  ) {
    const locale = await this.storePrimaryLocale(storeId);

    // The (store_id, type, static_kind) unique index does not fire for these
    // rows because static_kind is NULL, so two concurrent ensures (double
    // click, two tabs) could both create a singleton. Serialise find-or-create
    // per (store, type) with a transaction-scoped advisory lock.
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${storeId}:${type}`}))`;
      const existing = await tx.page.findFirst({
        where: { store_id: storeId, type },
        include: { translations: true },
        orderBy: { created_at: 'asc' },
      });
      if (existing) return existing;

      return tx.page.create({
        data: {
          store_id: storeId,
          type,
          slug: null,
          is_required: true,
          translations: {
            create: [{ locale, title: this.defaultPageTitle(type, locale) }],
          },
          sections: {
            create: [
              {
                section_key: sectionKey,
                sort_order: 0,
                settings: settings as Prisma.InputJsonValue,
              },
            ],
          },
        },
        include: { translations: true },
      });
    });
  }

  // ── Sections CRUD ───────────────────────────────────────

  async listSections(userId: string, pageId: string) {
    const storeId = await this.resolveCreatorStoreId(userId);
    await this.assertPageBelongsToStore(pageId, storeId);
    return this.loadSectionList(pageId);
  }

  /** The page's sections with translations, in depth-first tree order. */
  private async loadSectionList(pageId: string) {
    const rows = await this.prisma.pageSection.findMany({
      where: { page_id: pageId },
      include: { translations: true },
      orderBy: SECTION_READ_ORDER,
    });
    return orderSectionsAsTree(rows);
  }

  async addSection(userId: string, pageId: string, dto: CreateSectionDto) {
    const storeId = await this.resolveCreatorStoreId(userId);
    const owned = await this.assertPageBelongsToStore(pageId, storeId);

    const parentId = dto.parent_id ?? null;
    const container = isContainerSectionKey(dto.section_key);
    // Product content (M180): allow-list, root only and the cap on a content
    // page; the slot section only once, at the root of the product template.
    const contentPage = isProductContentPage(owned.type);
    const slot = !contentPage && isProductContentSlotKey(dto.section_key);
    if (contentPage) {
      const err = productContentSectionError({
        section_key: dto.section_key,
        parent_id: parentId,
        currentCount: await this.prisma.pageSection.count({
          where: { page_id: pageId },
        }),
      });
      if (err) throw this.contentRuleError(err);
    } else if (slot) {
      const err = slotSectionError({
        pageType: owned.type,
        parent_id: parentId,
        slotCount: await this.prisma.pageSection.count({
          where: { page_id: pageId, section_key: dto.section_key },
        }),
      });
      if (err) throw this.contentRuleError(err);
    }
    const input = contentPage
      ? sanitizeContentSection({
          settings: dto.settings,
          translations: dto.translations,
        })
      : { settings: dto.settings, translations: dto.translations };
    const gate = layoutBlocksCreateError(
      { section_key: dto.section_key, parent_id: parentId },
      await this.layoutBlocksEnabled(storeId),
    );
    if (gate) throw this.treeError(gate);
    if (container || parentId !== null) {
      const page = await this.prisma.page.findUnique({
        where: { id: pageId },
        select: { type: true },
      });
      if (!containersAllowedOnPage(page?.type)) {
        throw this.treeError({
          code: 'PAGE_SECTION_CONTAINER_NOT_ALLOWED',
          message: `Layout containers are not available on ${page?.type ?? 'this'} pages`,
        });
      }
    }
    if (parentId !== null) {
      const nodes = await this.prisma.pageSection.findMany({
        where: { page_id: pageId },
        select: { id: true, parent_id: true, section_key: true },
      });
      const parent = nodes.find((n) => n.id === parentId);
      if (!parent) {
        throw this.treeError({
          code: 'PAGE_SECTION_PARENT_INVALID',
          message: `Parent ${parentId} is not on this page`,
        });
      }
      if (!isContainerSectionKey(parent.section_key)) {
        throw this.treeError({
          code: 'PAGE_SECTION_PARENT_NOT_CONTAINER',
          message: `Section ${parent.id} (${parent.section_key}) cannot hold sections`,
        });
      }
      const depth = depthUnder(nodes, parentId);
      const limit = container ? MAX_SECTION_DEPTH - 1 : MAX_SECTION_DEPTH;
      if (depth === null || depth > limit) {
        throw this.treeError({
          code: 'PAGE_SECTION_TREE_TOO_DEEP',
          message: `Sections can be nested at most ${MAX_SECTION_DEPTH} levels deep`,
        });
      }
    }

    // Appended after its siblings by default (sort_order is sibling-scoped):
    // one past the highest sibling order. Equal to the sibling count for
    // the usual 0..n-1 numbering; after a delete left a gap (0, 2, 3) the
    // count (3) would tie with the last sibling and leave the order to the
    // tie-break.
    const insert = async (db: Prisma.TransactionClient) => {
      let sortOrder = dto.sort_order;
      if (sortOrder === undefined) {
        const agg = await db.pageSection.aggregate({
          where: { page_id: pageId, parent_id: parentId },
          _max: { sort_order: true },
        });
        const max = agg._max.sort_order;
        sortOrder = max === null || max === undefined ? 0 : max + 1;
      }
      return db.pageSection.create({
        data: {
          page_id: pageId,
          parent_id: parentId,
          section_key: dto.section_key,
          settings: (input.settings as Prisma.InputJsonValue) ?? {},
          sort_order: sortOrder,
          translations: input.translations
            ? {
                create: input.translations.map((t) => ({
                  locale: t.locale,
                  content: t.content as Prisma.InputJsonValue,
                })),
              }
            : undefined,
        },
        include: { translations: true },
      });
    };

    if (!contentPage && !slot) return insert(this.prisma);
    // Counted writes (the section cap of a content page, the single slot of
    // the template): the count above ran without a lock, so two parallel
    // requests could both pass it. Count again and insert under a per-page
    // lock held until the transaction ends.
    return this.prisma.$transaction(async (tx) => {
      await this.lockPageSectionsTx(tx, pageId);
      const err = contentPage
        ? productContentSectionError({
            section_key: dto.section_key,
            parent_id: parentId,
            currentCount: await tx.pageSection.count({
              where: { page_id: pageId },
            }),
          })
        : slotSectionError({
            pageType: owned.type,
            parent_id: parentId,
            slotCount: await tx.pageSection.count({
              where: { page_id: pageId, section_key: dto.section_key },
            }),
          });
      if (err) throw this.contentRuleError(err);
      return insert(tx);
    });
  }

  /**
   * Serialises the counted section writes of one page (M180: the section cap
   * of a content page, the single slot of the product template) with a
   * transaction-scoped advisory lock, released at commit or rollback.
   */
  private async lockPageSectionsTx(
    tx: Prisma.TransactionClient,
    pageId: string,
  ): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`page-sections:${pageId}`}))`;
  }

  async updateSection(
    userId: string,
    sectionId: string,
    dto: UpdateSectionDto,
  ) {
    const storeId = await this.resolveCreatorStoreId(userId);
    const { pageType } = await this.assertSectionBelongsToStore(
      sectionId,
      storeId,
    );
    // Product content never stores an h1 heading choice (heading_level,
    // block level): the product title is the page's only h1.
    if (isProductContentPage(pageType)) {
      dto = sanitizeContentSection({
        ...dto,
        translations: dto.translations,
      }) as UpdateSectionDto;
    }

    const data: Prisma.PageSectionUpdateInput = {};
    if (dto.settings !== undefined)
      data.settings = dto.settings as Prisma.InputJsonValue;
    if (dto.sort_order !== undefined) data.sort_order = dto.sort_order;
    if (dto.is_hidden !== undefined) data.is_hidden = dto.is_hidden;

    return this.prisma.$transaction(async (tx) => {
      if (dto.translations) {
        for (const tr of dto.translations) {
          await tx.pageSectionTranslation.upsert({
            where: {
              section_id_locale: { section_id: sectionId, locale: tr.locale },
            },
            update: { content: tr.content as Prisma.InputJsonValue },
            create: {
              section_id: sectionId,
              locale: tr.locale,
              content: tr.content as Prisma.InputJsonValue,
            },
          });
        }
      }
      return tx.pageSection.update({
        where: { id: sectionId },
        data,
        include: { translations: true },
      });
    });
  }

  /** Deletes the section; the DB cascade removes everything inside it. */
  async deleteSection(userId: string, sectionId: string) {
    const storeId = await this.resolveCreatorStoreId(userId);
    await this.assertSectionBelongsToStore(sectionId, storeId);
    return this.prisma.pageSection.delete({ where: { id: sectionId } });
  }

  /**
   * Legacy flat reorder: `section_ids` in display order. sort_order is
   * renumbered per sibling group (same parent_id) in the order given, which
   * for a page without containers is the plain index as before. Parents are
   * not changed here; reorderSectionTree moves sections between containers.
   */
  async reorderSections(
    userId: string,
    pageId: string,
    dto: ReorderSectionsDto,
  ) {
    const storeId = await this.resolveCreatorStoreId(userId);
    await this.assertPageBelongsToStore(pageId, storeId);

    // Verify every id actually belongs to this page so a single bad payload
    // can't shuffle sections across pages.
    const owned = await this.prisma.pageSection.findMany({
      where: { id: { in: dto.section_ids }, page_id: pageId },
      select: { id: true, parent_id: true },
    });
    if (owned.length !== dto.section_ids.length) {
      throw new BadRequestException({
        code: 'PAGE_SECTION_IDS_INVALID',
        message: 'section_ids contains entries not on this page',
      });
    }

    const parentOf = new Map(owned.map((o) => [o.id, o.parent_id ?? null]));
    const nextIndex = new Map<string | null, number>();
    await this.prisma.$transaction(
      dto.section_ids.map((id) => {
        const parent = parentOf.get(id) ?? null;
        const idx = nextIndex.get(parent) ?? 0;
        nextIndex.set(parent, idx + 1);
        return this.prisma.pageSection.update({
          where: { id },
          data: { sort_order: idx },
        });
      }),
    );
    return this.listSections(userId, pageId);
  }

  /**
   * Tree reorder: `items` is the page's full section list with the new
   * parent_id + sort_order of each section. Validated as a whole (every id
   * of this page exactly once, parents are containers on a page that allows
   * them, depth, no cycles) and written in one transaction.
   */
  async reorderSectionTree(
    userId: string,
    pageId: string,
    dto: ReorderSectionTreeDto,
  ) {
    const storeId = await this.resolveCreatorStoreId(userId);
    await this.assertPageBelongsToStore(pageId, storeId);

    const [page, existing] = await Promise.all([
      this.prisma.page.findUnique({
        where: { id: pageId },
        select: { type: true },
      }),
      this.prisma.pageSection.findMany({
        where: { page_id: pageId },
        select: { id: true, section_key: true, parent_id: true },
      }),
    ]);
    // Product content (M180): every row of a content page stays at the
    // root; the template's slot section is never moved into a container.
    const keyOf = new Map(existing.map((e) => [e.id, e.section_key]));
    if (isProductContentPage(page?.type)) {
      const nested = dto.items.find((it) => (it.parent_id ?? null) !== null);
      if (nested) {
        throw this.contentRuleError({
          code: 'PRODUCT_CONTENT_SECTION_NOT_ALLOWED',
          message:
            'Product content sections cannot be placed inside a container',
          section_id: nested.id,
        });
      }
    } else {
      for (const it of dto.items) {
        if (!isProductContentSlotKey(keyOf.get(it.id))) continue;
        const slotErr = slotSectionError({
          pageType: page?.type,
          parent_id: it.parent_id ?? null,
          slotCount: 0,
        });
        if (slotErr)
          throw this.contentRuleError({ ...slotErr, section_id: it.id });
      }
    }
    const err = validateTreeReorder(existing, dto.items, page?.type);
    if (err) throw this.treeError(err);
    const gate = layoutBlocksReorderError(
      existing,
      dto.items,
      await this.layoutBlocksEnabled(storeId),
    );
    if (gate) throw this.treeError(gate);

    const sortOrderOf = normalizeTreeReorder(dto.items);
    await this.prisma.$transaction(
      dto.items.map((it) =>
        this.prisma.pageSection.update({
          where: { id: it.id },
          data: {
            parent_id: it.parent_id ?? null,
            sort_order: sortOrderOf.get(it.id) ?? it.sort_order,
          },
        }),
      ),
    );
    return this.loadSectionList(pageId);
  }

  /**
   * Duplicates a section with its whole subtree (settings, hidden flag and
   * per-locale content). The copy lands right after the original among its
   * siblings, whose sort_orders are renumbered 0..n. Returns the page's
   * full, updated section list.
   */
  async duplicateSection(userId: string, sectionId: string) {
    const storeId = await this.resolveCreatorStoreId(userId);
    const { pageId, pageType } = await this.assertSectionBelongsToStore(
      sectionId,
      storeId,
    );
    const layoutOn = await this.layoutBlocksEnabled(storeId);
    const contentPage = isProductContentPage(pageType);

    await this.prisma.$transaction(async (tx) => {
      const readRows = () =>
        tx.pageSection.findMany({
          where: { page_id: pageId },
          include: { translations: true },
          orderBy: SECTION_READ_ORDER,
        });
      // Counted copies (M180: the cap of a content page, the single slot of
      // the template) read the rows under the per-page lock, so two parallel
      // copies cannot both pass the count.
      if (contentPage) await this.lockPageSectionsTx(tx, pageId);
      let rows = await readRows();
      if (
        !contentPage &&
        isProductContentSlotKey(
          rows.find((r) => r.id === sectionId)?.section_key,
        )
      ) {
        await this.lockPageSectionsTx(tx, pageId);
        rows = await readRows();
      }
      const byId = new Map(rows.map((r) => [r.id, r]));
      const original = byId.get(sectionId);
      if (!original) {
        throw new NotFoundException({
          code: 'PAGE_SECTION_NOT_FOUND',
          message: 'Section not found',
        });
      }
      const parentId = original.parent_id ?? null;
      // Product content (M180): the copy obeys the allow-list and the cap;
      // a copy of the slot section would be a second slot.
      if (contentPage) {
        const err = productContentSectionError({
          section_key: original.section_key,
          parent_id: parentId,
          currentCount: rows.length,
        });
        if (err) throw this.contentRuleError(err);
      } else if (isProductContentSlotKey(original.section_key)) {
        const err = slotSectionError({
          pageType,
          parent_id: parentId,
          slotCount: rows.filter((r) => isProductContentSlotKey(r.section_key))
            .length,
        });
        if (err) throw this.contentRuleError(err);
      }
      // App off: the copy may neither hold containers / product blocks nor
      // land inside a container (same rules as adding a section).
      const gate =
        layoutBlocksCopyError(
          subtreeIds(rows, sectionId)
            .map((id) => byId.get(id))
            .filter((r): r is (typeof rows)[number] => !!r),
          layoutOn,
        ) ??
        layoutBlocksCreateError(
          { section_key: original.section_key, parent_id: parentId },
          layoutOn,
        );
      if (gate) throw this.treeError(gate);

      // Copy the subtree in pre-order, so a parent exists before its children.
      const newIdOf = new Map<string, string>();
      for (const id of subtreeIds(rows, sectionId)) {
        const src = byId.get(id);
        if (!src) continue;
        const copyParent =
          id === sectionId
            ? parentId
            : (newIdOf.get(src.parent_id ?? '') ?? null);
        const created = await tx.pageSection.create({
          data: {
            page_id: pageId,
            parent_id: copyParent,
            section_key: src.section_key,
            settings: (contentPage
              ? sanitizeContentHeadings(src.settings ?? {})
              : (src.settings ?? {})) as Prisma.InputJsonValue,
            sort_order: src.sort_order,
            is_hidden: src.is_hidden,
            translations: {
              create: src.translations.map((t) => ({
                locale: t.locale,
                content: (contentPage
                  ? sanitizeContentHeadings(t.content ?? {})
                  : (t.content ?? {})) as Prisma.InputJsonValue,
              })),
            },
          },
          select: { id: true },
        });
        newIdOf.set(id, created.id);
      }

      // Place the copy right after the original and renumber the siblings.
      const siblings = rows
        .filter((r) => (r.parent_id ?? null) === parentId)
        .sort((a, b) => a.sort_order - b.sort_order)
        .map((r) => r.id);
      siblings.splice(
        siblings.indexOf(sectionId) + 1,
        0,
        newIdOf.get(sectionId) as string,
      );
      for (let i = 0; i < siblings.length; i++) {
        const id = siblings[i];
        if (byId.get(id)?.sort_order === i) continue;
        await tx.pageSection.update({
          where: { id },
          data: { sort_order: i },
        });
      }
    });
    return this.loadSectionList(pageId);
  }

  // ── Publish / versions ─────────────────────────────────

  /**
   * Take a snapshot of the page's sections + per-locale content + translations
   * + seo, then mark it as the live published version.
   */
  async publish(userId: string, pageId: string, dto: PublishPageDto) {
    const storeId = await this.resolveCreatorStoreId(userId);
    await this.assertPageBelongsToStore(pageId, storeId);

    const page = await this.prisma.page.findUnique({
      where: { id: pageId },
      include: {
        translations: true,
        // All sections: the snapshot builder drops hidden ones together
        // with everything inside a hidden container.
        sections: {
          include: { translations: true },
          orderBy: SECTION_READ_ORDER,
        },
      },
    });
    if (!page)
      throw new NotFoundException({
        code: 'PAGE_NOT_FOUND',
        message: 'Page not found',
      });

    const snapshot = buildPublishSnapshot(page);
    const contentPage = isProductContentPage(page.type);
    if (contentPage) {
      // Product content (M180): the whole draft is re-checked (a section
      // saved under older rules is refused, not silently dropped), an empty
      // page is not published (unpublish takes content down) and no heading
      // choice of h1 reaches the frozen snapshot.
      const err = productContentListError(page.sections);
      if (err) throw this.contentRuleError(err);
      if (snapshot.sections.length === 0) {
        throw new BadRequestException({
          code: 'PRODUCT_CONTENT_EMPTY',
          message:
            'Add at least one visible section before publishing product content',
        });
      }
      snapshot.sections = snapshot.sections.map((s) =>
        sanitizeContentSection(s),
      );
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const version = await publishPageTx(tx, pageId, snapshot, dto.label);
      const published = await tx.page.findUniqueOrThrow({
        where: { id: version.page_id },
        include: { published_version: true, translations: true },
      });
      // Retention, content pages only. The new version and whatever the page
      // row points at are excluded by id, never by age.
      if (contentPage) {
        await pruneProductContentVersionsTx(tx, pageId, [
          version.id,
          published.published_version_id,
        ]);
      }
      return published;
    });

    await this.releaseLivePagePath(storeId, result);
    // Refresh the storefront cache so the publish is visible within seconds.
    await this.revalidation.revalidateStoreById(storeId);

    return result;
  }

  /**
   * A live STATIC/LANDING page serves `/<slug>`: old-slug / import 301s from
   * that path are switched off (the proxy matches redirects before routing,
   * so they would shadow the page). See RedirectsService.releaseLivePaths.
   */
  private async releaseLivePagePath(
    storeId: string,
    page: {
      type: PageType;
      slug: string | null;
      published_version_id: string | null;
    },
  ): Promise<void> {
    if (
      !this.redirects ||
      !page.slug ||
      !page.published_version_id ||
      (page.type !== PageType.STATIC && page.type !== PageType.LANDING)
    )
      return;
    await this.redirects.releaseLivePaths(storeId, [rootPagePath(page.slug)], {
      localePrefixes: true,
    });
  }

  async listVersions(userId: string, pageId: string) {
    const storeId = await this.resolveCreatorStoreId(userId);
    await this.assertPageBelongsToStore(pageId, storeId);
    return this.prisma.pageVersion.findMany({
      where: { page_id: pageId },
      orderBy: { created_at: 'desc' },
      select: {
        id: true,
        label: true,
        published_at: true,
        created_at: true,
      },
    });
  }

  /**
   * Restore the working draft (sections + per-locale content + page seo/translations)
   * from a previously-captured version snapshot. Does NOT publish — the creator
   * decides whether to publish after reviewing in the builder.
   */
  async restoreVersion(userId: string, pageId: string, versionId: string) {
    const storeId = await this.resolveCreatorStoreId(userId);
    const owned = await this.assertPageBelongsToStore(pageId, storeId);
    const contentPage = isProductContentPage(owned.type);

    const version = await this.prisma.pageVersion.findUnique({
      where: { id: versionId },
      select: { page_id: true, snapshot: true },
    });
    if (!version || version.page_id !== pageId) {
      throw new NotFoundException({
        code: 'PAGE_VERSION_NOT_FOUND',
        message: 'Version not found',
      });
    }

    const snapshot = version.snapshot as {
      page?: {
        seo?: Record<string, unknown>;
        translations?: Array<{
          locale: string;
          title?: string | null;
          meta_title?: string | null;
          meta_description?: string | null;
        }>;
      };
      sections?: Array<{
        id?: string;
        parent_id?: string | null;
        section_key: string;
        settings: Record<string, unknown>;
        sort_order: number;
        // Present on restore points (drafts) only.
        is_hidden?: boolean;
        translations: Array<{
          locale: string;
          content: Record<string, unknown>;
        }>;
      }>;
    };

    await this.prisma.$transaction(async (tx) => {
      // Wipe current sections — cascades remove their translations and the
      // sections inside containers.
      await tx.pageSection.deleteMany({ where: { page_id: pageId } });

      // Recreate sections from the snapshot. Use fresh ids so the snapshot
      // itself remains immutable as a history record. Tree order creates
      // every parent before its children so parent ids can be remapped;
      // snapshots from before containers have no parent_id (all root).
      if (snapshot.sections?.length) {
        const newIdOf = new Map<string, string>();
        let restored = 0;
        for (const raw of orderSectionsAsTree(snapshot.sections)) {
          // Product content (M180): a row that breaks today's rules (key no
          // longer allowed, nested, past the cap) is skipped, and no h1
          // heading choice comes back.
          if (
            contentPage &&
            productContentSectionError({
              section_key: raw.section_key,
              parent_id: raw.parent_id ?? null,
              currentCount: restored,
            })
          )
            continue;
          const s = contentPage ? sanitizeContentSection(raw) : raw;
          restored++;
          const oldParent = s.parent_id ?? null;
          const parentId =
            oldParent !== null ? (newIdOf.get(oldParent) ?? null) : null;
          // A child whose parent was not recreated is skipped instead of
          // surfacing at the root.
          if (oldParent !== null && parentId === null) continue;
          const created = await tx.pageSection.create({
            data: {
              page_id: pageId,
              parent_id: parentId,
              ...(s.is_hidden === true ? { is_hidden: true } : {}),
              section_key: s.section_key,
              settings: (s.settings as Prisma.InputJsonValue) ?? {},
              sort_order: s.sort_order,
              translations: {
                create: (s.translations || []).map((t) => ({
                  locale: t.locale,
                  content: t.content as Prisma.InputJsonValue,
                })),
              },
            },
            select: { id: true },
          });
          if (s.id) newIdOf.set(s.id, created.id);
        }
      }

      // Restore page-level seo + translations too — they're part of the snapshot.
      // A content page has none of its own, and its state is changed only by
      // publish / unpublish: the page row is left alone.
      if (snapshot.page && !contentPage) {
        await tx.page.update({
          where: { id: pageId },
          data: {
            seo: (snapshot.page.seo ?? {}) as Prisma.InputJsonValue,
            // Drop the live published pointer back to draft so the storefront
            // continues showing the previously published version until the
            // creator re-publishes this restored draft.
            status: 'DRAFT',
          },
        });
        if (snapshot.page.translations?.length) {
          for (const tr of snapshot.page.translations) {
            await tx.pageTranslation.upsert({
              where: { page_id_locale: { page_id: pageId, locale: tr.locale } },
              update: {
                title: tr.title,
                meta_title: tr.meta_title,
                meta_description: tr.meta_description,
              },
              create: {
                page_id: pageId,
                locale: tr.locale,
                title: tr.title,
                meta_title: tr.meta_title,
                meta_description: tr.meta_description,
              },
            });
          }
        }
      }
    });

    // The restore rewrites page-level SEO, titles and status, which the
    // storefront reads live for a published page.
    await this.revalidation.revalidateStoreById(storeId);

    return this.getById(userId, pageId);
  }

  // ── Product content (M180) ─────────────────────────────

  /** 404 unless the product is one of the caller's own (creator_id match). */
  private async assertOwnProduct(
    productId: string,
    creatorId: string,
  ): Promise<void> {
    // A provider / admin base product has no creator and is sold through
    // custom products: it never matches.
    const product = await this.prisma.product.findFirst({
      where: { id: productId, creator_id: creatorId },
      select: { id: true },
    });
    if (!product)
      throw new NotFoundException({
        code: 'PRODUCT_NOT_FOUND',
        message: 'Product not found',
      });
  }

  /**
   * Find-or-create the content page of one of the caller's own products.
   * Needs the `product_content` app. `Page.product_id` is unique, so two
   * concurrent calls cannot create two pages: the loser re-reads the row.
   */
  async ensureProductContent(userId: string, dto: EnsureProductContentDto) {
    if (dto.custom_product_id) {
      throw new BadRequestException({
        code: 'PRODUCT_CONTENT_CUSTOM_NOT_SUPPORTED',
        message: 'Page content is not available for marketplace products yet',
      });
    }
    const { creatorId, storeId } = await this.resolveCreatorStore(userId);
    if (!(await this.productContentEnabled(storeId))) {
      throw new ForbiddenException({
        code: 'PRODUCT_CONTENT_APP_DISABLED',
        message: 'The product page content app is not enabled for this store',
      });
    }
    await this.assertOwnProduct(dto.product_id, creatorId);

    const find = () =>
      this.prisma.page.findFirst({
        where: {
          product_id: dto.product_id,
          store_id: storeId,
          type: PageType.PRODUCT_CONTENT,
        },
        include: { translations: true },
      });
    const existing = await find();
    if (existing) return existing;
    try {
      return await this.prisma.page.create({
        data: {
          store_id: storeId,
          type: PageType.PRODUCT_CONTENT,
          slug: null,
          is_required: false,
          product_id: dto.product_id,
        },
        include: { translations: true },
      });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      const raced = await find();
      if (raced) return raced;
      throw err;
    }
  }

  /**
   * State of one own product's page content for the product form. Works
   * with the app off, so existing content can still be unpublished or
   * deleted.
   */
  async getProductContentStatus(
    userId: string,
    productId: string,
  ): Promise<ProductContentStatus> {
    const { creatorId, storeId } = await this.resolveCreatorStore(userId);
    await this.assertOwnProduct(productId, creatorId);
    const [appEnabled, templates, page] = await Promise.all([
      this.productContentEnabled(storeId),
      this.prisma.page.count({
        where: {
          store_id: storeId,
          type: PageType.PRODUCT_TEMPLATE,
          published_version_id: { not: null },
        },
      }),
      this.prisma.page.findFirst({
        where: {
          product_id: productId,
          store_id: storeId,
          type: PageType.PRODUCT_CONTENT,
        },
        select: {
          id: true,
          published_version_id: true,
          published_version: { select: { published_at: true } },
          _count: { select: { sections: true } },
        },
      }),
    ]);
    return {
      app_enabled: appEnabled,
      template_published: templates > 0,
      page: page
        ? {
            id: page.id,
            status: page.published_version_id ? 'PUBLISHED' : 'DRAFT',
            published_at: page.published_version_id
              ? (page.published_version?.published_at ?? null)
              : null,
            section_count: page._count.sections,
          }
        : null,
    };
  }

  /**
   * Takes a product's content off the storefront: clears the published
   * pointer and sets DRAFT. The draft sections and the versions are kept.
   * Content pages and (M185) blog templates only ("Back to built-in
   * design": the blog routes fall back to the built-in pages); works with
   * the app off.
   */
  async unpublish(
    userId: string,
    pageId: string,
  ): Promise<ProductContentPageSummary> {
    const storeId = await this.resolveCreatorStoreId(userId);
    const owned = await this.assertPageBelongsToStore(pageId, storeId);
    if (!isProductContentPage(owned.type) && !isBlogTemplateType(owned.type)) {
      throw new BadRequestException({
        code: 'PAGE_UNPUBLISH_NOT_SUPPORTED',
        message: 'Only product content and blog templates can be unpublished',
      });
    }
    const page = await this.prisma.page.update({
      where: { id: pageId },
      data: { status: 'DRAFT', published_version_id: null },
      select: { id: true, _count: { select: { sections: true } } },
    });
    // The storefront serves content from the store cache.
    await this.revalidation.revalidateStoreById(storeId);
    return {
      id: page.id,
      status: 'DRAFT',
      published_at: null,
      section_count: page._count.sections,
    };
  }
}
