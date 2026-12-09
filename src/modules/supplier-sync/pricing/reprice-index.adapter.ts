import { Injectable } from '@nestjs/common';
import { ListingIndexRebuildService } from '../listing-index/listing-index-rebuild.service';
import { RepriceListingIndex } from './pricing.types';

/**
 * The listing index of a REPRICE run (PHASE3-DESIGN 7.8): a thin adapter
 * over the rebuild service. In the runner that service is the instance the
 * import uses too, built without the platform's cache listeners
 * (runner/listing-index.runner.ts): the price rows written here are the rows
 * a rebuild in the API would write.
 *
 * It writes only the listing index rows of the given store. Bound only in
 * SupplierRunnerModule.
 */
@Injectable()
export class RunnerRepriceIndex extends RepriceListingIndex {
  constructor(private readonly rebuild: ListingIndexRebuildService) {
    super();
  }

  async rebuildProducts(storeId: string, productIds: string[]): Promise<void> {
    await this.rebuild.rebuildProducts(storeId, productIds);
  }

  /** Every market of the store: the base key and each market row. */
  async rebuildPrices(storeId: string): Promise<void> {
    await this.rebuild.rebuildPrices(storeId);
  }

  async refreshRanks(storeId: string): Promise<void> {
    await this.rebuild.refreshRanks(storeId);
  }

  async rebuildStore(storeId: string): Promise<void> {
    await this.rebuild.rebuildStore(storeId);
  }
}
