import {
  CanActivate,
  ExecutionContext,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { StoreAppsService } from '../../store-apps/store-apps.service';
import { SUPPLIER_SYNC_APP_KEY } from '../supplier-sync.constants';
import { SUPPLIER_NOT_AVAILABLE } from './supplier-storefront.views';

export interface SupplierStoreRequest {
  params?: Record<string, string | undefined>;
  /** Set by the guard: the store the routes act on. */
  supplierStoreId?: string;
}

/**
 * Gate of the public supplier reads. Unknown slug, store not active, app off
 * or its state unknown: the same neutral 404 in every case, so the answer
 * does not tell a store without the app from a store that does not exist.
 * Only the store row by slug and its cached app rows are read.
 */
@Injectable()
export class SupplierSyncAvailableGuard implements CanActivate {
  constructor(private readonly storeApps: StoreAppsService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<SupplierStoreRequest>();
    const slug = request.params?.slug;
    const storeId = slug ? await this.storeApps.storeIdBySlug(slug) : null;
    if (
      !storeId ||
      !(await this.storeApps.isEnabled(storeId, SUPPLIER_SYNC_APP_KEY))
    ) {
      throw new NotFoundException(SUPPLIER_NOT_AVAILABLE);
    }
    request.supplierStoreId = storeId;
    return true;
  }
}
