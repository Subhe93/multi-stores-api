import { randomUUID } from 'crypto';
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { isUniqueViolation } from '../../common/slug/wp-slug';
import {
  blogIndexPath,
  blogSlugMoves,
  blogTagPath,
  type BlogPathMove,
} from '../../common/slug/slug-moves';
import { BlogStoreService, type BlogStoreScope } from './blog-store.service';
import { blogSlugBase } from './blog-slugs';
import {
  assertMax,
  blogLine,
  blogOptional,
  escapeLike,
  intParam,
  isUuid,
  textLength,
} from './blog-text';
import { publicPostWhere, publicTranslationWhere } from './blog-visibility';
import {
  BLOG_LIMITS,
  blogErrors,
  type BlogTagInput,
  type BlogTagWriteInput,
  type OwnerTag,
  type OwnerTagList,
} from './blog.types';

type Db = Prisma.TransactionClient | PrismaService;

const TAG_SELECT = {
  id: true,
  updated_at: true,
  translations: {
    select: { locale: true, name: true, slug: true, description: true },
  },
} satisfies Prisma.BlogTagSelect;

type TagRow = Prisma.BlogTagGetPayload<{ select: typeof TAG_SELECT }>;

interface CleanTagTranslation {
  locale: string;
  name: string;
  sentSlug: string | null;
  description: string | null;
}

/**
 * Owner side of blog tags (M184, D18): the Tags screen (list, create, edit,
 * delete) and the on-the-fly tags of a post write (`{ new_name, locale }`).
 * Tags are translated per locale like WordPress terms with a translation
 * plugin; a slug is unique per (store, locale).
 */
@Injectable()
export class BlogTagsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly store: BlogStoreService,
  ) {}

  // ── Reads ────────────────────────────────────────────────────────────────

  async list(
    userId: string,
    query: { q?: string; locale?: string; page?: string; limit?: string },
  ): Promise<OwnerTagList> {
    const scope = await this.store.scope(userId);
    const page = intParam(query.page, 1, 1, 100_000);
    const limit = intParam(query.limit, 50, 1, 200);
    const q = blogLine(query.q ?? '').slice(0, 100);
    const locale =
      query.locale && scope.locales.includes(query.locale)
        ? query.locale
        : null;
    const where: Prisma.BlogTagWhereInput = {
      store_id: scope.id,
      ...(q || locale
        ? {
            AND: [
              ...(q
                ? [
                    {
                      translations: {
                        some: {
                          name: {
                            contains: escapeLike(q),
                            mode: 'insensitive' as const,
                          },
                        },
                      },
                    },
                  ]
                : []),
              ...(locale ? [{ translations: { some: { locale } } }] : []),
            ],
          }
        : {}),
    };
    const rows = await this.prisma.blogTag.findMany({
      where,
      select: TAG_SELECT,
    });
    const sortLocale = locale ?? scope.primary;
    const nameOf = (t: TagRow) =>
      (
        t.translations.find((x) => x.locale === sortLocale) ??
        t.translations.find((x) => x.locale === scope.primary) ??
        t.translations[0]
      )?.name ?? '';
    rows.sort(
      (a, b) =>
        nameOf(a).localeCompare(nameOf(b), sortLocale) ||
        a.id.localeCompare(b.id),
    );
    const pageRows = rows.slice((page - 1) * limit, page * limit);
    const counts = await this.postCounts(pageRows.map((r) => r.id));
    return {
      items: pageRows.map((r) => this.toOwner(r, counts.get(r.id) ?? 0)),
      total: rows.length,
      page,
      limit,
    };
  }

  // ── Writes ───────────────────────────────────────────────────────────────

  async create(userId: string, dto: BlogTagWriteInput): Promise<OwnerTag> {
    const scope = await this.store.scope(userId);
    const clean = this.cleanTranslations(scope, dto.translations);
    const count = await this.prisma.blogTag.count({
      where: { store_id: scope.id },
    });
    if (count >= BLOG_LIMITS.tags_per_store) throw blogErrors.limit('TAG');
    const id = randomUUID();
    await this.prisma
      .$transaction(async (tx) => {
        const slugs = await this.slugsFor(tx, scope, clean, id, []);
        await tx.blogTag.create({
          data: { id, store_id: scope.id },
          select: { id: true },
        });
        await tx.blogTagTranslation.createMany({
          data: clean.map((t) => ({
            tag_id: id,
            store_id: scope.id,
            locale: t.locale,
            name: t.name,
            slug: slugs.get(t.locale)!,
            description: t.description,
          })),
        });
      })
      .catch((err) => this.rethrowRace(err, clean[0].locale));
    const row = await this.ownerTag(scope.id, id);
    await this.store.releaseResourcePaths(
      scope.id,
      'tag',
      row.translations,
      scope.primary,
    );
    return row;
  }

  async update(
    userId: string,
    tagId: string,
    dto: BlogTagWriteInput,
  ): Promise<OwnerTag> {
    const scope = await this.store.scope(userId);
    const clean = this.cleanTranslations(scope, dto.translations);
    const existing = await this.loadTag(this.prisma, scope.id, tagId);
    assertFresh(existing.updated_at, dto.expected_updated_at, 'TAG');
    const now = new Date();
    let touched = false;
    await this.prisma
      .$transaction(async (tx) => {
        const publicLocales = await this.publicLocales(
          tx,
          scope.id,
          tagId,
          now,
        );
        touched = publicLocales.size > 0;
        const slugs = await this.slugsFor(
          tx,
          scope,
          clean,
          tagId,
          existing.translations,
        );
        const keep = new Set(clean.map((t) => t.locale));
        await tx.blogTagTranslation.deleteMany({
          where: {
            tag_id: tagId,
            store_id: scope.id,
            locale: { notIn: [...keep] },
          },
        });
        for (const t of clean) {
          const data = {
            name: t.name,
            slug: slugs.get(t.locale)!,
            description: t.description,
          };
          const updated = await tx.blogTagTranslation.updateMany({
            where: { tag_id: tagId, store_id: scope.id, locale: t.locale },
            data,
          });
          if (!updated.count)
            await tx.blogTagTranslation.create({
              data: {
                tag_id: tagId,
                store_id: scope.id,
                locale: t.locale,
                ...data,
              },
              select: { id: true },
            });
        }
        await tx.blogTag.updateMany({
          where: { id: tagId, store_id: scope.id },
          data: { updated_at: new Date() },
        });
        const pub = (list: readonly { locale: string; slug: string }[]) =>
          list.filter((t) => publicLocales.has(t.locale));
        const moves = blogSlugMoves({
          primaryLocale: scope.primary,
          before: pub(existing.translations),
          after: pub(
            clean.map((t) => ({
              locale: t.locale,
              slug: slugs.get(t.locale)!,
            })),
          ),
          kind: 'tag',
        });
        await this.store.applyMoves(
          scope.id,
          await this.store.withoutServedTerms(
            tx,
            'tag',
            scope.id,
            scope.primary,
            moves,
            tagId,
          ),
          tx,
        );
      })
      .catch((err) => this.rethrowRace(err, clean[0].locale));
    const row = await this.ownerTag(scope.id, tagId);
    // A slug taken over from a deleted / renamed tag is served again.
    await this.store.releaseResourcePaths(
      scope.id,
      'tag',
      row.translations,
      scope.primary,
    );
    if (touched) await this.store.revalidate(scope.id);
    return row;
  }

  /** Releases old redirects from the paths of tags created on the fly. */
  async releaseCreated(
    scope: BlogStoreScope,
    tagIds: readonly string[],
  ): Promise<void> {
    if (!tagIds.length) return;
    const rows = await this.prisma.blogTagTranslation.findMany({
      where: { store_id: scope.id, tag_id: { in: [...tagIds] } },
      select: { locale: true, slug: true },
    });
    await this.store.releaseResourcePaths(scope.id, 'tag', rows, scope.primary);
  }

  async remove(userId: string, tagId: string): Promise<{ deleted: true }> {
    const scope = await this.store.scope(userId);
    const existing = await this.loadTag(this.prisma, scope.id, tagId);
    const now = new Date();
    let touched = false;
    await this.prisma.$transaction(async (tx) => {
      const publicLocales = await this.publicLocales(tx, scope.id, tagId, now);
      touched = publicLocales.size > 0;
      const moves: BlogPathMove[] = existing.translations
        .filter((t) => publicLocales.has(t.locale))
        .map((t) => {
          const prefix = t.locale === scope.primary ? null : t.locale;
          return {
            from: blogTagPath(t.slug, prefix),
            to: blogIndexPath(prefix),
            locale: t.locale,
            slug: t.slug,
            unprefixed: false,
          };
        });
      await this.store.applyMoves(
        scope.id,
        await this.store.withoutServedTerms(
          tx,
          'tag',
          scope.id,
          scope.primary,
          moves,
          tagId,
        ),
        tx,
      );
      // BlogPostTag and the translations go with the row (FK cascade).
      await tx.blogTag.deleteMany({ where: { id: tagId, store_id: scope.id } });
    });
    if (touched) await this.store.revalidate(scope.id);
    return { deleted: true };
  }

  // ── Post writes: tags by id or created on the fly (§3.3) ───────────────────

  /**
   * Tag ids of a post write, in the sent order, distinct. `{ id }` must be a
   * tag of the store (404 BLOG_TAG_NOT_FOUND). `{ new_name, locale }` re-uses
   * the tag that has that slug in that locale, or creates a tag with one
   * translation (a P2002 race re-reads). At most 20 (BLOG_TOO_MANY_TAGS).
   */
  async resolveInputs(
    tx: Prisma.TransactionClient,
    scope: BlogStoreScope,
    inputs: readonly BlogTagInput[],
  ): Promise<{ ids: string[]; created: number; createdIds: string[] }> {
    const ids: string[] = [];
    const createdIds: string[] = [];
    let created = 0;
    const known = new Set<string>();
    for (const input of inputs) {
      let id: string;
      if ('id' in input && input.id) {
        if (
          !isUuid(input.id) ||
          !(await tx.blogTag.findFirst({
            where: { id: input.id, store_id: scope.id },
            select: { id: true },
          }))
        )
          throw blogErrors.tagNotFound();
        id = input.id;
      } else if ('new_name' in input) {
        const r = await this.tagByName(tx, scope, input.new_name, input.locale);
        id = r.id;
        if (r.created) {
          created++;
          createdIds.push(r.id);
        }
      } else {
        throw blogErrors.tagInvalid();
      }
      if (known.has(id)) continue;
      known.add(id);
      ids.push(id);
    }
    if (ids.length > BLOG_LIMITS.tags_per_post) throw blogErrors.tooManyTags();
    return { ids, created, createdIds };
  }

  private async tagByName(
    tx: Prisma.TransactionClient,
    scope: BlogStoreScope,
    rawName: unknown,
    locale: unknown,
  ): Promise<{ id: string; created: boolean }> {
    const name = blogLine(rawName);
    if (!name || textLength(name) > BLOG_LIMITS.tag_name_max)
      throw blogErrors.tagInvalid();
    if (typeof locale !== 'string' || !scope.locales.includes(locale))
      throw blogErrors.localeInvalid(typeof locale === 'string' ? locale : '');
    const { slug } = blogSlugBase({ kind: 'tag', title: name, locale });
    const find = () =>
      tx.blogTagTranslation.findFirst({
        where: { store_id: scope.id, locale, slug },
        select: { tag_id: true },
      });
    const hit = await find();
    if (hit) return { id: hit.tag_id, created: false };
    const total = await tx.blogTag.count({ where: { store_id: scope.id } });
    if (total >= BLOG_LIMITS.tags_per_store) throw blogErrors.limit('TAG');
    // A P2002 race aborts the Postgres transaction; the post write runs in
    // withSlugRetry, whose second run finds the winner's tag through `find`.
    const id = randomUUID();
    await tx.blogTag.create({
      data: { id, store_id: scope.id },
      select: { id: true },
    });
    await tx.blogTagTranslation.create({
      data: { tag_id: id, store_id: scope.id, locale, name, slug },
      select: { id: true },
    });
    return { id, created: true };
  }

  // ── Helpers ──────────────────────────────────────────────────────────────

  /** Locales in which the tag has at least one public post. */
  async publicLocales(
    db: Db,
    storeId: string,
    tagId: string,
    now: Date,
  ): Promise<Set<string>> {
    const rows = await db.blogPostTranslation.groupBy({
      by: ['locale'],
      where: {
        store_id: storeId,
        ...publicTranslationWhere(),
        post: { ...publicPostWhere(now), tags: { some: { tag_id: tagId } } },
      },
    });
    return new Set(rows.map((r) => r.locale));
  }

  private cleanTranslations(
    scope: BlogStoreScope,
    list: BlogTagWriteInput['translations'] | undefined,
  ): CleanTagTranslation[] {
    if (!Array.isArray(list) || !list.length)
      throw blogErrors.termTranslationRequired();
    const seen = new Set<string>();
    return list.map((t) => {
      if (!scope.locales.includes(t.locale))
        throw blogErrors.localeInvalid(t.locale);
      if (seen.has(t.locale)) throw blogErrors.localeDuplicate(t.locale);
      seen.add(t.locale);
      const name = blogLine(t.name);
      if (!name || textLength(name) > BLOG_LIMITS.tag_name_max)
        throw blogErrors.tagInvalid();
      const description = blogOptional(t.description, { multiline: true });
      assertMax(
        description,
        BLOG_LIMITS.tag_description_max,
        'description',
        t.locale,
      );
      const sent = typeof t.slug === 'string' && t.slug.trim() ? t.slug : null;
      return { locale: t.locale, name, sentSlug: sent, description };
    });
  }

  /**
   * Slug per locale. The Tags screen never suffixes: a slug another tag has
   * in that locale is 409 BLOG_TAG_NAME_TAKEN (the owner picks another name).
   */
  private async slugsFor(
    db: Db,
    scope: BlogStoreScope,
    clean: readonly CleanTagTranslation[],
    tagId: string,
    stored: readonly { locale: string; slug: string }[],
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const t of clean) {
      const prev = stored.find((s) => s.locale === t.locale)?.slug ?? null;
      const { slug } = blogSlugBase({
        kind: 'tag',
        sent: t.sentSlug,
        title: t.name,
        locale: t.locale,
        stored: prev,
        id: tagId,
      });
      const taken = await db.blogTagTranslation.findFirst({
        where: {
          store_id: scope.id,
          locale: t.locale,
          slug,
          tag_id: { not: tagId },
        },
        select: { id: true },
      });
      if (taken) throw blogErrors.tagNameTaken(t.locale);
      out.set(t.locale, slug);
    }
    return out;
  }

  private rethrowRace(err: unknown, locale: string): never {
    if (isUniqueViolation(err)) throw blogErrors.tagNameTaken(locale);
    throw err;
  }

  private async loadTag(
    db: Db,
    storeId: string,
    tagId: string,
  ): Promise<TagRow> {
    const row = isUuid(tagId)
      ? await db.blogTag.findFirst({
          where: { id: tagId, store_id: storeId },
          select: TAG_SELECT,
        })
      : null;
    if (!row) throw blogErrors.tagNotFound();
    return row;
  }

  private async ownerTag(storeId: string, tagId: string): Promise<OwnerTag> {
    const row = await this.loadTag(this.prisma, storeId, tagId);
    const counts = await this.postCounts([tagId]);
    return this.toOwner(row, counts.get(tagId) ?? 0);
  }

  private async postCounts(ids: string[]): Promise<Map<string, number>> {
    if (!ids.length) return new Map();
    const rows = await this.prisma.blogPostTag.groupBy({
      by: ['tag_id'],
      where: { tag_id: { in: ids } },
      _count: { _all: true },
    });
    return new Map(rows.map((r) => [r.tag_id, r._count._all]));
  }

  private toOwner(row: TagRow, postCount: number): OwnerTag {
    return {
      id: row.id,
      post_count: postCount,
      updated_at: row.updated_at.toISOString(),
      translations: row.translations.map((t) => ({
        locale: t.locale,
        name: t.name,
        slug: t.slug,
        description: t.description ?? null,
      })),
    };
  }
}

/** 409 BLOG_<WHAT>_CHANGED when `expected` is given and differs from `actual`. */
export function assertFresh(
  actual: Date,
  expected: string | undefined,
  what: 'POST' | 'CATEGORY' | 'TAG' | 'AUTHOR',
): void {
  if (expected === undefined || expected === null || expected === '') return;
  const t = Date.parse(expected);
  if (!Number.isFinite(t) || t !== actual.getTime())
    throw blogErrors.changed(what);
}
