import type { PrismaService } from '../../../prisma/prisma.service';
import type { ListingIndexRequest } from '../../../common/ports/listing-index.port';
import type { StoreAppsService } from '../../store-apps/store-apps.service';
import type { ListingIndexRebuildService } from './listing-index-rebuild.service';
import { ListingIndexService } from './listing-index.service';
import { bindableKeys } from './listing-index.rows';
import { PAIR_SEPARATOR } from './listing-index.sql';

// Read-side rules of the listing index that need no database: the cooldown
// of a failed price self-heal and the request values a statement can bind.

const REQUEST: ListingIndexRequest = {
  storeId: 's1',
  creatorId: 'c1',
  market: null,
  baseCollection: null,
  query: { mode: 'paged', page: 1, limit: 24, offset: 0 } as never,
  facetQuery: {
    filters: {
      collection: [],
      type: [],
      color: ['red'],
      size: [],
      in_stock: false,
    },
    facets: false,
    engaged: true,
  },
};

function build(rebuildPrices: jest.Mock, markets: Record<string, unknown>) {
  const queryRaw = jest.fn(() =>
    Promise.resolve([
      {
        answer: {
          state: { status: 'READY', markets, locales: [''] },
          total: 1,
          ids: ['p1'],
        },
      },
    ]),
  );
  const service = new ListingIndexService(
    { $queryRaw: queryRaw } as unknown as PrismaService,
    {} as StoreAppsService,
    { rebuildPrices } as unknown as ListingIndexRebuildService,
  );
  (service as unknown as { logger: { warn: () => void } }).logger.warn = () =>
    undefined;
  return { service, queryRaw };
}

describe('ListingIndexService: price self-heal', () => {
  afterEach(() => jest.useRealTimers());

  it('a failed attempt is not repeated on every request (cooldown), then tried again', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const rebuildPrices = jest.fn(() => Promise.reject(new Error('no rate')));
    const { service } = build(rebuildPrices, {});
    expect(await service.list(REQUEST)).toBeNull();
    expect(await service.list(REQUEST)).toBeNull();
    expect(await service.list(REQUEST)).toBeNull();
    expect(rebuildPrices).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(31_000);
    expect(await service.list(REQUEST)).toBeNull();
    expect(rebuildPrices).toHaveBeenCalledTimes(2);
  });

  it('an attempt that does not build the market counts as failed', async () => {
    const rebuildPrices = jest.fn(() =>
      Promise.resolve({ markets: [], products: 0 }),
    );
    const { service } = build(rebuildPrices, {});
    expect(await service.list(REQUEST)).toBeNull();
    expect(await service.list(REQUEST)).toBeNull();
    expect(rebuildPrices).toHaveBeenCalledTimes(1);
  });

  it('a market with price rows answers without any rebuild', async () => {
    const rebuildPrices = jest.fn();
    const { service } = build(rebuildPrices, { base: { fp: 'base' } });
    expect(await service.list(REQUEST)).toEqual({ ids: ['p1'], total: 1 });
    expect(rebuildPrices).not.toHaveBeenCalled();
  });
});

describe('bindableKeys', () => {
  it('keeps ordinary values and turns a value with a NUL into a key that matches nothing', () => {
    expect(bindableKeys(['red', 'navy blue', 'a\u0000b', '\u0000'])).toEqual([
      'red',
      'navy blue',
      PAIR_SEPARATOR,
      PAIR_SEPARATOR,
    ]);
  });
});
