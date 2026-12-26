import { StoreStatus } from '@prisma/client';
import type {
  ProductSearchAnswer,
  ProductSearchMeta,
  ProductSearchRequest,
} from '../../common/ports/product-search.port';
import {
  buildList,
  ids,
  type ListFixture,
} from '../storefront/__fixtures__/product-list-fake';
import { buildVocabulary } from './search-fuzzy';
import type { SearchMatchService } from './search-match.service';
import {
  SearchSuggestService,
  suggestQueryOf,
  type SearchSuggestAnswer,
} from './search-suggest.service';

// The suggest route's service on the REAL StorefrontService (the fake list
// of the storefront specs): the products of a suggestion are a page of the
// listing, so what the listing hides is never suggested, and the
// collections are the public tree of the listing.

const OWN: ListFixture['own'] = [
  { id: 'p-a', created: '2026-10-07T10:00:00Z', price: 300, title: 'Mugg A' },
  { id: 'p-b', created: '2026-10-06T10:00:00Z', price: 120, title: 'Mugg B' },
  { id: 'p-c', created: '2026-10-05T10:00:00Z', price: 80, title: 'Kopp C' },
  {
    id: 'p-draft',
    created: '2026-10-04T10:00:00Z',
    price: 500,
    title: 'Mugg utkast',
    status: 'DRAFT',
  },
];

const META: ProductSearchMeta = { mode: 'corrected', corrected: 'mugg' };

function answerOf(
  ranked: string[],
  meta: ProductSearchMeta = { mode: 'exact' },
): ProductSearchAnswer {
  return {
    ids: ranked,
    customIds: [],
    rank: new Map(ranked.map((id, i) => [id, i])),
    meta,
    capped: false,
  };
}

const searchPort = (answer: ProductSearchAnswer | null) => ({
  match: jest.fn((_req: ProductSearchRequest) => Promise.resolve(answer)),
});

type CollectionRow = {
  id: string;
  slug: string;
  parent_id: string | null;
  is_active: boolean;
  visibility: 'PUBLIC' | 'INTERNAL';
  translations: { locale: string; name: string }[];
};

const row = (
  id: string,
  name: string,
  over: Partial<CollectionRow> = {},
): CollectionRow => ({
  id,
  slug: id,
  parent_id: null,
  is_active: true,
  visibility: 'PUBLIC',
  translations: [{ locale: 'sv', name }],
  ...over,
});

const COLLECTIONS: CollectionRow[] = [
  row('muggar', 'Muggar'),
  row('termosmuggar', 'Termosmuggar', { parent_id: 'muggar' }),
  row('mugg-tagg', 'Mugg kampanj', { visibility: 'INTERNAL' }),
  row('gamla-muggar', 'Gamla muggar', { is_active: false }),
  // Its parent is INTERNAL: not served as a page, so never suggested.
  row('mugg-under-tagg', 'Muggset', { parent_id: 'mugg-tagg' }),
  row('pennor', 'Pennor'),
];

const VOCAB = buildVocabulary([
  { term: 'mugg', docCount: 30, inTitle: true },
  { term: 'muggar', docCount: 8, inTitle: true },
  { term: 'muggset', docCount: 2, inTitle: false },
]);

function build(
  fx: Partial<ListFixture> & { port?: unknown } = {},
  collections: CollectionRow[] = COLLECTIONS,
) {
  const { port, ...rest } = fx;
  const built = buildList({
    own: OWN,
    smartSearch: true,
    searchPort: port ?? searchPort(answerOf(['p-b', 'p-a'])),
    ...rest,
  });
  const findMany = jest.fn(
    ({
      where,
    }: {
      where: { is_active?: boolean; visibility?: string };
    }): Promise<unknown[]> =>
      Promise.resolve(
        collections
          .filter(
            (c) =>
              (where.is_active === undefined ||
                c.is_active === where.is_active) &&
              (where.visibility === undefined ||
                c.visibility === where.visibility),
          )
          .map((c) => ({
            ...c,
            creator_id: 'c1',
            noindex_when_empty: false,
            match_rule: 'MANUAL',
            match_tags: [],
          })),
      ),
  );
  (
    built.prisma.creatorCategory as unknown as Record<string, jest.Mock>
  ).findMany = findMany;
  const matcher = { vocabulary: jest.fn(() => Promise.resolve(VOCAB)) };
  const service = new SearchSuggestService(
    built.service,
    matcher as unknown as SearchMatchService,
  );
  const suggest = (
    q: unknown,
    over: Record<string, unknown> = {},
  ): Promise<SearchSuggestAnswer> =>
    service.suggest({ slug: 'shop', storeId: 's1', q, locale: 'sv', ...over });
  return { ...built, matcher, findMany, suggest, suggestService: service };
}

describe('SearchSuggestService', () => {
  it('answers the contract shape: query, total, products, collections, completions, search_meta', async () => {
    const b = build({ port: searchPort(answerOf(['p-b', 'p-a'], META)) });
    const answer = await b.suggest('  mug  ');
    expect(Object.keys(answer)).toEqual([
      'query',
      'total',
      'products',
      'collections',
      'completions',
      'search_meta',
    ]);
    expect(answer.query).toBe('mug');
    expect(answer.total).toBe(2);
    // Best first: the rank of the match.
    expect(ids(answer.products)).toEqual(['p-b', 'p-a']);
    expect(answer.search_meta).toEqual(META);
    expect(answer.collections).toEqual([
      { title: 'Muggar', path: '/collections/muggar' },
      { title: 'Termosmuggar', path: '/collections/muggar/termosmuggar' },
    ]);
    // The correction first, then store words; never the typed text.
    expect(answer.completions).toEqual(['mugg', 'muggar', 'muggset']);
  });

  it('its products are exactly the items of the paged product list', async () => {
    const b = build();
    const answer = await b.suggest('mugg', { card: '1' });
    const list = (await build().service.getProducts('shop', {
      search: 'mugg',
      locale: 'sv',
      page: '1',
      limit: '6',
      card: '1',
    })) as { items: unknown[]; total: number };
    expect(JSON.stringify(answer.products)).toBe(JSON.stringify(list.items));
    expect(answer.total).toBe(list.total);
    // An exact match has search_meta too (mode only), as the list has.
    expect(answer.search_meta).toEqual({ mode: 'exact' });
  });

  it('never returns a product the listing hides, even when the search answers its id', async () => {
    const b = build({
      port: searchPort(answerOf(['p-draft', 'p-ghost', 'p-a'])),
    });
    const answer = await b.suggest('mugg');
    expect(ids(answer.products)).toEqual(['p-a']);
    expect(answer.total).toBe(1);
  });

  it('answers nothing of a closed store: no product, no collection', async () => {
    const b = build({ status: StoreStatus.DRAFT });
    const answer = await b.suggest('mugg');
    expect(answer.products).toEqual([]);
    expect(answer.total).toBe(0);
    expect(answer.collections).toEqual([]);
    expect(b.findMany).not.toHaveBeenCalled();
  });

  it('returns at most 6 products and keeps the full total', async () => {
    const own = Array.from({ length: 10 }, (_, i) => ({
      id: `p-${i}`,
      created: `2026-10-0${(i % 9) + 1}T10:00:00Z`,
      title: `Mugg ${i}`,
    }));
    const b = build({
      own,
      port: searchPort(answerOf(own.map((o) => o.id))),
    });
    const answer = await b.suggest('mugg');
    expect(answer.products).toHaveLength(6);
    expect(ids(answer.products)).toEqual(own.slice(0, 6).map((o) => o.id));
    expect(answer.total).toBe(10);
    expect(answer.collections.length).toBeLessThanOrEqual(5);
    expect(answer.completions.length).toBeLessThanOrEqual(6);
  });

  it('leaves INTERNAL labels, inactive collections and what hangs under them out', async () => {
    const b = build();
    const titles = (await b.suggest('mugg')).collections.map((c) => c.title);
    expect(titles).toEqual(['Muggar', 'Termosmuggar']);
    // The listing's own filter read the rows.
    expect(b.findMany.mock.calls[0][0].where).toMatchObject({
      is_active: true,
      visibility: 'PUBLIC',
    });
  });

  it.each([undefined, null, '', ' ', 'a', ' a ', 7, ['mugg', 'kopp']])(
    'reads nothing for a query that is too short or not a text: %j',
    async (q) => {
      const port = searchPort(answerOf(['p-a']));
      const b = build({ port });
      const answer = await b.suggest(q);
      expect(answer).toEqual({
        query: typeof q === 'string' ? q.trim() : '',
        total: 0,
        products: [],
        collections: [],
        completions: [],
      });
      expect(b.prisma.store.findUnique).not.toHaveBeenCalled();
      expect(b.prisma.product.findMany).not.toHaveBeenCalled();
      expect(b.findMany).not.toHaveBeenCalled();
      expect(port.match).not.toHaveBeenCalled();
      expect(b.matcher.vocabulary).not.toHaveBeenCalled();
    },
  );

  it('works from 2 characters and cuts a query at 100', async () => {
    const port = searchPort(answerOf(['p-a']));
    const b = build({ port });
    expect((await b.suggest('mu')).query).toBe('mu');
    const long = `mugg ${'x'.repeat(200)}`;
    const answer = await b.suggest(long);
    expect(answer.query).toHaveLength(100);
    expect(port.match.mock.calls[1][0].search).toBe(long.slice(0, 100));
    expect(suggestQueryOf(`  ${'y'.repeat(98)}  zz`)).toHaveLength(98);
  });

  it('reads the collections of a store once for many anonymous requests, and each time for a viewer', async () => {
    const b = build();
    await b.suggest('mugg');
    await b.suggest('penn');
    expect(b.findMany).toHaveBeenCalledTimes(1);
    await b.suggest('mugg', { viewer: { id: 'owner' } });
    await b.suggest('mugg', { viewer: { id: 'owner' } });
    expect(b.findMany).toHaveBeenCalledTimes(3);
  });

  it('falls back to the title search of the listing when the search answers null, without search_meta', async () => {
    const b = build({ port: searchPort(null) });
    const answer = await b.suggest('mugg');
    // The draft is hidden by the listing here as well.
    expect(ids(answer.products).sort()).toEqual(['p-a', 'p-b']);
    expect('search_meta' in answer).toBe(false);
  });

  it('still answers the products when the collections cannot be read or there is no vocabulary', async () => {
    const b = build();
    b.findMany.mockImplementation(() => Promise.reject(new Error('db down')));
    b.matcher.vocabulary.mockImplementation(() =>
      Promise.resolve(null as never),
    );
    const warn = jest
      .spyOn(
        (b.suggestService as unknown as { logger: { warn(m: string): void } })
          .logger,
        'warn',
      )
      .mockImplementation(() => undefined);
    const answer = await b.suggest('mugg');
    expect(ids(answer.products)).toEqual(['p-b', 'p-a']);
    expect(answer.collections).toEqual([]);
    expect(answer.completions).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    // The failed read is not kept: the next request reads again.
    await b.suggest('mugg');
    expect(b.findMany).toHaveBeenCalledTimes(2);
  });

  it('passes market and preview on to the listing', async () => {
    const b = build();
    const spy = jest.spyOn(b.service, 'getProducts');
    await b.suggest('mugg', { market: 'se', preview: true });
    expect(spy).toHaveBeenCalledWith(
      'shop',
      { page: '1', limit: '6', search: 'mugg', locale: 'sv' },
      'se',
      true,
      null,
    );
  });
});

// Stage 2: near results flow through the suggest answer like any product
// of the list; only the word completions ignore them.
describe('SearchSuggestService: near results', () => {
  const nearPort = (
    ranked: string[],
    near: string[],
    meta: ProductSearchMeta,
  ) => searchPort({ ...answerOf(ranked, meta), nearIds: new Set(near) });

  it('passes search_meta with near_ids through, and counts near products in total', async () => {
    const b = build({
      port: nearPort(['p-b', 'p-c'], ['p-c'], {
        mode: 'exact',
        semantic: true,
      }),
    });
    const answer = await b.suggest('mugg');
    expect(ids(answer.products)).toEqual(['p-b', 'p-c']);
    expect(answer.total).toBe(2);
    expect(answer.search_meta).toEqual({
      mode: 'exact',
      semantic: true,
      near_ids: ['p-c'],
    });
  });

  it('completions come from the titles of lexical products only', async () => {
    // Without a vocabulary the completions are built from the titles.
    const withNear = build({
      port: nearPort(['p-b', 'p-c'], ['p-c'], {
        mode: 'exact',
        semantic: true,
      }),
    });
    withNear.matcher.vocabulary.mockResolvedValue(null as never);
    const lexicalOnly = build({ port: searchPort(answerOf(['p-b'])) });
    lexicalOnly.matcher.vocabulary.mockResolvedValue(null as never);
    const a = await withNear.suggest('mugg');
    const b = await lexicalOnly.suggest('mugg');
    // "Kopp C" (the near product) completes nothing.
    expect(a.completions).toEqual(b.completions);
    expect(a.completions.join(' ').toLowerCase()).not.toContain('kopp');
  });

  it('a search answered by near results only', async () => {
    const b = build({
      port: nearPort(['p-c'], ['p-c'], {
        mode: 'relaxed',
        semantic: true,
        near_only: true,
      }),
    });
    const answer = await b.suggest('coffee cup');
    expect(ids(answer.products)).toEqual(['p-c']);
    expect(answer.search_meta).toEqual({
      mode: 'relaxed',
      semantic: true,
      near_only: true,
      near_ids: ['p-c'],
    });
  });

  it('asks the port for near results (page 1 of the list, no sort)', async () => {
    const port = searchPort(answerOf(['p-b']));
    const b = build({ port });
    await b.suggest('mugg');
    expect(port.match.mock.calls[0][0].near).toBe(true);
  });
});
