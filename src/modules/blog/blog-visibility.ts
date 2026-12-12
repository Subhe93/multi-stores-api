import type { Prisma } from '@prisma/client';

// M184 (D4): the ONE visibility rule of the blog. A post is public when its
// status is PUBLISHED or SCHEDULED and its date has come; a translation is
// public in its locale when the post is public, its "Show this language"
// switch is on and it has a title and a body. The hourly task only flips
// SCHEDULED -> PUBLISHED: visibility never depends on it having run. Used by
// every public read (lists, terms, counts, sidebar, sitemap, previous /
// next, related posts) and by `is_public` / `counts` of the owner API.

export const PUBLIC_POST_STATUSES = ['PUBLISHED', 'SCHEDULED'] as const;

/** Post-level part of the rule. */
export function publicPostWhere(now: Date): Prisma.BlogPostWhereInput {
  return {
    status: { in: [...PUBLIC_POST_STATUSES] },
    published_at: { lte: now },
  };
}

/** Translation-level part of the rule (optionally one locale or a set). */
export function publicTranslationWhere(
  locale?: string | readonly string[],
): Prisma.BlogPostTranslationWhereInput {
  return {
    is_published: true,
    title: { not: '' },
    body: { not: '' },
    ...(typeof locale === 'string'
      ? { locale }
      : locale
        ? { locale: { in: [...locale] } }
        : {}),
  };
}

/** Posts with a public translation in `locale` (store scope added by the caller). */
export function publicInLocaleWhere(
  now: Date,
  locale: string,
): Prisma.BlogPostWhereInput {
  return {
    ...publicPostWhere(now),
    translations: { some: publicTranslationWhere(locale) },
  };
}

/** In-memory twin of publicPostWhere for loaded rows. */
export function isPostPublic(
  post: { status: string; published_at: Date | null },
  now: Date,
): boolean {
  return (
    (PUBLIC_POST_STATUSES as readonly string[]).includes(post.status) &&
    post.published_at !== null &&
    post.published_at.getTime() <= now.getTime()
  );
}

/** In-memory twin of publicTranslationWhere (the post rule is checked apart). */
export function isTranslationPublic(t: {
  is_published: boolean;
  title: string;
  body: string;
}): boolean {
  return t.is_published && t.title !== '' && t.body !== '';
}
