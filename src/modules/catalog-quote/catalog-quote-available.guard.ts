import {
  CanActivate,
  ExecutionContext,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { StoreAppsService } from '../store-apps/store-apps.service';
import {
  CATALOG_QUOTE_APP_KEY,
  QUOTE_REQUESTS_NOT_AVAILABLE,
} from './catalog-quote.constants';

export interface QuoteStoreRequest {
  params?: Record<string, string | undefined>;
  /** Set by the guard: the store the routes act on. */
  quoteStoreId?: string;
}

/**
 * Gate of the public quote routes. Unknown slug, store not active, app off
 * or its state unknown: the same neutral 404 in every case, so the answer
 * does not tell a store without the app from a store that does not exist.
 * Guards run before the validation pipe: nothing of the body is looked at
 * for a store without the app, only the store row by slug and its cached
 * app rows are read.
 */
@Injectable()
export class CatalogQuoteAvailableGuard implements CanActivate {
  constructor(private readonly storeApps: StoreAppsService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<QuoteStoreRequest>();
    const slug = request.params?.slug;
    const storeId = slug ? await this.storeApps.storeIdBySlug(slug) : null;
    if (
      !storeId ||
      !(await this.storeApps.isEnabled(storeId, CATALOG_QUOTE_APP_KEY))
    ) {
      throw new NotFoundException(QUOTE_REQUESTS_NOT_AVAILABLE);
    }
    request.quoteStoreId = storeId;
    return true;
  }
}
