import {
  Inject,
  Injectable,
  ForbiddenException,
  NotFoundException,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  SEARCH_DIRTY_PORT,
  type SearchDirtyPort,
} from '../../common/ports/product-search.port';
import {
  type CreatorHtmlOptions,
  productDescriptionMedia,
  sanitizeCreatorHtml,
} from '../../common/html/creator-html';
import { htmlTagSignature, planHtmlTranslation } from './html-translate';
import {
  productSlugContext,
  resolveProductTranslationSlugs,
} from '../../common/slug/product-slugs';
import { productSlugOwner } from '../../common/slug/wp-slug';
import {
  AutoTranslateDto,
  BulkTranslateDto,
  TranslatableEntity,
} from './dto/translation.dto';

/** The columns the translation overview reads from any translatable entity. */
interface OverviewEntity {
  id: string;
  slug?: string | null;
  translations?: {
    locale: string;
    title?: string | null;
    name?: string | null;
  }[];
}

/**
 * Bounds of one tag-preserving HTML translation (M176). Every distinct text
 * run is one provider call, so a document above these is not translated at
 * all (the caller gets a reason) instead of burning the provider quota or
 * running past the request timeout.
 */
export const HTML_TRANSLATE_MAX_SEGMENTS = 80;
export const HTML_TRANSLATE_MAX_CHARS = 8000;
/** Provider calls of one document that run at the same time. */
const HTML_TRANSLATE_CONCURRENCY = 3;

/** Why an HTML field was left untranslated (stable codes for the clients). */
export type HtmlTranslationSkipCode =
  | 'TRANSLATION_HTML_TOO_MANY_SEGMENTS'
  | 'TRANSLATION_HTML_TOO_LONG'
  | 'TRANSLATION_HTML_UNSAFE';

export interface HtmlTranslationSkip {
  code: HtmlTranslationSkipCode;
  message: string;
  params?: Record<string, number>;
}

export interface HtmlTranslationResult {
  /** Sanitized, translated HTML; `null` when `skipped` says why not. */
  translated: string | null;
  skipped: HtmlTranslationSkip | null;
  /** Distinct text runs sent to the provider. */
  segments: number;
}

/** One entity a bulk run left untranslated because of its description. */
export interface BulkKeptHtmlItem {
  id: string;
  title: string;
  /** `TRANSLATION_HTML_*` or `TRANSLATION_UNAVAILABLE`. */
  code: string;
}

/** How many kept entities a bulk response names (the count is always exact). */
export const BULK_KEPT_HTML_ITEMS_MAX = 50;

/**
 * Per bulk entity type. `kept_html` counts the entities whose description
 * could not be translated (too long, too many parts, provider down). Such an
 * entity gets NO row for the target locale: a row holding the source-language
 * description would mark the locale as done and a later run would never
 * retry it. They are part of `skipped`, and `kept_html_items` names them.
 */
type BulkCounts = {
  total: number;
  translated: number;
  skipped: number;
  kept_html?: number;
  kept_html_items?: BulkKeptHtmlItem[];
};

@Injectable()
export class TranslationsService {
  private readonly logger = new Logger(TranslationsService.name);

  constructor(
    private prisma: PrismaService,
    // smart_search app: a new or changed translation changes the store's
    // search documents. Optional and trailing: absent (a positional spec,
    // a process without the app's module) = nothing more happens here.
    @Optional()
    @Inject(SEARCH_DIRTY_PORT)
    private readonly searchDirty?: SearchDirtyPort,
  ) {}

  /**
   * Queues the search index of a creator's store, or of every store with
   * the app (`'all'`: a platform category name changed). Not awaited; the
   * port never rejects, and a broken one must not fail the translation.
   */
  private markSearchDirty(target: { creatorId?: string | null } | 'all'): void {
    if (!this.searchDirty) return;
    try {
      if (target === 'all') {
        void this.searchDirty.markAllStoresDirty().catch(() => undefined);
      } else if (target.creatorId) {
        void this.searchDirty
          .markCreatorDirty(target.creatorId)
          .catch(() => undefined);
      }
    } catch {
      // See above.
    }
  }

  /**
   * Returns full translation status overview for all the creator's entities.
   * Used by the /creator/translations management page.
   */
  async getOverview(userId: string) {
    const creator = await this.prisma.creator.findUnique({
      where: { user_id: userId },
    });
    if (!creator)
      throw new NotFoundException({
        code: 'TRANSLATION_CREATOR_NOT_FOUND',
        message: 'Creator not found',
      });

    const store = await this.prisma.store.findUnique({
      where: { creator_id: creator.id },
      include: { language_config: true },
    });
    const primaryLocale = store?.language_config?.primary_locale ?? 'en';
    const secondaryLocales: string[] =
      store?.language_config?.secondary_locales ?? [];

    const [products, customProducts, pages] = await Promise.all([
      this.prisma.product.findMany({
        where: { creator_id: creator.id },
        include: { translations: true },
        orderBy: { created_at: 'desc' },
      }),
      this.prisma.customProduct.findMany({
        where: { creator_id: creator.id },
        include: { translations: true },
        orderBy: { created_at: 'desc' },
      }),
      store
        ? this.prisma.staticPage.findMany({
            where: { store_id: store.id },
            include: { translations: true },
            orderBy: { created_at: 'desc' },
          })
        : Promise.resolve([]),
    ]);

    const mapEntity = (entities: OverviewEntity[], type: string) =>
      entities.map((e) => {
        const t = e.translations ?? [];
        const primaryT = t.find((x) => x.locale === primaryLocale) ?? t[0];
        return {
          id: e.id,
          type,
          title: primaryT?.title ?? primaryT?.name ?? e.slug ?? 'Untitled',
          translated_locales: t.map((x) => x.locale),
        };
      });

    return {
      store_id: store?.id ?? null,
      primary_locale: primaryLocale,
      secondary_locales: secondaryLocales,
      products: mapEntity(products, 'product'),
      custom_products: mapEntity(customProducts, 'custom_product'),
      pages: mapEntity(pages, 'static_page'),
    };
  }

  /**
   * Translate a single entity from source to target locale.
   */
  async autoTranslate(
    dto: AutoTranslateDto,
    userId: string,
    userRole: UserRole,
  ) {
    const { entity_type, entity_id, source_locale, target_locale } = dto;
    await this.assertOwnsEntity(entity_type, entity_id, userId, userRole);

    const sourceText = await this.getSourceTranslation(
      entity_type,
      entity_id,
      source_locale,
    );
    if (!sourceText) {
      throw new NotFoundException(
        `No ${source_locale} translation found for ${entity_type} ${entity_id}`,
      );
    }

    const profile = await this.entityHtmlProfile(entity_type, entity_id);
    const notes: Record<string, string> = {};
    const translated = await this.translateFields(
      sourceText,
      source_locale,
      target_locale,
      profile ? htmlFieldsOf(sourceText, profile) : {},
      notes,
    );
    await this.saveTranslation(
      entity_type,
      entity_id,
      target_locale,
      translated,
      profile ?? {},
    );

    return {
      entity_type,
      entity_id,
      source_locale,
      target_locale,
      translated,
      // M176: HTML fields that kept the source-language text, with the
      // reason code (`TRANSLATION_HTML_*` or `TRANSLATION_UNAVAILABLE`).
      skipped_fields: notes,
    };
  }

  /**
   * Translates HTML and keeps every tag and attribute (M176): only the text
   * between tags and image `alt` texts go to the provider. The input is
   * sanitized with `profile` first and the result again afterwards. A
   * document that cannot be translated safely is not translated at all:
   * `translated` is `null` and `skipped` carries the reason. A provider
   * failure throws `TRANSLATION_UNAVAILABLE` (nothing partial is returned).
   */
  async translateHtml(
    html: string,
    sourceLocale: string,
    targetLocale: string,
    profile: CreatorHtmlOptions = {},
  ): Promise<HtmlTranslationResult> {
    const clean = sanitizeCreatorHtml(html, profile);
    if (clean === null) return { translated: '', skipped: null, segments: 0 };
    const plan = planHtmlTranslation(clean);
    if (plan.units.length === 0) {
      // Media only (or numbers only): nothing to translate, copy as it is.
      return { translated: clean, skipped: null, segments: 0 };
    }
    if (plan.units.length > HTML_TRANSLATE_MAX_SEGMENTS) {
      return {
        translated: null,
        skipped: {
          code: 'TRANSLATION_HTML_TOO_MANY_SEGMENTS',
          message: 'The text has too many separate parts to translate',
          params: {
            segments: plan.units.length,
            max_segments: HTML_TRANSLATE_MAX_SEGMENTS,
          },
        },
        segments: plan.units.length,
      };
    }
    if (plan.chars > HTML_TRANSLATE_MAX_CHARS) {
      return {
        translated: null,
        skipped: {
          code: 'TRANSLATION_HTML_TOO_LONG',
          message: 'The text is too long to translate automatically',
          params: { chars: plan.chars, max_chars: HTML_TRANSLATE_MAX_CHARS },
        },
        segments: plan.units.length,
      };
    }

    const answers = new Map<string, string>();
    let next = 0;
    let failure: unknown = null;
    const worker = async () => {
      while (failure === null && next < plan.units.length) {
        const unit = plan.units[next++];
        try {
          answers.set(
            unit,
            await this.translatePlain(unit, sourceLocale, targetLocale),
          );
        } catch (err) {
          failure = err;
        }
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(HTML_TRANSLATE_CONCURRENCY, plan.units.length) },
        worker,
      ),
    );
    if (failure !== null) {
      if (failure instanceof ServiceUnavailableException) throw failure;
      this.logger.warn(
        `MyMemory request failed: ${failure instanceof Error ? failure.message : 'unknown error'}`,
      );
      throw translationUnavailable();
    }

    const out = sanitizeCreatorHtml(
      plan.render((text) => answers.get(text)),
      profile,
    );
    // The markup must be exactly the source's: same tags, same attributes,
    // same order. Anything else means a reply broke out of its text slot.
    if (out === null || htmlTagSignature(out) !== htmlTagSignature(clean)) {
      return {
        translated: null,
        skipped: {
          code: 'TRANSLATION_HTML_UNSAFE',
          message: 'The translation changed the formatting and was discarded',
        },
        segments: plan.units.length,
      };
    }
    return { translated: out, skipped: null, segments: plan.units.length };
  }

  /**
   * `POST /translations/translate-html`: the form flow of a rich-text field
   * (nothing is read or written). Providers never get embeds or video.
   */
  async translateSingleHtml(
    html: string,
    sourceLocale: string,
    targetLocale: string,
    userRole: UserRole,
    media?: CreatorHtmlOptions['media'],
  ): Promise<HtmlTranslationResult> {
    const wanted = media ?? 'full';
    const allowed =
      userRole === UserRole.PROVIDER && wanted === 'full' ? 'images' : wanted;
    return this.translateHtml(html, sourceLocale, targetLocale, {
      media: allowed,
    });
  }

  /**
   * Sanitizer profile of the description of a product / custom product (the
   * same as its write path). `null` for every other entity: their HTML
   * fields are out of this release and keep the plain-text translation.
   */
  private async entityHtmlProfile(
    entityType: TranslatableEntity,
    entityId: string,
  ): Promise<CreatorHtmlOptions | null> {
    switch (entityType) {
      case TranslatableEntity.PRODUCT: {
        const owner = await this.prisma.product.findUnique({
          where: { id: entityId },
          select: { creator_id: true, provider_id: true },
        });
        return { media: productDescriptionMedia(owner ?? {}) };
      }
      case TranslatableEntity.CUSTOM_PRODUCT:
        return { media: 'full' };
      default:
        return null;
    }
  }

  /**
   * Translate raw text directly — used by dashboard forms before entity is saved.
   */
  async translateSingleText(
    text: string,
    sourceLocale: string,
    targetLocale: string,
  ) {
    // No silent fallback here: the caller asked for a translation, so a
    // provider failure (quota, non-200, network) is reported, not echoed.
    try {
      const translated = await this.callMyMemory(
        text,
        sourceLocale,
        targetLocale,
      );
      return { translated };
    } catch (err) {
      if (err instanceof ServiceUnavailableException) throw err;
      this.logger.warn(`MyMemory request failed: ${String(err)}`);
      throw translationUnavailable();
    }
  }

  /**
   * Bulk translate all entities of specified types for a store.
   * entity_types: 'products' | 'custom_products' | 'designs' | 'pages' | 'all'
   */
  async bulkTranslate(
    dto: BulkTranslateDto,
    userId: string,
    userRole: UserRole,
  ) {
    const store = await this.prisma.store.findUnique({
      where: { id: dto.store_id },
      include: { language_config: true, creator: true },
    });
    if (!store)
      throw new NotFoundException({
        code: 'TRANSLATION_STORE_NOT_FOUND',
        message: 'Store not found',
      });
    // Otherwise any creator could overwrite a rival store's whole catalogue of
    // translations and run up its external translation-API usage.
    this.assertOwnsStore(store.creator.user_id, userId, userRole);

    const sourceLocale =
      dto.source_locale || store.language_config?.primary_locale || 'en';
    const entityTypes = dto.entity_types ?? ['products'];

    const results: Record<string, BulkCounts> = {};

    if (entityTypes.includes('products') || entityTypes.includes('all')) {
      results.products = await this.bulkTranslateProducts(
        store.creator.id,
        sourceLocale,
        dto.target_locale,
      );
    }

    if (
      entityTypes.includes('custom_products') ||
      entityTypes.includes('all')
    ) {
      results.custom_products = await this.bulkTranslateCustomProducts(
        store.creator.id,
        sourceLocale,
        dto.target_locale,
      );
    }

    if (entityTypes.includes('pages') || entityTypes.includes('all')) {
      results.pages = await this.bulkTranslatePages(
        store.id,
        sourceLocale,
        dto.target_locale,
      );
    }

    return {
      store_id: dto.store_id,
      target_locale: dto.target_locale,
      results,
    };
  }

  // ──────────────────────────────────────────────────────────
  // Private bulk helpers
  // ──────────────────────────────────────────────────────────

  private async bulkTranslateProducts(
    creatorId: string,
    sourceLocale: string,
    targetLocale: string,
  ) {
    const products = await this.prisma.product.findMany({
      where: { creator_id: creatorId },
      include: { translations: true },
    });

    let translated = 0,
      skipped = 0,
      keptHtml = 0;
    const keptItems: BulkKeptHtmlItem[] = [];

    for (const product of products) {
      const source = product.translations.find(
        (t) => t.locale === sourceLocale,
      );
      const existing = product.translations.find(
        (t) => t.locale === targetLocale,
      );
      if (!source || existing) {
        skipped++;
        continue;
      }

      try {
        const media = productDescriptionMedia(product);
        const notes: Record<string, string> = {};
        const result = await this.translateFields(
          { title: source.title, description: source.description },
          sourceLocale,
          targetLocale,
          { description: { media } },
          notes,
        );
        if (notes.description) {
          // Not translated: leave the locale empty so it can be retried.
          keptHtml++;
          skipped++;
          if (keptItems.length < BULK_KEPT_HTML_ITEMS_MAX) {
            keptItems.push({
              id: product.id,
              title: source.title,
              code: notes.description,
            });
          }
          continue;
        }
        await this.prisma.productTranslation.create({
          data: {
            product_id: product.id,
            locale: targetLocale,
            title: result.title || source.title,
            description:
              sanitizeCreatorHtml(result.description || source.description, {
                media,
              }) ?? '',
            slug: await this.translatedSlug(
              { productId: product.id },
              product,
              targetLocale,
              result.title || source.title,
            ),
          },
        });
        translated++;
      } catch (err) {
        this.logger.error(`Product ${product.id}: ${err}`);
        skipped++;
      }
    }

    if (translated > 0) this.markSearchDirty({ creatorId });
    return {
      total: products.length,
      translated,
      skipped,
      kept_html: keptHtml,
      kept_html_items: keptItems,
    };
  }

  private async bulkTranslateCustomProducts(
    creatorId: string,
    sourceLocale: string,
    targetLocale: string,
  ) {
    const items = await this.prisma.customProduct.findMany({
      where: { creator_id: creatorId },
      include: { translations: true },
    });

    let translated = 0,
      skipped = 0,
      keptHtml = 0;
    const keptItems: BulkKeptHtmlItem[] = [];

    for (const item of items) {
      const source = item.translations.find((t) => t.locale === sourceLocale);
      const existing = item.translations.find((t) => t.locale === targetLocale);
      if (!source || existing) {
        skipped++;
        continue;
      }

      try {
        const notes: Record<string, string> = {};
        const result = await this.translateFields(
          { title: source.title, description: source.description ?? '' },
          sourceLocale,
          targetLocale,
          { description: { media: 'full' } },
          notes,
        );
        if (notes.description) {
          keptHtml++;
          skipped++;
          if (keptItems.length < BULK_KEPT_HTML_ITEMS_MAX) {
            keptItems.push({
              id: item.id,
              title: source.title,
              code: notes.description,
            });
          }
          continue;
        }
        await this.prisma.customProductTranslation.create({
          data: {
            custom_product_id: item.id,
            locale: targetLocale,
            title: result.title || source.title,
            description: sanitizeCreatorHtml(
              result.description || source.description,
              { media: 'full' },
            ),
            slug: await this.translatedSlug(
              { customProductId: item.id },
              item,
              targetLocale,
              result.title || source.title,
            ),
          },
        });
        translated++;
      } catch (err) {
        this.logger.error(`CustomProduct ${item.id}: ${err}`);
        skipped++;
      }
    }

    if (translated > 0) this.markSearchDirty({ creatorId });
    return {
      total: items.length,
      translated,
      skipped,
      kept_html: keptHtml,
      kept_html_items: keptItems,
    };
  }

  private async bulkTranslatePages(
    storeId: string,
    sourceLocale: string,
    targetLocale: string,
  ) {
    const pages = await this.prisma.staticPage.findMany({
      where: { store_id: storeId },
      include: { translations: true },
    });

    let translated = 0,
      skipped = 0;

    for (const page of pages) {
      const source = page.translations.find((t) => t.locale === sourceLocale);
      const existing = page.translations.find((t) => t.locale === targetLocale);
      if (!source || existing) {
        skipped++;
        continue;
      }

      try {
        const result = await this.translateFields(
          { title: source.title, content: source.content ?? '' },
          sourceLocale,
          targetLocale,
        );
        await this.prisma.staticPageTranslation.upsert({
          where: { page_id_locale: { page_id: page.id, locale: targetLocale } },
          update: {
            title: result.title || source.title,
            content: result.content,
          },
          create: {
            page_id: page.id,
            locale: targetLocale,
            title: result.title || source.title,
            content: result.content,
          },
        });
        translated++;
      } catch (err) {
        this.logger.error(`Page ${page.id}: ${err}`);
        skipped++;
      }
    }

    return { total: pages.length, translated, skipped };
  }

  // ──────────────────────────────────────────────────────────
  // Auto-translate single entity (reads from DB, saves to DB)
  // ──────────────────────────────────────────────────────────

  /**
   * The entity id arrives from the client and translations are written straight
   * back to it, so a caller must own the entity. CATEGORY is platform-owned and
   * therefore admin-only; the remaining types resolve to a creator.
   */
  private async assertOwnsEntity(
    entityType: TranslatableEntity,
    entityId: string,
    userId: string,
    userRole: UserRole,
  ): Promise<void> {
    if (userRole === UserRole.ADMIN) return;

    const denied = () => {
      throw new ForbiddenException({
        code: 'TRANSLATION_ENTITY_FORBIDDEN',
        message: 'You can only translate your own content',
      });
    };

    const creator = await this.prisma.creator.findUnique({
      where: { user_id: userId },
      select: { id: true },
    });
    if (!creator) denied();

    switch (entityType) {
      case TranslatableEntity.PRODUCT: {
        const product = await this.prisma.product.findUnique({
          where: { id: entityId },
          select: { creator_id: true },
        });
        if (!product || product.creator_id !== creator!.id) denied();
        return;
      }
      case TranslatableEntity.CUSTOM_PRODUCT: {
        const cp = await this.prisma.customProduct.findUnique({
          where: { id: entityId },
          select: { creator_id: true },
        });
        if (!cp || cp.creator_id !== creator!.id) denied();
        return;
      }
      case TranslatableEntity.STATIC_PAGE: {
        const page = await this.prisma.staticPage.findUnique({
          where: { id: entityId },
          select: { store: { select: { creator_id: true } } },
        });
        if (!page || page.store.creator_id !== creator!.id) denied();
        return;
      }
      case TranslatableEntity.PROMOTION: {
        const promo = await this.prisma.promotion.findUnique({
          where: { id: entityId },
          select: { creator_id: true },
        });
        if (!promo || promo.creator_id !== creator!.id) denied();
        return;
      }
      default:
        // CATEGORY and CUSTOM_FIELD are not creator-scoped — admins only.
        denied();
    }
  }

  private assertOwnsStore(
    storeOwnerUserId: string,
    userId: string,
    userRole: UserRole,
  ): void {
    if (userRole === UserRole.ADMIN) return;
    if (storeOwnerUserId !== userId) {
      throw new ForbiddenException({
        code: 'TRANSLATION_STORE_FORBIDDEN',
        message: 'You can only translate your own store',
      });
    }
  }

  private async getSourceTranslation(
    entityType: TranslatableEntity,
    entityId: string,
    locale: string,
  ): Promise<Record<string, string> | null> {
    switch (entityType) {
      case TranslatableEntity.PRODUCT: {
        const t = await this.prisma.productTranslation.findUnique({
          where: { product_id_locale: { product_id: entityId, locale } },
        });
        return t ? { title: t.title, description: t.description } : null;
      }
      case TranslatableEntity.CATEGORY: {
        const t = await this.prisma.categoryTranslation.findUnique({
          where: { category_id_locale: { category_id: entityId, locale } },
        });
        return t ? { name: t.name, description: t.description || '' } : null;
      }
      case TranslatableEntity.STATIC_PAGE: {
        const t = await this.prisma.staticPageTranslation.findUnique({
          where: { page_id_locale: { page_id: entityId, locale } },
        });
        return t ? { title: t.title, content: t.content || '' } : null;
      }
      case TranslatableEntity.CUSTOM_PRODUCT: {
        const t = await this.prisma.customProductTranslation.findUnique({
          where: {
            custom_product_id_locale: { custom_product_id: entityId, locale },
          },
        });
        return t ? { title: t.title, description: t.description || '' } : null;
      }
      default:
        return null;
    }
  }

  private async saveTranslation(
    entityType: TranslatableEntity,
    entityId: string,
    locale: string,
    translatedRaw: Record<string, string>,
    profile: CreatorHtmlOptions = {},
  ) {
    // Third-party machine output lands in columns rendered as HTML, so it
    // gets the same sanitizer (and the same field profile) as a creator's
    // own edit.
    const translated: Record<string, string> = { ...translatedRaw };
    for (const key of ['description', 'content'] as const) {
      if (typeof translated[key] === 'string') {
        translated[key] = sanitizeCreatorHtml(translated[key], profile) ?? '';
      }
    }
    switch (entityType) {
      case TranslatableEntity.PRODUCT: {
        const owner = await this.prisma.product.findUnique({
          where: { id: entityId },
          select: { creator_id: true, provider_id: true },
        });
        const slug = await this.translatedSlug(
          { productId: entityId },
          owner ?? {},
          locale,
          translated.title,
        );
        await this.prisma.productTranslation.upsert({
          where: { product_id_locale: { product_id: entityId, locale } },
          update: {
            title: translated.title,
            description: translated.description,
          },
          create: {
            product_id: entityId,
            locale,
            title: translated.title,
            description: translated.description,
            slug,
          },
        });
        // A provider product has no store of its own; its resellers'
        // documents are built from their own translations.
        this.markSearchDirty({ creatorId: owner?.creator_id });
        break;
      }

      case TranslatableEntity.CATEGORY:
        await this.prisma.categoryTranslation.upsert({
          where: { category_id_locale: { category_id: entityId, locale } },
          update: {
            name: translated.name,
            description: translated.description,
          },
          create: {
            category_id: entityId,
            locale,
            name: translated.name,
            description: translated.description,
          },
        });
        // Platform category: its name is a search word in every store.
        this.markSearchDirty('all');
        break;

      case TranslatableEntity.STATIC_PAGE:
        await this.prisma.staticPageTranslation.upsert({
          where: { page_id_locale: { page_id: entityId, locale } },
          update: { title: translated.title, content: translated.content },
          create: {
            page_id: entityId,
            locale,
            title: translated.title,
            content: translated.content,
          },
        });
        break;

      case TranslatableEntity.CUSTOM_PRODUCT: {
        const owner = await this.prisma.customProduct.findUnique({
          where: { id: entityId },
          select: { creator_id: true },
        });
        const slug = await this.translatedSlug(
          { customProductId: entityId },
          owner ?? {},
          locale,
          translated.title,
        );
        await this.prisma.customProductTranslation.upsert({
          where: {
            custom_product_id_locale: { custom_product_id: entityId, locale },
          },
          update: {
            title: translated.title,
            description: translated.description,
          },
          create: {
            custom_product_id: entityId,
            locale,
            title: translated.title,
            description: translated.description,
            slug,
          },
        });
        this.markSearchDirty({ creatorId: owner?.creator_id });
        break;
      }
    }
  }

  // ──────────────────────────────────────────────────────────
  // MyMemory free translation API
  // ──────────────────────────────────────────────────────────

  /**
   * Translates the fields of one entity. Keys listed in `htmlFields` hold
   * HTML and are translated tag-preserving with that sanitizer profile
   * (M176); every other key is plain text. A field that could not be
   * translated keeps its source value, and `notes[key]` gets the reason code
   * (`TRANSLATION_HTML_*`, or `TRANSLATION_UNAVAILABLE` for an HTML field the
   * provider failed on).
   */
  private async translateFields(
    source: Record<string, string>,
    sourceLocale: string,
    targetLocale: string,
    htmlFields: Record<string, CreatorHtmlOptions> = {},
    notes: Record<string, string> = {},
  ): Promise<Record<string, string>> {
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(source)) {
      if (!value?.trim()) {
        result[key] = value;
        continue;
      }
      const htmlProfile = htmlFields[key];
      if (htmlProfile) {
        try {
          const html = await this.translateHtml(
            value,
            sourceLocale,
            targetLocale,
            htmlProfile,
          );
          if (html.translated === null) {
            notes[key] = html.skipped?.code ?? 'TRANSLATION_HTML_UNSAFE';
            result[key] = value;
          } else {
            result[key] = html.translated;
          }
        } catch (err) {
          this.logger.warn(`MyMemory failed for "${key}": ${err}`);
          notes[key] = 'TRANSLATION_UNAVAILABLE';
          result[key] = value;
        }
        continue;
      }
      try {
        result[key] = await this.callMyMemory(
          value,
          sourceLocale,
          targetLocale,
        );
      } catch (err) {
        this.logger.warn(`MyMemory failed for "${key}": ${err}`);
        result[key] = value;
      }
    }
    return result;
  }

  private async callMyMemory(
    text: string,
    sourceLang: string,
    targetLang: string,
  ): Promise<string> {
    const plain = text
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!plain) return text;

    return this.translatePlain(plain, sourceLang, targetLang);
  }

  /** One plain text through the provider, in chunks of its size limit. */
  private async translatePlain(
    plain: string,
    sourceLang: string,
    targetLang: string,
  ): Promise<string> {
    const MAX_CHARS = 400;
    const chunks = this.splitText(plain, MAX_CHARS);
    const translatedChunks: string[] = [];

    for (const chunk of chunks) {
      const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(chunk)}&langpair=${sourceLang}|${targetLang}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      const data = (await res.json().catch(() => null)) as {
        responseData?: { translatedText?: string };
        responseStatus?: number | string;
      } | null;

      // Non-200 (quota exhausted, bad pair, provider down) throws: the
      // entity flows (translateFields) catch it and keep the source text,
      // translate-text reports TRANSLATION_UNAVAILABLE.
      if (
        !res.ok ||
        Number(data?.responseStatus) !== 200 ||
        !data?.responseData?.translatedText
      ) {
        this.logger.warn(
          `MyMemory status ${data?.responseStatus ?? res.status} for: "${chunk.substring(0, 40)}..."`,
        );
        throw translationUnavailable();
      }
      // The provider reports an exhausted quota or an oversized query as a
      // "translation" in some replies; that text must never be stored.
      if (PROVIDER_NOTICE_RE.test(data.responseData.translatedText)) {
        this.logger.warn('MyMemory answered with a service notice');
        throw translationUnavailable();
      }
      translatedChunks.push(data.responseData.translatedText);

      if (chunks.length > 1) await new Promise((r) => setTimeout(r, 200));
    }

    return translatedChunks.join(' ');
  }

  private splitText(text: string, maxChars: number): string[] {
    if (text.length <= maxChars) return [text];

    const chunks: string[] = [];
    const sentences = text.split(/(?<=[.!?])\s+/);
    let current = '';

    for (const sentence of sentences) {
      if ((current + ' ' + sentence).trim().length <= maxChars) {
        current = (current + ' ' + sentence).trim();
      } else {
        if (current) chunks.push(current);
        if (sentence.length > maxChars) {
          const words = sentence.split(' ');
          let wordChunk = '';
          for (const word of words) {
            if ((wordChunk + ' ' + word).trim().length <= maxChars) {
              wordChunk = (wordChunk + ' ' + word).trim();
            } else {
              if (wordChunk) chunks.push(wordChunk);
              wordChunk = word;
            }
          }
          current = wordChunk;
        } else {
          current = sentence;
        }
      }
    }

    if (current) chunks.push(current);
    return chunks;
  }

  /**
   * Slug of a machine-translated product / custom product translation: WP
   * sanitize_title of the translated title with the store's content locale
   * (Arabic letters kept, `ä` -> `a`), unique in the creator's
   * `/products/<slug>` domain (the entity itself excluded), else
   * `product-<id8>` (the shared product slug rule, common/slug).
   */
  private async translatedSlug(
    exclude: { productId?: string; customProductId?: string },
    owner: { creator_id?: string | null; provider_id?: string | null },
    locale: string,
    title: string | null | undefined,
  ): Promise<string> {
    const ctx = await productSlugContext(this.prisma, owner.creator_id);
    const [row] = await resolveProductTranslationSlugs(
      this.prisma,
      [{ locale, slug: title, title }],
      {
        owner: productSlugOwner(owner),
        locale: ctx.locale,
        exclude,
        id: exclude.productId ?? exclude.customProductId,
      },
    );
    return row.slug;
  }
}

/** Service notices MyMemory sends in place of a translation. */
const PROVIDER_NOTICE_RE =
  /MYMEMORY WARNING|QUERY LENGTH LIMIT EXCEEDED|INVALID (SOURCE|TARGET) LANGUAGE/i;

/** The description of a product / custom product row, with its profile. */
function htmlFieldsOf(
  source: Record<string, string>,
  profile: CreatorHtmlOptions,
): Record<string, CreatorHtmlOptions> {
  return 'description' in source ? { description: profile } : {};
}

function translationUnavailable() {
  return new ServiceUnavailableException({
    code: 'TRANSLATION_UNAVAILABLE',
    message: 'The translation service is unavailable, try again later',
  });
}
