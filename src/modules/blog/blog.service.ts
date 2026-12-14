import { randomUUID } from 'crypto';
import { Injectable } from '@nestjs/common';
import { Prisma, ProductStatus, StoreType } from '@prisma/client';
import { isRteUploadPath } from '@multi-stores/core/rich-content';
import { PrismaService } from '../../prisma/prisma.service';
import { sanitizeBlogHtml } from '../../common/html/creator-html';
import { normalizeUploadUrl } from '../../common/uploads/upload-url';
import { apiUploadHosts } from '../../common/uploads/upload-url.transform';
import { withSlugRetry } from '../../common/slug/wp-slug';
import {
  blogCategoryPath,
  blogIndexPath,
  blogPostPath,
  blogSlugMoves,
  productPath,
  type BlogPathMove,
  type LocaleSlug,
} from '../../common/slug/slug-moves';
import {
  BlogStoreService,
  blogResourcePaths,
  type BlogStoreScope,
} from './blog-store.service';
import { BlogTagsService, assertFresh } from './blog-tags.service';
import { BlogCategoriesService } from './blog-categories.service';
import { BlogAuthorsService } from './blog-authors.service';
import { resolveBlogSlug } from './blog-slugs';
import {
  autoExcerpt,
  blogProductRefs,
  imagesWithoutAlt,
  readingMinutes,
} from './blog-html';
import {
  assertMax,
  blogLine,
  blogOptional,
  escapeLike,
  intParam,
  isUuid,
  textLength,
} from './blog-text';
import { subtreeIds } from './blog-tree';
import {
  isPostPublic,
  isTranslationPublic,
  publicPostWhere,
  publicTranslationWhere,
} from './blog-visibility';
import {
  BLOG_LIMITS,
  blogErrors,
  type BlogPostStatusValue,
  type BlogPostWriteInput,
  type OwnerPost,
  type OwnerPostList,
  type OwnerPostListItem,
  type OwnerPostProduct,
  type RemovalRedirect,
} from './blog.types';

type Db = Prisma.TransactionClient | PrismaService;

const POST_SELECT = {
  id: true,
  status: true,
  published_at: true,
  is_featured: true,
  category_id: true,
  cover_url: true,
  author_name: true,
  author_id: true,
  author: { select: { id: true, name: true, slug: true, avatar_url: true } },
  created_at: true,
  updated_at: true,
  translations: {
    select: {
      locale: true,
      title: true,
      slug: true,
      excerpt: true,
      auto_excerpt: true,
      body: true,
      cover_alt: true,
      meta_title: true,
      meta_desc: true,
      reading_minutes: true,
      is_published: true,
    },
  },
  tags: {
    select: {
      sort_order: true,
      tag: {
        select: {
          id: true,
          translations: { select: { locale: true, name: true, slug: true } },
        },
      },
    },
    orderBy: { sort_order: 'asc' },
  },
  products: {
    select: {
      sort_order: true,
      product_id: true,
      custom_product_id: true,
      product: {
        select: {
          id: true,
          status: true,
          translations: { select: { locale: true, title: true } },
          images: {
            select: { url: true },
            orderBy: { sort_order: 'asc' },
            take: 1,
          },
        },
      },
      custom_product: {
        select: {
          id: true,
          status: true,
          translations: { select: { locale: true, title: true } },
          mockup_images: {
            select: { url: true },
            orderBy: { sort_order: 'asc' },
            take: 1,
          },
        },
      },
    },
    orderBy: { sort_order: 'asc' },
  },
} satisfies Prisma.BlogPostSelect;

type PostRow = Prisma.BlogPostGetPayload<{ select: typeof POST_SELECT }>;

interface CleanTranslation {
  locale: string;
  title: string;
  sentSlug: string | null;
  excerpt: string | null;
  body: string;
  auto_excerpt: string;
  reading_minutes: number;
  cover_alt: string | null;
  meta_title: string | null;
  meta_desc: string | null;
  is_published: boolean;
}

interface CleanPost {
  category_id: string | null;
  cover_url: string | null;
  author_name: string | null;
  /** M186: undefined = keep the stored link (PUT of an older client). */
  author_id: string | null | undefined;
  is_featured: boolean;
  products: { kind: 'product' | 'custom_product'; id: string }[];
  translations: CleanTranslation[];
}

/**
 * Owner side of blog posts (M184 §4.2). The store always comes from the
 * creator's JWT; every read and write by id is scoped `{ id, store_id }`, and
 * a post of another store answers 404 BLOG_POST_NOT_FOUND. A save replaces
 * every editable field (`translations` is the complete set). Old public URLs
 * get 301s on slug change, translation removal / hiding (§3.3) and on
 * unpublish / delete (D17).
 */
@Injectable()
export class BlogService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly store: BlogStoreService,
    private readonly tags: BlogTagsService,
    private readonly categories: BlogCategoriesService,
    private readonly authors: BlogAuthorsService,
  ) {}

  // ── Reads ────────────────────────────────────────────────────────────────

  async list(
    userId: string,
    query: {
      status?: string;
      category_id?: string;
      tag_id?: string;
      author_id?: string;
      locale?: string;
      missing_locale?: string;
      q?: string;
      page?: string;
      limit?: string;
    },
  ): Promise<OwnerPostList> {
    const scope = await this.store.scope(userId);
    const now = new Date();
    const page = intParam(query.page, 1, 1, 100_000);
    const limit = intParam(query.limit, 25, 1, 100);
    const filters: Prisma.BlogPostWhereInput[] = [{ store_id: scope.id }];
    if (isUuid(query.category_id))
      filters.push({ category_id: query.category_id });
    if (isUuid(query.tag_id))
      filters.push({ tags: { some: { tag_id: query.tag_id } } });
    if (query.author_id === 'none') filters.push({ author_id: null });
    else if (query.author_id !== undefined && query.author_id !== '') {
      await this.authors.assertOwn(this.prisma, scope.id, query.author_id);
      filters.push({ author_id: query.author_id });
    }
    if (query.locale && scope.locales.includes(query.locale))
      filters.push({ translations: { some: { locale: query.locale } } });
    if (query.missing_locale && scope.locales.includes(query.missing_locale))
      filters.push({
        translations: { none: { locale: query.missing_locale } },
      });
    const q = blogLine(query.q ?? '').slice(0, BLOG_LIMITS.search_max);
    if (q)
      filters.push({
        translations: {
          some: { title: { contains: escapeLike(q), mode: 'insensitive' } },
        },
      });
    const statusWhere = (s: BlogPostStatusValue): Prisma.BlogPostWhereInput =>
      s === 'DRAFT'
        ? { status: 'DRAFT' }
        : s === 'SCHEDULED'
          ? { status: 'SCHEDULED', published_at: { gt: now } }
          : publicPostWhere(now);
    const status = (['DRAFT', 'SCHEDULED', 'PUBLISHED'] as const).find(
      (s) => s === query.status,
    );
    const where: Prisma.BlogPostWhereInput = {
      AND: status ? [...filters, statusWhere(status)] : filters,
    };
    const [total, rows, draft, scheduled, published] = await Promise.all([
      this.prisma.blogPost.count({ where }),
      this.prisma.blogPost.findMany({
        where,
        orderBy: [{ updated_at: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true,
          status: true,
          published_at: true,
          is_featured: true,
          updated_at: true,
          cover_url: true,
          author_name: true,
          author: { select: { id: true, name: true } },
          translations: {
            select: { locale: true, title: true, is_published: true },
          },
          category: {
            select: {
              id: true,
              translations: { select: { locale: true, name: true } },
            },
          },
        },
      }),
      this.prisma.blogPost.count({
        where: { AND: [...filters, statusWhere('DRAFT')] },
      }),
      this.prisma.blogPost.count({
        where: { AND: [...filters, statusWhere('SCHEDULED')] },
      }),
      this.prisma.blogPost.count({
        where: { AND: [...filters, statusWhere('PUBLISHED')] },
      }),
    ]);
    const pick = <T extends { locale: string }>(list: T[]): T | undefined =>
      list.find((t) => t.locale === scope.primary) ?? list[0];
    const items: OwnerPostListItem[] = rows.map((r) => ({
      id: r.id,
      status: r.status,
      is_public: isPostPublic(r, now),
      is_featured: r.is_featured,
      published_at: r.published_at?.toISOString() ?? null,
      updated_at: r.updated_at.toISOString(),
      title: pick(r.translations)?.title ?? '',
      locales: r.translations
        .filter((t) => t.is_published)
        .map((t) => t.locale),
      category: r.category
        ? { id: r.category.id, name: pick(r.category.translations)?.name ?? '' }
        : null,
      cover_url: r.cover_url,
      author_name: r.author_name,
      author: r.author ? { id: r.author.id, name: r.author.name } : null,
    }));
    return {
      items,
      total,
      page,
      limit,
      counts: { DRAFT: draft, SCHEDULED: scheduled, PUBLISHED: published },
    };
  }

  async get(userId: string, postId: string): Promise<OwnerPost> {
    const scope = await this.store.scope(userId);
    return this.toOwner(scope, await this.load(this.prisma, scope.id, postId));
  }

  // ── Writes ───────────────────────────────────────────────────────────────

  async create(userId: string, dto: BlogPostWriteInput): Promise<OwnerPost> {
    const scope = await this.store.scope(userId);
    const clean = this.clean(scope, dto);
    await this.assertRefs(scope, clean, null);
    const count = await this.prisma.blogPost.count({
      where: { store_id: scope.id },
    });
    if (count >= BLOG_LIMITS.posts_per_store) throw blogErrors.limit('POST');
    const id = randomUUID();
    let createdTags: string[] = [];
    await withSlugRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const tagIds = await this.tags.resolveInputs(tx, scope, dto.tags ?? []);
        createdTags = tagIds.createdIds;
        await tx.blogPost.create({
          data: {
            id,
            store_id: scope.id,
            status: 'DRAFT',
            category_id: clean.category_id,
            cover_url: clean.cover_url,
            author_name: clean.author_name,
            author_id: clean.author_id ?? null,
            is_featured: clean.is_featured,
            created_by: userId,
          },
          select: { id: true },
        });
        await this.writeChildren(tx, scope, id, clean, tagIds.ids, []);
        await this.linkTypedName(tx, scope, id, clean);
      }),
    ).catch(rethrowAuthorFk);
    await this.tags.releaseCreated(scope, createdTags);
    return this.toOwner(scope, await this.load(this.prisma, scope.id, id));
  }

  async update(
    userId: string,
    postId: string,
    dto: BlogPostWriteInput,
  ): Promise<OwnerPost> {
    const scope = await this.store.scope(userId);
    const clean = this.clean(scope, dto);
    const existing = await this.load(this.prisma, scope.id, postId);
    assertFresh(existing.updated_at, dto.expected_updated_at, 'POST');
    await this.assertRefs(scope, clean, postId);
    const now = new Date();
    const wasPublic = isPostPublic(existing, now);
    const isLive = existing.status !== 'DRAFT';
    // The primary language stays shown while the post is published or
    // scheduled (D4); it cannot be removed then either.
    if (isLive) {
      const primary = clean.translations.find(
        (t) => t.locale === scope.primary,
      );
      if (!primary || !primary.title || !primary.body)
        throw blogErrors.primaryRequired();
      primary.is_published = true;
    }
    let createdTags: string[] = [];
    await withSlugRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const tagIds = await this.tags.resolveInputs(tx, scope, dto.tags ?? []);
        createdTags = tagIds.createdIds;
        const updated = await tx.blogPost.updateMany({
          where: {
            id: postId,
            store_id: scope.id,
            updated_at: existing.updated_at,
          },
          data: {
            category_id: clean.category_id,
            cover_url: clean.cover_url,
            // An explicit "no author" on a post that had one also drops the
            // kept typed name, so neither the public fallback nor the boot
            // conversion brings the old author back.
            author_name:
              clean.author_id === null && existing.author_id
                ? null
                : clean.author_name,
            ...(clean.author_id !== undefined
              ? { author_id: clean.author_id }
              : {}),
            is_featured: clean.is_featured,
            updated_at: new Date(),
          },
        });
        if (!updated.count) throw blogErrors.changed('POST');
        // `author_id` left out keeps the stored author (no conversion then).
        if (!existing.author_id)
          await this.linkTypedName(tx, scope, postId, clean);
        const after = await this.writeChildren(
          tx,
          scope,
          postId,
          clean,
          tagIds.ids,
          existing.translations,
        );
        if (wasPublic) {
          const moves = blogSlugMoves({
            primaryLocale: scope.primary,
            before: publicSlugs(existing.translations),
            after: publicSlugs(after),
            kind: 'post',
          });
          await this.store.applyMoves(
            scope.id,
            await this.store.withoutServedPosts(
              tx,
              scope.id,
              scope.primary,
              moves,
              postId,
              now,
            ),
            tx,
          );
        }
      }),
    ).catch(rethrowAuthorFk);
    await this.tags.releaseCreated(scope, createdTags);
    if (wasPublic) {
      // New public slugs may have been old-URL redirect sources.
      const fresh = await this.load(this.prisma, scope.id, postId);
      await this.store.releasePaths(
        scope.id,
        postPaths(scope.primary, publicSlugs(fresh.translations)),
      );
    }
    // Drafts never reach the storefront: nothing to purge (§4.8).
    if (wasPublic) await this.store.revalidate(scope.id);
    return this.toOwner(scope, await this.load(this.prisma, scope.id, postId));
  }

  /**
   * Publish (§3.3): needs the primary-locale translation shown, with title
   * and body. Date = the given one, else the stored one, else now; more
   * than 60 s ahead schedules the post.
   */
  async publish(
    userId: string,
    postId: string,
    publishedAt?: string | null,
  ): Promise<OwnerPost> {
    const scope = await this.store.scope(userId);
    const existing = await this.load(this.prisma, scope.id, postId);
    const now = new Date();
    let date: Date;
    if (
      publishedAt !== undefined &&
      publishedAt !== null &&
      publishedAt !== ''
    ) {
      const t = Date.parse(publishedAt);
      if (
        !Number.isFinite(t) ||
        t > now.getTime() + BLOG_LIMITS.schedule_max_ms
      )
        throw blogErrors.scheduleInvalid();
      date = new Date(t);
    } else {
      date = existing.published_at ?? now;
    }
    const primary = existing.translations.find(
      (t) => t.locale === scope.primary,
    );
    if (!primary || !isTranslationPublic(primary))
      throw blogErrors.primaryRequired();
    const status =
      date.getTime() > now.getTime() + BLOG_LIMITS.schedule_grace_ms
        ? 'SCHEDULED'
        : 'PUBLISHED';
    await this.prisma.blogPost.updateMany({
      where: { id: postId, store_id: scope.id },
      data: { status, published_at: date },
    });
    const fresh = await this.load(this.prisma, scope.id, postId);
    if (isPostPublic(fresh, now)) {
      // Removal redirects of an earlier unpublish / old slugs would shadow
      // the post again (the proxy runs redirects before routing).
      await this.store.releasePaths(
        scope.id,
        postPaths(scope.primary, publicSlugs(fresh.translations)),
      );
    }
    await this.store.revalidate(scope.id);
    return this.toOwner(scope, fresh);
  }

  /** Back to DRAFT (date kept); a public post's URLs get the D17 redirect. */
  async unpublish(
    userId: string,
    postId: string,
    redirect?: RemovalRedirect | null,
  ): Promise<OwnerPost> {
    const scope = await this.store.scope(userId);
    const existing = await this.load(this.prisma, scope.id, postId);
    const now = new Date();
    const wasPublic = isPostPublic(existing, now);
    const target = await this.removalTarget(
      scope,
      redirect ?? { kind: 'blog' },
      postId,
      now,
    );
    await this.prisma.$transaction(async (tx) => {
      await tx.blogPost.updateMany({
        where: { id: postId, store_id: scope.id },
        data: { status: 'DRAFT' },
      });
      if (wasPublic)
        await this.writeRemoval(tx, scope, existing, target, postId, now);
    });
    if (existing.status !== 'DRAFT') await this.store.revalidate(scope.id);
    return this.toOwner(scope, await this.load(this.prisma, scope.id, postId));
  }

  /** Deletes a post (works with the app off); D17 redirect when it was public. */
  async remove(
    userId: string,
    postId: string,
    redirectParam?: string,
  ): Promise<{ deleted: true }> {
    const scope = await this.store.scope(userId);
    const existing = await this.load(this.prisma, scope.id, postId);
    const now = new Date();
    const wasPublic = isPostPublic(existing, now);
    const target = await this.removalTarget(
      scope,
      parseRedirectParam(redirectParam),
      postId,
      now,
    );
    await this.prisma.$transaction(async (tx) => {
      if (wasPublic)
        await this.writeRemoval(tx, scope, existing, target, postId, now);
      await tx.blogPost.deleteMany({
        where: { id: postId, store_id: scope.id },
      });
    });
    if (wasPublic) await this.store.revalidate(scope.id);
    return { deleted: true };
  }

  // ── Validation ───────────────────────────────────────────────────────────

  private clean(scope: BlogStoreScope, dto: BlogPostWriteInput): CleanPost {
    const list = Array.isArray(dto.translations) ? dto.translations : [];
    if (!list.length) throw blogErrors.titleRequired();
    const seen = new Set<string>();
    const translations = list.map((t): CleanTranslation => {
      if (!scope.locales.includes(t.locale))
        throw blogErrors.localeInvalid(t.locale);
      if (seen.has(t.locale)) throw blogErrors.localeDuplicate(t.locale);
      seen.add(t.locale);
      const title = blogLine(t.title);
      if (!title) throw blogErrors.titleRequired(t.locale);
      if (textLength(title) > BLOG_LIMITS.title_max)
        throw blogErrors.titleTooLong(t.locale);
      const excerpt = blogOptional(t.excerpt, { multiline: true });
      assertMax(excerpt, BLOG_LIMITS.excerpt_max, 'excerpt', t.locale);
      const cover_alt = blogOptional(t.cover_alt);
      assertMax(cover_alt, BLOG_LIMITS.cover_alt_max, 'cover_alt', t.locale);
      const meta_title = blogOptional(t.meta_title);
      assertMax(meta_title, BLOG_LIMITS.meta_title_max, 'meta_title', t.locale);
      const meta_desc = blogOptional(t.meta_desc);
      assertMax(meta_desc, BLOG_LIMITS.meta_desc_max, 'meta_desc', t.locale);
      const body = sanitizeBlogHtml(typeof t.body === 'string' ? t.body : '');
      if (body.length > BLOG_LIMITS.body_max)
        throw blogErrors.bodyTooLong(t.locale);
      if (blogProductRefs(body).length > BLOG_LIMITS.product_refs_per_body)
        throw blogErrors.tooManyEmbeds(t.locale);
      return {
        locale: t.locale,
        title,
        sentSlug: typeof t.slug === 'string' && t.slug.trim() ? t.slug : null,
        excerpt,
        body,
        auto_excerpt: autoExcerpt(body),
        reading_minutes: readingMinutes(body),
        cover_alt,
        meta_title,
        meta_desc,
        is_published: t.is_published === true,
      };
    });
    const author_name = blogOptional(dto.author_name);
    assertMax(author_name, BLOG_LIMITS.author_max, 'author_name');
    // M186: undefined keeps the stored author (an older dashboard never
    // sends it); null / '' = the store is the author; else a uuid of the store.
    const author_id =
      dto.author_id === undefined
        ? undefined
        : dto.author_id === null || dto.author_id === ''
          ? null
          : dto.author_id;
    if (typeof author_id === 'string' && !isUuid(author_id))
      throw blogErrors.authorNotFound();
    let cover_url: string | null = null;
    if (typeof dto.cover_url === 'string' && dto.cover_url.trim()) {
      cover_url = normalizeUploadUrl(dto.cover_url.trim(), apiUploadHosts());
      if (!isRteUploadPath(cover_url) || cover_url.length > 1024)
        throw blogErrors.coverInvalid();
    }
    const products = Array.isArray(dto.products) ? dto.products : [];
    const seenProducts = new Set<string>();
    const distinct = products.filter((p) => {
      const key = `${p.kind}:${p.id}`;
      if (seenProducts.has(key)) return false;
      seenProducts.add(key);
      return true;
    });
    if (distinct.length > BLOG_LIMITS.related_products)
      throw blogErrors.tooManyProducts();
    if (
      Array.isArray(dto.tags) &&
      dto.tags.length > BLOG_LIMITS.tags_per_post * 4
    )
      throw blogErrors.tooManyTags();
    const category_id =
      dto.category_id === null ||
      dto.category_id === undefined ||
      dto.category_id === ''
        ? null
        : dto.category_id;
    return {
      category_id,
      cover_url,
      author_name,
      author_id,
      is_featured: dto.is_featured === true,
      products: distinct,
      translations,
    };
  }

  /** Category, related products and the featured limit against the store. */
  private async assertRefs(
    scope: BlogStoreScope,
    clean: CleanPost,
    postId: string | null,
  ): Promise<void> {
    if (clean.category_id)
      await this.categories.assertOwn(this.prisma, scope.id, clean.category_id);
    if (clean.author_id)
      await this.authors.assertOwn(this.prisma, scope.id, clean.author_id);
    for (const p of clean.products) {
      if (!isUuid(p.id)) throw blogErrors.productNotFound();
      const found =
        p.kind === 'product'
          ? await this.prisma.product.findFirst({
              where: { id: p.id, creator_id: scope.creator_id },
              select: { id: true },
            })
          : scope.store_type === StoreType.INDEPENDENT
            ? null
            : await this.prisma.customProduct.findFirst({
                where: { id: p.id, creator_id: scope.creator_id },
                select: { id: true },
              });
      if (!found) throw blogErrors.productNotFound();
    }
    if (clean.is_featured) {
      const others = await this.prisma.blogPost.count({
        where: {
          store_id: scope.id,
          is_featured: true,
          ...(postId ? { id: { not: postId } } : {}),
        },
      });
      if (others >= BLOG_LIMITS.featured_per_store)
        throw blogErrors.limit('FEATURED');
    }
  }

  // ── Persistence ──────────────────────────────────────────────────────────

  /**
   * M186 (§2.4 b): a saved post without an author entity but with a typed
   * name (an older dashboard, an import) is linked to the author of that
   * name inside the write transaction, so no typed name survives a deploy.
   */
  private async linkTypedName(
    tx: Prisma.TransactionClient,
    scope: BlogStoreScope,
    postId: string,
    clean: CleanPost,
  ): Promise<void> {
    // Only a client that does not send `author_id` (pre-M186) gets its typed
    // name converted; an explicit null / '' means "no author" (D9).
    if (clean.author_id !== undefined || !clean.author_name) return;
    await this.authors.convertTypedNames(scope.id, tx, { postId });
  }

  /**
   * Replaces translations, tags and related products of a post inside `tx`.
   * Returns the stored translations (for the slug moves).
   */
  private async writeChildren(
    tx: Prisma.TransactionClient,
    scope: BlogStoreScope,
    postId: string,
    clean: CleanPost,
    tagIds: readonly string[],
    stored: readonly { locale: string; slug: string }[],
  ): Promise<
    {
      locale: string;
      slug: string;
      is_published: boolean;
      title: string;
      body: string;
    }[]
  > {
    const keep = clean.translations.map((t) => t.locale);
    await tx.blogPostTranslation.deleteMany({
      where: { post_id: postId, store_id: scope.id, locale: { notIn: keep } },
    });
    const out: {
      locale: string;
      slug: string;
      is_published: boolean;
      title: string;
      body: string;
    }[] = [];
    for (const t of clean.translations) {
      const prev = stored.find((s) => s.locale === t.locale)?.slug ?? null;
      const slug = await resolveBlogSlug(tx, {
        kind: 'post',
        storeId: scope.id,
        locale: t.locale,
        sent: t.sentSlug,
        title: t.title,
        stored: prev,
        id: postId,
      });
      const data = {
        title: t.title,
        slug,
        excerpt: t.excerpt,
        auto_excerpt: t.auto_excerpt,
        body: t.body,
        cover_alt: t.cover_alt,
        meta_title: t.meta_title,
        meta_desc: t.meta_desc,
        reading_minutes: t.reading_minutes,
        is_published: t.is_published,
      };
      const updated = await tx.blogPostTranslation.updateMany({
        where: { post_id: postId, store_id: scope.id, locale: t.locale },
        data,
      });
      if (!updated.count)
        await tx.blogPostTranslation.create({
          data: {
            post_id: postId,
            store_id: scope.id,
            locale: t.locale,
            ...data,
          },
          select: { id: true },
        });
      out.push({
        locale: t.locale,
        slug,
        is_published: t.is_published,
        title: t.title,
        body: t.body,
      });
    }
    await tx.blogPostTag.deleteMany({
      where: { post_id: postId, store_id: scope.id },
    });
    if (tagIds.length)
      await tx.blogPostTag.createMany({
        data: tagIds.map((tag_id, i) => ({
          post_id: postId,
          tag_id,
          store_id: scope.id,
          sort_order: i,
        })),
      });
    await tx.blogPostProduct.deleteMany({ where: { post_id: postId } });
    if (clean.products.length)
      await tx.blogPostProduct.createMany({
        data: clean.products.map((p, i) => ({
          post_id: postId,
          product_id: p.kind === 'product' ? p.id : null,
          custom_product_id: p.kind === 'custom_product' ? p.id : null,
          sort_order: i,
        })),
      });
    return out;
  }

  private async load(
    db: Db,
    storeId: string,
    postId: string,
  ): Promise<PostRow> {
    const row = isUuid(postId)
      ? await db.blogPost.findFirst({
          where: { id: postId, store_id: storeId },
          select: POST_SELECT,
        })
      : null;
    if (!row) throw blogErrors.postNotFound();
    return row;
  }

  // ── Removal redirects (D17) ───────────────────────────────────────────────

  private async removalTarget(
    scope: BlogStoreScope,
    redirect: RemovalRedirect,
    postId: string,
    now: Date,
  ): Promise<RemovalTarget> {
    if (redirect.kind === 'none') return { kind: 'none' };
    if (redirect.kind === 'blog') return { kind: 'blog' };
    if (redirect.kind === 'category') {
      if (!isUuid(redirect.id)) throw blogErrors.redirectTargetInvalid();
      const nodes = await this.prisma.blogCategory.findMany({
        where: { store_id: scope.id },
        select: {
          id: true,
          parent_id: true,
          sort_order: true,
          translations: { select: { locale: true, slug: true } },
        },
      });
      const cat = nodes.find((n) => n.id === redirect.id);
      if (!cat || !cat.translations.length)
        throw blogErrors.redirectTargetInvalid();
      // Public = the category archive has a public post besides this one.
      const live = await this.prisma.blogPost.count({
        where: {
          store_id: scope.id,
          id: { not: postId },
          category_id: { in: subtreeIds(nodes, cat.id) },
          ...publicPostWhere(now),
          translations: { some: publicTranslationWhere() },
        },
      });
      if (!live) throw blogErrors.redirectTargetInvalid();
      return { kind: 'category', slugs: cat.translations };
    }
    if (!isUuid(redirect.id)) throw blogErrors.redirectTargetInvalid();
    const product = await this.prisma.product.findFirst({
      where: {
        id: redirect.id,
        creator_id: scope.creator_id,
        status: ProductStatus.PUBLISHED,
      },
      select: { translations: { select: { locale: true, slug: true } } },
    });
    const custom =
      product || scope.store_type === StoreType.INDEPENDENT
        ? null
        : await this.prisma.customProduct.findFirst({
            where: {
              id: redirect.id,
              creator_id: scope.creator_id,
              status: ProductStatus.PUBLISHED,
            },
            select: { translations: { select: { locale: true, slug: true } } },
          });
    const slugs = (product ?? custom)?.translations.filter(
      (t): t is { locale: string; slug: string } => !!t.slug,
    );
    if (!slugs?.length) throw blogErrors.redirectTargetInvalid();
    return { kind: 'product', slugs };
  }

  private async writeRemoval(
    tx: Prisma.TransactionClient,
    scope: BlogStoreScope,
    post: PostRow,
    target: RemovalTarget,
    postId: string,
    now: Date,
  ): Promise<void> {
    if (target.kind === 'none') return;
    const prefixOf = (l: string) => (l === scope.primary ? null : l);
    const to = (locale: string): string => {
      const prefix = prefixOf(locale);
      if (target.kind === 'blog') return blogIndexPath(prefix);
      const own = target.slugs.find((s) => s.locale === locale);
      const primary =
        target.slugs.find((s) => s.locale === scope.primary) ?? target.slugs[0];
      const build = target.kind === 'category' ? blogCategoryPath : productPath;
      return own
        ? build(own.slug, prefix)
        : build(primary.slug, prefixOf(primary.locale));
    };
    const pub = publicSlugs(post.translations);
    const primarySlugs = new Set(
      pub.filter((t) => t.locale === scope.primary).map((t) => t.slug),
    );
    const moves: BlogPathMove[] = [];
    for (const t of pub) {
      moves.push({
        from: blogPostPath(t.slug, prefixOf(t.locale)),
        to: to(t.locale),
        locale: t.locale,
        slug: t.slug,
        unprefixed: false,
      });
      if (t.locale !== scope.primary && !primarySlugs.has(t.slug))
        moves.push({
          from: blogPostPath(t.slug, null),
          to: to(scope.primary),
          locale: scope.primary,
          slug: t.slug,
          unprefixed: true,
        });
    }
    await this.store.applyMoves(
      scope.id,
      await this.store.withoutServedPosts(
        tx,
        scope.id,
        scope.primary,
        moves,
        postId,
        now,
      ),
      tx,
    );
  }

  // ── Mapping ──────────────────────────────────────────────────────────────

  private toOwner(scope: BlogStoreScope, row: PostRow): OwnerPost {
    const now = new Date();
    const pickTitle = (list: { locale: string; title: string }[]) =>
      (list.find((t) => t.locale === scope.primary) ?? list[0])?.title ?? '';
    const products = row.products.flatMap<OwnerPostProduct>((p) => {
      if (p.product)
        return [
          {
            kind: 'product' as const,
            id: p.product.id,
            title: pickTitle(p.product.translations),
            image_url: p.product.images[0]?.url ?? null,
            status: p.product.status,
          },
        ];
      if (p.custom_product)
        return [
          {
            kind: 'custom_product' as const,
            id: p.custom_product.id,
            title: pickTitle(p.custom_product.translations),
            image_url: p.custom_product.mockup_images[0]?.url ?? null,
            status: p.custom_product.status,
          },
        ];
      return [];
    });
    const order = new Map(scope.locales.map((l, i) => [l, i]));
    const translations = [...row.translations].sort(
      (a, b) => (order.get(a.locale) ?? 99) - (order.get(b.locale) ?? 99),
    );
    return {
      id: row.id,
      status: row.status,
      published_at: row.published_at?.toISOString() ?? null,
      is_public: isPostPublic(row, now),
      is_featured: row.is_featured,
      category_id: row.category_id,
      cover_url: row.cover_url,
      author_name: row.author_name,
      author_id: row.author_id,
      author: row.author
        ? {
            id: row.author.id,
            name: row.author.name,
            slug: row.author.slug,
            avatar_url: row.author.avatar_url ?? null,
          }
        : null,
      tags: row.tags.map((t) => ({
        id: t.tag.id,
        translations: t.tag.translations.map((x) => ({
          locale: x.locale,
          name: x.name,
          slug: x.slug,
        })),
      })),
      products,
      translations: translations.map((t) => ({
        locale: t.locale,
        title: t.title,
        slug: t.slug,
        excerpt: t.excerpt ?? null,
        body: t.body,
        cover_alt: t.cover_alt ?? null,
        meta_title: t.meta_title ?? null,
        meta_desc: t.meta_desc ?? null,
        is_published: t.is_published,
        auto_excerpt: t.auto_excerpt,
        reading_minutes: t.reading_minutes,
        images_without_alt: imagesWithoutAlt(t.body),
      })),
      created_at: row.created_at.toISOString(),
      updated_at: row.updated_at.toISOString(),
    };
  }
}

type RemovalTarget =
  | { kind: 'none' }
  | { kind: 'blog' }
  | { kind: 'category' | 'product'; slugs: { locale: string; slug: string }[] };

/** Public (locale, slug) pairs of a post's translations (post rule apart). */
function publicSlugs(
  list: readonly {
    locale: string;
    slug: string;
    is_published: boolean;
    title: string;
    body: string;
  }[],
): LocaleSlug[] {
  return list
    .filter((t) => isTranslationPublic(t))
    .map((t) => ({ locale: t.locale, slug: t.slug }));
}

/** Every storefront path of the given translations (prefixed + unprefixed). */
function postPaths(primary: string, list: readonly LocaleSlug[]): string[] {
  return blogResourcePaths('post', primary, list);
}

/**
 * M186: the author was deleted between the check and the post write; the
 * FK `BlogPost_author_id_fkey` refuses it (P2003): 404, never a 500.
 */
export function rethrowAuthorFk(err: unknown): never {
  if (
    err instanceof Prisma.PrismaClientKnownRequestError &&
    err.code === 'P2003'
  ) {
    const meta = JSON.stringify(err.meta ?? {});
    if (/author_id/.test(meta) || /author_id/.test(err.message))
      throw blogErrors.authorNotFound();
  }
  throw err;
}

/** `blog|none|category:<id>|product:<id>`; default `blog` (D17). */
export function parseRedirectParam(raw: string | undefined): RemovalRedirect {
  const v = (raw ?? '').trim();
  if (!v || v === 'blog') return { kind: 'blog' };
  if (v === 'none') return { kind: 'none' };
  const m = /^(category|product):(.+)$/.exec(v);
  if (m) return { kind: m[1] as 'category' | 'product', id: m[2] };
  throw blogErrors.redirectTargetInvalid();
}
