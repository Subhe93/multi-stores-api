import { StoreType } from '@prisma/client';
import type {
  ListingIndexPort,
  ListingIndexRequest,
} from '../../common/ports/listing-index.port';
import type {
  ProductSearchAnswer,
  ProductSearchMeta,
  ProductSearchRequest,
} from '../../common/ports/product-search.port';
import {
  MARKET,
  buildList as buildRaw,
  ids,
  type ListFixture,
} from './__fixtures__/product-list-fake';

// The smart_search gate of GET /storefront/:slug/products (plans/
// smart-search/PLAN.md, stage 1a): the search port is asked only for a
// store whose cached app row says the app is in effect and only with a
// search text. Off, or a null answer = the title search of before, the same
// queries and the same payload. With an answer the title clause is replaced
// by `id in`, the order is the answer's rank unless a sort is sent, and the
// ids never widen the list: what the normal list hides stays hidden.

const OWN: ListFixture['own'] = [
  { id: 'p-a', created: '2026-10-07T10:00:00Z', price: 300, title: 'Mugg A' },
  { id: 'p-b', created: '2026-10-06T10:00:00Z', price: 120, title: 'Mugg B' },
  { id: 'p-c', created: '2026-10-05T10:00:00Z', price: 80, title: 'Kopp C' },
  { id: 'p-d', created: '2026-10-04T10:00:00Z', price: 500, title: 'Mugg D' },
  { id: 'p-e', created: '2026-10-03T10:00:00Z', price: 40, title: 'Kopp E' },
];
const CUSTOM: ListFixture['custom'] = [
  { id: 'c-a', created: '2026-10-08T10:00:00Z', price: 90, title: 'Mugg CA' },
  { id: 'c-b', created: '2026-10-02T10:00:00Z', price: 60, title: 'Kopp CB' },
];

const META: ProductSearchMeta = { mode: 'corrected', corrected: 'mugg' };

/** A port answer: ranked tokens `p-…` (own) and `c-…` (custom). */
function answerOf(
  ranked: string[],
  meta: ProductSearchMeta = META,
): ProductSearchAnswer {
  return {
    ids: ranked.filter((id) => !id.startsWith('c-')),
    customIds: ranked.filter((id) => id.startsWith('c-')),
    rank: new Map(ranked.map((id, i) => [id, i])),
    meta,
    capped: false,
  };
}

const searchPort = (answer: ProductSearchAnswer | null) => ({
  match: jest.fn((_req: ProductSearchRequest) => Promise.resolve(answer)),
});

const THROWING_SEARCH_PORT = {
  match: () => {
    throw new Error('search port reached');
  },
};

type Row = Record<string, unknown> & { id: string };
type Args = {
  where?: Record<string, unknown>;
  select?: Record<string, unknown>;
};

/**
 * The fake list plus what the faceted path reads (as in
 * storefront.products-facets.spec.ts): the fake projects arrays only, so
 * the light reads that select nested objects get the full rows with their
 * collection links, and the label reads answer nothing.
 */
function buildList(fx: ListFixture) {
  const built = buildRaw(fx);
  const { prisma } = built;
  const linksOf = new Map(
    [...fx.own, ...(fx.custom ?? [])].map((s) => [s.id, s.links ?? []]),
  );
  const withLinks = (r: Row) => ({
    ...r,
    creator_categories: (linksOf.get(r.id) ?? []).map((id) => ({
      creator_category_id: id,
    })),
  });
  const own = prisma.product.findMany.getMockImplementation()!;
  prisma.product.findMany.mockImplementation(async (args: Args = {}) => {
    if (!args.select?.creator_categories) return own(args);
    const rows = (await own({ where: args.where })) as Row[];
    return rows.map(withLinks);
  });
  const custom = prisma.customProduct.findMany.getMockImplementation()!;
  prisma.customProduct.findMany.mockImplementation(async (args: Args = {}) => {
    if (!args.select?.creator_categories) return custom(args);
    const rows = (await custom({ where: args.where })) as Row[];
    return rows.map((r) =>
      withLinks({
        ...r,
        product: {
          ...(r.product as object),
          category_id: 'cat1',
          track_inventory: true,
          stock_quantity: 5,
          variant_option_config: null,
        },
      }),
    );
  });
  const extra = prisma as unknown as {
    creatorCategory: Record<string, jest.Mock>;
    category: { findMany: jest.Mock };
  };
  extra.creatorCategory.findMany = jest.fn(() => Promise.resolve([]));
  extra.category = { findMany: jest.fn(() => Promise.resolve([])) };
  return built;
}

type Built = ReturnType<typeof buildList>;

/** Every list query the service sent to Prisma, in order. */
const queries = (b: Built) =>
  JSON.stringify(
    [
      b.prisma.product.findMany,
      b.prisma.product.count,
      b.prisma.customProduct.findMany,
      b.prisma.customProduct.count,
    ].map((m) => m.mock.calls),
  );

/** Where objects of every product / custom product read. */
const wheres = (b: Built, table: 'product' | 'customProduct') =>
  [
    ...(b.prisma[table].findMany.mock.calls as unknown[][]),
    ...(b.prisma[table].count.mock.calls as unknown[][]),
  ].map((c) =>
    JSON.stringify((c[0] as { where?: unknown } | undefined)?.where),
  );

type Page = {
  items: { id: string }[];
  total: number;
  page: number;
  limit: number;
  has_more: boolean;
  search_meta?: ProductSearchMeta;
  facets?: unknown;
};

const SEARCH_REQUESTS: Record<string, unknown>[] = [
  { search: 'mugg' },
  { search: 'MUGG', locale: 'sv' },
  { search: 'mugg', limit: '3' },
  { search: 'mugg', page: '1', limit: '2' },
  { search: 'mugg', page: '2', limit: '2', sort: 'price_asc' },
  { search: 'mugg', page: '1', limit: '2', sort: 'name', locale: 'sv' },
  { search: 'mugg', page: '1', limit: '5', in_stock: '1' },
  { search: 'mugg', page: '1', limit: '5', facets: '1' },
  { search: 'mugg', creator_category_id: COLLECTION_ID() },
  { search: 'mugg', creator_category_id: COLLECTION_ID(), page: '1' },
  { search: 'zzz', page: '1' },
];

function COLLECTION_ID() {
  return '11111111-1111-4111-8111-111111111111';
}

const BASE: ListFixture = {
  own: OWN.map((o) => ({ ...o, links: [COLLECTION_ID()] })),
  custom: CUSTOM,
  collection: {
    id: COLLECTION_ID(),
    match_rule: 'MANUAL',
    order: { 'p:p-e': 0, 'p:p-d': 1, 'p:p-a': 2, 'p:p-b': 3, 'p:p-c': 4 },
  },
};

describe('product list: smart_search gate', () => {
  describe('app off', () => {
    it.each(SEARCH_REQUESTS)(
      'never reaches the port; same queries and same payload as without it: %j',
      async (filters) => {
        const plain = buildList(BASE);
        const want = await plain.service.getProducts('shop', filters);
        const gated = buildList({
          ...BASE,
          smartSearch: false,
          searchPort: THROWING_SEARCH_PORT,
        });
        const got = await gated.service.getProducts('shop', filters);
        expect(JSON.stringify(got)).toBe(JSON.stringify(want));
        expect(queries(gated)).toBe(queries(plain));
        // The legacy title clause is what narrows the list.
        expect(wheres(gated, 'product')[0]).toContain('"contains"');
      },
    );

    it('does not ask for the app state when no port is bound', async () => {
      const built = buildList({ ...BASE, smartSearch: true });
      await built.service.getProducts('shop', { search: 'mugg', page: '1' });
      expect(built.storeApps.peekEnabled).not.toHaveBeenCalledWith(
        's1',
        'smart_search',
      );
    });
  });

  describe('app on', () => {
    const on = (
      port: unknown,
      over: Partial<ListFixture> = {},
    ): ListFixture => ({
      ...BASE,
      smartSearch: true,
      searchPort: port,
      ...over,
    });

    it('a capped answer is logged (without the search text) and changes nothing in the payload', async () => {
      const ranked = ['p-b', 'p-a', 'c-x'];
      const filters = { search: 'hemligt ord', page: '1' };
      const plain = buildList(on(searchPort(answerOf(ranked))));
      const plainWarn = jest
        .spyOn(
          (plain.service as unknown as { logger: { warn(m: string): void } })
            .logger,
          'warn',
        )
        .mockImplementation(() => undefined);
      const want = await plain.service.getProducts('shop', filters);
      expect(plainWarn).not.toHaveBeenCalled();

      const capped = buildList(
        on(searchPort({ ...answerOf(ranked), capped: true })),
      );
      const warn = jest
        .spyOn(
          (capped.service as unknown as { logger: { warn(m: string): void } })
            .logger,
          'warn',
        )
        .mockImplementation(() => undefined);
      const got = await capped.service.getProducts('shop', filters);
      expect(JSON.stringify(got)).toBe(JSON.stringify(want));
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain('store s1');
      expect(warn.mock.calls[0][0]).toContain('3 ids');
      expect(warn.mock.calls[0][0]).not.toContain('hemligt');
      // At most one line a minute.
      await capped.service.getProducts('shop', filters);
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('a request without a search text does not reach the port', async () => {
      const built = buildList(on(THROWING_SEARCH_PORT));
      const plain = buildList(BASE);
      for (const filters of [
        {},
        { page: '1' },
        { search: '' },
        { limit: '2' },
      ]) {
        expect(
          JSON.stringify(await built.service.getProducts('shop', filters)),
        ).toBe(
          JSON.stringify(await plain.service.getProducts('shop', filters)),
        );
      }
    });

    it.each(SEARCH_REQUESTS)(
      'a null answer runs the title search as before: %j',
      async (filters) => {
        const plain = buildList(BASE);
        const want = await plain.service.getProducts('shop', filters);
        const port = searchPort(null);
        const gated = buildList(on(port));
        const got = await gated.service.getProducts('shop', filters);
        expect(port.match).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(got)).toBe(JSON.stringify(want));
        expect(queries(gated)).toBe(queries(plain));
        expect(JSON.stringify(got)).not.toContain('search_meta');
      },
    );

    it('asks the port once, with the raw text, the locale and the custom flag', async () => {
      const port = searchPort(null);
      await buildList(on(port)).service.getProducts('shop', {
        search: 'Mügg ',
        locale: 'sv',
        page: '1',
      });
      expect(port.match.mock.calls).toEqual([
        [
          {
            storeId: 's1',
            search: 'Mügg ',
            locale: 'sv',
            includeCustom: true,
          },
        ],
      ]);
      const independent = searchPort(null);
      await buildList(
        on(independent, { storeType: StoreType.INDEPENDENT }),
      ).service.getProducts('shop', { search: 'mugg' });
      expect(independent.match.mock.calls[0][0].includeCustom).toBe(false);
    });

    it('an answer replaces the title clause by `id in` on both sources (never both)', async () => {
      const built = buildList(on(searchPort(answerOf(['p-c', 'c-b', 'p-a']))));
      await built.service.getProducts('shop', {
        search: 'mugg',
        page: '1',
        limit: '10',
      });
      const own = wheres(built, 'product');
      const custom = wheres(built, 'customProduct');
      expect(own.length).toBeGreaterThan(0);
      expect(custom.length).toBeGreaterThan(0);
      for (const w of [...own, ...custom]) {
        expect(w).not.toContain('contains');
        expect(w).not.toContain('translations');
        // Visibility conditions are still there.
        expect(w).toContain('"status":"PUBLISHED"');
        expect(w).toContain('"creator_id":"c1"');
      }
      for (const w of own) expect(w).toContain('"id":{"in":["p-c","p-a"]}');
      for (const w of custom) expect(w).toContain('"id":{"in":["c-b"]}');
    });

    it('lists the matches best first across own and custom products, whatever their titles', async () => {
      // 'Kopp' rows do not contain the typed text: the ids decide.
      const ranked = ['p-c', 'c-b', 'p-a', 'c-a', 'p-e'];
      const built = buildList(on(searchPort(answerOf(ranked))));
      const page = (await built.service.getProducts('shop', {
        search: 'mugg',
        page: '1',
        limit: '10',
      })) as Page;
      expect(ids(page.items)).toEqual(ranked);
      expect(page.total).toBe(5);
      expect(page.has_more).toBe(false);
      expect(page.search_meta).toEqual(META);
    });

    it('`limit` and the full list are plain arrays in rank order, without search_meta', async () => {
      const ranked = ['p-e', 'c-a', 'p-b', 'p-a'];
      const built = buildList(on(searchPort(answerOf(ranked))));
      const limited = await built.service.getProducts('shop', {
        search: 'mugg',
        limit: '3',
      });
      expect(Array.isArray(limited)).toBe(true);
      expect(ids(limited)).toEqual(['p-e', 'c-a', 'p-b']);
      const all = await built.service.getProducts('shop', { search: 'mugg' });
      expect(Array.isArray(all)).toBe(true);
      expect(ids(all)).toEqual(ranked);
    });

    it('an explicit sort orders the matched set and ignores the rank', async () => {
      const ranked = ['p-d', 'p-e', 'c-a', 'p-b'];
      const run = async (sort: string) =>
        (await buildList(on(searchPort(answerOf(ranked)))).service.getProducts(
          'shop',
          { search: 'mugg', page: '1', limit: '10', sort, locale: 'sv' },
        )) as Page;
      expect(ids((await run('price_asc')).items)).toEqual([
        'p-e',
        'c-a',
        'p-b',
        'p-d',
      ]);
      expect(ids((await run('price_desc')).items)).toEqual([
        'p-d',
        'p-b',
        'c-a',
        'p-e',
      ]);
      expect(ids((await run('newest')).items)).toEqual([
        'c-a',
        'p-b',
        'p-d',
        'p-e',
      ]);
      const byName = await run('name');
      expect(ids(byName.items)).toEqual(['p-e', 'p-b', 'c-a', 'p-d']);
      expect(byName.total).toBe(4);
      // The app still answered the search.
      expect(byName.search_meta).toEqual(META);
    });

    it('walks the pages in rank order with an exact total and has_more', async () => {
      const ranked = ['p-b', 'c-b', 'p-e', 'p-a', 'c-a', 'p-d', 'p-c'];
      const port = searchPort(answerOf(ranked, { mode: 'exact' }));
      const built = buildList(on(port));
      const seen: string[] = [];
      for (let page = 1; page <= 4; page++) {
        const got = (await built.service.getProducts('shop', {
          search: 'mugg',
          page: String(page),
          limit: '3',
        })) as Page;
        expect(got.total).toBe(7);
        expect(got.page).toBe(page);
        expect(got.has_more).toBe(page * 3 < 7);
        expect(got.search_meta).toEqual({ mode: 'exact' });
        expect(got.items.length).toBe(page <= 2 ? 3 : page === 3 ? 1 : 0);
        seen.push(...ids(got.items));
      }
      expect(seen).toEqual(ranked);
    });

    it('never returns what the normal list hides, even when the answer names it', async () => {
      const fixture = on(null, {
        own: [
          ...OWN.map((o) => ({ ...o, links: [COLLECTION_ID()] })),
          {
            id: 'p-draft',
            created: '2026-10-09T10:00:00Z',
            status: 'DRAFT',
            links: [COLLECTION_ID()],
          },
          {
            id: 'p-hidden',
            created: '2026-10-09T11:00:00Z',
            hiddenIn: [MARKET.id],
            links: [COLLECTION_ID()],
          },
          // Published, but outside the requested collection.
          { id: 'p-other', created: '2026-10-09T12:00:00Z' },
        ],
        market: MARKET,
      });
      const ranked = [
        'p-draft',
        'p-hidden',
        'p-other',
        'p-not-of-this-store',
        'p-b',
        'c-gone',
        'p-a',
      ];
      for (const filters of [
        { page: '1', limit: '10' },
        { page: '1', limit: '10', sort: 'newest' },
        { page: '1', limit: '10', facets: '1' },
        { limit: '10' },
        {},
      ]) {
        const built = buildList({
          ...fixture,
          searchPort: searchPort(answerOf(ranked)),
        });
        const got = await built.service.getProducts('shop', {
          ...filters,
          search: 'mugg',
          creator_category_id: COLLECTION_ID(),
        });
        const items = Array.isArray(got) ? got : (got as Page).items;
        expect(ids(items).sort()).toEqual(['p-a', 'p-b']);
        if (!Array.isArray(got)) expect((got as Page).total).toBe(2);
      }
    });

    it('an answer with custom products only lists no own product', async () => {
      const built = buildList(on(searchPort(answerOf(['c-b', 'c-a']))));
      const page = (await built.service.getProducts('shop', {
        search: 'mugg',
        page: '1',
      })) as Page;
      expect(ids(page.items)).toEqual(['c-b', 'c-a']);
      expect(page.total).toBe(2);
    });

    it('relevance wins over the drag order of a MANUAL collection; a sort still wins over both', async () => {
      const ranked = ['p-b', 'p-d', 'p-c'];
      const run = async (extra: Record<string, unknown>) =>
        (await buildList(on(searchPort(answerOf(ranked)))).service.getProducts(
          'shop',
          {
            search: 'mugg',
            creator_category_id: COLLECTION_ID(),
            page: '1',
            limit: '10',
            ...extra,
          },
        )) as Page;
      expect(ids((await run({})).items)).toEqual(ranked);
      expect(ids((await run({ sort: 'price_asc' })).items)).toEqual([
        'p-c',
        'p-b',
        'p-d',
      ]);
      const all = await buildList(
        on(searchPort(answerOf(ranked))),
      ).service.getProducts('shop', {
        search: 'mugg',
        creator_category_id: COLLECTION_ID(),
      });
      expect(ids(all)).toEqual(ranked);
    });

    it('the faceted path filters the matched set and keeps the rank order', async () => {
      const ranked = ['p-e', 'c-b', 'p-a', 'p-c'];
      const built = buildList(on(searchPort(answerOf(ranked))));
      const page = (await built.service.getProducts('shop', {
        search: 'mugg',
        page: '1',
        limit: '3',
        facets: '1',
      })) as Page;
      expect(ids(page.items)).toEqual(['p-e', 'c-b', 'p-a']);
      expect(page.total).toBe(4);
      expect(page.has_more).toBe(true);
      expect(page.search_meta).toEqual(META);
      expect(page.facets).toBeDefined();
      const priced = (await buildList(
        on(searchPort(answerOf(ranked))),
      ).service.getProducts('shop', {
        search: 'mugg',
        page: '1',
        limit: '10',
        price_max: '100',
      })) as Page;
      // p-a (300) is filtered out; the rest keeps the rank order.
      expect(ids(priced.items)).toEqual(['p-e', 'c-b', 'p-c']);
      expect(priced.total).toBe(3);
    });
  });

  describe('store with the supplier_sync listing index', () => {
    /** The request the storefront sent to the listing port's `list`. */
    const firstRequest = (p: { list: unknown }) =>
      (
        (p.list as jest.Mock).mock.calls as unknown[][]
      )[0][0] as ListingIndexRequest;
    const listingPort = (over: Partial<ListingIndexPort> = {}) => ({
      list: jest.fn((_req: ListingIndexRequest) =>
        Promise.resolve({ ids: ['p-c', 'p-a'], total: 9 }),
      ),
      cardSummaries: jest.fn(() => Promise.resolve(new Map())),
      unpagedCap: jest.fn(() => Promise.resolve(2)),
      ...over,
    });
    const fx = (search: unknown, listing: unknown): ListFixture => ({
      storeType: StoreType.INDEPENDENT,
      own: OWN,
      supplierSync: true,
      listingPort: listing,
      smartSearch: true,
      searchPort: search,
    });

    it('an unfiltered search is windowed in rank order and capped when unpaged', async () => {
      const ranked = ['p-d', 'p-b', 'p-e'];
      const listing = listingPort();
      const built = buildList(fx(searchPort(answerOf(ranked)), listing));
      const page = (await built.service.getProducts('shop', {
        search: 'mugg',
        page: '1',
        limit: '2',
      })) as Page;
      expect(listing.list).not.toHaveBeenCalled();
      expect(ids(page.items)).toEqual(['p-d', 'p-b']);
      expect(page.total).toBe(3);
      expect(page.search_meta).toEqual(META);
      const all = await built.service.getProducts('shop', { search: 'mugg' });
      expect(ids(all)).toEqual(['p-d', 'p-b']);
    });

    it('a filtered search sends the ranked ids to the index instead of the text', async () => {
      const ranked = ['p-d', 'p-b', 'p-e'];
      const listing = listingPort();
      const built = buildList(fx(searchPort(answerOf(ranked)), listing));
      const page = (await built.service.getProducts('shop', {
        search: 'mugg',
        page: '1',
        limit: '2',
        in_stock: '1',
      })) as Page;
      const req = firstRequest(listing);
      expect(req.searchIds).toEqual(ranked);
      expect('search' in req).toBe(false);
      // The index's ids, order and total; hydrated under `id in`.
      expect(ids(page.items)).toEqual([]);
      expect(page.total).toBe(9);
      expect(page.search_meta).toEqual(META);
    });

    it('without an answer the index gets the text, as before', async () => {
      for (const search of [searchPort(null), undefined]) {
        const listing = listingPort();
        const built = buildList(fx(search, listing));
        await built.service.getProducts('shop', {
          search: 'mugg',
          page: '1',
          in_stock: '1',
        });
        const req = firstRequest(listing);
        expect(req.search).toBe('mugg');
        expect('searchIds' in req).toBe(false);
      }
    });

    it('an index that declines hands the matched set to the in-memory path, in rank order', async () => {
      const ranked = ['p-e', 'p-a', 'p-c'];
      const listing = listingPort({
        list: jest.fn(() => Promise.resolve(null)),
      });
      const built = buildList(fx(searchPort(answerOf(ranked)), listing));
      const page = (await built.service.getProducts('shop', {
        search: 'mugg',
        page: '1',
        limit: '10',
        facets: '1',
      })) as Page;
      expect(ids(page.items)).toEqual(ranked);
      expect(page.total).toBe(3);
    });
  });
});
