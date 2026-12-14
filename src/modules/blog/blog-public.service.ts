import { Injectable } from '@nestjs/common';
import { Prisma, StoreStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { lookupSlug, slugLookupFilters } from '../../common/slug/wp-slug';
import { MarketsContextService } from '../markets/markets-context.service';
import { isPreview } from '../markets/preview-query';
import {
  StorefrontGateService,
  type StorefrontViewer,
} from '../storefront/storefront-gate.service';
import { StoreAppsService } from '../store-apps/store-apps.service';
import { firstImageUrl } from './blog-html';
import { authorLinksOf } from './blog-authors.service';
import { uploadDims, withDims, type ImageDims } from './blog-images';
import { normalizeBlogSettings, type BlogSettings } from './blog-settings';
import { escapeLike, flagParam, intParam, isUuid } from './blog-text';
import { ancestorsOf, subtreeIds, treeOrder } from './blog-tree';
import {
  isPostPublic,
  isTranslationPublic,
  publicInLocaleWhere,
  publicPostWhere,
  publicTranslationWhere,
} from './blog-visibility';
import {
  BLOG_APP_KEY,
  BLOG_LIMITS,
  blogErrors,
  type BlogMeta,
  type PublicAuthor,
  type PublicAuthorRef,
  type BlogSidebar,
  type BlogSitemap,
  type PostNavLink,
  type PublicCategory,
  type PublicPost,
  type PublicPostCard,
  type PublicPostList,
  type PublicTerm,
  type TermRef,
} from './blog.types';

export interface PublicBlogQuery {
  locale?: string;
  market?: string;
  preview?: string;
}

export interface PublicPostsQuery extends PublicBlogQuery {
  page?: string;
  limit?: string;
  category?: string;
  tag?: string;
  author?: string;
  s?: string;
  featured?: string;
  sticky?: string;
  exclude?: string;
}

interface Ctx {
  storeId: string;
  /** Served locales, fallback first (market locales when a market resolves). */
  served: string[];
  fallback: string;
  locale: string;
  settings: BlogSettings;
  /** Owner / admin of the store (sees drafts of a single post). */
  owner: boolean;
  now: Date;
}

const CATEGORY_NODE_SELECT = {
  id: true,
  parent_id: true,
  sort_order: true,
  translations: {
    select: {
      locale: true,
      name: true,
      slug: true,
      description: true,
      meta_title: true,
      meta_desc: true,
    },
  },
} satisfies Prisma.BlogCategorySelect;

type CategoryNode = Prisma.BlogCategoryGetPayload<{
  select: typeof CATEGORY_NODE_SELECT;
}>;

function cardSelect(locale: string) {
  return {
    id: true,
    published_at: true,
    updated_at: true,
    is_featured: true,
    cover_url: true,
    translations: {
      where: publicTranslationWhere(locale),
      select: {
        locale: true,
        slug: true,
        title: true,
        excerpt: true,
        auto_excerpt: true,
        cover_alt: true,
        reading_minutes: true,
      },
    },
    category: {
      select: {
        translations: {
          where: { locale },
          select: { slug: true, name: true },
        },
      },
    },
    // M186: author line of the card.
    author_name: true,
    author: {
      select: {
        slug: true,
        name: true,
        translations: { where: { locale }, select: { name: true } },
      },
    },
  } satisfies Prisma.BlogPostSelect;
}

/** Author select of the public reads (texts of the served locales). */
function authorSelect(served: readonly string[]) {
  return {
    id: true,
    slug: true,
    name: true,
    avatar_url: true,
    links: true,
    created_at: true,
    updated_at: true,
    translations: {
      where: { locale: { in: [...served] } },
      select: { locale: true, name: true, job_title: true, bio: true },
    },
  } satisfies Prisma.BlogAuthorSelect;
}

type AuthorRow = Prisma.BlogAuthorGetPayload<{
  select: ReturnType<typeof authorSelect>;
}>;

/** M186: PublicAuthor of one locale (no cross-locale fallback of texts). */
function toPublicAuthor(
  row: AuthorRow,
  locale: string,
  postCount: number,
  translations: { locale: string; slug: string }[],
  dims: ReadonlyMap<string, ImageDims>,
): PublicAuthor {
  const t = row.translations.find((x) => x.locale === locale);
  const links = authorLinksOf(row.links);
  return {
    id: row.id,
    slug: row.slug,
    name: t?.name || row.name,
    avatar: row.avatar_url ? withDims(row.avatar_url, dims) : null,
    job_title: t?.job_title ?? null,
    bio: t?.bio ?? null,
    links: (Object.keys(links) as (keyof typeof links)[]).map((kind) => ({
      kind,
      url: links[kind] as string,
    })),
    post_count: postCount,
    translations,
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
  };
}

type CardRow = Prisma.BlogPostGetPayload<{
  select: ReturnType<typeof cardSelect>;
}>;

const ORDER_NEWEST: Prisma.BlogPostOrderByWithRelationInput[] = [
  { published_at: 'desc' },
  { id: 'desc' },
];

const iso = (d: Date) => d.toISOString();

/** `modified_at = max(updated_at, published_at)` (A8). */
function modifiedAt(updated: Date, published: Date | null): Date {
  return published && published.getTime() > updated.getTime()
    ? published
    : updated;
}

function toCard(row: CardRow): PublicPostCard | null {
  const t = row.translations[0];
  if (!t || !row.published_at) return null;
  const cat = row.category?.translations[0];
  return {
    id: row.id,
    locale: t.locale,
    slug: t.slug,
    title: t.title,
    excerpt: t.excerpt || t.auto_excerpt || '',
    cover: row.cover_url
      ? { url: row.cover_url, alt: t.cover_alt ?? null }
      : null,
    published_at: iso(row.published_at),
    modified_at: iso(modifiedAt(row.updated_at, row.published_at)),
    reading_minutes: t.reading_minutes,
    is_featured: row.is_featured,
    category: cat ? { slug: cat.slug, name: cat.name } : null,
    author: cardAuthor(row),
  };
}

/** Entity name in the card locale, else the trimmed typed name, else null. */
function cardAuthor(row: CardRow): PublicAuthorRef | null {
  if (row.author)
    return {
      slug: row.author.slug,
      name: row.author.translations[0]?.name || row.author.name,
    };
  const typed = row.author_name?.trim();
  return typed ? { slug: null, name: typed } : null;
}

const cards = (rows: CardRow[]) =>
  rows.map(toCard).filter((c): c is PublicPostCard => c !== null);

/** Columns a PostNavLink is built from (M185: cover + date for thumbnails). */
type NavRow = {
  cover_url: string | null;
  published_at: Date | null;
  translations: { slug: string; title: string; cover_alt: string | null }[];
};

/**
 * Previous / next / recent link of a public post. Null without a public
 * translation; `published_at` is set on every public post (D4 of M184).
 */
function toNavLink(row: NavRow | null | undefined): PostNavLink | null {
  const t = row?.translations[0];
  if (!row || !t || !row.published_at) return null;
  return {
    slug: t.slug,
    title: t.title,
    cover: row.cover_url
      ? { url: row.cover_url, alt: t.cover_alt ?? null }
      : null,
    published_at: iso(row.published_at),
  };
}

/** NFC lower-case comparison form of a slug (storefront lookup rule). */
const slugKey = (s: string) => s.normalize('NFC').toLowerCase();

/**
 * Public blog reads (M184 §4.3). Part of the storefront family: no
 * @RequireApp (it answers 403 on a DRAFT store even for its owner), but the
 * M180 pattern instead: store by slug, `gate.allows(store, viewer)` (LIVE, or
 * the owner / an admin previewing), then the app must be in effect
 * (`enabledOrUnknown === true`, fails closed). Every query filters the store
 * and the single visibility rule (blog-visibility.ts). Values that never
 * leave: store_id, created_by, external_ref, status (except owner preview),
 * unpublished data.
 */
@Injectable()
export class BlogPublicService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storeApps: StoreAppsService,
    private readonly markets: MarketsContextService,
    private readonly gate: StorefrontGateService,
  ) {}

  // ── Context ──────────────────────────────────────────────────────────────

  /**
   * The request context, or `closed` when the store is not open to the
   * viewer. 404 STOREFRONT_STORE_NOT_FOUND for an unknown / suspended store,
   * 404 BLOG_NOT_FOUND when the app is not in effect.
   */
  private async context(
    slug: string,
    q: PublicBlogQuery,
    viewer: StorefrontViewer | null,
  ): Promise<Ctx | 'closed'> {
    const store = await this.prisma.store.findUnique({
      where: { slug },
      select: {
        id: true,
        status: true,
        language_config: {
          select: { primary_locale: true, secondary_locales: true },
        },
      },
    });
    if (!store || store.status === StoreStatus.SUSPENDED)
      throw blogErrors.storefrontStoreNotFound();
    if (!(await this.gate.allows(store, viewer))) return 'closed';
    if (
      (await this.storeApps.enabledOrUnknown(store.id, BLOG_APP_KEY)) !== true
    )
      throw blogErrors.notFound();
    const market =
      isPreview(q.preview) && q.market
        ? await this.markets.resolve(store.id, q.market, { preview: true })
        : await this.markets.resolve(store.id, q.market);
    const primary = store.language_config?.primary_locale || 'en';
    const served = [
      ...new Set(
        market
          ? [market.defaultLocale, ...market.locales]
          : [primary, ...(store.language_config?.secondary_locales ?? [])],
      ),
    ];
    const fallback = served[0];
    const locale = q.locale && served.includes(q.locale) ? q.locale : fallback;
    const settings = normalizeBlogSettings(
      await this.storeApps.getSettings(store.id, BLOG_APP_KEY),
    );
    const owner = viewer
      ? await this.gate.isOwnerOrAdmin(store.id, viewer)
      : false;
    return {
      storeId: store.id,
      served,
      fallback,
      locale,
      settings,
      owner,
      now: new Date(),
    };
  }

  private async open(
    slug: string,
    q: PublicBlogQuery,
    viewer: StorefrontViewer | null,
  ): Promise<Ctx> {
    const ctx = await this.context(slug, q, viewer);
    if (ctx === 'closed') throw blogErrors.notFound();
    return ctx;
  }

  private meta(ctx: Ctx): BlogMeta {
    const s = ctx.settings;
    return {
      title: s.title[ctx.locale] ?? null,
      description: s.description[ctx.locale] ?? null,
      show_author: s.show_author,
      show_reading_time: s.show_reading_time,
      show_share: s.show_share,
      posts_per_page: s.posts_per_page,
      sidebar_widgets: [...s.sidebar_widgets],
    };
  }

  // ── Lists ────────────────────────────────────────────────────────────────

  async posts(
    slug: string,
    q: PublicPostsQuery,
    viewer: StorefrontViewer | null,
  ): Promise<PublicPostList> {
    const ctx = await this.open(slug, q, viewer);
    const hasCategory = typeof q.category === 'string' && q.category !== '';
    const hasTag = typeof q.tag === 'string' && q.tag !== '';
    const hasAuthor = typeof q.author === 'string' && q.author !== '';
    const hasSearch = typeof q.s === 'string';
    if ([hasCategory, hasTag, hasAuthor, hasSearch].filter(Boolean).length > 1)
      throw blogErrors.queryInvalid('filters');
    let search: string | null = null;
    if (hasSearch) {
      search = (q.s as string).normalize('NFC').trim();
      if (!search || [...search].length > BLOG_LIMITS.search_max)
        throw blogErrors.queryInvalid('s');
    }
    const rawPage = intParam(q.page, 1, 1, BLOG_LIMITS.list_max_page);
    if (search !== null && rawPage > BLOG_LIMITS.search_max_page)
      throw blogErrors.queryInvalid('page');
    const page = rawPage;
    const limit = intParam(
      q.limit,
      ctx.settings.posts_per_page,
      1,
      BLOG_LIMITS.public_limit_max,
    );

    const and: Prisma.BlogPostWhereInput[] = [
      { store_id: ctx.storeId },
      publicInLocaleWhere(ctx.now, ctx.locale),
    ];
    let category: PublicTerm | null = null;
    let tag: PublicTerm | null = null;
    let author: PublicAuthor | null = null;
    if (hasCategory) {
      const r = await this.categoryTerm(ctx, q.category as string);
      category = r.term;
      and.push({ category_id: { in: r.subtree } });
    }
    if (hasTag) {
      tag = await this.tagTerm(ctx, q.tag as string);
      and.push({ tags: { some: { tag_id: tag.id } } });
    }
    if (hasAuthor) {
      author = await this.authorTerm(ctx, q.author as string);
      and.push({ author_id: author.id });
    }
    if (search !== null) {
      const contains = {
        contains: escapeLike(search),
        mode: 'insensitive' as const,
      };
      and.push({
        translations: {
          some: {
            ...publicTranslationWhere(ctx.locale),
            OR: [
              { title: contains },
              { excerpt: contains },
              { auto_excerpt: contains },
            ],
          },
        },
      });
    }
    if (flagParam(q.featured)) and.push({ is_featured: true });
    if (isUuid(q.exclude)) and.push({ id: { not: q.exclude } });
    // Sticky posts (D15) only on the plain index: excluded from `items` on
    // every page, listed on page 1.
    const stickyOn =
      flagParam(q.sticky) &&
      !hasCategory &&
      !hasTag &&
      !hasAuthor &&
      search === null;
    const itemsWhere: Prisma.BlogPostWhereInput = {
      AND: stickyOn ? [...and, { is_featured: false }] : and,
    };
    const select = cardSelect(ctx.locale);
    const [total, rows, sticky, indexLocales] = await Promise.all([
      this.prisma.blogPost.count({ where: itemsWhere }),
      this.prisma.blogPost.findMany({
        where: itemsWhere,
        orderBy: ORDER_NEWEST,
        skip: (page - 1) * limit,
        take: limit,
        select,
      }),
      stickyOn && page === 1
        ? this.prisma.blogPost.findMany({
            where: { AND: [...and, { is_featured: true }] },
            orderBy: ORDER_NEWEST,
            take: BLOG_LIMITS.featured_per_store,
            select,
          })
        : Promise.resolve([] as CardRow[]),
      this.indexLocales(ctx),
    ]);
    return {
      blog: this.meta(ctx),
      locale: ctx.locale,
      fallback_locale: ctx.fallback,
      index_locales: indexLocales,
      sticky: cards(sticky),
      items: cards(rows),
      page,
      limit,
      total,
      total_pages: Math.max(1, Math.ceil(total / limit)),
      category,
      tag,
      author,
      search: search !== null ? { q: search } : null,
    };
  }

  /** Served locales with at least one public post, in served order. */
  private async indexLocales(ctx: Ctx): Promise<string[]> {
    const rows = await this.prisma.blogPostTranslation.groupBy({
      by: ['locale'],
      where: {
        store_id: ctx.storeId,
        ...publicTranslationWhere(ctx.served),
        post: publicPostWhere(ctx.now),
      },
    });
    const have = new Set(rows.map((r) => r.locale));
    return ctx.served.filter((l) => have.has(l));
  }

  // ── Terms ────────────────────────────────────────────────────────────────

  private loadCategories(storeId: string): Promise<CategoryNode[]> {
    return this.prisma.blogCategory.findMany({
      where: { store_id: storeId },
      select: CATEGORY_NODE_SELECT,
    });
  }

  /** Public posts per category (direct) in `locale`. */
  private async directCounts(
    ctx: Ctx,
    locale: string,
  ): Promise<Map<string, number>> {
    const rows = await this.prisma.blogPost.groupBy({
      by: ['category_id'],
      where: {
        store_id: ctx.storeId,
        category_id: { not: null },
        ...publicInLocaleWhere(ctx.now, locale),
      },
      _count: { _all: true },
    });
    return new Map(
      rows
        .filter((r) => r.category_id)
        .map((r) => [r.category_id as string, r._count._all]),
    );
  }

  private subtreeCount(
    nodes: readonly CategoryNode[],
    id: string,
    counts: ReadonlyMap<string, number>,
  ): number {
    return subtreeIds(nodes, id).reduce((n, i) => n + (counts.get(i) ?? 0), 0);
  }

  /** Per served locale: public posts per category (direct). */
  private async countsByLocale(
    ctx: Ctx,
  ): Promise<Map<string, Map<string, number>>> {
    const out = new Map<string, Map<string, number>>();
    await Promise.all(
      ctx.served.map(async (l) => out.set(l, await this.directCounts(ctx, l))),
    );
    return out;
  }

  /**
   * Category archive head + subtree ids. The slug is looked up in the served
   * locale first, then in any served locale; the term answers in the served
   * locale (its own slug there, the web 308s) or 404 when it has no
   * translation there or no public post in its subtree.
   */
  private async categoryTerm(
    ctx: Ctx,
    raw: string,
  ): Promise<{ term: PublicTerm; subtree: string[] }> {
    const nodes = await this.loadCategories(ctx.storeId);
    const want = slugKey(lookupSlug(raw));
    let node: CategoryNode | undefined;
    for (const l of [
      ctx.locale,
      ...ctx.served.filter((x) => x !== ctx.locale),
    ]) {
      node = nodes.find((n) =>
        n.translations.some((t) => t.locale === l && slugKey(t.slug) === want),
      );
      if (node) break;
    }
    const own = node?.translations.find((t) => t.locale === ctx.locale);
    if (!node || !own) throw blogErrors.notFound();
    const byLocale = await this.countsByLocale(ctx);
    const count = (l: string) =>
      this.subtreeCount(nodes, node.id, byLocale.get(l) ?? new Map());
    if (count(ctx.locale) === 0) throw blogErrors.notFound();
    const translated = (l: string) => (n: CategoryNode) =>
      n.translations.some((t) => t.locale === l);
    return {
      subtree: subtreeIds(nodes, node.id),
      term: {
        id: node.id,
        slug: own.slug,
        name: own.name,
        description: own.description ?? null,
        meta_title: own.meta_title ?? null,
        meta_desc: own.meta_desc ?? null,
        translations: node.translations
          .filter((t) => ctx.served.includes(t.locale) && count(t.locale) > 0)
          .sort(
            (a, b) =>
              ctx.served.indexOf(a.locale) - ctx.served.indexOf(b.locale),
          )
          .map((t) => ({ locale: t.locale, slug: t.slug })),
        ancestors: ancestorsOf(nodes, node.id, translated(ctx.locale)).map(
          (a) => this.termRef(a, ctx.locale),
        ),
      },
    };
  }

  private termRef(node: CategoryNode, locale: string): TermRef {
    const t = node.translations.find((x) => x.locale === locale)!;
    return { slug: t.slug, name: t.name };
  }

  /** Tag archive head (same lookup and 404 rules as categories). */
  private async tagTerm(ctx: Ctx, raw: string): Promise<PublicTerm> {
    const find = async (where: Prisma.StringFilter) =>
      this.prisma.blogTagTranslation.findMany({
        where: {
          store_id: ctx.storeId,
          locale: { in: ctx.served },
          slug: where,
        },
        select: { tag_id: true, locale: true },
      });
    const [exact, insensitive] = slugLookupFilters(raw);
    let hits = await find(exact);
    if (!hits.length) hits = await find(insensitive);
    const order = [ctx.locale, ...ctx.served.filter((x) => x !== ctx.locale)];
    hits.sort((a, b) => order.indexOf(a.locale) - order.indexOf(b.locale));
    const tagId = hits[0]?.tag_id;
    if (!tagId) throw blogErrors.notFound();
    const translations = await this.prisma.blogTagTranslation.findMany({
      where: { tag_id: tagId, store_id: ctx.storeId },
      select: { locale: true, name: true, slug: true, description: true },
    });
    const own = translations.find((t) => t.locale === ctx.locale);
    if (!own) throw blogErrors.notFound();
    const rows = await this.prisma.blogPostTranslation.groupBy({
      by: ['locale'],
      where: {
        store_id: ctx.storeId,
        ...publicTranslationWhere(ctx.served),
        post: {
          ...publicPostWhere(ctx.now),
          tags: { some: { tag_id: tagId } },
        },
      },
    });
    const withPosts = new Set(rows.map((r) => r.locale));
    if (!withPosts.has(ctx.locale)) throw blogErrors.notFound();
    return {
      id: tagId,
      slug: own.slug,
      name: own.name,
      description: own.description ?? null,
      meta_title: null,
      meta_desc: null,
      translations: translations
        .filter((t) => withPosts.has(t.locale))
        .sort(
          (a, b) => ctx.served.indexOf(a.locale) - ctx.served.indexOf(b.locale),
        )
        .map((t) => ({ locale: t.locale, slug: t.slug })),
      ancestors: [],
    };
  }

  /**
   * M186: author archive head. One slug per author (exact, then
   * case-insensitive lookup); 404 when unknown or without a public post in
   * the served locale. `translations` = served locales with public posts.
   */
  private async authorTerm(ctx: Ctx, raw: string): Promise<PublicAuthor> {
    const select = authorSelect(ctx.served);
    const find = (where: Prisma.StringFilter) =>
      this.prisma.blogAuthor.findFirst({
        where: { store_id: ctx.storeId, slug: where },
        select,
      });
    const [exact, insensitive] = slugLookupFilters(raw);
    const row = (await find(exact)) ?? (await find(insensitive));
    if (!row) throw blogErrors.notFound();
    const groups = await this.prisma.blogPostTranslation.groupBy({
      by: ['locale'],
      where: {
        store_id: ctx.storeId,
        ...publicTranslationWhere(ctx.served),
        post: { ...publicPostWhere(ctx.now), author_id: row.id },
      },
      _count: { _all: true },
    });
    const counts = new Map(groups.map((g) => [g.locale, g._count._all]));
    const count = counts.get(ctx.locale) ?? 0;
    if (!count) throw blogErrors.notFound();
    const dims = await uploadDims(this.prisma, [row.avatar_url]);
    return toPublicAuthor(
      row,
      ctx.locale,
      count,
      ctx.served
        .filter((l) => counts.has(l))
        .map((locale) => ({ locale, slug: row.slug })),
      dims,
    );
  }

  /**
   * Categories of the locale in tree order: only those with a translation
   * in the locale and at least one public post in their subtree; an
   * untranslated ancestor is skipped (parent = nearest translated one).
   */
  private async publicCategories(ctx: Ctx): Promise<PublicCategory[]> {
    const [nodes, byLocale] = await Promise.all([
      this.loadCategories(ctx.storeId),
      this.countsByLocale(ctx),
    ]);
    const counts = byLocale.get(ctx.locale) ?? new Map<string, number>();
    const shown = (n: CategoryNode) =>
      n.translations.some((t) => t.locale === ctx.locale) &&
      this.subtreeCount(nodes, n.id, counts) > 0;
    const out: PublicCategory[] = [];
    for (const { node } of treeOrder(nodes)) {
      if (!shown(node)) continue;
      const ancestors = ancestorsOf(nodes, node.id, shown);
      const own = node.translations.find((t) => t.locale === ctx.locale)!;
      out.push({
        id: node.id,
        slug: own.slug,
        name: own.name,
        parent_id: ancestors.length ? ancestors[ancestors.length - 1].id : null,
        depth: ancestors.length + 1,
        post_count: this.subtreeCount(nodes, node.id, counts),
        translations: node.translations
          .filter(
            (t) =>
              ctx.served.includes(t.locale) &&
              this.subtreeCount(
                nodes,
                node.id,
                byLocale.get(t.locale) ?? new Map(),
              ) > 0,
          )
          .sort(
            (a, b) =>
              ctx.served.indexOf(a.locale) - ctx.served.indexOf(b.locale),
          )
          .map((t) => ({ locale: t.locale, slug: t.slug })),
      });
    }
    return out;
  }

  async categories(
    slug: string,
    q: PublicBlogQuery,
    viewer: StorefrontViewer | null,
  ): Promise<PublicCategory[]> {
    const ctx = await this.open(slug, q, viewer);
    return this.publicCategories(ctx);
  }

  // ── Single post ──────────────────────────────────────────────────────────

  async post(
    slug: string,
    postSlug: string,
    q: PublicBlogQuery,
    viewer: StorefrontViewer | null,
  ): Promise<PublicPost> {
    const ctx = await this.open(slug, q, viewer);
    const find = (where: Prisma.StringFilter) =>
      this.prisma.blogPostTranslation.findMany({
        where: {
          store_id: ctx.storeId,
          locale: { in: ctx.served },
          slug: where,
        },
        select: { post_id: true, locale: true },
      });
    const [exact, insensitive] = slugLookupFilters(postSlug);
    let hits = await find(exact);
    if (!hits.length) hits = await find(insensitive);
    const order = [ctx.locale, ...ctx.served.filter((x) => x !== ctx.locale)];
    hits.sort((a, b) => order.indexOf(a.locale) - order.indexOf(b.locale));

    for (const postId of [...new Set(hits.map((h) => h.post_id))]) {
      const post = await this.prisma.blogPost.findFirst({
        where: { id: postId, store_id: ctx.storeId },
        select: {
          id: true,
          status: true,
          published_at: true,
          updated_at: true,
          is_featured: true,
          cover_url: true,
          author_name: true,
          category_id: true,
          author_id: true,
          author: { select: authorSelect(ctx.served) },
          translations: {
            where: { locale: { in: ctx.served } },
            select: {
              locale: true,
              slug: true,
              title: true,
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
            orderBy: { sort_order: 'asc' },
            select: {
              tag: {
                select: {
                  translations: {
                    where: { locale: ctx.locale },
                    select: { slug: true, name: true },
                  },
                },
              },
            },
          },
          products: {
            orderBy: { sort_order: 'asc' },
            select: { product_id: true, custom_product_id: true },
          },
        },
      });
      if (!post) continue;
      const postPublic = isPostPublic(post, ctx.now);
      if (!postPublic && !ctx.owner) continue;
      const pub = (l: string) =>
        post.translations.find(
          (t) => t.locale === l && postPublic && isTranslationPublic(t),
        );
      const any = (l: string) => post.translations.find((t) => t.locale === l);
      let served = pub(ctx.locale);
      let preview = false;
      if (!served && ctx.owner && any(ctx.locale)) {
        served = any(ctx.locale);
        preview = true;
      }
      if (!served) served = pub(ctx.fallback);
      if (!served && ctx.owner) {
        served = order.map(any).find(Boolean);
        preview = Boolean(served);
      }
      if (!served) throw blogErrors.notFound();
      return this.buildPost(ctx, post, served, preview, postPublic);
    }
    throw blogErrors.notFound();
  }

  private async buildPost(
    ctx: Ctx,
    post: {
      id: string;
      status: string;
      published_at: Date | null;
      updated_at: Date;
      is_featured: boolean;
      cover_url: string | null;
      author_name: string | null;
      category_id: string | null;
      author_id: string | null;
      author: AuthorRow | null;
      translations: {
        locale: string;
        slug: string;
        title: string;
        excerpt: string | null;
        auto_excerpt: string;
        body: string;
        cover_alt: string | null;
        meta_title: string | null;
        meta_desc: string | null;
        reading_minutes: number;
        is_published: boolean;
      }[];
      tags: { tag: { translations: { slug: string; name: string }[] } }[];
      products: {
        product_id: string | null;
        custom_product_id: string | null;
      }[];
    },
    t: (typeof post.translations)[number],
    preview: boolean,
    postPublic: boolean,
  ): Promise<PublicPost> {
    const locale = t.locale;
    let category: TermRef | null = null;
    let ancestors: TermRef[] = [];
    if (post.category_id) {
      const nodes = await this.loadCategories(ctx.storeId);
      const node = nodes.find((n) => n.id === post.category_id);
      const own = node?.translations.find((x) => x.locale === locale);
      if (node && own) {
        category = { slug: own.slug, name: own.name };
        ancestors = ancestorsOf(nodes, node.id, (n) =>
          n.translations.some((x) => x.locale === locale),
        ).map((a) => this.termRef(a, locale));
      }
    }
    const published = post.published_at ?? post.updated_at;
    const [related, nav, author, dims] = await Promise.all([
      this.relatedPosts(ctx, post.id, post.category_id, locale),
      preview
        ? Promise.resolve({ previous: null, next: null })
        : this.navigation(ctx, post.id, published, locale),
      post.author
        ? this.postAuthorStats(ctx, post.author.id, locale)
        : Promise.resolve(null),
      uploadDims(this.prisma, [post.cover_url, post.author?.avatar_url]),
    ]);
    const localeCtx = { ...ctx, locale };
    return {
      id: post.id,
      locale,
      slug: t.slug,
      title: t.title,
      excerpt: t.excerpt || t.auto_excerpt || '',
      cover: post.cover_url
        ? { ...withDims(post.cover_url, dims), alt: t.cover_alt ?? null }
        : null,
      published_at: iso(published),
      modified_at: iso(modifiedAt(post.updated_at, post.published_at)),
      reading_minutes: t.reading_minutes,
      is_featured: post.is_featured,
      category,
      blog: this.meta(localeCtx),
      preview,
      requested_locale: ctx.locale,
      author_name: post.author_name,
      author:
        post.author && author
          ? toPublicAuthor(
              post.author,
              locale,
              author.count,
              author.translations.map((l) => ({
                locale: l,
                slug: post.author!.slug,
              })),
              dims,
            )
          : null,
      first_image_url: firstImageUrl(t.body),
      body_html: t.body,
      meta_title: t.meta_title ?? null,
      meta_desc: t.meta_desc ?? null,
      category_ancestors: ancestors,
      tags:
        locale === ctx.locale
          ? post.tags.flatMap((x) => x.tag.translations.slice(0, 1))
          : await this.tagRefs(post.id, locale),
      translations: postPublic
        ? post.translations
            .filter((x) => isTranslationPublic(x))
            .sort(
              (a, b) =>
                ctx.served.indexOf(a.locale) - ctx.served.indexOf(b.locale),
            )
            .map((x) => ({ locale: x.locale, slug: x.slug, title: x.title }))
        : [],
      products: post.products.flatMap<{
        kind: 'product' | 'custom_product';
        id: string;
      }>((p) =>
        p.product_id
          ? [{ kind: 'product' as const, id: p.product_id }]
          : p.custom_product_id
            ? [{ kind: 'custom_product' as const, id: p.custom_product_id }]
            : [],
      ),
      related_posts: related,
      previous: nav.previous,
      next: nav.next,
    };
  }

  /**
   * Public post count of an author in `locale` and the served locales where
   * the author page exists (>= 1 public post). One grouped query.
   */
  private async postAuthorStats(
    ctx: Ctx,
    authorId: string,
    locale: string,
  ): Promise<{ count: number; translations: string[] }> {
    const groups = await this.prisma.blogPostTranslation.groupBy({
      by: ['locale'],
      where: {
        store_id: ctx.storeId,
        ...publicTranslationWhere(ctx.served),
        post: { ...publicPostWhere(ctx.now), author_id: authorId },
      },
      _count: { _all: true },
    });
    const counts = new Map(groups.map((g) => [g.locale, g._count._all]));
    return {
      count: counts.get(locale) ?? 0,
      translations: ctx.served.filter((l) => counts.has(l)),
    };
  }

  private async tagRefs(postId: string, locale: string): Promise<TermRef[]> {
    const rows = await this.prisma.blogPostTag.findMany({
      where: { post_id: postId },
      orderBy: { sort_order: 'asc' },
      select: {
        tag: {
          select: {
            translations: {
              where: { locale },
              select: { slug: true, name: true },
            },
          },
        },
      },
    });
    return rows.flatMap((r) => r.tag.translations.slice(0, 1));
  }

  /** Up to 3 public posts of the locale: same category first, newest first. */
  private async relatedPosts(
    ctx: Ctx,
    postId: string,
    categoryId: string | null,
    locale: string,
  ): Promise<PublicPostCard[]> {
    const base: Prisma.BlogPostWhereInput[] = [
      { store_id: ctx.storeId, id: { not: postId } },
      publicInLocaleWhere(ctx.now, locale),
    ];
    const select = cardSelect(locale);
    const same = categoryId
      ? await this.prisma.blogPost.findMany({
          where: { AND: [...base, { category_id: categoryId }] },
          orderBy: ORDER_NEWEST,
          take: BLOG_LIMITS.related_posts,
          select,
        })
      : [];
    const rest =
      same.length < BLOG_LIMITS.related_posts
        ? await this.prisma.blogPost.findMany({
            where: {
              AND: [
                ...base,
                { id: { notIn: [postId, ...same.map((s) => s.id)] } },
              ],
            },
            orderBy: ORDER_NEWEST,
            take: BLOG_LIMITS.related_posts - same.length,
            select,
          })
        : [];
    return cards([...same, ...rest]);
  }

  /** Previous (older) / next (newer) public post of the locale (D20). */
  private async navigation(
    ctx: Ctx,
    postId: string,
    publishedAt: Date,
    locale: string,
  ): Promise<{ previous: PostNavLink | null; next: PostNavLink | null }> {
    const base = {
      store_id: ctx.storeId,
      ...publicInLocaleWhere(ctx.now, locale),
    };
    const select = {
      cover_url: true,
      published_at: true,
      translations: {
        where: publicTranslationWhere(locale),
        select: { slug: true, title: true, cover_alt: true },
      },
    } satisfies Prisma.BlogPostSelect;
    const [older, newer] = await Promise.all([
      this.prisma.blogPost.findFirst({
        where: {
          ...base,
          OR: [
            { published_at: { lt: publishedAt } },
            { published_at: publishedAt, id: { lt: postId } },
          ],
        },
        orderBy: [{ published_at: 'desc' }, { id: 'desc' }],
        select,
      }),
      this.prisma.blogPost.findFirst({
        where: {
          ...base,
          OR: [
            { published_at: { gt: publishedAt } },
            { published_at: publishedAt, id: { gt: postId } },
          ],
        },
        orderBy: [{ published_at: 'asc' }, { id: 'asc' }],
        select,
      }),
    ]);
    return { previous: toNavLink(older), next: toNavLink(newer) };
  }

  // ── Sidebar ──────────────────────────────────────────────────────────────

  async sidebar(
    slug: string,
    q: PublicBlogQuery,
    viewer: StorefrontViewer | null,
  ): Promise<BlogSidebar> {
    const ctx = await this.open(slug, q, viewer);
    const s = ctx.settings;
    const on = (w: string) => s.sidebar_widgets.includes(w as never);
    const [recent, categories, tags] = await Promise.all([
      on('recent') ? this.recent(ctx, s.sidebar_recent_count) : null,
      on('categories') ? this.publicCategories(ctx) : null,
      on('tags') ? this.tagCloud(ctx, s.sidebar_tag_limit) : null,
    ]);
    return {
      widgets: [...s.sidebar_widgets],
      recent,
      categories: categories
        ? categories.map((c) => ({
            id: c.id,
            slug: c.slug,
            name: c.name,
            parent_id: c.parent_id,
            depth: c.depth,
            post_count: s.sidebar_category_counts ? c.post_count : null,
          }))
        : null,
      tags,
    };
  }

  private async recent(ctx: Ctx, take: number): Promise<PostNavLink[]> {
    const rows = await this.prisma.blogPost.findMany({
      where: {
        store_id: ctx.storeId,
        ...publicInLocaleWhere(ctx.now, ctx.locale),
      },
      orderBy: ORDER_NEWEST,
      take,
      select: {
        cover_url: true,
        published_at: true,
        translations: {
          where: publicTranslationWhere(ctx.locale),
          select: { slug: true, title: true, cover_alt: true },
        },
      },
    });
    return rows.map(toNavLink).filter((l): l is PostNavLink => l !== null);
  }

  /** Tags of the locale with the most public posts (ties by name). */
  private async tagCloud(
    ctx: Ctx,
    limit: number,
  ): Promise<{ slug: string; name: string; post_count: number }[]> {
    const groups = await this.prisma.blogPostTag.groupBy({
      by: ['tag_id'],
      where: {
        store_id: ctx.storeId,
        post: publicInLocaleWhere(ctx.now, ctx.locale),
        tag: { translations: { some: { locale: ctx.locale } } },
      },
      _count: { _all: true },
    });
    if (!groups.length) return [];
    const names = await this.prisma.blogTagTranslation.findMany({
      where: {
        store_id: ctx.storeId,
        locale: ctx.locale,
        tag_id: { in: groups.map((g) => g.tag_id) },
      },
      select: { tag_id: true, slug: true, name: true },
    });
    const byTag = new Map(names.map((n) => [n.tag_id, n]));
    return groups
      .flatMap((g) => {
        const n = byTag.get(g.tag_id);
        return n
          ? [{ slug: n.slug, name: n.name, post_count: g._count._all }]
          : [];
      })
      .sort(
        (a, b) =>
          b.post_count - a.post_count ||
          a.name.localeCompare(b.name, ctx.locale),
      )
      .slice(0, limit);
  }

  // ── Sitemap ──────────────────────────────────────────────────────────────

  /**
   * Every indexable blog URL over the served locales (§6.6): the index per
   * locale with posts, posts, categories (subtree has public posts in the
   * locale) and up to 1 000 tags (most public posts first). Empty for a store
   * that is not open to the viewer, like sitemap-data.
   */
  async sitemap(
    slug: string,
    q: PublicBlogQuery,
    viewer: StorefrontViewer | null,
  ): Promise<BlogSitemap> {
    const ctx = await this.context(slug, q, viewer);
    const empty: BlogSitemap = {
      index_locales: [],
      index_lastmod: null,
      posts: [],
      categories: [],
      tags: [],
      authors: [],
    };
    if (ctx === 'closed') return empty;
    const rows = await this.prisma.blogPost.findMany({
      where: {
        store_id: ctx.storeId,
        ...publicPostWhere(ctx.now),
        translations: { some: publicTranslationWhere(ctx.served) },
      },
      orderBy: ORDER_NEWEST,
      take: BLOG_LIMITS.posts_per_store,
      select: {
        id: true,
        published_at: true,
        updated_at: true,
        category_id: true,
        author_id: true,
        translations: {
          where: publicTranslationWhere(ctx.served),
          select: { locale: true, slug: true },
        },
        tags: { select: { tag_id: true } },
      },
    });
    if (!rows.length) return empty;
    const lastmodOf = (r: (typeof rows)[number]) =>
      modifiedAt(r.updated_at, r.published_at);
    const posts = rows.map((r) => ({
      id: r.id,
      lastmod: iso(lastmodOf(r)),
      slugs: Object.fromEntries(r.translations.map((t) => [t.locale, t.slug])),
    }));
    const localesOf = (r: (typeof rows)[number]) =>
      r.translations.map((t) => t.locale);
    const indexLocales = ctx.served.filter((l) =>
      rows.some((r) => localesOf(r).includes(l)),
    );
    const newest = rows.reduce<Date | null>(
      (m, r) => (!m || lastmodOf(r) > m ? lastmodOf(r) : m),
      null,
    );

    // Categories: locales and lastmod from the posts of each subtree.
    const nodes = await this.loadCategories(ctx.storeId);
    const categories = nodes.flatMap((n) => {
      const ids = new Set(subtreeIds(nodes, n.id));
      const inTree = rows.filter(
        (r) => r.category_id && ids.has(r.category_id),
      );
      const slugs: Record<string, string> = {};
      for (const t of n.translations)
        if (inTree.some((r) => localesOf(r).includes(t.locale)))
          slugs[t.locale] = t.slug;
      if (!Object.keys(slugs).length) return [];
      const last = inTree.reduce<Date | null>(
        (m, r) => (!m || lastmodOf(r) > m ? lastmodOf(r) : m),
        null,
      );
      return [{ id: n.id, lastmod: last ? iso(last) : null, slugs }];
    });

    // Tags: per locale, public posts carrying the tag.
    const tagPosts = new Map<string, (typeof rows)[number][]>();
    for (const r of rows)
      for (const t of r.tags) {
        const list = tagPosts.get(t.tag_id);
        if (list) list.push(r);
        else tagPosts.set(t.tag_id, [r]);
      }
    const tagIds = [...tagPosts.keys()]
      .sort(
        (a, b) =>
          tagPosts.get(b)!.length - tagPosts.get(a)!.length ||
          a.localeCompare(b),
      )
      .slice(0, BLOG_LIMITS.sitemap_tags);
    const tagRows = tagIds.length
      ? await this.prisma.blogTagTranslation.findMany({
          where: {
            store_id: ctx.storeId,
            tag_id: { in: tagIds },
            locale: { in: ctx.served },
          },
          select: { tag_id: true, locale: true, slug: true },
        })
      : [];
    const rowsByTag = new Map<string, typeof tagRows>();
    for (const t of tagRows) {
      const list = rowsByTag.get(t.tag_id);
      if (list) list.push(t);
      else rowsByTag.set(t.tag_id, [t]);
    }
    const tags = tagIds.flatMap((id) => {
      const list = tagPosts.get(id)!;
      const slugs: Record<string, string> = {};
      for (const t of rowsByTag.get(id) ?? [])
        if (list.some((r) => localesOf(r).includes(t.locale)))
          slugs[t.locale] = t.slug;
      if (!Object.keys(slugs).length) return [];
      const last = list.reduce<Date | null>(
        (m, r) => (!m || lastmodOf(r) > m ? lastmodOf(r) : m),
        null,
      );
      return [{ id, lastmod: last ? iso(last) : null, slugs }];
    });

    // M186 authors: the same slug in every locale of their public posts;
    // lastmod = newest of the posts and the author row (capped at the store
    // limit of 200).
    const authorPosts = new Map<string, (typeof rows)[number][]>();
    for (const r of rows) {
      if (!r.author_id) continue;
      const list = authorPosts.get(r.author_id);
      if (list) list.push(r);
      else authorPosts.set(r.author_id, [r]);
    }
    const authorIds = [...authorPosts.keys()].slice(
      0,
      BLOG_LIMITS.authors_per_store,
    );
    const authorRows = authorIds.length
      ? await this.prisma.blogAuthor.findMany({
          where: { store_id: ctx.storeId, id: { in: authorIds } },
          select: { id: true, slug: true, updated_at: true },
        })
      : [];
    const authors = authorRows
      .map((a) => {
        const list = authorPosts.get(a.id)!;
        const slugs: Record<string, string> = {};
        for (const l of ctx.served)
          if (list.some((r) => localesOf(r).includes(l))) slugs[l] = a.slug;
        const last = list.reduce<Date>(
          (m, r) => (lastmodOf(r) > m ? lastmodOf(r) : m),
          a.updated_at,
        );
        return { id: a.id, lastmod: iso(last), slugs };
      })
      .filter((a) => Object.keys(a.slugs).length > 0)
      .sort((a, b) => a.id.localeCompare(b.id));

    return {
      index_locales: indexLocales,
      index_lastmod: newest ? iso(newest) : null,
      posts,
      categories,
      tags,
      authors,
    };
  }
}
