import 'reflect-metadata';
import { CryptoModule } from '../../../common/crypto/crypto.module';
import { CryptoService } from '../../../common/crypto/crypto.service';
import {
  SEARCH_DIRTY_PORT,
  type SearchDirtyPort,
} from '../../../common/ports/product-search.port';
import { RevalidationService } from '../../../common/revalidation/revalidation.service';
import { PrismaModule } from '../../../prisma/prisma.module';
import { PrismaService } from '../../../prisma/prisma.service';
import { FxService } from '../../markets/fx.service';
import { MarketPricingService } from '../../markets/market-pricing.service';
import { MarketsContextService } from '../../markets/markets-context.service';
import { SearchDirtyService } from '../../smart-search/search-dirty.service';
import { StoreAppsService } from '../../store-apps/store-apps.service';
import {
  ApplyCollectionRules,
  ApplyCollectionWriter,
  ApplyPlanner,
  ApplyProductWriter,
  ApplyShopReader,
  ApplyTxRunner,
  PriceResolver,
} from '../apply/apply.types';
import { CollectionRules } from '../apply/collection-rules';
import { CollectionWriter } from '../apply/collection-writer';
import { ModelPlanner } from '../apply/model-planner';
import { NoPriceResolver } from '../apply/no-price.resolver';
import { ProductWriter } from '../apply/product-writer';
import { ShopReader } from '../apply/shop-reader';
import { ApplyTx } from '../apply/tx';
import { ListingIndexRebuildService } from '../listing-index/listing-index-rebuild.service';
import {
  LedgerModelPreviewer,
  LedgerPriceReader,
  LedgerPriceResolver,
  LedgerPriceWriter,
} from '../pricing/ledger-price.resolver';
import { PrismaPendingPriceStore } from '../pricing/pending.store';
import { ModelPriceWriter } from '../pricing/price-writer';
import {
  MarketPriceWriter,
  ModelPricePreviewer,
  NoMarketPriceWriter,
  PendingPriceStore,
  PriceLedgerReader,
  PriceLedgerWriter,
  PriceWriter,
  RepriceListingIndex,
  RuleSetStore,
  ShopPriceReader,
} from '../pricing/pricing.types';
import { RunnerRepriceIndex } from '../pricing/reprice-index.adapter';
import { PrismaRuleSetStore } from '../pricing/rule-set.store';
import { PrismaShopPriceReader } from '../pricing/shop-price.reader';
import { ApplyListingIndex, ApplyRevalidation } from '../runs/apply-effects';
import { ApplyRunStore } from '../runs/apply-run.store';
import { ApplyExecutor } from '../runs/apply.executor';
import { RepriceRunStore } from '../runs/reprice-run.store';
import { RepriceExecutor } from '../runs/reprice.executor';
import {
  buildListingIndexRebuild,
  RUNNER_LISTING_INDEX_PROVIDER,
  RunnerListingIndex,
  RunnerRevalidation,
} from './listing-index.runner';
import { SupplierRunner } from './supplier-runner';
import { SupplierRunnerModule } from './supplier-runner.module';

/*
 * What the sync runner loads (PHASE2-DESIGN section 13 and section 21, R9).
 *
 * The listing index needs the platform's market services, and two of them
 * open a LISTEN connection with a reconnect timer in `onModuleInit`. The
 * runner must have the index without those: the checks below read the
 * module's own metadata and build the index graph the way the module does.
 *
 * The module is not compiled here on purpose: its ConfigModule would load
 * the local environment file, and no spec reads that file.
 */

type ProviderEntry =
  | (abstract new (...args: never[]) => unknown)
  | {
      provide: unknown;
      useClass?: unknown;
      useFactory?: unknown;
      inject?: unknown[];
    };

const meta = <T>(key: string): T[] =>
  (Reflect.getMetadata(key, SupplierRunnerModule) as T[] | undefined) ?? [];

const providers = meta<ProviderEntry>('providers');
const tokenOf = (p: ProviderEntry): unknown =>
  typeof p === 'function' ? p : p.provide;
const classOf = (token: unknown): unknown => {
  const entry = providers.find((p) => tokenOf(p) === token);
  if (!entry) return undefined;
  return typeof entry === 'function' ? entry : entry.useClass;
};

/** A database client that records every use; none is expected. */
function untouchedPrisma(): { prisma: PrismaService; touched: string[] } {
  const touched: string[] = [];
  const prisma = new Proxy(
    {},
    {
      get(_target, key) {
        touched.push(String(key));
        return undefined;
      },
    },
  ) as PrismaService;
  return { prisma, touched };
}

describe('SupplierRunnerModule', () => {
  it('imports config, the database client and the crypto module, and no feature module', () => {
    const imports = meta<unknown>('imports');
    expect(imports).toHaveLength(3);
    expect(imports).toContain(PrismaModule);
    expect(imports).toContain(CryptoModule);
    // The third one is ConfigModule.forRoot(...): a dynamic module object.
    const dynamic = imports.filter((i) => typeof i !== 'function');
    expect(dynamic).toHaveLength(1);
    expect(meta<unknown>('controllers')).toEqual([]);
    expect(meta<unknown>('exports')).toEqual([]);
  });

  it('binds the seven ports of the import writer to their classes', () => {
    expect(classOf(ApplyCollectionRules)).toBe(CollectionRules);
    expect(classOf(ApplyPlanner)).toBe(ModelPlanner);
    expect(classOf(ApplyTxRunner)).toBe(ApplyTx);
    expect(classOf(ApplyShopReader)).toBe(ShopReader);
    expect(classOf(ApplyProductWriter)).toBe(ProductWriter);
    expect(classOf(ApplyCollectionWriter)).toBe(CollectionWriter);
    // The price seam is the ledger resolver (PHASE3-DESIGN 3.4). Without
    // an applied rule set it answers what the stand-in of phase 2 did.
    expect(classOf(PriceResolver)).toBe(LedgerPriceResolver);
    const classes = providers.map((p) =>
      typeof p === 'function' ? p : p.useClass,
    );
    expect(classes).not.toContain(NoPriceResolver);
  });

  it('binds the ports of the price run to their classes (T-U9)', () => {
    expect(classOf(PriceLedgerReader)).toBe(LedgerPriceReader);
    expect(classOf(PriceLedgerWriter)).toBe(LedgerPriceWriter);
    expect(classOf(ShopPriceReader)).toBe(PrismaShopPriceReader);
    expect(classOf(PriceWriter)).toBe(ModelPriceWriter);
    expect(classOf(RuleSetStore)).toBe(PrismaRuleSetStore);
    expect(classOf(RepriceListingIndex)).toBe(RunnerRepriceIndex);
    // Market prices in another currency are phase 11: nothing is written.
    expect(classOf(MarketPriceWriter)).toBe(NoMarketPriceWriter);
    const tokens = providers.map(tokenOf);
    expect(tokens).toContain(RepriceExecutor);
    expect(tokens).toContain(RepriceRunStore);
  });

  it('provides nothing of the owner routes of the price screen', () => {
    // The pending list and the per-model look-up are read by the API; the
    // runner executes runs and has no use for them.
    const tokens = providers.map(tokenOf);
    const classes = providers.map((p) =>
      typeof p === 'function' ? p : p.useClass,
    );
    for (const owner of [
      PendingPriceStore,
      ModelPricePreviewer,
      PrismaPendingPriceStore,
      LedgerModelPreviewer,
    ]) {
      expect(tokens).not.toContain(owner);
      expect(classes).not.toContain(owner);
    }
  });

  it('every constructor dependency of the price run is a provider of the module', () => {
    const tokens = new Set(providers.map(tokenOf));
    // The database client and the crypto service come from the imported
    // modules; the tuning tokens are optional and bound by specs only.
    const fromImports = new Set<unknown>([PrismaService, CryptoService]);
    const missing: string[] = [];
    for (const cls of [
      RepriceExecutor,
      RepriceRunStore,
      ModelPriceWriter,
      LedgerPriceResolver,
      LedgerPriceReader,
      LedgerPriceWriter,
      PrismaShopPriceReader,
      PrismaRuleSetStore,
      RunnerRepriceIndex,
      SupplierRunner,
    ]) {
      const params =
        (Reflect.getMetadata('design:paramtypes', cls) as unknown[]) ?? [];
      const optional = new Set(
        (Reflect.getMetadata('optional:paramtypes', cls) as number[]) ?? [],
      );
      const injected = new Map<number, unknown>(
        (
          (Reflect.getMetadata('self:paramtypes', cls) as
            | { index: number; param: unknown }[]
            | undefined) ?? []
        ).map((entry) => [entry.index, entry.param]),
      );
      params.forEach((type, i) => {
        const token = injected.get(i) ?? type;
        if (optional.has(i) && !tokens.has(token)) return;
        if (tokens.has(token) || fromImports.has(token)) return;
        const name =
          typeof token === 'function'
            ? (token as { name: string }).name
            : String(token);
        missing.push(`${cls.name}(${i}): ${name}`);
      });
    }
    expect(missing).toEqual([]);
  });

  it('provides the executor, its run store and the two effects of an apply', () => {
    const tokens = providers.map(tokenOf);
    for (const token of [
      ApplyExecutor,
      ApplyRunStore,
      SupplierRunner,
      RevalidationService,
    ]) {
      expect(tokens).toContain(token);
    }
    expect(classOf(ApplyListingIndex)).toBe(RunnerListingIndex);
    expect(classOf(ApplyRevalidation)).toBe(RunnerRevalidation);
    // No token twice: a second binding would silently replace the first.
    expect(new Set(tokens).size).toBe(tokens.length);
  });

  it('registers none of the services that listen or tick at load (R9)', () => {
    const tokens = providers.map(tokenOf);
    const classes = providers.map((p) =>
      typeof p === 'function' ? p : p.useClass,
    );
    for (const service of [
      MarketsContextService,
      StoreAppsService,
      FxService,
      MarketPricingService,
    ]) {
      // Nest runs lifecycle hooks on registered providers only.
      expect(tokens).not.toContain(service);
      expect(classes).not.toContain(service);
    }
    // The rebuild service is registered once, through the factory.
    const rebuild = providers.filter(
      (p) => tokenOf(p) === ListingIndexRebuildService,
    );
    expect(rebuild).toEqual([RUNNER_LISTING_INDEX_PROVIDER]);
    expect(
      (RUNNER_LISTING_INDEX_PROVIDER as { useFactory: unknown }).useFactory,
    ).toBe(buildListingIndexRebuild);
  });

  it('no registered provider class has a hook that runs at load', () => {
    const hooks = ['onModuleInit', 'onApplicationBootstrap'];
    const withHook: string[] = [];
    for (const entry of providers) {
      const cls = typeof entry === 'function' ? entry : entry.useClass;
      if (typeof cls !== 'function') continue;
      const proto = (cls as { prototype: Record<string, unknown> }).prototype;
      for (const hook of hooks) {
        if (typeof proto[hook] === 'function') {
          withHook.push(`${(cls as { name: string }).name}.${hook}`);
        }
      }
    }
    expect(withHook).toEqual([]);
  });
});

describe('listing index graph of the runner (R9)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('is built without a query, a timer or a lifecycle hook', () => {
    jest.useFakeTimers();
    const marketsInit = jest.spyOn(
      MarketsContextService.prototype,
      'onModuleInit',
    );
    const appsInit = jest.spyOn(StoreAppsService.prototype, 'onModuleInit');
    const { prisma, touched } = untouchedPrisma();
    const revalidation = {} as RevalidationService;

    const rebuild = buildListingIndexRebuild(prisma, revalidation);

    expect(rebuild).toBeInstanceOf(ListingIndexRebuildService);
    expect(touched).toEqual([]);
    expect(jest.getTimerCount()).toBe(0);
    expect(marketsInit).not.toHaveBeenCalled();
    expect(appsInit).not.toHaveBeenCalled();
  });

  it('the factory provider asks only for the database client and the revalidation service', () => {
    const provider = RUNNER_LISTING_INDEX_PROVIDER as { inject: unknown[] };
    expect(provider.inject).toHaveLength(2);
    expect(provider.inject).toContain(RevalidationService);
  });

  it('the index port passes each call to the rebuild service, under the store', async () => {
    const calls: unknown[][] = [];
    const rebuild = {
      rebuildProducts: (...a: unknown[]) => {
        calls.push(['rebuildProducts', ...a]);
        return Promise.resolve();
      },
      refreshRanks: (...a: unknown[]) => {
        calls.push(['refreshRanks', ...a]);
        return Promise.resolve();
      },
      rebuildStore: (...a: unknown[]) => {
        calls.push(['rebuildStore', ...a]);
        return Promise.resolve();
      },
    } as unknown as ListingIndexRebuildService;
    const port = new RunnerListingIndex(rebuild);
    await port.rebuildProducts('store-1', ['p1', 'p2']);
    await port.refreshRanks('store-1');
    await port.rebuildStore('store-1');
    expect(calls).toEqual([
      ['rebuildProducts', 'store-1', ['p1', 'p2']],
      ['refreshRanks', 'store-1'],
      ['rebuildStore', 'store-1'],
    ]);
  });

  it('the revalidation port schedules the store and waits for the delivery', async () => {
    const calls: string[] = [];
    const service = {
      revalidateStoreById: (id: string) => {
        calls.push(`store:${id}`);
        return Promise.resolve();
      },
      flush: () => {
        calls.push('flush');
        return Promise.resolve();
      },
    } as unknown as RevalidationService;
    await new RunnerRevalidation(service).storeChanged('store-1');
    expect(calls).toEqual(['store:store-1', 'flush']);
  });

  it('the revalidation port first queues the search index of the store (smart_search), and waits for it', async () => {
    const calls: string[] = [];
    const service = {
      revalidateStoreById: (id: string) => {
        calls.push(`store:${id}`);
        return Promise.resolve();
      },
      flush: () => {
        calls.push('flush');
        return Promise.resolve();
      },
    } as unknown as RevalidationService;
    const dirty = {
      markStoreDirty: async (id: string) => {
        await new Promise((r) => setTimeout(r, 5));
        calls.push(`dirty:${id}`);
      },
    } as unknown as SearchDirtyPort;
    await new RunnerRevalidation(service, dirty).storeChanged('store-1');
    expect(calls).toEqual(['dirty:store-1', 'store:store-1', 'flush']);
  });

  it('binds the search dirty port to the queue service alone, without the search module or its worker', () => {
    const providers = (Reflect.getMetadata('providers', SupplierRunnerModule) ??
      []) as unknown[];
    const bound = providers.find(
      (p) =>
        typeof p === 'object' &&
        p !== null &&
        (p as { provide?: unknown }).provide === SEARCH_DIRTY_PORT,
    ) as { useClass?: unknown } | undefined;
    expect(bound?.useClass).toBe(SearchDirtyService);
    // The queue service asks for the database client only.
    expect(
      Reflect.getMetadata('design:paramtypes', SearchDirtyService),
    ).toEqual([PrismaService]);
    const names = providers.map((p) =>
      typeof p === 'function'
        ? p.name
        : String(
            ((p as { useClass?: { name?: string } }).useClass ?? {}).name ?? '',
          ),
    );
    expect(names).not.toContain('SearchIndexWorker');
    expect(names).not.toContain('SearchMatchService');
  });
});
