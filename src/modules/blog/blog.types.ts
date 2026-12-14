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
} as const;

/** Post slugs that would collide with a `/blog/<segment>` route (D3). */
export const BLOG_RESERVED_POST_SLUGS: readonly string[] = Object.freeze([
  'category',
  'tag',
  'feed',
  'page',
  'search',
]);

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
  changed: (what: 'POST' | 'CATEGORY' | 'TAG') =>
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
  limit: (what: 'POST' | 'CATEGORY' | 'TAG' | 'FEATURED') =>
    new ConflictException(body(`BLOG_${what}_LIMIT`, 'Limit reached.')),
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
  author_name: string | null;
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

export interface PublicPost extends PublicPostCard {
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
}
