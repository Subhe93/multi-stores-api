import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  Global,
  Module,
  NotFoundException,
  type ExecutionContext,
} from '@nestjs/common';
import {
  GUARDS_METADATA,
  HEADERS_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../../prisma/prisma.service';
import { StoreAppsService } from '../store-apps/store-apps.service';
import {
  StorefrontGateModule,
  StorefrontGateService,
  StorefrontViewerGuard,
} from '../storefront/storefront-gate.service';
import { StorefrontService } from '../storefront/storefront.service';
import { StorefrontModule } from '../storefront/storefront.module';
import { SearchMatchService } from './search-match.service';
import { SearchSuggestService } from './search-suggest.service';
import { SmartSearchSuggestModule } from './smart-search-suggest.module';
import { SmartSearchModule } from './smart-search.module';
import {
  SEARCH_SUGGEST_NOT_AVAILABLE,
  SEARCH_SUGGEST_THROTTLE,
  SmartSearchAvailableGuard,
  SmartSearchStorefrontController,
  type SearchSuggestStoreRequest,
} from './smart-search.storefront.controller';

const SRC = join(__dirname, '..', '..');
const read = (...parts: string[]) => readFileSync(join(SRC, ...parts), 'utf8');

// Read for its metadata only, never called.
const handler = Object.getOwnPropertyDescriptor(
  SmartSearchStorefrontController.prototype,
  'suggest',
)!.value as object;

function guardFor(apps: {
  storeId?: string | null;
  settings?: Record<string, unknown> | null;
}) {
  const storeApps = {
    storeIdBySlug: jest.fn(() => Promise.resolve(apps.storeId ?? null)),
    getSettings: jest.fn(() => Promise.resolve(apps.settings ?? null)),
  };
  const guard = new SmartSearchAvailableGuard(
    storeApps as unknown as StoreAppsService,
  );
  const request: SearchSuggestStoreRequest = { params: { slug: 'shop' } };
  const context = {
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
  return { guard, storeApps, request, context };
}

async function rejection(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
  } catch (err) {
    return err;
  }
  throw new Error('did not reject');
}

describe('suggest route: gate', () => {
  it.each([
    ['an unknown store', { storeId: null }],
    ['a store without the app', { storeId: 's1', settings: null }],
    [
      'a store that switched suggestions off',
      { storeId: 's1', settings: { suggest: false } },
    ],
  ])('answers the neutral 404 for %s', async (_name, apps) => {
    const g = guardFor(apps);
    const err = await rejection(g.guard.canActivate(g.context));
    expect(err).toBeInstanceOf(NotFoundException);
    expect((err as NotFoundException).getStatus()).toBe(404);
    expect((err as NotFoundException).getResponse()).toEqual({
      code: 'NOT_AVAILABLE',
      message: 'Not available.',
    });
    expect(g.request.searchStoreId).toBeUndefined();
  });

  it('does not ask for the app of a store that does not exist', async () => {
    const g = guardFor({ storeId: null });
    await rejection(g.guard.canActivate(g.context));
    expect(g.storeApps.getSettings).not.toHaveBeenCalled();
  });

  it('lets a store with the app through and hands its id to the route', async () => {
    for (const settings of [{}, { suggest: true, min_chars: 3 }]) {
      const g = guardFor({ storeId: 's1', settings });
      await expect(g.guard.canActivate(g.context)).resolves.toBe(true);
      expect(g.request.searchStoreId).toBe('s1');
      expect(g.storeApps.getSettings).toHaveBeenCalledWith(
        's1',
        'smart_search',
      );
    }
  });

  it('is the same answer as the other app-gated public reads', () => {
    expect(SEARCH_SUGGEST_NOT_AVAILABLE).toEqual({
      code: 'NOT_AVAILABLE',
      message: 'Not available.',
    });
  });
});

describe('suggest route: controller', () => {
  it('is GET storefront/:slug/search/suggest behind the gate, then the viewer guard', () => {
    expect(
      Reflect.getMetadata(PATH_METADATA, SmartSearchStorefrontController),
    ).toBe('storefront');
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe(
      ':slug/search/suggest',
    );
    // RequestMethod.GET
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(0);
    expect(
      Reflect.getMetadata(GUARDS_METADATA, SmartSearchStorefrontController),
    ).toEqual([SmartSearchAvailableGuard, StorefrontViewerGuard]);
  });

  it('is throttled per IP: its own limit, and no SkipThrottle anywhere on it', () => {
    expect(Reflect.getMetadata('THROTTLER:LIMITdefault', handler)).toBe(
      SEARCH_SUGGEST_THROTTLE.default.limit,
    );
    expect(Reflect.getMetadata('THROTTLER:TTLdefault', handler)).toBe(
      SEARCH_SUGGEST_THROTTLE.default.ttl,
    );
    expect(SEARCH_SUGGEST_THROTTLE.default.limit).toBeLessThanOrEqual(300);
    for (const target of [handler, SmartSearchStorefrontController]) {
      const keys = Reflect.getMetadataKeys(target).map(String);
      expect(keys.filter((k) => k.startsWith('THROTTLER:SKIP'))).toEqual([]);
    }
  });

  it('is never cached', () => {
    expect(Reflect.getMetadata(HEADERS_METADATA, handler)).toEqual([
      { name: 'Cache-Control', value: 'private, no-store' },
    ]);
  });

  it('hands the raw request to the service with the store of the gate', async () => {
    const suggest = jest.fn(() => Promise.resolve({ query: 'mugg' }));
    const controller = new SmartSearchStorefrontController({
      suggest,
    } as unknown as SearchSuggestService);
    await controller.suggest(null, 's1', 'shop', 'mugg', 'sv', 'se', '1', '2');
    expect(suggest).toHaveBeenCalledWith({
      slug: 'shop',
      storeId: 's1',
      q: 'mugg',
      locale: 'sv',
      market: 'se',
      preview: true,
      card: '2',
      viewer: null,
    });
    await controller.suggest(null, 's1', 'shop', ['a', 'b'], undefined, ['x']);
    expect(suggest).toHaveBeenLastCalledWith({
      slug: 'shop',
      storeId: 's1',
      q: ['a', 'b'],
      locale: undefined,
      market: undefined,
      preview: false,
      card: undefined,
      viewer: null,
    });
  });
});

describe('suggest route: module graph', () => {
  it('lives in a module of its own that imports the storefront; the search module still imports nothing', () => {
    expect(Reflect.getMetadata('imports', SmartSearchModule)).toBeUndefined();
    expect(Reflect.getMetadata('imports', SmartSearchSuggestModule)).toContain(
      StorefrontModule,
    );
    expect(
      Reflect.getMetadata('controllers', SmartSearchSuggestModule),
    ).toEqual([SmartSearchStorefrontController]);
    expect(read('app.module.ts')).toMatch(/^\s+SmartSearchSuggestModule,$/m);
  });

  it('resolves: the listing from the storefront module, the vocabulary from the global search module', async () => {
    // The globals of the application and stand-ins for the two storefront
    // modules (their own graphs are not under test here).
    @Global()
    @Module({
      providers: [
        { provide: PrismaService, useValue: {} },
        { provide: StoreAppsService, useValue: {} },
      ],
      exports: [PrismaService, StoreAppsService],
    })
    class GlobalsModule {}
    const listing = { getProducts: jest.fn() };
    @Module({
      providers: [{ provide: StorefrontService, useValue: listing }],
      exports: [StorefrontService],
    })
    class FakeStorefrontModule {}
    @Module({
      // What the real gate module exports: the viewer guard of the route
      // is built in the suggest module from the gate service.
      providers: [{ provide: StorefrontGateService, useValue: {} }],
      exports: [StorefrontGateService],
    })
    class FakeGateModule {}

    const previous = process.env.SEARCH_INDEX_WORKER;
    process.env.SEARCH_INDEX_WORKER = 'off';
    try {
      const moduleRef = await Test.createTestingModule({
        imports: [GlobalsModule, SmartSearchModule, SmartSearchSuggestModule],
      })
        .overrideModule(StorefrontModule)
        .useModule(FakeStorefrontModule)
        .overrideModule(StorefrontGateModule)
        .useModule(FakeGateModule)
        .compile();
      const service = moduleRef.get(SearchSuggestService, { strict: false });
      const inner = service as unknown as {
        storefront: unknown;
        matcher: unknown;
      };
      expect(inner.storefront).toBe(listing);
      expect(inner.matcher).toBe(
        moduleRef.get(SearchMatchService, { strict: false }),
      );
      expect(
        moduleRef.get(SmartSearchStorefrontController, { strict: false }),
      ).toBeInstanceOf(SmartSearchStorefrontController);
      await moduleRef.close();
    } finally {
      if (previous === undefined) delete process.env.SEARCH_INDEX_WORKER;
      else process.env.SEARCH_INDEX_WORKER = previous;
    }
  });

  it('the real storefront module exports the listing service', () => {
    expect(Reflect.getMetadata('exports', StorefrontModule)).toContain(
      StorefrontService,
    );
    expect(Reflect.getMetadata('exports', SmartSearchModule)).toContain(
      SearchMatchService,
    );
  });

  it('the storefront module imports nothing of the app', () => {
    for (const file of [
      'storefront.module.ts',
      'storefront.controller.ts',
      'storefront.service.ts',
    ]) {
      expect(read('modules', 'storefront', file)).not.toMatch(
        /from '\.\.\/smart-search\//,
      );
    }
  });
});
