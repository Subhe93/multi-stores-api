import { StoreType } from '@prisma/client';
import type {
  CardSummary,
  ListingIndexPort,
  ListingIndexRequest,
} from '../../common/ports/listing-index.port';
import {
  THROWING_LISTING_PORT,
  buildList,
  ids,
  type ListFixture,
} from './__fixtures__/product-list-fake';

// The supplier_sync gate of GET /storefront/:slug/products (plans/
// namez-business/LISTING-FIX-DESIGN.md, tests I3, I5, B3, B5): the listing
// port is reached only for an INDEPENDENT store whose cached app row says
// the app is in effect; every other store runs the list as before, whatever
// `card` value it sends.

const OWN: ListFixture['own'] = [
  { id: 'p-a', created: '2026-10-05T10:00:00Z', price: 300 },
  { id: 'p-b', created: '2026-10-04T10:00:00Z', price: 120 },
  { id: 'p-c', created: '2026-10-03T10:00:00Z', price: 80 },
];

const SUMMARY: CardSummary = {
  v: 2,
  price_from: 1,
  price_to: 2,
  has_variants: false,
  stock: null,
  colors: null,
  sizes: null,
};

function port(over: Partial<ListingIndexPort> = {}) {
  return {
    list: jest.fn((_req: ListingIndexRequest) =>
      Promise.resolve({ ids: ['p-c', 'p-a'], total: 7 }),
    ),
    cardSummaries: jest.fn((req: { products: { id: string }[] }) =>
      Promise.resolve(new Map(req.products.map((p) => [p.id, SUMMARY]))),
    ),
    unpagedCap: jest.fn(() => Promise.resolve(2)),
    ...over,
  };
}

/** The request the storefront sent to the port's `list`. */
const firstRequest = (p: { list: unknown }) =>
  (
    (p.list as jest.Mock).mock.calls as unknown[][]
  )[0][0] as ListingIndexRequest;

const REQUESTS: Record<string, unknown>[] = [
  {},
  { card: '1' },
  { card: '2' },
  { limit: '2' },
  { limit: '2', card: '2' },
  { page: '1', limit: '2' },
  { page: '1', limit: '2', card: '2', sort: 'price_asc' },
];

describe('product list: supplier_sync gate', () => {
  describe.each([
    ['INDEPENDENT store without the app row', StoreType.INDEPENDENT, false],
    ['MARKETPLACE store with an enabled row', StoreType.MARKETPLACE, true],
    ['MARKETPLACE store without the row', StoreType.MARKETPLACE, false],
  ])('%s', (_name, storeType, supplierSync) => {
    it.each(REQUESTS)(
      'never reaches the port and answers as without it: %j',
      async (filters) => {
        const fx: ListFixture = { storeType, own: OWN };
        const without = await buildList(fx).service.getProducts(
          'shop',
          filters,
        );
        const built = buildList({
          ...fx,
          supplierSync,
          listingPort: THROWING_LISTING_PORT,
        });
        const withPort = await built.service.getProducts('shop', filters);
        expect(JSON.stringify(withPort)).toBe(JSON.stringify(without));
      },
    );
  });

  // LISTING_PORT_THROWING=1 binds a port in every fixture (see the fixture).
  const withoutPort = process.env.LISTING_PORT_THROWING === '1' ? it.skip : it;
  withoutPort(
    'does not ask for the app state when no port is bound',
    async () => {
      const built = buildList({ storeType: StoreType.INDEPENDENT, own: OWN });
      await built.service.getProducts('shop', { page: '1' });
      expect(built.storeApps.peekEnabled).not.toHaveBeenCalled();
    },
  );

  describe('INDEPENDENT store with the app in effect', () => {
    const fx = (p: unknown): ListFixture => ({
      storeType: StoreType.INDEPENDENT,
      own: OWN,
      supplierSync: true,
      listingPort: p,
    });

    it('an unfiltered window is not sent to the index', async () => {
      const p = port();
      const { service } = buildList(fx(p));
      const page = await service.getProducts('shop', { page: '1', limit: '2' });
      expect(p.list).not.toHaveBeenCalled();
      expect(ids((page as { items: unknown }).items)).toEqual(['p-a', 'p-b']);
    });

    it('a filtered list comes from the index: its ids in its order, its total', async () => {
      const p = port();
      const { service } = buildList(fx(p));
      const page = (await service.getProducts('shop', {
        page: '1',
        limit: '2',
        in_stock: '1',
      })) as { items: unknown; total: number; has_more: boolean };
      expect(p.list).toHaveBeenCalledTimes(1);
      const req = firstRequest(p);
      expect(req).toMatchObject({
        storeId: 's1',
        creatorId: 'c1',
        query: { mode: 'paged', limit: 2, offset: 0 },
      });
      expect(ids(page.items)).toEqual(['p-c', 'p-a']);
      expect(page.total).toBe(7);
      expect(page.has_more).toBe(true);
      // The default payload: full rows, no summary.
      expect(p.cardSummaries).not.toHaveBeenCalled();
    });

    it('a gate that flips off for a store served through the index is logged once', async () => {
      const built = buildList(fx(port()));
      const warn = jest.fn<void, [string]>();
      (built.service as unknown as { logger: { warn: unknown } }).logger.warn =
        warn;
      await built.service.getProducts('shop', { page: '1', limit: '2' });
      expect(warn).not.toHaveBeenCalled();
      built.storeApps.peekEnabled.mockReturnValue(false);
      const page = (await built.service.getProducts('shop', {
        page: '1',
        limit: '2',
      })) as { items: unknown };
      // The old path answers, and says so.
      expect(ids(page.items)).toEqual(['p-a', 'p-b']);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain('supplier_sync gate');
      await built.service.getProducts('shop', { page: '1', limit: '2' });
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('B3: an index that declines hands the request to the in-memory path', async () => {
      const p = port({ list: jest.fn(() => Promise.resolve(null)) });
      const { service } = buildList(fx(p));
      const inMemory = jest
        .spyOn(
          service as unknown as { listProductsFaceted: () => Promise<unknown> },
          'listProductsFaceted',
        )
        .mockResolvedValue('IN-MEMORY ANSWER');
      const got = await service.getProducts('shop', {
        page: '1',
        limit: '2',
        facets: '1',
      });
      expect(p.list).toHaveBeenCalledTimes(1);
      expect(inMemory).toHaveBeenCalledTimes(1);
      expect(got).toBe('IN-MEMORY ANSWER');
    });

    it('a product gone since the index was built is dropped, not replaced', async () => {
      const p = port({
        list: jest.fn(() =>
          Promise.resolve({ ids: ['p-b', 'p-gone', 'p-a'], total: 3 }),
        ),
      });
      const { service } = buildList(fx(p));
      const page = (await service.getProducts('shop', {
        page: '1',
        limit: '3',
        in_stock: '1',
      })) as { items: unknown; total: number };
      expect(ids(page.items)).toEqual(['p-b', 'p-a']);
      expect(page.total).toBe(3);
    });

    it('B5: the unpaged list answers the first N of the same order, as a plain array', async () => {
      const p = port();
      const full = await buildList({
        storeType: StoreType.INDEPENDENT,
        own: OWN,
      }).service.getProducts('shop', {});
      const capped = await buildList(fx(p)).service.getProducts('shop', {});
      expect(p.unpagedCap).toHaveBeenCalledWith('s1');
      expect(Array.isArray(capped)).toBe(true);
      expect(ids(capped)).toEqual(ids(full).slice(0, 2));
      expect(JSON.stringify(capped)).toBe(
        JSON.stringify((full as unknown[]).slice(0, 2)),
      );
    });

    it('B5: the unpaged list with a filter is capped through the index', async () => {
      const p = port();
      const { service } = buildList(fx(p));
      const list = await service.getProducts('shop', { in_stock: '1' });
      expect(Array.isArray(list)).toBe(true);
      expect(firstRequest(p).query).toEqual({
        mode: 'limit',
        offset: 0,
        limit: 2,
      });
    });

    it('a window that names its size is not capped', async () => {
      const p = port();
      const { service } = buildList(fx(p));
      const list = await service.getProducts('shop', { limit: '3' });
      expect(p.unpagedCap).not.toHaveBeenCalled();
      expect(ids(list)).toEqual(['p-a', 'p-b', 'p-c']);
    });

    it('card=2 answers trimmed cards: contract fields and the summary, no variants', async () => {
      const p = port();
      const { service } = buildList(fx(p));
      const page = (await service.getProducts('shop', {
        page: '1',
        limit: '2',
        card: '2',
      })) as { items: Record<string, unknown>[] };
      expect(p.cardSummaries).toHaveBeenCalledTimes(1);
      expect(ids(page.items)).toEqual(['p-a', 'p-b']);
      for (const item of page.items) {
        expect(item.card_summary).toEqual(SUMMARY);
        expect(Object.keys(item).sort()).toEqual(
          expect.arrayContaining([
            'base_price',
            'card_summary',
            'created_at',
            'id',
            'images',
            'promotions',
            'translations',
          ]),
        );
        for (const absent of [
          'variants',
          'variant_option_config',
          'stock_quantity',
          'track_inventory',
          'category',
          'cost_price',
          'creator_id',
        ]) {
          expect(item).not.toHaveProperty(absent);
        }
        for (const t of item.translations as Record<string, unknown>[]) {
          expect(Object.keys(t).sort()).toEqual(['locale', 'slug', 'title']);
        }
      }
    });

    it('card=1 and the default payload stay the full rows', async () => {
      const p = port();
      for (const card of [undefined, '1', 'x']) {
        const filters = { page: '1', limit: '2', ...(card ? { card } : {}) };
        const want = await buildList({
          storeType: StoreType.INDEPENDENT,
          own: OWN,
        }).service.getProducts('shop', filters);
        const got = await buildList(fx(p)).service.getProducts('shop', filters);
        expect(JSON.stringify(got)).toBe(JSON.stringify(want));
      }
      expect(p.cardSummaries).not.toHaveBeenCalled();
    });
  });
});
