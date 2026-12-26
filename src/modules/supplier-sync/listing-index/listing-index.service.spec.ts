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

describe('ListingIndexService: smart search ids', () => {
  /** Text and bound values of the statement the service ran. */
  const statement = (queryRaw: jest.Mock) => {
    const s = (queryRaw.mock.calls as unknown[][])[0][0] as {
      text: string;
      values: unknown[];
    };
    return { text: s.text, values: s.values };
  };
  const markets = { base: { fp: 'base' } };

  it('ranked ids replace the title search and give the order when no sort is sent', async () => {
    const { service, queryRaw } = build(jest.fn(), markets);
    await service.list({
      ...REQUEST,
      search: 'mugg',
      searchIds: ['p2', 'p1'],
    });
    const { text, values } = statement(queryRaw);
    expect(text).toContain('i.product_id = ANY(');
    expect(text).not.toContain('ILIKE');
    expect(text).toContain('ORDER BY array_position(');
    expect(
      values.filter((v) => Array.isArray(v) && v.join() === 'p2,p1'),
    ).toHaveLength(2);
    expect(values).not.toContain('%mugg%');
  });

  it('relevance also replaces the drag order of a MANUAL base collection', async () => {
    const { service, queryRaw } = build(jest.fn(), markets);
    await service.list({
      ...REQUEST,
      baseCollection: { id: 'col-1', match_rule: 'MANUAL', match_tags: [] },
      searchIds: ['p2', 'p1'],
    });
    const { text } = statement(queryRaw);
    expect(text).toContain('ORDER BY array_position(');
    expect(text).not.toContain('"ProductCreatorCategory"');
  });

  it('an explicit sort orders the matched ids and ignores their rank', async () => {
    const { service, queryRaw } = build(jest.fn(), markets);
    await service.list({
      ...REQUEST,
      query: {
        mode: 'paged',
        page: 1,
        limit: 24,
        offset: 0,
        sort: 'price_asc',
      },
      searchIds: ['p2', 'p1'],
    });
    const { text } = statement(queryRaw);
    expect(text).toContain('i.product_id = ANY(');
    expect(text).toContain('ORDER BY m.price ASC');
    expect(text).not.toContain('array_position');
  });

  it('without ids the title search and the order are the ones of before', async () => {
    const a = build(jest.fn(), markets);
    await a.service.list({ ...REQUEST, search: 'mugg' });
    const b = build(jest.fn(), markets);
    await b.service.list({ ...REQUEST, search: 'mugg', searchIds: null });
    expect(statement(b.queryRaw)).toEqual(statement(a.queryRaw));
    const { text } = statement(a.queryRaw);
    expect(text).toContain('ILIKE');
    expect(text).not.toContain('ANY(');
    expect(text).not.toContain('array_position');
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
