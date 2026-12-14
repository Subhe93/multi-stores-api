import { createHash, randomUUID } from 'crypto';
import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { isRteUploadPath } from '@multi-stores/core/rich-content';
import { PrismaService } from '../../prisma/prisma.service';
import { normalizeUploadUrl } from '../../common/uploads/upload-url';
import { apiUploadHosts } from '../../common/uploads/upload-url.transform';
import { withSlugRetry } from '../../common/slug/wp-slug';
import {
  blogAuthorPath,
  blogIndexPath,
  blogSlugMoves,
  type BlogPathMove,
} from '../../common/slug/slug-moves';
import { BlogStoreService, type BlogStoreScope } from './blog-store.service';
import { assertFresh } from './blog-tags.service';
import { blogSlugBase, uniqueBlogSlug } from './blog-slugs';
import {
  assertMax,
  blogLine,
  blogOptional,
  escapeLike,
  intParam,
  isUuid,
} from './blog-text';
import { publicPostWhere, publicTranslationWhere } from './blog-visibility';
import {
  BLOG_AUTHOR_LINK_KEYS,
  BLOG_LIMITS,
  blogErrors,
  type BlogAuthorLinkKey,
  type BlogAuthorLinks,
  type BlogAuthorWriteInput,
  type OwnerAuthor,
  type OwnerAuthorList,
} from './blog.types';

type Db = Prisma.TransactionClient | PrismaService;

const AUTHOR_SELECT = {
  id: true,
  name: true,
  slug: true,
  avatar_url: true,
  links: true,
  sort_order: true,
  created_at: true,
  updated_at: true,
  translations: {
    select: { locale: true, name: true, job_title: true, bio: true },
  },
} satisfies Prisma.BlogAuthorSelect;

type AuthorRow = Prisma.BlogAuthorGetPayload<{ select: typeof AUTHOR_SELECT }>;

interface CleanAuthor {
  name: string;
  sentSlug: string | null;
  avatar_url: string | null;
  sort_order: number;
  links: BlogAuthorLinks;
  translations: {
    locale: string;
    name: string | null;
    job_title: string | null;
    bio: string | null;
  }[];
}

/** Import identity of an author converted from an M184 typed name (§2.4). */
export function typedNameRef(nameKey: string): string {
  return `m186:author_name:${createHash('md5').update(nameKey).digest('hex')}`;
}

/** Comparison key of a typed name: trimmed, lower case (JS only, never SQL). */
export function typedNameKey(name: string): string {
  return name.trim().toLowerCase();
}

/**
 * Stored `links` JSON in BLOG_AUTHOR_LINK_KEYS order, only non-empty string
 * values (defensive: the column is JSON).
 */
export function authorLinksOf(raw: unknown): BlogAuthorLinks {
  const out: BlogAuthorLinks = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const obj = raw as Record<string, unknown>;
  for (const key of BLOG_AUTHOR_LINK_KEYS) {
    const v = obj[key];
    if (typeof v === 'string' && v) out[key] = v;
  }
  return out;
}

/**
 * One profile link (§2.3): trimmed; empty = omitted (null); else an absolute
 * http(s) URL with a dotted host, no credentials, at most 500 characters,
 * stored in its `URL.href` form. No per-network host check (vanity domains).
 */
export function cleanAuthorLink(
  key: BlogAuthorLinkKey,
  raw: unknown,
): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') throw blogErrors.authorLinkInvalid(key);
  const value = raw.trim();
  if (!value) return null;
  if (value.length > BLOG_LIMITS.author_link_max)
    throw blogErrors.authorLinkInvalid(key);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw blogErrors.authorLinkInvalid(key);
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    !url.hostname.includes('.') ||
    url.username !== '' ||
    url.password !== ''
  )
    throw blogErrors.authorLinkInvalid(key);
  const href = url.href;
  if (href.length > BLOG_LIMITS.author_link_max)
    throw blogErrors.authorLinkInvalid(key);
  return href;
}

/**
 * Owner side of blog authors (M186, plans/blog/M186-BLOG-AUTHORS-SCHEMA-DESIGN.md
 * §3): the Authors screen (list, create, edit, delete), the author check of
 * a post write, and the idempotent conversion of the M184 typed author names
 * into author rows (§2.4). One slug per author and store; per-locale display
 * name override, job title and bio in BlogAuthorTranslation.
 */
@Injectable()
export class BlogAuthorsService implements OnApplicationBootstrap {
  private readonly logger = new Logger(BlogAuthorsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly store: BlogStoreService,
  ) {}

  // ── Reads ────────────────────────────────────────────────────────────────

  async list(
    userId: string,
    query: { q?: string; page?: string; limit?: string },
  ): Promise<OwnerAuthorList> {
    const scope = await this.store.scope(userId);
    const page = intParam(query.page, 1, 1, 100_000);
    const limit = intParam(query.limit, 50, 1, 200);
    const q = blogLine(query.q ?? '').slice(0, 100);
    const contains = { contains: escapeLike(q), mode: 'insensitive' as const };
    const rows = await this.prisma.blogAuthor.findMany({
      where: {
        store_id: scope.id,
        ...(q
          ? {
              OR: [
                { name: contains },
                { translations: { some: { name: contains } } },
              ],
            }
          : {}),
      },
      select: AUTHOR_SELECT,
    });
    rows.sort(
      (a, b) =>
        a.sort_order - b.sort_order ||
        a.name.localeCompare(b.name, scope.primary) ||
        a.id.localeCompare(b.id),
    );
    const pageRows = rows.slice((page - 1) * limit, page * limit);
    const stats = await this.stats(
      scope,
      pageRows.map((r) => r.id),
    );
    return {
      items: pageRows.map((r) => this.toOwner(scope, r, stats)),
      total: rows.length,
      page,
      limit,
    };
  }

  async get(userId: string, authorId: string): Promise<OwnerAuthor> {
    const scope = await this.store.scope(userId);
    return this.ownerAuthor(scope, authorId);
  }

  // ── Writes ───────────────────────────────────────────────────────────────

  async create(
    userId: string,
    dto: BlogAuthorWriteInput,
  ): Promise<OwnerAuthor> {
    const scope = await this.store.scope(userId);
    const clean = this.clean(scope, dto);
    const count = await this.prisma.blogAuthor.count({
      where: { store_id: scope.id },
    });
    if (count >= BLOG_LIMITS.authors_per_store)
      throw blogErrors.limit('AUTHOR');
    const id = randomUUID();
    let slug = '';
    await withSlugRetry(() =>
      this.prisma.$transaction(async (tx) => {
        slug = await this.slugFor(tx, scope, clean, id, null);
        await tx.blogAuthor.create({
          data: {
            id,
            store_id: scope.id,
            name: clean.name,
            slug,
            avatar_url: clean.avatar_url,
            links: clean.links,
            sort_order: clean.sort_order,
          },
          select: { id: true },
        });
        if (clean.translations.length)
          await tx.blogAuthorTranslation.createMany({
            data: clean.translations.map((t) => ({
              author_id: id,
              store_id: scope.id,
              ...t,
            })),
          });
      }),
    ).catch((err) => this.rethrowRace(err, clean));
    // An old removal / slug-change redirect from this path would shadow the
    // author page once it has posts (the proxy runs redirects first).
    await this.releasePaths(scope, slug);
    return this.ownerAuthor(scope, id);
  }

  async update(
    userId: string,
    authorId: string,
    dto: BlogAuthorWriteInput,
  ): Promise<OwnerAuthor> {
    const scope = await this.store.scope(userId);
    const clean = this.clean(scope, dto);
    const existing = await this.load(this.prisma, scope.id, authorId);
    assertFresh(existing.updated_at, dto.expected_updated_at, 'AUTHOR');
    const now = new Date();
    let touched = false;
    let slug = existing.slug;
    await withSlugRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const publicLocales = await this.publicLocales(
          tx,
          scope.id,
          authorId,
          now,
        );
        touched = publicLocales.size > 0;
        slug = await this.slugFor(tx, scope, clean, authorId, existing.slug);
        const updated = await tx.blogAuthor.updateMany({
          where: {
            id: authorId,
            store_id: scope.id,
            updated_at: existing.updated_at,
          },
          data: {
            name: clean.name,
            slug,
            avatar_url: clean.avatar_url,
            links: clean.links,
            sort_order: clean.sort_order,
            updated_at: new Date(),
          },
        });
        if (!updated.count) throw blogErrors.changed('AUTHOR');
        const keep = clean.translations.map((t) => t.locale);
        await tx.blogAuthorTranslation.deleteMany({
          where: {
            author_id: authorId,
            store_id: scope.id,
            locale: { notIn: keep },
          },
        });
        for (const t of clean.translations) {
          const data = { name: t.name, job_title: t.job_title, bio: t.bio };
          const done = await tx.blogAuthorTranslation.updateMany({
            where: {
              author_id: authorId,
              store_id: scope.id,
              locale: t.locale,
            },
            data,
          });
          if (!done.count)
            await tx.blogAuthorTranslation.create({
              data: {
                author_id: authorId,
                store_id: scope.id,
                locale: t.locale,
                ...data,
              },
              select: { id: true },
            });
        }
        if (slug !== existing.slug && publicLocales.size) {
          const locales = [...publicLocales];
          const moves = blogSlugMoves({
            primaryLocale: scope.primary,
            kind: 'author',
            before: locales.map((locale) => ({ locale, slug: existing.slug })),
            after: locales.map((locale) => ({ locale, slug })),
          });
          // No served-slug filter: (store_id, slug) is unique, so no other
          // author can serve the old slug while this move is written.
          await this.store.applyMoves(scope.id, moves, tx);
        }
      }),
    ).catch((err) => this.rethrowRace(err, clean));
    await this.releasePaths(scope, slug);
    if (touched) await this.store.revalidate(scope.id);
    return this.ownerAuthor(scope, authorId);
  }

  /**
   * Deletes an author (works with the app off). Its posts fall back to the
   * store as author; the public author URLs 301 to the blog index of the
   * same locale. Post `updated_at` never moves (raw SQL + FK SET NULL).
   */
  async remove(userId: string, authorId: string): Promise<{ deleted: true }> {
    const scope = await this.store.scope(userId);
    const existing = await this.load(this.prisma, scope.id, authorId);
    const now = new Date();
    let touched = false;
    await this.prisma.$transaction(async (tx) => {
      const publicLocales = await this.publicLocales(
        tx,
        scope.id,
        authorId,
        now,
      );
      touched = publicLocales.size > 0;
      const moves: BlogPathMove[] = scope.locales
        .filter((l) => publicLocales.has(l))
        .map((locale) => {
          const prefix = locale === scope.primary ? null : locale;
          return {
            from: blogAuthorPath(existing.slug, prefix),
            to: blogIndexPath(prefix),
            locale,
            slug: existing.slug,
            unprefixed: false,
          };
        });
      await this.store.applyMoves(scope.id, moves, tx);
      // D10: the posts must not fall back to an old typed name. Raw SQL so
      // Prisma's @updatedAt does not move the posts' updated_at.
      await tx.$executeRaw`UPDATE "BlogPost" SET "author_name" = NULL WHERE "store_id" = ${scope.id} AND "author_id" = ${authorId}`;
      // Translations cascade; BlogPost.author_id is cleared by ON DELETE SET NULL.
      await tx.blogAuthor.deleteMany({
        where: { id: authorId, store_id: scope.id },
      });
    });
    if (touched) await this.store.revalidate(scope.id);
    return { deleted: true };
  }

  // ── Post writes ──────────────────────────────────────────────────────────

  /** 404 BLOG_AUTHOR_NOT_FOUND unless `authorId` is an author of the store. */
  async assertOwn(db: Db, storeId: string, authorId: string): Promise<void> {
    const row = isUuid(authorId)
      ? await db.blogAuthor.findFirst({
          where: { id: authorId, store_id: storeId },
          select: { id: true },
        })
      : null;
    if (!row) throw blogErrors.authorNotFound();
  }

  // ── Typed-name conversion (§2.4) ─────────────────────────────────────────

  /**
   * Bootstrap step: links the posts that still carry only an M184 typed
   * author name. Cheap count first; the conversion runs under a transaction
   * advisory lock (several API instances). Never crashes the boot.
   */
  async onApplicationBootstrap(): Promise<void> {
    try {
      const pending = await this.prisma.blogPost.count({
        where: { author_id: null, author_name: { not: null } },
      });
      if (!pending) return;
      await withSlugRetry(() =>
        this.prisma.$transaction(
          async (tx) => {
            const rows = await tx.$queryRaw<{ locked: boolean }[]>`
              SELECT pg_try_advisory_xact_lock(hashtext('m186_blog_authors')) AS locked`;
            if (!rows[0]?.locked) return;
            await this.convertTypedNames(undefined, tx);
          },
          { maxWait: 5_000, timeout: 120_000 },
        ),
      );
    } catch (err) {
      this.logger.error(`typed author name conversion failed: ${String(err)}`);
    }
  }

  /**
   * Idempotent conversion of the M184 typed author names (§2.4): per store,
   * each distinct non-empty name (trimmed, case-insensitive; the spelling of
   * the oldest post wins) becomes one author (an existing one with the same
   * import ref or base name is reused), and the posts are linked with raw
   * SQL so their `updated_at` does not move. `author_name` is kept as the
   * one-release fallback. Without `storeId` every store with unconverted
   * rows; `postId` limits the names to that post (post write).
   */
  async convertTypedNames(
    storeId?: string,
    tx?: Prisma.TransactionClient,
    opts: { postId?: string } = {},
  ): Promise<{ created: number; linked: number }> {
    if (!tx)
      return withSlugRetry(() =>
        this.prisma.$transaction((t) => this.convertIn(t, storeId, opts), {
          maxWait: 5_000,
          timeout: 120_000,
        }),
      );
    return this.convertIn(tx, storeId, opts);
  }

  private async convertIn(
    tx: Prisma.TransactionClient,
    storeId: string | undefined,
    opts: { postId?: string },
  ): Promise<{ created: number; linked: number }> {
    const rows = await tx.blogPost.findMany({
      where: {
        author_id: null,
        author_name: { not: null },
        ...(storeId ? { store_id: storeId } : {}),
        ...(opts.postId ? { id: opts.postId } : {}),
      },
      orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
      select: { id: true, store_id: true, author_name: true, created_at: true },
    });
    // store -> name key -> spelling of the oldest post
    const byStore = new Map<string, Map<string, string>>();
    for (const r of rows) {
      const name = blogLine(r.author_name ?? '');
      if (!name) continue;
      const key = typedNameKey(r.author_name ?? '');
      if (!key) continue;
      const names = byStore.get(r.store_id) ?? new Map<string, string>();
      if (!names.has(key)) names.set(key, name);
      byStore.set(r.store_id, names);
    }
    // store -> name key -> ids of every unlinked post with that name. The keys
    // are built in JS only: Postgres lower() differs from JS toLowerCase()
    // (final sigma, dotted I, C/POSIX collation), so posts are linked by id,
    // never by a name comparison in SQL.
    const idsByStore = new Map<string, Map<string, string[]>>();
    const storeRows = opts.postId
      ? byStore.size
        ? await tx.blogPost.findMany({
            where: {
              author_id: null,
              author_name: { not: null },
              store_id: { in: [...byStore.keys()] },
            },
            select: { id: true, store_id: true, author_name: true },
          })
        : []
      : rows;
    for (const r of storeRows) {
      const key = typedNameKey(r.author_name ?? '');
      if (!key || !byStore.get(r.store_id)?.has(key)) continue;
      const keys = idsByStore.get(r.store_id) ?? new Map<string, string[]>();
      keys.set(key, [...(keys.get(key) ?? []), r.id]);
      idsByStore.set(r.store_id, keys);
    }
    let created = 0;
    let linked = 0;
    for (const [sid, names] of byStore) {
      const primary = await this.store.primaryLocale(sid);
      const authors = await tx.blogAuthor.findMany({
        where: { store_id: sid },
        orderBy: [{ sort_order: 'asc' }, { created_at: 'asc' }],
        select: { id: true, name: true, external_ref: true },
      });
      let count = authors.length;
      for (const [key, spelling] of names) {
        const ref = typedNameRef(key);
        let author =
          authors.find((a) => a.external_ref === ref) ??
          authors.find((a) => typedNameKey(a.name) === key);
        if (!author) {
          if (count >= BLOG_LIMITS.authors_per_store) {
            this.logger.warn(
              `store ${sid}: ${count} authors, typed name not converted (limit)`,
            );
            continue;
          }
          const name = [...spelling].slice(0, BLOG_LIMITS.author_max).join('');
          const id = randomUUID();
          const base = blogSlugBase({
            kind: 'author',
            title: name,
            locale: primary,
            id,
          });
          const slug = await uniqueBlogSlug(
            tx,
            'author',
            sid,
            primary,
            base.slug,
            null,
          );
          await tx.blogAuthor.create({
            data: { id, store_id: sid, name, slug, external_ref: ref },
            select: { id: true },
          });
          author = { id, name, external_ref: ref };
          authors.push(author);
          count++;
          created++;
        }
        const ids = idsByStore.get(sid)?.get(key) ?? [];
        if (!ids.length) continue;
        linked += Number(
          await tx.$executeRaw`UPDATE "BlogPost" SET "author_id" = ${author.id} WHERE "store_id" = ${sid} AND "author_id" IS NULL AND "id" = ANY(${ids}::text[])`,
        );
      }
    }
    return { created, linked };
  }

  // ── Helpers ──────────────────────────────────────────────────────────────

  /** Locales in which the author has at least one public post. */
  async publicLocales(
    db: Db,
    storeId: string,
    authorId: string,
    now: Date,
  ): Promise<Set<string>> {
    const rows = await db.blogPostTranslation.groupBy({
      by: ['locale'],
      where: {
        store_id: storeId,
        ...publicTranslationWhere(),
        post: { ...publicPostWhere(now), author_id: authorId },
      },
    });
    return new Set(rows.map((r) => r.locale));
  }

  private clean(scope: BlogStoreScope, dto: BlogAuthorWriteInput): CleanAuthor {
    const name = blogLine(dto.name);
    if (!name) throw blogErrors.authorNameRequired();
    assertMax(name, BLOG_LIMITS.author_max, 'name');
    let avatar_url: string | null = null;
    if (typeof dto.avatar_url === 'string' && dto.avatar_url.trim()) {
      avatar_url = normalizeUploadUrl(dto.avatar_url.trim(), apiUploadHosts());
      if (!isRteUploadPath(avatar_url) || avatar_url.length > 1024)
        throw blogErrors.authorAvatarInvalid();
    }
    const raw = Number(dto.sort_order ?? 0);
    const sort_order = Number.isFinite(raw)
      ? Math.min(9999, Math.max(0, Math.trunc(raw)))
      : 0;
    const links: BlogAuthorLinks = {};
    const sent = (dto.links ?? {}) as Record<string, unknown>;
    for (const key of BLOG_AUTHOR_LINK_KEYS) {
      const v = cleanAuthorLink(key, sent[key]);
      if (v) links[key] = v;
    }
    const list = Array.isArray(dto.translations) ? dto.translations : [];
    const seen = new Set<string>();
    const translations: CleanAuthor['translations'] = [];
    for (const t of list) {
      if (!scope.locales.includes(t.locale))
        throw blogErrors.localeInvalid(t.locale);
      if (seen.has(t.locale)) throw blogErrors.localeDuplicate(t.locale);
      seen.add(t.locale);
      const tName = blogOptional(t.name);
      assertMax(tName, BLOG_LIMITS.author_max, 'locale_name', t.locale);
      const job_title = blogOptional(t.job_title);
      assertMax(
        job_title,
        BLOG_LIMITS.author_job_title_max,
        'job_title',
        t.locale,
      );
      const bio = blogOptional(t.bio, { multiline: true });
      assertMax(bio, BLOG_LIMITS.author_bio_max, 'bio', t.locale);
      // A locale without any text carries nothing: not stored.
      if (tName === null && job_title === null && bio === null) continue;
      translations.push({ locale: t.locale, name: tName, job_title, bio });
    }
    const sentSlug =
      typeof dto.slug === 'string' && dto.slug.trim() ? dto.slug : null;
    return { name, sentSlug, avatar_url, sort_order, links, translations };
  }

  /**
   * One slug per author (primary-locale transliteration of the name). A SENT
   * slug another author uses is 409 BLOG_AUTHOR_SLUG_TAKEN; a slug derived
   * from the name is suffixed (`-2`, ...) instead.
   */
  private async slugFor(
    db: Db,
    scope: BlogStoreScope,
    clean: CleanAuthor,
    authorId: string,
    stored: string | null,
  ): Promise<string> {
    const base = blogSlugBase({
      kind: 'author',
      sent: clean.sentSlug,
      title: clean.name,
      locale: scope.primary,
      stored,
      id: authorId,
    });
    if (base.keep) return base.slug;
    if (clean.sentSlug) {
      const taken = await db.blogAuthor.findFirst({
        where: { store_id: scope.id, slug: base.slug, id: { not: authorId } },
        select: { id: true },
      });
      if (taken) throw blogErrors.authorSlugTaken();
      return base.slug;
    }
    return uniqueBlogSlug(
      db,
      'author',
      scope.id,
      scope.primary,
      base.slug,
      authorId,
    );
  }

  private rethrowRace(err: unknown, clean: CleanAuthor): never {
    // A second P2002 after withSlugRetry: the sent slug was taken meanwhile.
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === 'P2002' &&
      clean.sentSlug
    )
      throw blogErrors.authorSlugTaken();
    throw err;
  }

  private async releasePaths(scope: BlogStoreScope, slug: string) {
    if (!slug) return;
    await this.store.releaseResourcePaths(
      scope.id,
      'author',
      scope.locales.map((locale) => ({ locale, slug })),
      scope.primary,
    );
  }

  private async load(
    db: Db,
    storeId: string,
    authorId: string,
  ): Promise<AuthorRow> {
    const row = isUuid(authorId)
      ? await db.blogAuthor.findFirst({
          where: { id: authorId, store_id: storeId },
          select: AUTHOR_SELECT,
        })
      : null;
    if (!row) throw blogErrors.authorNotFound();
    return row;
  }

  private async ownerAuthor(
    scope: BlogStoreScope,
    authorId: string,
  ): Promise<OwnerAuthor> {
    const row = await this.load(this.prisma, scope.id, authorId);
    return this.toOwner(scope, row, await this.stats(scope, [authorId]));
  }

  /** Post counts (any status) and public locales of the given authors. */
  private async stats(
    scope: BlogStoreScope,
    ids: string[],
  ): Promise<{
    counts: Map<string, number>;
    locales: Map<string, Set<string>>;
  }> {
    if (!ids.length) return { counts: new Map(), locales: new Map() };
    const [counts, pub] = await Promise.all([
      this.prisma.blogPost.groupBy({
        by: ['author_id'],
        where: { store_id: scope.id, author_id: { in: ids } },
        _count: { _all: true },
      }),
      this.prisma.blogPostTranslation.findMany({
        where: {
          store_id: scope.id,
          ...publicTranslationWhere(scope.locales),
          post: { ...publicPostWhere(new Date()), author_id: { in: ids } },
        },
        select: { locale: true, post: { select: { author_id: true } } },
      }),
    ]);
    const locales = new Map<string, Set<string>>();
    for (const r of pub) {
      const a = r.post.author_id;
      if (!a) continue;
      const set = locales.get(a) ?? new Set<string>();
      set.add(r.locale);
      locales.set(a, set);
    }
    return {
      counts: new Map(
        counts
          .filter((c) => c.author_id)
          .map((c) => [c.author_id as string, c._count._all]),
      ),
      locales,
    };
  }

  private toOwner(
    scope: BlogStoreScope,
    row: AuthorRow,
    stats: { counts: Map<string, number>; locales: Map<string, Set<string>> },
  ): OwnerAuthor {
    const pub = stats.locales.get(row.id) ?? new Set<string>();
    const order = new Map(scope.locales.map((l, i) => [l, i]));
    return {
      id: row.id,
      name: row.name,
      slug: row.slug,
      avatar_url: row.avatar_url ?? null,
      links: authorLinksOf(row.links),
      sort_order: row.sort_order,
      post_count: stats.counts.get(row.id) ?? 0,
      public_locales: scope.locales.filter((l) => pub.has(l)),
      updated_at: row.updated_at.toISOString(),
      translations: [...row.translations]
        .sort(
          (a, b) => (order.get(a.locale) ?? 99) - (order.get(b.locale) ?? 99),
        )
        .map((t) => ({
          locale: t.locale,
          name: t.name ?? null,
          job_title: t.job_title ?? null,
          bio: t.bio ?? null,
        })),
    };
  }
}
