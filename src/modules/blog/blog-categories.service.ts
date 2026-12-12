import { randomUUID } from 'crypto';
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { withSlugRetry } from '../../common/slug/wp-slug';
import {
  blogCategoryPath,
  blogIndexPath,
  blogSlugMoves,
  type BlogPathMove,
} from '../../common/slug/slug-moves';
import { BlogStoreService, type BlogStoreScope } from './blog-store.service';
import { resolveBlogSlug } from './blog-slugs';
import {
  assertMax,
  blogLine,
  blogOptional,
  isUuid,
  textLength,
} from './blog-text';
import { checkParent, subtreeIds, treeOrder } from './blog-tree';
import { publicPostWhere, publicTranslationWhere } from './blog-visibility';
import { assertFresh } from './blog-tags.service';
import {
  BLOG_LIMITS,
  blogErrors,
  type BlogCategoryWriteInput,
  type OwnerCategory,
} from './blog.types';

type Db = Prisma.TransactionClient | PrismaService;

const CATEGORY_SELECT = {
  id: true,
  parent_id: true,
  sort_order: true,
  updated_at: true,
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

type CategoryRow = Prisma.BlogCategoryGetPayload<{
  select: typeof CATEGORY_SELECT;
}>;

interface CleanCategoryTranslation {
  locale: string;
  name: string;
  sentSlug: string | null;
  description: string | null;
  meta_title: string | null;
  meta_desc: string | null;
}

/**
 * Owner side of blog categories (M184, D19): a tree of at most three levels.
 * Every write takes a per-store advisory lock and checks the tree in memory
 * (at most 100 rows), so two concurrent moves can never build a cycle; the
 * database adds the same-store composite parent FK and `parent_id <> id`.
 * Category URLs use the leaf slug (`/blog/category/<slug>`), so moving a
 * category in the tree changes no URL and writes no redirect.
 */
@Injectable()
export class BlogCategoriesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly store: BlogStoreService,
  ) {}

  async list(userId: string): Promise<OwnerCategory[]> {
    const scope = await this.store.scope(userId);
    return this.ownerList(this.prisma, scope.id);
  }

  async create(
    userId: string,
    dto: BlogCategoryWriteInput,
  ): Promise<OwnerCategory> {
    const scope = await this.store.scope(userId);
    const clean = this.cleanTranslations(scope, dto.translations);
    const parentId = this.parentParam(dto.parent_id);
    const id = randomUUID();
    await withSlugRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const nodes = await this.lockedTree(tx, scope.id);
        if (nodes.length >= BLOG_LIMITS.categories_per_store)
          throw blogErrors.limit('CATEGORY');
        this.assertParent(nodes, null, parentId);
        const siblings = nodes.filter((n) => n.parent_id === parentId);
        const sort = siblings.reduce(
          (m, n) => Math.max(m, n.sort_order + 1),
          0,
        );
        await tx.blogCategory.create({
          data: {
            id,
            store_id: scope.id,
            parent_id: parentId,
            sort_order: sort,
          },
          select: { id: true },
        });
        for (const t of clean) {
          const slug = await resolveBlogSlug(tx, {
            kind: 'category',
            storeId: scope.id,
            locale: t.locale,
            sent: t.sentSlug,
            title: t.name,
            id,
          });
          await tx.blogCategoryTranslation.create({
            data: this.translationData(scope.id, id, t, slug),
            select: { id: true },
          });
        }
      }),
    );
    const row = await this.ownerOne(scope.id, id);
    // A slug taken over from a deleted / renamed category is served again.
    await this.store.releaseResourcePaths(
      scope.id,
      'category',
      row.translations,
      scope.primary,
    );
    await this.store.revalidate(scope.id);
    return row;
  }

  async update(
    userId: string,
    categoryId: string,
    dto: BlogCategoryWriteInput,
  ): Promise<OwnerCategory> {
    const scope = await this.store.scope(userId);
    const clean = this.cleanTranslations(scope, dto.translations);
    const parentId = this.parentParam(dto.parent_id);
    const now = new Date();
    await withSlugRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const nodes = await this.lockedTree(tx, scope.id);
        const existing = nodes.find((n) => n.id === categoryId);
        if (!existing) throw blogErrors.categoryNotFound();
        assertFresh(existing.updated_at, dto.expected_updated_at, 'CATEGORY');
        this.assertParent(nodes, categoryId, parentId);
        const publicLocales = await this.publicLocales(
          tx,
          scope.id,
          subtreeIds(nodes, categoryId),
          now,
        );
        let sortOrder = existing.sort_order;
        if (parentId !== existing.parent_id) {
          // Re-parented: last among the new siblings. No URL changes (leaf slug).
          sortOrder = nodes
            .filter((n) => n.parent_id === parentId && n.id !== categoryId)
            .reduce((m, n) => Math.max(m, n.sort_order + 1), 0);
        }
        await tx.blogCategory.updateMany({
          where: { id: categoryId, store_id: scope.id },
          data: {
            parent_id: parentId,
            sort_order: sortOrder,
            updated_at: new Date(),
          },
        });
        const keep = clean.map((t) => t.locale);
        await tx.blogCategoryTranslation.deleteMany({
          where: {
            category_id: categoryId,
            store_id: scope.id,
            locale: { notIn: keep },
          },
        });
        const after: { locale: string; slug: string }[] = [];
        for (const t of clean) {
          const stored =
            existing.translations.find((x) => x.locale === t.locale)?.slug ??
            null;
          const slug = await resolveBlogSlug(tx, {
            kind: 'category',
            storeId: scope.id,
            locale: t.locale,
            sent: t.sentSlug,
            title: t.name,
            stored,
            id: categoryId,
          });
          after.push({ locale: t.locale, slug });
          const data = this.translationData(scope.id, categoryId, t, slug);
          const updated = await tx.blogCategoryTranslation.updateMany({
            where: {
              category_id: categoryId,
              store_id: scope.id,
              locale: t.locale,
            },
            data: {
              name: data.name,
              slug: data.slug,
              description: data.description,
              meta_title: data.meta_title,
              meta_desc: data.meta_desc,
            },
          });
          if (!updated.count)
            await tx.blogCategoryTranslation.create({
              data,
              select: { id: true },
            });
        }
        const pub = (list: readonly { locale: string; slug: string }[]) =>
          list.filter((t) => publicLocales.has(t.locale));
        const moves = blogSlugMoves({
          primaryLocale: scope.primary,
          before: pub(existing.translations),
          after: pub(after),
          kind: 'category',
        });
        await this.store.applyMoves(
          scope.id,
          await this.store.withoutServedTerms(
            tx,
            'category',
            scope.id,
            scope.primary,
            moves,
            categoryId,
          ),
          tx,
        );
      }),
    );
    const row = await this.ownerOne(scope.id, categoryId);
    await this.store.releaseResourcePaths(
      scope.id,
      'category',
      row.translations,
      scope.primary,
    );
    await this.store.revalidate(scope.id);
    return row;
  }

  /** PUT /categories/order: `ids` must be exactly the children of `parent_id`. */
  async reorder(
    userId: string,
    dto: { parent_id: string | null; ids: string[] },
  ): Promise<OwnerCategory[]> {
    const scope = await this.store.scope(userId);
    const parentId = this.parentParam(dto.parent_id);
    const ids = Array.isArray(dto.ids) ? dto.ids : [];
    await this.prisma.$transaction(async (tx) => {
      const nodes = await this.lockedTree(tx, scope.id);
      if (parentId !== null && !nodes.some((n) => n.id === parentId))
        throw blogErrors.categoryNotFound();
      const children = nodes.filter((n) => n.parent_id === parentId);
      const want = new Set(children.map((c) => c.id));
      if (
        ids.length !== children.length ||
        new Set(ids).size !== ids.length ||
        !ids.every((i) => want.has(i))
      )
        throw blogErrors.orderInvalid();
      for (let i = 0; i < ids.length; i++)
        await tx.blogCategory.updateMany({
          where: { id: ids[i], store_id: scope.id },
          data: { sort_order: i },
        });
    });
    await this.store.revalidate(scope.id);
    return this.ownerList(this.prisma, scope.id);
  }

  /**
   * Deletes a category (D19): its children move up to its parent, its posts
   * lose their category, its public URLs redirect to the parent category
   * (when that is public in the locale) or to the blog index.
   */
  async remove(userId: string, categoryId: string): Promise<{ deleted: true }> {
    const scope = await this.store.scope(userId);
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      const nodes = await this.lockedTree(tx, scope.id);
      const node = nodes.find((n) => n.id === categoryId);
      if (!node) throw blogErrors.categoryNotFound();
      const ownLocales = await this.publicLocales(
        tx,
        scope.id,
        subtreeIds(nodes, categoryId),
        now,
      );
      const parent = node.parent_id
        ? (nodes.find((n) => n.id === node.parent_id) ?? null)
        : null;
      // After the delete the parent's subtree keeps the moved children but
      // not the posts of the deleted category itself.
      const parentLocales = parent
        ? await this.publicLocales(
            tx,
            scope.id,
            subtreeIds(nodes, parent.id).filter((i) => i !== categoryId),
            now,
          )
        : new Set<string>();
      const moves: BlogPathMove[] = node.translations
        .filter((t) => ownLocales.has(t.locale))
        .map((t) => {
          const prefix = t.locale === scope.primary ? null : t.locale;
          const parentSlug = parent?.translations.find(
            (p) => p.locale === t.locale,
          )?.slug;
          return {
            from: blogCategoryPath(t.slug, prefix),
            to:
              parentSlug && parentLocales.has(t.locale)
                ? blogCategoryPath(parentSlug, prefix)
                : blogIndexPath(prefix),
            locale: t.locale,
            slug: t.slug,
            unprefixed: false,
          };
        });
      await this.store.applyMoves(
        scope.id,
        await this.store.withoutServedTerms(
          tx,
          'category',
          scope.id,
          scope.primary,
          moves,
          categoryId,
        ),
        tx,
      );
      await tx.blogCategory.updateMany({
        where: { store_id: scope.id, parent_id: categoryId },
        data: { parent_id: node.parent_id },
      });
      await tx.blogPost.updateMany({
        where: { store_id: scope.id, category_id: categoryId },
        data: { category_id: null },
      });
      await tx.blogCategory.deleteMany({
        where: { id: categoryId, store_id: scope.id },
      });
    });
    await this.store.revalidate(scope.id);
    return { deleted: true };
  }

  // ── Helpers ──────────────────────────────────────────────────────────────

  /** Category of the store for a post write (404 BLOG_CATEGORY_NOT_FOUND). */
  async assertOwn(db: Db, storeId: string, id: string): Promise<void> {
    const row = isUuid(id)
      ? await db.blogCategory.findFirst({
          where: { id, store_id: storeId },
          select: { id: true },
        })
      : null;
    if (!row) throw blogErrors.categoryNotFound();
  }

  /** Locales in which the given categories hold at least one public post. */
  async publicLocales(
    db: Db,
    storeId: string,
    categoryIds: readonly string[],
    now: Date,
  ): Promise<Set<string>> {
    if (!categoryIds.length) return new Set();
    const rows = await db.blogPostTranslation.groupBy({
      by: ['locale'],
      where: {
        store_id: storeId,
        ...publicTranslationWhere(),
        post: {
          ...publicPostWhere(now),
          category_id: { in: [...categoryIds] },
        },
      },
    });
    return new Set(rows.map((r) => r.locale));
  }

  private parentParam(raw: unknown): string | null {
    if (raw === null || raw === undefined || raw === '') return null;
    if (!isUuid(raw)) throw blogErrors.parentInvalid();
    return raw;
  }

  private assertParent(
    nodes: readonly CategoryRow[],
    id: string | null,
    parentId: string | null,
  ): void {
    const r = checkParent(nodes, id, parentId, BLOG_LIMITS.category_depth);
    if (r === 'invalid') throw blogErrors.parentInvalid();
    if (r === 'too_deep') throw blogErrors.tooDeep();
  }

  /** Takes the per-store tree lock, then reads the whole tree (<= 100 rows). */
  private async lockedTree(
    tx: Prisma.TransactionClient,
    storeId: string,
  ): Promise<CategoryRow[]> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`blog-cat:${storeId}`}))`;
    return tx.blogCategory.findMany({
      where: { store_id: storeId },
      select: CATEGORY_SELECT,
    });
  }

  private cleanTranslations(
    scope: BlogStoreScope,
    list: BlogCategoryWriteInput['translations'] | undefined,
  ): CleanCategoryTranslation[] {
    if (!Array.isArray(list) || !list.length)
      throw blogErrors.termTranslationRequired();
    const seen = new Set<string>();
    return list.map((t) => {
      if (!scope.locales.includes(t.locale))
        throw blogErrors.localeInvalid(t.locale);
      if (seen.has(t.locale)) throw blogErrors.localeDuplicate(t.locale);
      seen.add(t.locale);
      const name = blogLine(t.name);
      if (!name) throw blogErrors.categoryNameRequired(t.locale);
      if (textLength(name) > BLOG_LIMITS.category_name_max)
        throw blogErrors.textTooLong('name', t.locale);
      const description = blogOptional(t.description, { multiline: true });
      assertMax(
        description,
        BLOG_LIMITS.category_description_max,
        'description',
        t.locale,
      );
      const meta_title = blogOptional(t.meta_title);
      assertMax(meta_title, BLOG_LIMITS.meta_title_max, 'meta_title', t.locale);
      const meta_desc = blogOptional(t.meta_desc);
      assertMax(meta_desc, BLOG_LIMITS.meta_desc_max, 'meta_desc', t.locale);
      const sentSlug =
        typeof t.slug === 'string' && t.slug.trim() ? t.slug : null;
      return {
        locale: t.locale,
        name,
        sentSlug,
        description,
        meta_title,
        meta_desc,
      };
    });
  }

  private translationData(
    storeId: string,
    categoryId: string,
    t: CleanCategoryTranslation,
    slug: string,
  ) {
    return {
      category_id: categoryId,
      store_id: storeId,
      locale: t.locale,
      name: t.name,
      slug,
      description: t.description,
      meta_title: t.meta_title,
      meta_desc: t.meta_desc,
    };
  }

  private async ownerList(db: Db, storeId: string): Promise<OwnerCategory[]> {
    const rows = await db.blogCategory.findMany({
      where: { store_id: storeId },
      select: CATEGORY_SELECT,
    });
    const counts = await db.blogPost.groupBy({
      by: ['category_id'],
      where: { store_id: storeId, category_id: { not: null } },
      _count: { _all: true },
    });
    const byId = new Map(counts.map((c) => [c.category_id, c._count._all]));
    return treeOrder(rows).map(({ node, depth }) => ({
      id: node.id,
      parent_id: node.parent_id,
      depth,
      sort_order: node.sort_order,
      post_count: byId.get(node.id) ?? 0,
      updated_at: node.updated_at.toISOString(),
      translations: node.translations.map((t) => ({
        locale: t.locale,
        name: t.name,
        slug: t.slug,
        description: t.description ?? null,
        meta_title: t.meta_title ?? null,
        meta_desc: t.meta_desc ?? null,
      })),
    }));
  }

  private async ownerOne(storeId: string, id: string): Promise<OwnerCategory> {
    const list = await this.ownerList(this.prisma, storeId);
    const row = list.find((c) => c.id === id);
    if (!row) throw blogErrors.categoryNotFound();
    return row;
  }
}
