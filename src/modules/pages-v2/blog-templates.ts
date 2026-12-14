import { PageType } from '@prisma/client';
import { BLOG_APP_KEY } from '../blog/blog.types';

// M185: builder templates of the blog pages (plans/blog/M185-BLOG-TEMPLATES-DESIGN.md).
// Pure constants and helpers, no Nest imports.

export { BLOG_APP_KEY };

/** The blog template page types (singletons per store, no slug; M186 adds the author archive). */
export const BLOG_TEMPLATE_TYPES = [
  PageType.BLOG_INDEX_TEMPLATE,
  PageType.BLOG_POST_TEMPLATE,
  PageType.BLOG_CATEGORY_TEMPLATE,
  PageType.BLOG_TAG_TEMPLATE,
  PageType.BLOG_AUTHOR_TEMPLATE,
] as const;

export type BlogTemplateType = (typeof BLOG_TEMPLATE_TYPES)[number];

const BLOG_TEMPLATE_TYPE_SET: ReadonlySet<string> = new Set(
  BLOG_TEMPLATE_TYPES,
);

/** Whether `t` is one of the blog template page types. */
export function isBlogTemplateType(t: unknown): t is BlogTemplateType {
  return typeof t === 'string' && BLOG_TEMPLATE_TYPE_SET.has(t);
}

/** Magic section of the index, search, category, tag and author templates. */
export const BLOG_LISTING_SECTION_KEY = 'blog-listing';
/** Magic section of the post template. */
export const BLOG_ARTICLE_SECTION_KEY = 'blog-article';

/** Seed section key per type. */
export const BLOG_TEMPLATE_SECTION_KEY: Record<BlogTemplateType, string> = {
  BLOG_INDEX_TEMPLATE: BLOG_LISTING_SECTION_KEY,
  BLOG_POST_TEMPLATE: BLOG_ARTICLE_SECTION_KEY,
  BLOG_CATEGORY_TEMPLATE: BLOG_LISTING_SECTION_KEY,
  BLOG_TAG_TEMPLATE: BLOG_LISTING_SECTION_KEY,
  BLOG_AUTHOR_TEMPLATE: BLOG_LISTING_SECTION_KEY,
};

/**
 * Default settings of the `blog-listing` magic section (design 4.1). Must
 * stay deep-equal to the web `templateDefaults.ts` (parity spec) and the
 * dashboard schema defaults. Key order is part of the contract.
 */
export const BLOG_LISTING_DEFAULT_SETTINGS = {
  header_style: 'band',
  header_align: 'start',
  show_description: true,
  show_chips: true,
  show_breadcrumb: true,
  featured_style: 'hero',
  card_style: 'grid',
  columns: 3,
  columns_tablet: 2,
  columns_mobile: 1,
  image_aspect: 'landscape',
  show_image: true,
  show_category: true,
  show_excerpt: true,
  show_date: true,
  show_reading_time: true,
  sidebar: 'end',
  extra_sections: 'first_page',
};

/** Default settings of the `blog-article` magic section (design 4.2). */
export const BLOG_ARTICLE_DEFAULT_SETTINGS = {
  header_layout: 'classic',
  cover_width: 'wide',
  content_width: 'medium',
  font_size: 'md',
  show_progress: true,
  toc: 'inline',
  show_breadcrumb: true,
  show_excerpt: true,
  show_author: true,
  show_date: true,
  show_reading_time: true,
  show_tags: true,
  show_share: true,
  show_prev_next: true,
  show_related_products: true,
  show_related_posts: true,
  sidebar: 'end',
  // M186: "About the author" box (last key: the older keys stay a prefix).
  show_author_box: true,
};

/** Seed settings of the magic section of `type` (a fresh copy). */
export function blogTemplateSeedSettings(
  type: BlogTemplateType,
): Record<string, unknown> {
  return type === PageType.BLOG_POST_TEMPLATE
    ? { ...BLOG_ARTICLE_DEFAULT_SETTINGS }
    : { ...BLOG_LISTING_DEFAULT_SETTINGS };
}
