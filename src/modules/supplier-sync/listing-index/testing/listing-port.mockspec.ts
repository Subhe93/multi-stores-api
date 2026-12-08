/*
 * The listing port as SupplierListingModule binds it, for the harness of
 * the database-backed specs (kept apart from the harness so that file also
 * compiles on a checkout without the supplier_sync module).
 */
import { ListingIndexRebuildService } from '../listing-index-rebuild.service';
import { ListingIndexService } from '../listing-index.service';
import type { ListingServices, PortFactory } from './listing-harness.mockspec';

export function rebuildServiceOf(
  s: Omit<ListingServices, 'storefront'>,
): ListingIndexRebuildService {
  return new ListingIndexRebuildService(s.prisma, s.markets, s.marketPricing);
}

export const listingPortFactory: PortFactory = (s) =>
  new ListingIndexService(s.prisma, s.storeApps, rebuildServiceOf(s));
