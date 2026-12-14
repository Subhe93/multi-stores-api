import {
  BadRequestException,
  ConflictException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';

// M184 blog app (plans/blog/BLOG-DESIGN.md). Constants, coded errors and the
// frozen contracts of §9.2 (owner API) and §9.3 (public API).

export const BLOG_APP_KEY = 'blog' as const;

/** Limits of §3.3. Text lengths count characters (code points). */
export const BLOG_LIMITS = {
  posts_per_store: 5000,
  featured_per_store: 3,
  categories_per_store: 100,
  category_depth: 3,
  tags_per_store: 2000,
  tags_per_post: 20,
  tag_name_max: 50,
  tag_description_max: 1000,
  related_products: 8,
  product_refs_per_body: 20,
  title_max: 200,
  excerpt_max: 500,
  body_max: 100_000,
  meta_title_max: 120,
  meta_desc_max: 320,
  cover_alt_max: 200,
  author_max: 80,
  category_name_max: 80,
  category_description_max: 1000,
  schedule_max_ms: 2 * 366 * 24 * 60 * 60 * 1000,
  /** A publish date further than this in the future schedules the post. */
  schedule_grace_ms: 60_000,
  search_max: 100,
  search_max_page: 50,
  list_max_page: 9999,
  public_limit_max: 48,
  sitemap_tags: 1000,
  related_posts: 3,
  auto_excerpt_words: 55,
  reading_words_per_minute: 200,
  // M186 authors (`author_max` above is reused for author names).
  authors_per_store: 200,
  author_job_title_max: 100,
  author_bio_max: 1000,
  author_link_max: 500,
} as const;

/** Post slugs that would collide with a `/blog/<segment>` route (D3). */
export const BLOG_RESERVED_POST_SLUGS: readonly string[] = Object.freeze([
  'category',
  'tag',
  'feed',
  'page',
  'search',
  // M186: /blog/author/<slug> is the author archive.
  'author',
]);

/** M186: profile link keys of an author, in display / storage order. */
export const BLOG_AUTHOR_LINK_KEYS = [
  'website',
  'instagram',
  'linkedin',
  'x',
  'facebook',
  'tiktok',
  'youtube',
] as const;
export type BlogAuthorLinkKey = (typeof BLOG_AUTHOR_LINK_KEYS)[number];
export type BlogAuthorLinks = Partial<Record<BlogAuthorLinkKey, string>>;

export type BlogPostStatusValue = 'DRAFT' | 'SCHEDULED' | 'PUBLISHED';
export type BlogWidget = 'search' | 'recent' | 'categories' | 'tags';

// ── Coded errors (§4.4) ─────────────────────────────────────────────────────

function body(code: string, message: string, params?: Record<string, unknown>) {
  return params ? { code, message, params } : { code, message };
}

export const blogErrors = {
  notFound: () =>
    new NotFoundException(body('BLOG_NOT_FOUND', 'Blog content not found')),
  queryInvalid: (reason: string) =>
    new BadRequestException(
      body('BLOG_QUERY_INVALID', 'Invalid blog query', { reason }),
    ),
  storefrontStoreNotFound: () =>
    new NotFoundException(
      body('STOREFRONT_STORE_NOT_FOUND', 'Store not found'),
    ),
  postNotFound: () =>
    new NotFoundException(body('BLOG_POST_NOT_FOUND', 'Post not found')),
  categoryNotFound: () =>
    new NotFoundException(
      body('BLOG_CATEGORY_NOT_FOUND', 'Category not found'),
    ),
  tagNotFound: () =>
    new NotFoundException(body('BLOG_TAG_NOT_FOUND', 'Tag not found')),
  changed: (what: 'POST' | 'CATEGORY' | 'TAG' | 'AUTHOR') =>
    new ConflictException(
      body(`BLOG_${what}_CHANGED`, 'This item was changed elsewhere. Reload.'),
    ),
  parentInvalid: () =>
    new BadRequestException(
      body(
        'BLOG_CATEGORY_PARENT_INVALID',
        'This parent category is not allowed.',
      ),
    ),
  tooDeep: () =>
    new BadRequestException(
      body(
        'BLOG_CATEGORY_TOO_DEEP',
        'Categories can be at most three levels deep.',
      ),
    ),
  orderInvalid: () =>
    new BadRequestException(
      body(
        'BLOG_CATEGORY_ORDER_INVALID',
        'The order must list exactly the sub-categories of the parent.',
      ),
    ),
  termTranslationRequired: () =>
    new BadRequestException(
      body(
        'BLOG_TERM_TRANSLATION_REQUIRED',
        'At least one language is required.',
      ),
    ),
  tagNameTaken: (locale: string) =>
    new ConflictException(
      body('BLOG_TAG_NAME_TAKEN', 'Another tag already uses this name.', {
        locale,
      }),
    ),
  titleRequired: (locale?: string) =>
    new BadRequestException(
      body(
        'BLOG_TITLE_REQUIRED',
        'A title is required.',
        locale ? { locale } : undefined,
      ),
    ),
  titleTooLong: (locale: string) =>
    new BadRequestException(
      body('BLOG_TITLE_TOO_LONG', 'The title is too long.', { locale }),
    ),
  localeInvalid: (locale: string) =>
    new BadRequestException(
      body('BLOG_LOCALE_INVALID', 'This language is not used by the store.', {
        locale,
      }),
    ),
  localeDuplicate: (locale: string) =>
    new BadRequestException(
      body('BLOG_LOCALE_DUPLICATE', 'A language is listed twice.', { locale }),
    ),
  bodyTooLong: (locale: string) =>
    new BadRequestException(
      body('BLOG_BODY_TOO_LONG', 'The text is too long.', { locale }),
    ),
  textTooLong: (field: string, locale?: string) =>
    new BadRequestException(
      body('BLOG_TEXT_TOO_LONG', 'A text is too long.', {
        field,
        ...(locale ? { locale } : {}),
      }),
    ),
  coverInvalid: () =>
    new BadRequestException(
      body('BLOG_COVER_INVALID', 'The cover must be an uploaded image.'),
    ),
  tagInvalid: () =>
    new BadRequestException(body('BLOG_TAG_INVALID', 'Invalid tag name.')),
  tooManyTags: () =>
    new BadRequestException(
      body('BLOG_TOO_MANY_TAGS', 'A post can have at most 20 tags.'),
    ),
  tooManyProducts: () =>
    new BadRequestException(
      body(
        'BLOG_TOO_MANY_PRODUCTS',
        'A post can have at most 8 related products.',
      ),
    ),
  productNotFound: () =>
    new NotFoundException(
      body('BLOG_PRODUCT_NOT_FOUND', 'Product not found in this store.'),
    ),
  tooManyEmbeds: (locale: string) =>
    new BadRequestException(
      body(
        'BLOG_TOO_MANY_PRODUCT_EMBEDS',
        'A post text can show at most 20 products.',
        { locale },
      ),
    ),
  primaryRequired: () =>
    new ConflictException(
      body(
        'BLOG_PRIMARY_TRANSLATION_REQUIRED',
        'The main language needs a visible title and text first.',
      ),
    ),
  scheduleInvalid: () =>
    new BadRequestException(
      body('BLOG_SCHEDULE_INVALID', 'Invalid publish date.'),
    ),
  categoryNameRequired: (locale?: string) =>
    new BadRequestException(
      body(
        'BLOG_CATEGORY_NAME_REQUIRED',
        'A category name is required.',
        locale ? { locale } : undefined,
      ),
    ),
  limit: (what: 'POST' | 'CATEGORY' | 'TAG' | 'FEATURED' | 'AUTHOR') =>
    new ConflictException(body(`BLOG_${what}_LIMIT`, 'Limit reached.')),
  // ── M186 authors ──
  authorNotFound: () =>
    new NotFoundException(body('BLOG_AUTHOR_NOT_FOUND', 'Author not found')),
  authorNameRequired: () =>
    new BadRequestException(
      body('BLOG_AUTHOR_NAME_REQUIRED', 'An author name is required.'),
    ),
  authorSlugTaken: () =>
    new ConflictException(
      body(
        'BLOG_AUTHOR_SLUG_TAKEN',
        'Another author already uses this URL name.',
        { field: 'slug' },
      ),
    ),
  authorLinkInvalid: (key: string) =>
    new BadRequestException(
      body(
        'BLOG_AUTHOR_LINK_INVALID',
        'A profile link must be a full http(s) web address.',
        { field: `links.${key}` },
      ),
    ),
  authorAvatarInvalid: () =>
    new BadRequestException(
      body(
        'BLOG_AUTHOR_AVATAR_INVALID',
        'The author photo must be an uploaded image.',
      ),
    ),
  redirectTargetInvalid: () =>
    new BadRequestException(
      body(
        'BLOG_REDIRECT_TARGET_INVALID',
        'The redirect target is not available.',
      ),
    ),
};

/** Code of a thrown blog error (specs). */
export function blogErrorCode(err: unknown): string | null {
  if (!(err instanceof HttpException)) return null;
  const r = err.getResponse() as { code?: string };
  return r?.code ?? null;
}

// ── Owner contract (§9.2) ───────────────────────────────────────────────────

export interface OwnerPostTranslation {
  locale: string;
  title: string;
  slug: string;
  excerpt: string | null;
  body: string;
  cover_alt: string | null;
  meta_title: string | null;
  meta_desc: string | null;
  is_published: boolean;
  auto_excerpt: string;
  reading_minutes: number;
  images_without_alt: number;
}

export interface OwnerPostProduct {
  kind: 'product' | 'custom_product';
  id: string;
  title: string;
  image_url: string | null;
  status: string;
}

export interface OwnerTagRef {
  id: string;
  translations: { locale: string; name: string; slug: string }[];
}

export interface OwnerPost {
  id: string;
  status: BlogPostStatusValue;
  published_at: string | null;
  is_public: boolean;
  is_featured: boolean;
  category_id: string | null;
  cover_url: string | null;
  /** M184 typed name: legacy fallback while `author_id` is null (display only). */
  author_name: string | null;
  /** M186 author entity (null = the store is the author). */
  author_id: string | null;
  author: {
    id: string;
    name: string;
    slug: string;
    avatar_url: string | null;
  } | null;
  tags: OwnerTagRef[];
  products: OwnerPostProduct[];
  translations: OwnerPostTranslation[];
  created_at: string;
  updated_at: string;
}

export interface OwnerPostListItem {
  id: string;
  status: BlogPostStatusValue;
  is_public: boolean;
  is_featured: boolean;
  published_at: string | null;
  updated_at: string;
  title: string;
  locales: string[];
  category: { id: string; name: string } | null;
  cover_url: string | null;
  author_name: string | null;
  /** M186 author entity. */
  author: { id: string; name: string } | null;
}

export interface OwnerPostList {
  items: OwnerPostListItem[];
  total: number;
  page: number;
  limit: number;
  counts: { DRAFT: number; SCHEDULED: number; PUBLISHED: number };
}

export type BlogTagInput =
  | { id: string }
  | { new_name: string; locale: string };

export interface BlogPostWriteInput {
  expected_updated_at?: string;
  category_id: string | null;
  cover_url: string | null;
  author_name: string | null;
  /**
   * M186: author entity. `undefined` on PUT keeps the stored link (an older
   * dashboard never unlinks); null / '' = no author.
   */
  author_id?: string | null;
  is_featured: boolean;
  tags: BlogTagInput[];
  products: { kind: 'product' | 'custom_product'; id: string }[];
  translations: {
    locale: string;
    title: string;
    slug?: string | null;
    excerpt?: string | null;
    body: string;
    cover_alt?: string | null;
    meta_title?: string | null;
    meta_desc?: string | null;
    is_published: boolean;
  }[];
}

export type RemovalRedirect =
  | { kind: 'blog' }
  | { kind: 'none' }
  | { kind: 'category'; id: string }
  | { kind: 'product'; id: string };

export interface OwnerCategory {
  id: string;
  parent_id: string | null;
  depth: number;
  sort_order: number;
  post_count: number;
  updated_at: string;
  translations: {
    locale: string;
    name: string;
    slug: string;
    description: string | null;
    meta_title: string | null;
    meta_desc: string | null;
  }[];
}

export interface BlogCategoryWriteInput {
  expected_updated_at?: string;
  parent_id: string | null;
  translations: {
    locale: string;
    name: string;
    slug?: string | null;
    description?: string | null;
    meta_title?: string | null;
    meta_desc?: string | null;
  }[];
}

export interface OwnerTag {
  id: string;
  post_count: number;
  updated_at: string;
  translations: {
    locale: string;
    name: string;
    slug: string;
    description: string | null;
  }[];
}

export interface OwnerTagList {
  items: OwnerTag[];
  total: number;
  page: number;
  limit: number;
}

export interface BlogTagWriteInput {
  expected_updated_at?: string;
  translations: {
    locale: string;
    name: string;
    slug?: string | null;
    description?: string | null;
  }[];
}

// ── M186 owner contract: authors ─────────────────────────────────────────────

export interface OwnerAuthor {
  id: string;
  name: string;
  slug: string;
  /** `/uploads/...` path. */
  avatar_url: string | null;
  /** Only non-empty keys, in BLOG_AUTHOR_LINK_KEYS order. */
  links: BlogAuthorLinks;
  sort_order: number;
  /** Posts of any status with this author. */
  post_count: number;
  /** Served locales where the author page exists (>= 1 public post), primary first. */
  public_locales: string[];
  updated_at: string;
  translations: {
    locale: string;
    name: string | null;
    job_title: string | null;
    bio: string | null;
  }[];
}

export interface OwnerAuthorList {
  items: OwnerAuthor[];
  total: number;
  page: number;
  limit: number;
}

export interface BlogAuthorWriteInput {
  expected_updated_at?: string;
  name: string;
  slug?: string | null;
  /** PUT full replace: omitted = cleared (null). */
  avatar_url?: string | null;
  /** Integer, clamped 0..9999, default 0. */
  sort_order?: number;
  /** PUT full replace: omitted object or key = cleared. */
  links?: Partial<Record<BlogAuthorLinkKey, string | null>>;
  translations: {
    locale: string;
    name?: string | null;
    job_title?: string | null;
    bio?: string | null;
  }[];
}

// ── Public contract (§9.3) ──────────────────────────────────────────────────

export interface BlogMeta {
  title: string | null;
  description: string | null;
  show_author: boolean;
  show_reading_time: boolean;
  show_share: boolean;
  posts_per_page: number;
  sidebar_widgets: BlogWidget[];
}

export interface TermRef {
  slug: string;
  name: string;
}

/** M186: author line of a card: entity (slug set) or an M184 typed name (slug null). */
export interface PublicAuthorRef {
  slug: string | null;
  name: string;
}

/** M186: an own upload with its known dimensions (url = '/uploads/...'). */
export interface PublicImage {
  url: string;
  width: number | null;
  height: number | null;
}

/** M186: author entity as the storefront shows it in one locale. */
export interface PublicAuthor {
  id: string;
  slug: string;
  /** Translation name of the served locale, else the base name. */
  name: string;
  avatar: PublicImage | null;
  /** Served locale only (no cross-locale fallback). */
  job_title: string | null;
  /** Served locale only. */
  bio: string | null;
  /** BLOG_AUTHOR_LINK_KEYS order. */
  links: { kind: BlogAuthorLinkKey; url: string }[];
  /** Public posts in the served locale. */
  post_count: number;
  /** Served locales with >= 1 public post (hreflang); the slug is identical in all. */
  translations: { locale: string; slug: string }[];
  created_at: string;
  updated_at: string;
}

export interface PublicPostCard {
  id: string;
  locale: string;
  slug: string;
  title: string;
  excerpt: string;
  cover: { url: string; alt: string | null } | null;
  published_at: string;
  modified_at: string;
  reading_minutes: number;
  is_featured: boolean;
  category: TermRef | null;
  /** M186: entity name in the card locale, else the typed name; null = the store. */
  author: PublicAuthorRef | null;
}

export interface PublicTerm {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  meta_title: string | null;
  meta_desc: string | null;
  translations: { locale: string; slug: string }[];
  ancestors: TermRef[];
}

export interface PublicPostList {
  blog: BlogMeta;
  locale: string;
  fallback_locale: string;
  index_locales: string[];
  sticky: PublicPostCard[];
  items: PublicPostCard[];
  page: number;
  limit: number;
  total: number;
  total_pages: number;
  category: PublicTerm | null;
  tag: PublicTerm | null;
  /** M186: set only with the `author` filter. */
  author: PublicAuthor | null;
  search: { q: string } | null;
}

export interface PostNavLink {
  slug: string;
  title: string;
  /** M185: cover of the post (own upload path) for thumbnails; null without one. */
  cover: { url: string; alt: string | null } | null;
  /** M185: ISO date (datePublished). */
  published_at: string;
}

export interface PublicPost extends Omit<PublicPostCard, 'author' | 'cover'> {
  /** M186: dimensions from UploadedFile by key (null when unknown). */
  cover: {
    url: string;
    alt: string | null;
    width: number | null;
    height: number | null;
  } | null;
  /** M186: author entity in the served translation's locale (null = none). */
  author: PublicAuthor | null;
  blog: BlogMeta;
  preview: boolean;
  requested_locale: string;
  author_name: string | null;
  first_image_url: string | null;
  body_html: string;
  meta_title: string | null;
  meta_desc: string | null;
  category_ancestors: TermRef[];
  tags: TermRef[];
  translations: { locale: string; slug: string; title: string }[];
  products: { kind: 'product' | 'custom_product'; id: string }[];
  related_posts: PublicPostCard[];
  previous: PostNavLink | null;
  next: PostNavLink | null;
}

export interface PublicCategory {
  id: string;
  slug: string;
  name: string;
  parent_id: string | null;
  depth: number;
  post_count: number;
  translations: { locale: string; slug: string }[];
}

export interface BlogSidebar {
  widgets: BlogWidget[];
  recent: PostNavLink[] | null;
  categories:
    | (Omit<PublicCategory, 'translations' | 'post_count'> & {
        post_count: number | null;
      })[]
    | null;
  tags: { slug: string; name: string; post_count: number }[] | null;
}

export interface BlogSitemap {
  index_locales: string[];
  index_lastmod: string | null;
  posts: { id: string; lastmod: string; slugs: Record<string, string> }[];
  categories: {
    id: string;
    lastmod: string | null;
    slugs: Record<string, string>;
  }[];
  tags: { id: string; lastmod: string | null; slugs: Record<string, string> }[];
  /** M186: authors with >= 1 public post; the same slug for each of their locales. */
  authors: {
    id: string;
    lastmod: string | null;
    slugs: Record<string, string>;
  }[];
}
