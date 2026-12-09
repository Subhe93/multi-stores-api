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
}
