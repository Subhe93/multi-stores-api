import { Global, Module } from '@nestjs/common';
import { LISTING_INDEX_PORT } from '../../../common/ports/listing-index.port';
import { MarketsModule } from '../../markets/markets.module';
import { ListingIndexRebuildService } from './listing-index-rebuild.service';
import { ListingIndexService } from './listing-index.service';

// Listing index of the `supplier_sync` store app (plans/namez-business/
// LISTING-FIX-DESIGN.md). Global so StorefrontService can inject the port
// `@Optional()` without StorefrontModule importing anything of the app.
// Imports MarketsModule only (plus the global Prisma / StoreApps modules),
// and no storefront module: the two pure storefront files
// (product-list-facets.ts, product-list-query.ts) are imported as code, not
// as a module, so there is no cycle.
// The providers do no work at load: no timer, no listener, no query.
@Global()
@Module({
  imports: [MarketsModule],
  providers: [
    ListingIndexRebuildService,
    ListingIndexService,
    { provide: LISTING_INDEX_PORT, useExisting: ListingIndexService },
  ],
  exports: [LISTING_INDEX_PORT, ListingIndexRebuildService],
})
export class SupplierListingModule {}
