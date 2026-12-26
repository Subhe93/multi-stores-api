import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { SearchDirtyPort } from '../../common/ports/product-search.port';
import { PrismaService } from '../../prisma/prisma.service';
import { SMART_SEARCH_APP_KEY } from './smart-search-settings';

/** A "this store has the app" answer is trusted this long. */
const ENABLED_TTL_MS = 60 * 1000;
/** A "no such store with the app" answer is re-checked sooner. */
const DISABLED_TTL_MS = 10 * 1000;
/** Bound on remembered lookups (ids, slugs, creator ids). */
const CACHE_MAX_ENTRIES = 5000;
/**
 * Most stores one platform-wide mark queues (markAllStoresDirty). Stores
 * past it are brought in line by the nightly reconcile of the worker.
 */
export const MARK_ALL_MAX_STORES = 500;
/** queued_at of a row the worker takes at its next pass (no debounce). */
export const IMMEDIATE_QUEUED_AT = new Date(0);

interface Resolved {
  storeId: string | null;
  expiresAt: number;
}

/**
 * Dirty queue of the search index (plans/smart-search/PLAN.md): product
 * writers call it through SEARCH_DIRTY_PORT, the worker empties it. One row
 * per store; a store that is already queued keeps its place, so a burst of
 * edits costs one rebuild.
 *
 * Depends on PrismaService only (not on StoreAppsService): it is injected
 * into RevalidationService, which StoreAppsService itself depends on.
 * Whether the store has the app is read from StoreApp directly and
 * remembered for a short while.
 */
@Injectable()
export class SearchDirtyService implements SearchDirtyPort {
  private readonly logger = new Logger(SearchDirtyService.name);
  private readonly resolved = new Map<string, Resolved>();

  constructor(private readonly prisma: PrismaService) {}

  async markStoreDirty(
    storeId: string,
    options?: { immediate?: boolean },
  ): Promise<void> {
    await this.mark(`id:${storeId}`, { store_id: storeId }, options?.immediate);
  }

  async markStoreSlugDirty(slug: string): Promise<void> {
    await this.mark(`slug:${slug}`, { store: { slug } });
  }

  async markCreatorDirty(creatorId: string): Promise<void> {
    await this.mark(`creator:${creatorId}`, {
      store: { creator_id: creatorId },
    });
  }

  async markAllStoresDirty(): Promise<void> {
    try {
      const apps = await this.prisma.storeApp.findMany({
        where: {
          app_key: SMART_SEARCH_APP_KEY,
          available: true,
          enabled: true,
        },
        select: { store_id: true },
        orderBy: { store_id: 'asc' },
        take: MARK_ALL_MAX_STORES,
      });
      if (!apps.length) return;
      const queuedAt = new Date();
      // A store that is already queued keeps its place.
      await this.prisma.storeSearchDirty.createMany({
        data: apps.map((app) => ({
          store_id: app.store_id,
          queued_at: queuedAt,
        })),
        skipDuplicates: true,
      });
    } catch (err) {
      this.logger.warn(
        `Search index: could not queue the stores with the app: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * Queues the store whatever the cached app state says. For callers that
   * have just checked the app themselves (the owner routes behind
   * RequireAppGuard, the worker). Rejects on a database error.
   */
  async queue(storeId: string, immediate = false): Promise<void> {
    await this.prisma.storeSearchDirty.upsert({
      where: { store_id: storeId },
      create: {
        store_id: storeId,
        queued_at: immediate ? IMMEDIATE_QUEUED_AT : new Date(),
      },
      // Already queued: the row keeps its (older) time, unless the caller
      // wants the rebuild now.
      update: immediate ? { queued_at: IMMEDIATE_QUEUED_AT } : {},
    });
  }

  /** Whether a rebuild of the store is waiting. */
  async isQueued(storeId: string): Promise<boolean> {
    const row = await this.prisma.storeSearchDirty.findUnique({
      where: { store_id: storeId },
      select: { store_id: true },
    });
    return row !== null;
  }

  private async mark(
    key: string,
    where: Prisma.StoreAppWhereInput,
    immediate = false,
  ): Promise<void> {
    try {
      const storeId = await this.resolve(key, where);
      if (storeId) await this.queue(storeId, immediate);
    } catch (err) {
      // The caller's write is already done: never turn this into its error.
      // The nightly reconcile picks the store up.
      this.logger.warn(
        `Search index: could not queue ${key}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /** The store id when the app is in effect for the addressed store. */
  private async resolve(
    key: string,
    where: Prisma.StoreAppWhereInput,
  ): Promise<string | null> {
    const now = Date.now();
    const cached = this.resolved.get(key);
    if (cached && cached.expiresAt > now) return cached.storeId;
    const row = await this.prisma.storeApp.findFirst({
      where: {
        ...where,
        app_key: SMART_SEARCH_APP_KEY,
        available: true,
        enabled: true,
      },
      select: { store_id: true },
    });
    const storeId = row?.store_id ?? null;
    if (this.resolved.size >= CACHE_MAX_ENTRIES) {
      for (const [k, entry] of this.resolved) {
        if (entry.expiresAt <= now) this.resolved.delete(k);
      }
      if (this.resolved.size >= CACHE_MAX_ENTRIES) this.resolved.clear();
    }
    this.resolved.set(key, {
      storeId,
      expiresAt: now + (storeId ? ENABLED_TTL_MS : DISABLED_TTL_MS),
    });
    return storeId;
  }
}
