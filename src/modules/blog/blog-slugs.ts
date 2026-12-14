import { uniqueSlug } from '@multi-stores/core/slug';
import { resolveSlugBase, type SlugDb } from '../../common/slug/wp-slug';
import { BLOG_RESERVED_POST_SLUGS } from './blog.types';

// M184 (§3.3): WordPress slug rules for blog posts, categories and tags.
// Sanitized with the locale of the translation (a German tag gets the German
// transliteration), unique per (store, locale) of their own table: posts,
// categories and tags never share a URL segment, so each kind is its own
// uniqueness domain. Only posts have reserved words (`/blog/category`,
// `/blog/tag`, `/blog/feed`, ... are routes).

// M186: authors have ONE slug per store (not per locale); the locale only
// picks the transliteration of the name (the store's primary locale).
export type BlogSlugKind = 'post' | 'category' | 'tag' | 'author';

const PREFIX: Record<BlogSlugKind, string> = {
  post: 'post',
  category: 'category',
  tag: 'tag',
  author: 'author',
};

/** Slug base of a translation write (sent slug, then the title / name). */
export function blogSlugBase(opts: {
  kind: BlogSlugKind;
  sent?: string | null;
  title: string;
  locale: string;
  stored?: string | null;
  id?: string | null;
}): { slug: string; keep: boolean } {
  const sent = typeof opts.sent === 'string' ? opts.sent.trim() : '';
  return resolveSlugBase({
    candidates: sent ? [sent, opts.title] : [opts.title],
    locale: opts.locale,
    stored: opts.stored ?? null,
    prefix: PREFIX[opts.kind],
    id: opts.id ?? null,
  });
}

/** True when `slug` is taken in (store, locale) of the kind's table by another row. */
async function isTaken(
  db: SlugDb,
  kind: BlogSlugKind,
  storeId: string,
  locale: string,
  slug: string,
  excludeId: string | null,
): Promise<boolean> {
  if (kind === 'post') {
    return !!(await db.blogPostTranslation.findFirst({
      where: {
        store_id: storeId,
        locale,
        slug,
        ...(excludeId ? { post_id: { not: excludeId } } : {}),
      },
      select: { id: true },
    }));
  }
  if (kind === 'category') {
    return !!(await db.blogCategoryTranslation.findFirst({
      where: {
        store_id: storeId,
        locale,
        slug,
        ...(excludeId ? { category_id: { not: excludeId } } : {}),
      },
      select: { id: true },
    }));
  }
  if (kind === 'author') {
    // One slug per author and store: the locale is ignored.
    return !!(await db.blogAuthor.findFirst({
      where: {
        store_id: storeId,
        slug,
        ...(excludeId ? { id: { not: excludeId } } : {}),
      },
      select: { id: true },
    }));
  }
  return !!(await db.blogTagTranslation.findFirst({
    where: {
      store_id: storeId,
      locale,
      slug,
      ...(excludeId ? { tag_id: { not: excludeId } } : {}),
    },
    select: { id: true },
  }));
}

/**
 * Unique slug of a blog translation: `base`, else `base-2`, `base-3`, ...
 * Reserved post slugs are suffixed; numeric slugs are fine (`/blog/2024`
 * is a post, there are no date archives).
 */
export function uniqueBlogSlug(
  db: SlugDb,
  kind: BlogSlugKind,
  storeId: string,
  locale: string,
  base: string,
  excludeId: string | null,
): Promise<string> {
  return uniqueSlug(
    base,
    (slug) => isTaken(db, kind, storeId, locale, slug, excludeId),
    {
      reserved: kind === 'post' ? BLOG_RESERVED_POST_SLUGS : [],
      numericNeedsSuffix: false,
    },
  );
}

/** Base + uniqueness in one step (the stored slug is kept when unchanged). */
export async function resolveBlogSlug(
  db: SlugDb,
  opts: {
    kind: BlogSlugKind;
    storeId: string;
    locale: string;
    sent?: string | null;
    title: string;
    stored?: string | null;
    id?: string | null;
  },
): Promise<string> {
  const base = blogSlugBase(opts);
  if (base.keep) return base.slug;
  return uniqueBlogSlug(
    db,
    opts.kind,
    opts.storeId,
    opts.locale,
    base.slug,
    opts.id ?? null,
  );
}
