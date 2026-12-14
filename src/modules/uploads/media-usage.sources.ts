/**
 * Store-owned places that can hold an `/uploads/...` URL (M179 §3.5), as ONE
 * declared list, and a batched "which of these URLs does this store still
 * mention" lookup over it.
 *
 * Used by the import rollback before it deletes a run's media files (phase
 * A); the usage and delete endpoints of phase C read the same list. It is
 * NOT the orphan-sweep list (`UploadsService.isReferencedAnywhere` /
 * `VIDEO_KEY_MENTIONED_SQL`): that one is platform-wide and per file, this
 * one is restricted to one store and works on groups of URLs.
 *
 * Every source declares the rows it searches: one text value per record,
 * restricted by the store or its creator. A statement reads those rows ONCE
 * into a materialised set (only the rows that mention the upload folder of
 * the group, e.g. `/uploads/imports/`), then matches the group of URLs
 * against that set with `strpos`. A source is therefore scanned once per
 * group, not once per URL, and no text of the store is loaded into the
 * process. For more than one group, each source is first asked once whether
 * it mentions the folders at all; a source that does not is skipped.
 * `strpos` matches a mention anywhere in the value: a relative URL, an
 * absolute URL of any host, HTML and serialised JSON alike. A match only
 * ever KEEPS a file, so a broad match is the safe direction.
 *
 * Pure: a raw-query client in, URLs out. No Nest wiring.
 */
import { Prisma } from '@prisma/client';
import { publicMediaKeyFromUrl } from '../storage/public-storage';

/** Minimal raw-query client (PrismaService, PrismaClient or a transaction). */
export interface UsageQueryClient {
  $queryRaw<T = unknown>(query: Prisma.Sql): PromiseLike<T>;
}

export interface MediaUsageOwner {
  storeId: string;
  /** `Store.creator_id` of that store. */
  creatorId: string;
}

/** Which id restricts the source to the store's own rows. */
export type MediaUsageOwnerColumn = 'store' | 'creator';

export interface MediaUsageSource {
  /** `Model.column[, column]`, for reports and tests. */
  name: string;
  /** Table whose rows are searched. */
  table: string;
  owner: MediaUsageOwnerColumn;
  /**
   * `SELECT <searched text> AS t FROM ... WHERE <owner>`: one row per record
   * of the owner. Several columns are joined with a line break (`concat_ws`
   * skips NULLs).
   */
  rows(ownerId: string): Prisma.Sql;
}

const src = (
  name: string,
  table: string,
  owner: MediaUsageOwnerColumn,
  rows: (ownerId: string) => Prisma.Sql,
): MediaUsageSource => ({ name, table, owner, rows });

/**
 * The declared list. Owner columns were read in `schema.prisma`:
 *   Product.creator_id, CustomProduct.creator_id, CreatorCategory.creator_id,
 *   Promotion.creator_id, Page.store_id, StaticPage.store_id (legacy pages),
 *   Store.id, and `store_id` of the per-store tables.
 * Children reach their owner through the parent row (image → product,
 * translation → parent, FAQ answer → FAQ → product, block → static page).
 */
export const MEDIA_USAGE_SOURCES: readonly MediaUsageSource[] = [
  // ── Products of the store's creator ──────────────────────────────────────
  src(
    'ProductImage.url',
    'ProductImage',
    'creator',
    (creatorId) => Prisma.sql`
      SELECT i."url" AS t FROM "ProductImage" i
      JOIN "Product" p ON p."id" = i."product_id"
      WHERE p."creator_id" = ${creatorId}`,
  ),
  src(
    'Product.variant_option_config',
    'Product',
    'creator',
    (creatorId) => Prisma.sql`
      SELECT p."variant_option_config"::text AS t FROM "Product" p
      WHERE p."creator_id" = ${creatorId}`,
  ),
  src(
    'ProductTranslation.description, short_description',
    'ProductTranslation',
    'creator',
    (creatorId) => Prisma.sql`
      SELECT concat_ws(chr(10), t."description", t."short_description") AS t FROM "ProductTranslation" t
      JOIN "Product" p ON p."id" = t."product_id"
      WHERE p."creator_id" = ${creatorId}`,
  ),
  src(
    'ProductFaqTranslation.answer',
    'ProductFaqTranslation',
    'creator',
    (creatorId) => Prisma.sql`
      SELECT ft."answer" AS t FROM "ProductFaqTranslation" ft
      JOIN "ProductFaq" f ON f."id" = ft."faq_id"
      JOIN "Product" p ON p."id" = f."product_id"
      WHERE p."creator_id" = ${creatorId}`,
  ),
  src(
    'ProductCustomField.options, ui',
    'ProductCustomField',
    'creator',
    (creatorId) => Prisma.sql`
      SELECT concat_ws(chr(10), cf."options"::text, cf."ui"::text) AS t FROM "ProductCustomField" cf
      JOIN "Product" p ON p."id" = cf."product_id"
      WHERE p."creator_id" = ${creatorId}`,
  ),
  src(
    'CustomFieldTranslation.help_image_url',
    'CustomFieldTranslation',
    'creator',
    (creatorId) => Prisma.sql`
      SELECT cft."help_image_url" AS t FROM "CustomFieldTranslation" cft
      JOIN "ProductCustomField" cf ON cf."id" = cft."field_id"
      JOIN "Product" p ON p."id" = cf."product_id"
      WHERE p."creator_id" = ${creatorId}`,
  ),
  src(
    'ProductVideo.url, poster_url',
    'ProductVideo',
    'creator',
    (creatorId) => Prisma.sql`
      SELECT concat_ws(chr(10), v."url", v."poster_url") AS t FROM "ProductVideo" v
      JOIN "Product" p ON p."id" = v."product_id"
      WHERE p."creator_id" = ${creatorId}`,
  ),
  src(
    'ProductStory.url, poster_url',
    'ProductStory',
    'creator',
    (creatorId) => Prisma.sql`
      SELECT concat_ws(chr(10), st."url", st."poster_url") AS t FROM "ProductStory" st
      JOIN "Product" p ON p."id" = st."product_id"
      WHERE p."creator_id" = ${creatorId}`,
  ),
  // ── Custom products of the creator ───────────────────────────────────────
  src(
    'CustomProductImage.url',
    'CustomProductImage',
    'creator',
    (creatorId) => Prisma.sql`
      SELECT ci."url" AS t FROM "CustomProductImage" ci
      JOIN "CustomProduct" cp ON cp."id" = ci."custom_product_id"
      WHERE cp."creator_id" = ${creatorId}`,
  ),
  src(
    'CustomProductTranslation.description',
    'CustomProductTranslation',
    'creator',
    (creatorId) => Prisma.sql`
      SELECT ct."description" AS t FROM "CustomProductTranslation" ct
      JOIN "CustomProduct" cp ON cp."id" = ct."custom_product_id"
      WHERE cp."creator_id" = ${creatorId}`,
  ),
  src(
    'CustomProductFaqTranslation.answer',
    'CustomProductFaqTranslation',
    'creator',
    (creatorId) => Prisma.sql`
      SELECT cqt."answer" AS t FROM "CustomProductFaqTranslation" cqt
      JOIN "CustomProductFaq" cq ON cq."id" = cqt."faq_id"
      JOIN "CustomProduct" cp ON cp."id" = cq."custom_product_id"
      WHERE cp."creator_id" = ${creatorId}`,
  ),
  // ── Collections and promotions of the creator ────────────────────────────
  src(
    'CreatorCategory.thumbnail_url',
    'CreatorCategory',
    'creator',
    (creatorId) => Prisma.sql`
      SELECT cc."thumbnail_url" AS t FROM "CreatorCategory" cc
      WHERE cc."creator_id" = ${creatorId}`,
  ),
  src(
    'CreatorCategoryTranslation.description, long_description',
    'CreatorCategoryTranslation',
    'creator',
    (creatorId) => Prisma.sql`
      SELECT concat_ws(chr(10), cct."description", cct."long_description") AS t FROM "CreatorCategoryTranslation" cct
      JOIN "CreatorCategory" cc ON cc."id" = cct."creator_category_id"
      WHERE cc."creator_id" = ${creatorId}`,
  ),
  src(
    'PromotionTranslation.description',
    'PromotionTranslation',
    'creator',
    (creatorId) => Prisma.sql`
      SELECT prt."description" AS t FROM "PromotionTranslation" prt
      JOIN "Promotion" pr ON pr."id" = prt."promotion_id"
      WHERE pr."creator_id" = ${creatorId}`,
  ),
  // ── Page builder (drafts, translations, versions, SEO) ───────────────────
  src(
    'PageSection.settings',
    'PageSection',
    'store',
    (storeId) => Prisma.sql`
      SELECT ps."settings"::text AS t FROM "PageSection" ps
      JOIN "Page" pg ON pg."id" = ps."page_id"
      WHERE pg."store_id" = ${storeId}`,
  ),
  src(
    'PageSectionTranslation.content',
    'PageSectionTranslation',
    'store',
    (storeId) => Prisma.sql`
      SELECT pst."content"::text AS t FROM "PageSectionTranslation" pst
      JOIN "PageSection" ps ON ps."id" = pst."section_id"
      JOIN "Page" pg ON pg."id" = ps."page_id"
      WHERE pg."store_id" = ${storeId}`,
  ),
  src(
    'PageVersion.snapshot',
    'PageVersion',
    'store',
    (storeId) => Prisma.sql`
      SELECT pv."snapshot"::text AS t FROM "PageVersion" pv
      JOIN "Page" pg ON pg."id" = pv."page_id"
      WHERE pg."store_id" = ${storeId}`,
  ),
  src(
    'Page.seo',
    'Page',
    'store',
    (storeId) => Prisma.sql`
      SELECT pg."seo"::text AS t FROM "Page" pg
      WHERE pg."store_id" = ${storeId}`,
  ),
  // ── Legacy pages ─────────────────────────────────────────────────────────
  src(
    'PageBlock.settings',
    'PageBlock',
    'store',
    (storeId) => Prisma.sql`
      SELECT pb."settings"::text AS t FROM "PageBlock" pb
      JOIN "StaticPage" sp ON sp."id" = pb."page_id"
      WHERE sp."store_id" = ${storeId}`,
  ),
  src(
    'PageBlockTranslation.content',
    'PageBlockTranslation',
    'store',
    (storeId) => Prisma.sql`
      SELECT pbt."content"::text AS t FROM "PageBlockTranslation" pbt
      JOIN "PageBlock" pb ON pb."id" = pbt."block_id"
      JOIN "StaticPage" sp ON sp."id" = pb."page_id"
      WHERE sp."store_id" = ${storeId}`,
  ),
  src(
    'StaticPageTranslation.content',
    'StaticPageTranslation',
    'store',
    (storeId) => Prisma.sql`
      SELECT spt."content" AS t FROM "StaticPageTranslation" spt
      JOIN "StaticPage" sp ON sp."id" = spt."page_id"
      WHERE sp."store_id" = ${storeId}`,
  ),
  // ── The store row and its per-store tables ───────────────────────────────
  src(
    'Store.theme_config, theme_customizations, logo_url, favicon_url, description',
    'Store',
    'store',
    (storeId) => Prisma.sql`
      SELECT concat_ws(chr(10), s."theme_config"::text, s."theme_customizations"::text, s."logo_url", s."favicon_url", s."description") AS t FROM "Store" s
      WHERE s."id" = ${storeId}`,
  ),
  src(
    'StoreLegalProfile.logo_url',
    'StoreLegalProfile',
    'store',
    (storeId) => Prisma.sql`
      SELECT lp."logo_url" AS t FROM "StoreLegalProfile" lp
      WHERE lp."store_id" = ${storeId}`,
  ),
  src(
    'StoreNotificationTemplate.body_html',
    'StoreNotificationTemplate',
    'store',
    (storeId) => Prisma.sql`
      SELECT nt."body_html"::text AS t FROM "StoreNotificationTemplate" nt
      WHERE nt."store_id" = ${storeId}`,
  ),
  src(
    'StoreApp.settings',
    'StoreApp',
    'store',
    (storeId) => Prisma.sql`
      SELECT sa."settings"::text AS t FROM "StoreApp" sa
      WHERE sa."store_id" = ${storeId}`,
  ),
  src(
    'PersonalizationFieldTemplate.definition',
    'PersonalizationFieldTemplate',
    'store',
    (storeId) => Prisma.sql`
      SELECT pft."definition"::text AS t FROM "PersonalizationFieldTemplate" pft
      WHERE pft."store_id" = ${storeId}`,
  ), // ── Blog app (M184) ──────────────────────────────────────────────────────
  src(
    'BlogPost.cover_url',
    'BlogPost',
    'store',
    (storeId) => Prisma.sql`
      SELECT bp."cover_url" AS t FROM "BlogPost" bp
      WHERE bp."store_id" = ${storeId}`,
  ),
  // M186: author photo.
  src(
    'BlogAuthor.avatar_url',
    'BlogAuthor',
    'store',
    (storeId) => Prisma.sql`
      SELECT ba."avatar_url" AS t FROM "BlogAuthor" ba
      WHERE ba."store_id" = ${storeId}`,
  ),
  src(
    'BlogPostTranslation.body',
    'BlogPostTranslation',
    'store',
    (storeId) => Prisma.sql`
      SELECT bpt."body" AS t FROM "BlogPostTranslation" bpt
      WHERE bpt."store_id" = ${storeId}`,
  ),
];

/** URLs per statement. */
export const MEDIA_USAGE_GROUP = 50;

/**
 * The text searched for a URL: `/uploads/<folder>/<file>` when the value is
 * a public media URL (so a column that holds the absolute form of a URL the
 * caller passed in its relative form, or the reverse, still matches);
 * otherwise the value itself.
 */
export function usageNeedleOf(url: string): string {
  const key = publicMediaKeyFromUrl(url);
  return key ? `/${key}` : url;
}

/**
 * The folder part of an upload needle (`/uploads/imports/` for
 * `/uploads/imports/a.webp`), or null when the needle is not an upload path.
 * Every text that mentions the needle mentions this prefix.
 */
export function usagePrefixOf(needle: string): string | null {
  if (!needle.startsWith('/uploads/')) return null;
  const cut = needle.lastIndexOf('/');
  return cut >= '/uploads'.length ? needle.slice(0, cut + 1) : null;
}

/**
 * The distinct folder prefixes of `needles`, or null when one of them has
 * none (then nothing can be pre-filtered).
 */
export function usagePrefixesOf(needles: readonly string[]): string[] | null {
  const out = new Set<string>();
  for (const needle of needles) {
    const prefix = usagePrefixOf(needle);
    if (!prefix) return null;
    out.add(prefix);
  }
  return out.size ? [...out] : null;
}

const ownerIdOf = (source: MediaUsageSource, owner: MediaUsageOwner) =>
  source.owner === 'store' ? owner.storeId : owner.creatorId;

const mentionsPrefix = (prefixes: readonly string[]) =>
  Prisma.sql`EXISTS (SELECT 1 FROM unnest(${[...prefixes]}::text[]) AS p(x) WHERE strpos(h.t, p.x) > 0)`;

/**
 * The statement of one source for one group of needles: the source's rows
 * are read once (only those that mention a folder of the group), then each
 * needle is matched against them.
 */
export function mediaUsageStatement(
  source: MediaUsageSource,
  owner: MediaUsageOwner,
  needles: readonly string[],
): Prisma.Sql {
  const prefixes = usagePrefixesOf(needles);
  const filter = prefixes
    ? Prisma.sql`h.t IS NOT NULL AND ${mentionsPrefix(prefixes)}`
    : Prisma.sql`h.t IS NOT NULL`;
  return Prisma.sql`WITH hay AS MATERIALIZED (SELECT h.t FROM (${source.rows(ownerIdOf(source, owner))}) AS h WHERE ${filter}) SELECT u.url AS url FROM unnest(${[...needles]}::text[]) AS u(url) WHERE EXISTS (SELECT 1 FROM hay WHERE strpos(hay.t, u.url) > 0)`;
}

/**
 * One row when the source mentions any of `prefixes` at all, none otherwise.
 * Asked once per source before a scan of several groups.
 */
export function mediaUsageProbeStatement(
  source: MediaUsageSource,
  owner: MediaUsageOwner,
  prefixes: readonly string[],
): Prisma.Sql {
  return Prisma.sql`SELECT 1 AS hit FROM (${source.rows(ownerIdOf(source, owner))}) AS h WHERE h.t IS NOT NULL AND ${mentionsPrefix(prefixes)} LIMIT 1`;
}

export interface MediaUsageScan {
  /** The caller's URLs some record still mentions. */
  used: Set<string>;
  /**
   * The caller's URLs nothing is known about, because a statement failed:
   * those of the failed group that were not found yet, and those of the
   * groups after it. Empty when the scan completed. The caller must treat
   * them as used.
   */
  unchecked: Set<string>;
  /** The failure that stopped the scan, when one did. */
  error?: unknown;
}

/**
 * Which of `urls` some record of the store (or of its creator) still
 * mentions, in any source of `MEDIA_USAGE_SOURCES`. Returned values are the
 * caller's own strings. A URL already found is not asked about again. A
 * failed statement stops the scan; the URLs of the groups already checked
 * keep their answer and the rest come back as `unchecked`. Throws only when
 * an owner id is missing.
 */
export async function scanUsedUrlsInStore(
  db: UsageQueryClient,
  owner: MediaUsageOwner,
  urls: readonly string[],
): Promise<MediaUsageScan> {
  if (
    typeof owner?.storeId !== 'string' ||
    !owner.storeId ||
    typeof owner?.creatorId !== 'string' ||
    !owner.creatorId
  ) {
    throw new Error('findUsedUrlsInStore: storeId and creatorId are required');
  }
  // needle → the caller's URLs that map to it.
  const byNeedle = new Map<string, string[]>();
  for (const url of urls) {
    if (typeof url !== 'string' || !url) continue;
    const needle = usageNeedleOf(url);
    const list = byNeedle.get(needle);
    if (list) {
      if (!list.includes(url)) list.push(url);
    } else {
      byNeedle.set(needle, [url]);
    }
  }
  const used = new Set<string>();
  const unchecked = new Set<string>();
  const needles = [...byNeedle.keys()];
  const giveUp = (rest: readonly string[], error: unknown): MediaUsageScan => {
    for (const needle of rest)
      for (const original of byNeedle.get(needle) ?? [])
        unchecked.add(original);
    return { used, unchecked, error };
  };

  // More than one group: ask each source once whether it mentions the
  // folders at all, so the normal case (nothing references the files) does
  // not scan every source again for every group.
  let sources: readonly MediaUsageSource[] = MEDIA_USAGE_SOURCES;
  const prefixes =
    needles.length > MEDIA_USAGE_GROUP ? usagePrefixesOf(needles) : null;
  if (prefixes) {
    const withMention: MediaUsageSource[] = [];
    for (const source of MEDIA_USAGE_SOURCES) {
      try {
        const rows = await db.$queryRaw<unknown[]>(
          mediaUsageProbeStatement(source, owner, prefixes),
        );
        if (rows?.length) withMention.push(source);
      } catch (error) {
        return giveUp(needles, error);
      }
    }
    sources = withMention;
  }

  for (let i = 0; i < needles.length; i += MEDIA_USAGE_GROUP) {
    let pending = needles.slice(i, i + MEDIA_USAGE_GROUP);
    for (const source of sources) {
      if (!pending.length) break;
      let rows: { url: string }[];
      try {
        rows = await db.$queryRaw<{ url: string }[]>(
          mediaUsageStatement(source, owner, pending),
        );
      } catch (error) {
        return giveUp(
          [...pending, ...needles.slice(i + MEDIA_USAGE_GROUP)],
          error,
        );
      }
      const found = new Set<string>();
      for (const row of rows ?? []) {
        if (typeof row?.url !== 'string') continue;
        found.add(row.url);
        for (const original of byNeedle.get(row.url) ?? []) used.add(original);
      }
      if (found.size) pending = pending.filter((n) => !found.has(n));
    }
  }
  return { used, unchecked };
}

/**
 * The subset of `urls` that some record of the store (or of its creator)
 * still mentions. Throws when an owner id is missing or a statement fails:
 * the caller must then treat every URL as used. A caller that can use a
 * partial answer calls `scanUsedUrlsInStore`.
 */
export async function findUsedUrlsInStore(
  db: UsageQueryClient,
  owner: MediaUsageOwner,
  urls: readonly string[],
): Promise<Set<string>> {
  const scan = await scanUsedUrlsInStore(db, owner, urls);
  if (scan.unchecked.size || scan.error !== undefined) {
    throw scan.error instanceof Error
      ? scan.error
      : new Error('findUsedUrlsInStore: a statement failed');
  }
  return scan.used;
}
