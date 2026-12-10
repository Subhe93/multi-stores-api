import { ConflictException, Injectable } from '@nestjs/common';
import {
  CATALOG_QUOTE_APP_KEY,
  STORE_CATALOG_MODE,
  type CatalogModePort,
} from '../../common/ports/catalog-mode.port';
import { StoreAppsService } from '../store-apps/store-apps.service';

/**
 * Layer 3 of catalog mode (plans/namez-business/PHASE6-DESIGN.md, section 5):
 * the implementation of `CatalogModePort` the orders service calls once per
 * order or quote.
 *
 * Synchronous on purpose: `peekEnabled` is two map lookups on the app rows
 * the caller has just loaded (its awaited b2b read of the same store). No
 * query, no await. `isEnabled` semantics (plan 3.7, binding): nothing cached
 * or rows unreadable = unknown = not refused.
 */
@Injectable()
export class CatalogModeService implements CatalogModePort {
  constructor(private readonly storeApps: StoreAppsService) {}

  assertOrderable(storeId: string): void {
    if (this.storeApps.peekEnabled(storeId, CATALOG_QUOTE_APP_KEY)) {
      throw new ConflictException(STORE_CATALOG_MODE);
    }
  }

  /**
   * Awaited check before a write that comes ahead of (or after a failed)
   * app read of the order path (PHASE6-GAPS-CLOSED.md, F1 to F3).
   *
   * `isEnabled` first: a cache hit costs no query; a miss or an expired
   * entry is read (and cached) now, which is the read the order path makes
   * later anyway. When that read fails it answers false without caching,
   * and the peek then answers from whatever entry is still cached for the
   * store (the same answer `assertOrderable` gives). Nothing cached and
   * nothing readable = unknown = not refused (plan 3.7, binding).
   */
  async ensureOrderable(storeId: string): Promise<void> {
    const enabled = await this.storeApps.isEnabled(
      storeId,
      CATALOG_QUOTE_APP_KEY,
    );
    if (enabled || this.storeApps.peekEnabled(storeId, CATALOG_QUOTE_APP_KEY)) {
      throw new ConflictException(STORE_CATALOG_MODE);
    }
  }
}
