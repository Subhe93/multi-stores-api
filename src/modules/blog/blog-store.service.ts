import { Injectable, Logger } from '@nestjs/common';
import { Prisma, StoreType } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { RevalidationService } from '../../common/revalidation/revalidation.service';
import {
  blogPath,
  type BlogPathKind,
  type BlogPathMove,
} from '../../common/slug/slug-moves';
import { RedirectsService } from '../redirects/redirects.service';
import { StoreAppsService } from '../store-apps/store-apps.service';
import { publicPostWhere, publicTranslationWhere } from './blog-visibility';

/** The creator's store as every owner write sees it. */
export interface BlogStoreScope {
  id: string;
  creator_id: string;
  store_type: StoreType;
  /** Store primary content locale (lower case): unprefixed URLs, publish rule. */
  primary: string;
  /** Primary first, then every served locale prefix (content + market locales). */
  locales: string[];
}

type Db = Prisma.TransactionClient | PrismaService;

/**
 * Shared plumbing of the owner services of the blog (M184): the store scope
 * from the creator JWT, revalidation, and the old-URL redirects of posts,
 * categories and tags (§3.3: written through
 * RedirectsService.applySlugChangeRedirects, never from a path another
 * resource of the store still serves).
 */
@Injectable()
export class BlogStoreService {
  private readonly logger = new Logger(BlogStoreService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storeApps: StoreAppsService,
    private readonly redirects: RedirectsService,
    private readonly revalidation: RevalidationService,
  ) {}

  /** Store of the creator (404 STORE_NOT_FOUND) with its locales. */
  async scope(userId: string): Promise<BlogStoreScope> {
    const { id } = await this.storeApps.storeOfCreator(userId);
    const [store, locales] = await Promise.all([
      this.prisma.store.findUnique({
        where: { id },
        select: { id: true, creator_id: true, store_type: true },
      }),
      this.redirects.storeLocales(id),
    ]);
    const primary = locales.primary_locale;
    return {
      id,
      creator_id: store?.creator_id ?? '',
      store_type: store?.store_type ?? StoreType.MARKETPLACE,
      primary,
      locales: [primary, ...locales.prefixes.filter((l) => l !== primary)],
    };
  }

  /** Primary content locale of a store (M186: typed-name conversion). */
  async primaryLocale(storeId: string): Promise<string> {
    return (await this.redirects.storeLocales(storeId)).primary_locale;
  }

  /** Purges the store's storefront cache tag (never throws). */
  async revalidate(storeId: string): Promise<void> {
    try {
      await this.revalidation.revalidateStoreById(storeId);
    } catch (err) {
      this.logger.warn(`revalidate ${storeId} failed: ${String(err)}`);
    }
  }

  /**
   * Drops moves whose `from` another public post still serves: a prefixed
   * path by (locale, slug), an unprefixed one by the slug in any locale
   * (the post page resolves any served locale's slug).
   */
  async withoutServedPosts(
    db: Db,
    storeId: string,
    primary: string,
    moves: readonly BlogPathMove[],
    excludePostId: string,
    now: Date,
  ): Promise<BlogPathMove[]> {
    if (!moves.length) return [];
    const rows = await db.blogPostTranslation.findMany({
      where: {
        store_id: storeId,
        slug: { in: [...new Set(moves.map((m) => m.slug))] },
        post_id: { not: excludePostId },
        ...publicTranslationWhere(),
        post: publicPostWhere(now),
      },
      select: { locale: true, slug: true },
    });
    return filterServed(moves, rows, primary);
  }

  /** Same for categories / tags: any other term translation with that slug. */
  async withoutServedTerms(
    db: Db,
    kind: 'category' | 'tag',
    storeId: string,
    primary: string,
    moves: readonly BlogPathMove[],
    excludeId: string,
  ): Promise<BlogPathMove[]> {
    if (!moves.length) return [];
    const slugs = [...new Set(moves.map((m) => m.slug))];
    const rows =
      kind === 'category'
        ? await db.blogCategoryTranslation.findMany({
            where: {
              store_id: storeId,
              slug: { in: slugs },
              category_id: { not: excludeId },
            },
            select: { locale: true, slug: true },
          })
        : await db.blogTagTranslation.findMany({
            where: {
              store_id: storeId,
              slug: { in: slugs },
              tag_id: { not: excludeId },
            },
            select: { locale: true, slug: true },
          });
    return filterServed(moves, rows, primary);
  }

  /** Writes the moves as 301s inside `tx` (no-op for an empty list). */
  async applyMoves(
    storeId: string,
    moves: readonly BlogPathMove[],
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    if (!moves.length) return;
    await this.redirects.applySlugChangeRedirects(
      storeId,
      moves.map((m) => ({ from: m.from, to: m.to })),
      tx,
      { localePrefixes: false },
    );
  }

  /** Switches off IMPORT / SLUG_CHANGE redirects from paths served again. */
  async releasePaths(storeId: string, paths: readonly string[]): Promise<void> {
    if (!paths.length) return;
    await this.redirects.releaseLivePaths(storeId, paths, {
      localePrefixes: false,
    });
  }

  /**
   * Releases every storefront path of the given translations of one kind
   * (prefixed and unprefixed form). Used whenever a slug starts to be served:
   * an old SLUG_CHANGE / removal redirect from that path would otherwise
   * shadow the resource (the proxy runs redirects before routing). `primary`
   * is read from the store when not given.
   */
  async releaseResourcePaths(
    storeId: string,
    kind: BlogPathKind,
    list: readonly { locale: string; slug: string }[],
    primary?: string,
  ): Promise<void> {
    if (!list.length) return;
    const p =
      primary ?? (await this.redirects.storeLocales(storeId)).primary_locale;
    await this.releasePaths(storeId, blogResourcePaths(kind, p, list));
  }
}

/** Every storefront path of the given translations (prefixed + unprefixed). */
export function blogResourcePaths(
  kind: BlogPathKind,
  primary: string,
  list: readonly { locale: string; slug: string }[],
): string[] {
  const out = new Set<string>();
  for (const t of list) {
    if (!t.slug) continue;
    out.add(blogPath(kind, t.slug, t.locale === primary ? null : t.locale));
    out.add(blogPath(kind, t.slug, null));
  }
  return [...out];
}

function filterServed(
  moves: readonly BlogPathMove[],
  served: readonly { locale: string; slug: string }[],
  primary: string,
): BlogPathMove[] {
  const pairs = new Set(served.map((r) => `${r.locale}\n${r.slug}`));
  const slugs = new Set(served.map((r) => r.slug));
  return moves.filter((m) =>
    m.unprefixed || m.locale === primary
      ? !slugs.has(m.slug)
      : !pairs.has(`${m.locale}\n${m.slug}`),
  );
}
