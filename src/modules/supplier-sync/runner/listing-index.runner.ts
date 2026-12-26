import { Inject, Injectable, Optional, type Provider } from '@nestjs/common';
import {
  SEARCH_DIRTY_PORT,
  type SearchDirtyPort,
} from '../../../common/ports/product-search.port';
import { RevalidationService } from '../../../common/revalidation/revalidation.service';
import { PrismaService } from '../../../prisma/prisma.service';
import { FxService } from '../../markets/fx.service';
import { MarketPricingService } from '../../markets/market-pricing.service';
import { MarketsContextService } from '../../markets/markets-context.service';
import { StoreAppsService } from '../../store-apps/store-apps.service';
import { ListingIndexRebuildService } from '../listing-index/listing-index-rebuild.service';
import { ApplyListingIndex, ApplyRevalidation } from '../runs/apply-effects';

/*
 * The listing index inside the sync runner (PHASE2-DESIGN section 10 and
 * section 21, R9).
 *
 * ListingIndexRebuildService needs MarketsContextService, which needs
 * StoreAppsService and FxService. In the API those two context services
 * open a dedicated LISTEN connection each in `onModuleInit` (with a
 * reconnect timer), and their modules bring controllers and more providers.
 * None of that may enter the runner. So the runner does NOT import
 * MarketsModule or StoreAppsModule and does not register those classes as
 * providers: the object graph is built by hand here, inside one factory.
 * Nest calls lifecycle hooks only on registered providers, so the hooks of
 * the two context services never run: no listener, no extra connection, no
 * timer. The services are used as plain objects; their caches fall back to
 * their own time limit (60 s), which is what an API instance does too while
 * its listener is down.
 *
 * The pricing and market code is the platform's own, unchanged: the index
 * rows the runner writes are the rows a rebuild in the API would write.
 */
export function buildListingIndexRebuild(
  prisma: PrismaService,
  revalidation: RevalidationService,
): ListingIndexRebuildService {
  const storeApps = new StoreAppsService(prisma, revalidation);
  const markets = new MarketsContextService(
    prisma,
    storeApps,
    new FxService(prisma),
  );
  return new ListingIndexRebuildService(
    prisma,
    markets,
    new MarketPricingService(prisma),
  );
}

/** The only registration of the rebuild service in the runner module. */
export const RUNNER_LISTING_INDEX_PROVIDER: Provider = {
  provide: ListingIndexRebuildService,
  inject: [PrismaService, RevalidationService],
  useFactory: buildListingIndexRebuild,
};

@Injectable()
export class RunnerListingIndex extends ApplyListingIndex {
  constructor(private readonly rebuild: ListingIndexRebuildService) {
    super();
  }

  async rebuildProducts(storeId: string, productIds: string[]): Promise<void> {
    await this.rebuild.rebuildProducts(storeId, productIds);
  }

  async refreshRanks(storeId: string): Promise<void> {
    await this.rebuild.refreshRanks(storeId);
  }

  async rebuildStore(storeId: string): Promise<void> {
    await this.rebuild.rebuildStore(storeId);
  }
}

@Injectable()
export class RunnerRevalidation extends ApplyRevalidation {
  constructor(
    private readonly service: RevalidationService,
    // smart_search app: optional, absent = no search index to follow.
    @Optional()
    @Inject(SEARCH_DIRTY_PORT)
    private readonly searchDirty?: SearchDirtyPort,
  ) {
    super();
  }

  /**
   * Schedules the store's revalidation and waits for its delivery: the
   * debounce timer of the service is unref'd and a one-pass runner would
   * exit before it fires.
   */
  async storeChanged(storeId: string): Promise<void> {
    // End of an import, price, stock or media run: queue the rebuild of the
    // store's search index (a no-op without the smart_search app). Awaited
    // for the same reason as the flush below; the port never rejects.
    await this.searchDirty?.markStoreDirty(storeId);
    await this.service.revalidateStoreById(storeId);
    await this.service.flush();
  }
}
