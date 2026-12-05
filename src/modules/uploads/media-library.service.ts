import {
  BadRequestException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { RequestUser } from '../../common/decorators/current-user.decorator';
import { escapeLikePattern } from '../../common/slug/wp-slug';
import { extractUploadKey } from '../../common/uploads/upload-url';
import { apiUploadHosts } from '../../common/uploads/upload-url.transform';
import { hostOf } from '../../common/uploads/upload-url';
import {
  MEDIA_LIBRARY_CONTENT_TYPES,
  mediaFoldersFor,
  mediaLibraryConfig,
  mediaLibraryStoreEnabled,
  mediaSourceOfFolder,
  type MediaLibrarySource,
} from './media-library.config';
import {
  MEDIA_LIST_DEFAULT_LIMIT,
  MEDIA_LIST_MAX_LIMIT,
  type ListMediaQueryDto,
  type MediaSort,
} from './media-library.dto';

type LibraryUser = Pick<RequestUser, 'id' | 'role'>;

/**
 * Whose files a caller may list. Always resolved from the token, never from
 * the query. `store` = a creator with a store; `user` = a creator without a
 * store, or a provider.
 */
export type MediaScope =
  | {
      kind: 'store';
      storeId: string;
      userId: string;
      creatorId: string;
      /** Store primary locale, for the product titles of the captions. */
      primaryLocale?: string;
    }
  | {
      kind: 'user';
      userId: string;
      creatorId?: string;
      providerId?: string;
    };

/** One file of the library (`GET /media`). */
export interface MediaItem {
  id: string;
  /** Relative public URL, `/uploads/<folder>/<file>`. */
  url: string;
  kind: 'image';
  content_type: string;
  width: number | null;
  height: number | null;
  size: number;
  /** The uploaded file name, or `''` (never the stored UUID file name). */
  name: string;
  folder: string;
  source: MediaLibrarySource;
  created_at: string;
  /** At most two of the caller's products that use the file. */
  products: { id: string; title: string }[];
  /** Number of the caller's products that use the file. */
  product_count: number;
}

/** Body of `GET /media/config`. */
export interface MediaLibraryConfigResponse {
  enabled: boolean;
  /** Our upload hosts (`host[:port]`, lowercase); empty when off. */
  upload_hosts: string[];
}

export interface MediaListResponse {
  items: MediaItem[];
  next_cursor: string | null;
}

/** Products read for a `q` search, and their images. */
const SEARCH_PRODUCT_LIMIT = 50;
const SEARCH_IMAGE_LIMIT = 5000;
/** Image rows read for the captions of one page. */
const CAPTION_IMAGE_LIMIT = 5000;
const CURSOR_MAX_LENGTH = 400;

function libraryOff(): ForbiddenException {
  return new ForbiddenException({
    code: 'MEDIA_LIBRARY_OFF',
    message: 'The media library is not enabled for this account',
  });
}

function badCursor(): BadRequestException {
  return new BadRequestException({
    code: 'MEDIA_BAD_CURSOR',
    message: 'Invalid cursor',
  });
}

/** A scope id that is always a non-empty string; anything else throws. */
function requireId(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`Media library scope: missing ${name}`);
  }
  return value;
}

/**
 * The scope filter of every library query. Built in one place and never
 * from an optional value: a missing id throws instead of dropping the
 * filter.
 *   store → `store_id = S OR (user_id = self AND store_id IS NULL)`
 *   user  → `user_id = self`
 */
export function mediaScopeWhere(
  scope: MediaScope,
): Prisma.UploadedFileWhereInput {
  if (!scope || (scope.kind !== 'store' && scope.kind !== 'user')) {
    throw new Error('Media library scope: unknown scope');
  }
  const userId = requireId(scope.userId, 'user id');
  if (scope.kind === 'store') {
    const storeId = requireId(scope.storeId, 'store id');
    return {
      OR: [{ store_id: storeId }, { user_id: userId, store_id: null }],
    };
  }
  return { user_id: userId };
}

/** Keyset position of a list page: the last row's `(created_at, id)`. */
export interface MediaCursor {
  t: string;
  i: string;
}

export function encodeCursor(row: { created_at: Date; id: string }): string {
  const payload: MediaCursor = { t: row.created_at.toISOString(), i: row.id };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

/** Parses a cursor; anything malformed → 400 `MEDIA_BAD_CURSOR`. */
export function decodeCursor(raw: string): { t: Date; i: string } {
  if (typeof raw !== 'string' || !raw || raw.length > CURSOR_MAX_LENGTH) {
    throw badCursor();
  }
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) throw badCursor();
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw badCursor();
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw badCursor();
  }
  const { t, i } = parsed as { t?: unknown; i?: unknown };
  if (typeof t !== 'string' || typeof i !== 'string') throw badCursor();
  if (!/^[A-Za-z0-9-]{1,64}$/.test(i)) throw badCursor();
  const date = new Date(t);
  if (Number.isNaN(date.getTime()) || date.toISOString() !== t) {
    throw badCursor();
  }
  return { t: date, i };
}

/** `/uploads/<folder>/<file>` of a stored value (relative or own-host absolute). */
function libraryKeyOf(value: string, hosts: readonly string[]): string | null {
  const key = extractUploadKey(value, hosts);
  return key ? `/${key}` : null;
}

@Injectable()
export class MediaLibraryService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The caller's scope. CREATOR with a store → `store`; CREATOR without a
   * store and PROVIDER → `user`. Any other role has no library (403).
   */
  async resolveScope(user: LibraryUser): Promise<MediaScope> {
    const userId = requireId(user?.id, 'user id');
    if (user.role === UserRole.CREATOR) {
      const creator = await this.prisma.creator.findUnique({
        where: { user_id: userId },
        select: {
          id: true,
          store: {
            select: {
              id: true,
              language_config: { select: { primary_locale: true } },
            },
          },
        },
      });
      if (creator?.store?.id) {
        return {
          kind: 'store',
          storeId: requireId(creator.store.id, 'store id'),
          userId,
          creatorId: requireId(creator.id, 'creator id'),
          primaryLocale:
            creator.store.language_config?.primary_locale || undefined,
        };
      }
      return creator?.id
        ? { kind: 'user', userId, creatorId: creator.id }
        : { kind: 'user', userId };
    }
    if (user.role === UserRole.PROVIDER) {
      const provider = await this.prisma.provider.findUnique({
        where: { user_id: userId },
        select: { id: true },
      });
      return provider?.id
        ? { kind: 'user', userId, providerId: provider.id }
        : { kind: 'user', userId };
    }
    throw libraryOff();
  }

  /** The rollout switch for a resolved scope. */
  private enabledFor(role: UserRole, scope: MediaScope): boolean {
    const cfg = mediaLibraryConfig();
    if (role === UserRole.CREATOR) {
      return (
        scope.kind === 'store' && mediaLibraryStoreEnabled(cfg, scope.storeId)
      );
    }
    if (role === UserRole.PROVIDER) return cfg.providers;
    return false;
  }

  /**
   * `GET /media/config`: creator → own store is in the list (no store →
   * false); provider → the provider switch; admin and anyone else → false.
   */
  async isEnabled(user: LibraryUser): Promise<boolean> {
    if (user.role !== UserRole.CREATOR && user.role !== UserRole.PROVIDER) {
      return false;
    }
    if (user.role === UserRole.PROVIDER) {
      return mediaLibraryConfig().providers;
    }
    return this.enabledFor(user.role, await this.resolveScope(user));
  }

  /**
   * Body of `GET /media/config`: the switch, and (only when it is on) the
   * hosts whose absolute `/uploads/...` URLs are our own files
   * (`apiUploadHosts()`, as lowercase `host[:port]`). The dashboard compares
   * files by key with this list, so a legacy absolute URL of any of our
   * hosts is the same file there as it is here.
   */
  async config(user: LibraryUser): Promise<MediaLibraryConfigResponse> {
    const enabled = await this.isEnabled(user);
    if (!enabled) return { enabled, upload_hosts: [] };
    const hosts = new Set<string>();
    for (const value of apiUploadHosts()) {
      const host = hostOf(value);
      if (host) hosts.add(host);
    }
    return { enabled, upload_hosts: [...hosts] };
  }

  /** `GET /media`: one page of the caller's library. */
  async list(
    user: LibraryUser,
    query: ListMediaQueryDto = {},
  ): Promise<MediaListResponse> {
    const scope = await this.resolveScope(user);
    if (!this.enabledFor(user.role, scope)) throw libraryOff();

    const sort: MediaSort = query.sort === 'oldest' ? 'oldest' : 'newest';
    const limit = Math.min(
      MEDIA_LIST_MAX_LIMIT,
      Math.max(1, Math.floor(Number(query.limit) || MEDIA_LIST_DEFAULT_LIMIT)),
    );
    // Parsed before any query so a bad cursor is always a 400.
    const cursor = query.cursor ? decodeCursor(query.cursor) : null;

    const folders = mediaFoldersFor(user.role, query.source);
    if (!folders.length) return { items: [], next_cursor: null };

    const and: Prisma.UploadedFileWhereInput[] = [
      mediaScopeWhere(scope),
      { folder: { in: folders } },
      { content_type: { in: [...MEDIA_LIBRARY_CONTENT_TYPES] } },
    ];

    const q = (query.q ?? '').trim();
    if (q) {
      // Prisma sends `contains` as LIKE without escaping, so `\`, `%` and
      // `_` of the search text are escaped to match literally.
      const needle = escapeLikePattern(q);
      const productKeys = await this.productKeysMatching(scope, needle);
      const or: Prisma.UploadedFileWhereInput[] = [
        { original_name: { contains: needle, mode: 'insensitive' } },
      ];
      if (productKeys.length) or.push({ key: { in: productKeys } });
      and.push({ OR: or });
    }

    if (cursor) {
      const cmp = sort === 'newest' ? 'lt' : 'gt';
      and.push({
        OR: [
          { created_at: { [cmp]: cursor.t } },
          { created_at: cursor.t, id: { [cmp]: cursor.i } },
        ],
      });
    }

    const dir = sort === 'newest' ? 'desc' : 'asc';
    const rows = await this.prisma.uploadedFile.findMany({
      where: { AND: and },
      orderBy: [{ created_at: dir }, { id: dir }],
      take: limit + 1,
      select: {
        id: true,
        key: true,
        folder: true,
        size: true,
        content_type: true,
        width: true,
        height: true,
        original_name: true,
        created_at: true,
      },
    });

    const page = rows.slice(0, limit);
    const hasMore = rows.length > limit;
    const captions = await this.captionsFor(
      scope,
      page.map((r) => r.key),
    );

    const items: MediaItem[] = page.map((r) => {
      const caption = captions.get(r.key);
      return {
        id: r.id,
        url: r.key,
        kind: 'image',
        content_type: r.content_type,
        width: r.width ?? null,
        height: r.height ?? null,
        size: r.size,
        name: r.original_name ?? '',
        folder: r.folder,
        // Every listed folder belongs to a group; `products` is only a
        // type-level fallback.
        source: mediaSourceOfFolder(r.folder) ?? 'products',
        created_at: r.created_at.toISOString(),
        products: caption?.products ?? [],
        product_count: caption?.count ?? 0,
      };
    });

    return {
      items,
      next_cursor:
        hasMore && page.length ? encodeCursor(page[page.length - 1]) : null,
    };
  }

  /** Owner filter of the caller's own products, or null when there is none. */
  private productOwnerWhere(
    scope: MediaScope,
  ): Prisma.ProductWhereInput | null {
    if (scope.creatorId) {
      return { creator_id: requireId(scope.creatorId, 'creator id') };
    }
    if (scope.kind === 'user' && scope.providerId) {
      return { provider_id: requireId(scope.providerId, 'provider id') };
    }
    return null;
  }

  /**
   * Keys of the images of the caller's products whose title (any locale) or
   * SKU contains the search text. The stored URL may be absolute (legacy),
   * so it is normalised to a key in code.
   */
  private async productKeysMatching(
    scope: MediaScope,
    needle: string,
  ): Promise<string[]> {
    const owner = this.productOwnerWhere(scope);
    if (!owner) return [];
    const products = await this.prisma.product.findMany({
      where: {
        AND: [
          owner,
          {
            OR: [
              { sku: { contains: needle, mode: 'insensitive' } },
              {
                translations: {
                  some: { title: { contains: needle, mode: 'insensitive' } },
                },
              },
            ],
          },
        ],
      },
      orderBy: [{ updated_at: 'desc' }, { id: 'asc' }],
      take: SEARCH_PRODUCT_LIMIT,
      select: { id: true },
    });
    if (!products.length) return [];
    const images = await this.prisma.productImage.findMany({
      where: { product_id: { in: products.map((p) => p.id) } },
      select: { url: true },
      take: SEARCH_IMAGE_LIMIT,
    });
    const hosts = apiUploadHosts();
    const keys = new Set<string>();
    for (const img of images) {
      const key = libraryKeyOf(img.url, hosts);
      if (key) keys.add(key);
    }
    return [...keys];
  }

  /**
   * Per key of one page: how many of the caller's products use the file and
   * the titles of up to two of them (store primary locale first).
   */
  private async captionsFor(
    scope: MediaScope,
    keys: string[],
  ): Promise<
    Map<string, { products: { id: string; title: string }[]; count: number }>
  > {
    const out = new Map<
      string,
      { products: { id: string; title: string }[]; count: number }
    >();
    const owner = this.productOwnerWhere(scope);
    if (!owner || !keys.length) return out;
    const images = await this.prisma.productImage.findMany({
      where: {
        product: owner,
        OR: keys.map((k) => ({ url: { endsWith: escapeLikePattern(k) } })),
      },
      select: { url: true, product_id: true },
      orderBy: [{ product_id: 'asc' }, { sort_order: 'asc' }],
      take: CAPTION_IMAGE_LIMIT,
    });
    if (!images.length) return out;

    const hosts = apiUploadHosts();
    const wanted = new Set(keys);
    const productsByKey = new Map<string, string[]>();
    for (const img of images) {
      const key = libraryKeyOf(img.url, hosts);
      if (!key || !wanted.has(key)) continue;
      const list = productsByKey.get(key) ?? [];
      if (!list.includes(img.product_id)) list.push(img.product_id);
      productsByKey.set(key, list);
    }
    const shownIds = new Set<string>();
    for (const list of productsByKey.values()) {
      for (const id of list.slice(0, 2)) shownIds.add(id);
    }
    if (!shownIds.size) return out;

    const translations = await this.prisma.productTranslation.findMany({
      where: { product_id: { in: [...shownIds] } },
      select: { product_id: true, locale: true, title: true },
    });
    const primary = scope.kind === 'store' ? scope.primaryLocale : undefined;
    const titleOf = (productId: string): string => {
      const own = translations.filter((t) => t.product_id === productId);
      const pick =
        (primary && own.find((t) => t.locale === primary)) ||
        own.find((t) => t.locale === 'en') ||
        own[0];
      return pick?.title ?? '';
    };
    for (const [key, list] of productsByKey) {
      out.set(key, {
        count: list.length,
        products: list.slice(0, 2).map((id) => ({ id, title: titleOf(id) })),
      });
    }
    return out;
  }
}
