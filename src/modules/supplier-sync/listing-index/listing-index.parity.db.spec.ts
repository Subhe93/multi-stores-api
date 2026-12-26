/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument --
   the payload of a product list is read as loose JSON in this spec. */
/*
 * Parity of the listing index with the in-memory listing (plans/
 * namez-business/LISTING-FIX-DESIGN.md, tests P1, P2, P3 and the API side of
 * P6): for a store WITH the supplier_sync app and a freshly rebuilt index,
 * the service with the port bound answers what the service without it
 * (the in-memory path) answers: items, order, total, has_more and facets.
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database (see testing/loadtest-db.mockspec.ts). It (re)creates two small
 * edge stores of its own there and only reads the load-test store.
 */
import type { PrismaClient } from '@prisma/client';
import type {
  ListingIndexPort,
  ListingIndexRequest,
} from '../../../common/ports/listing-index.port';
import {
  listingDbSpecsEnabled,
  openGuardedPrisma,
} from './testing/loadtest-db.mockspec';
import {
  deleteEdgeStore,
  edgeId,
  enableEdgeApp,
  seedEdgeStore,
  type EdgeStore,
} from './testing/edge-store.mockspec';
import {
  buildListingServices,
  listingMatrix,
  runListing,
  type ListingRequest,
  type PortFactory,
} from './testing/listing-harness.mockspec';
import {
  listingPortFactory,
  rebuildServiceOf,
} from './testing/listing-port.mockspec';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(600_000);

const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v));

/**
 * The list reads the translations and variants of a product without
 * ORDER BY, so two reads of the same rows may return them in a different
 * order (existing behaviour, see storefront.listing-isolation.db.spec.ts).
 * Both sides of a full-row comparison get those child arrays sorted.
 */
const UNORDERED_CHILD_ROWS = new Set(['translations', 'variants']);
function sortChildRows(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortChildRows);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([k, v]) => {
      const inner = sortChildRows(v);
      if (!UNORDERED_CHILD_ROWS.has(k) || !Array.isArray(inner)) {
        return [k, inner];
      }
      const keyed = inner.map((x) => JSON.stringify(x));
      return [k, keyed.sort().map((x) => JSON.parse(x) as unknown)];
    }),
  );
}

interface PortCalls {
  list: number;
  answered: number;
  declined: number;
}

/** The real port, counting what the storefront asked of it. */
function countingPort(calls: PortCalls): PortFactory {
  return (s) => {
    const real = listingPortFactory(s) as ListingIndexPort;
    return {
      async list(req: ListingIndexRequest) {
        calls.list += 1;
        const a = await real.list(req);
        if (a) calls.answered += 1;
        else calls.declined += 1;
        return a;
      },
      cardSummaries: (r) => real.cardSummaries(r),
      unpagedCap: (id) => real.unpagedCap(id),
    } satisfies ListingIndexPort;
  };
}

/** Whether the request reaches the faceted path (a filter or facets=1). */
const engaged = (f: Record<string, unknown>) =>
  [
    'collection',
    'type',
    'color',
    'size',
    'price_min',
    'price_max',
    'in_stock',
    'facets',
  ].some((k) => f[k] !== undefined);

type Row = Record<string, unknown>;

/**
 * The two documented differences that a fresh index still shows:
 * - the unpaged list is answered as a capped `limit` list, which orders
 *   products of equal created_at by id; the full list of today leaves that
 *   order to the database. Runs of equal created_at are sorted by id on
 *   both sides (only for the default order of a list without sort).
 * - a colour's swatch is kept once per store: a list whose own products do
 *   not define a swatch for a colour still gets the one another product of
 *   the store defines. Where the in-memory answer has no swatch, the
 *   index's swatch is left out of the comparison.
 */
function normalize(
  answer: unknown,
  reference: unknown,
  req: ListingRequest,
): unknown {
  const f = req.filters;
  if (
    Array.isArray(answer) &&
    f.page === undefined &&
    f.limit === undefined &&
    !f.sort
  ) {
    const rows = answer as Row[];
    const out: Row[] = [];
    for (let i = 0; i < rows.length; ) {
      let j = i;
      while (j < rows.length && rows[j].created_at === rows[i].created_at)
        j += 1;
      out.push(
        ...rows
          .slice(i, j)
          .sort((a, b) => (String(a.id) < String(b.id) ? -1 : 1)),
      );
      i = j;
    }
    return out;
  }
  const facets = (answer as { facets?: { color?: Row[] } } | null)?.facets;
  const refColors = (reference as { facets?: { color?: Row[] } } | null)?.facets
    ?.color;
  if (facets?.color && refColors) {
    const bare = new Set(
      refColors.filter((c) => c.swatch === undefined).map((c) => c.value),
    );
    return {
      ...(answer as object),
      facets: {
        ...facets,
        color: facets.color.map((c) => {
          if (!bare.has(c.value)) return c;
          const { swatch: _s, swatch2: _s2, ...rest } = c;
          return rest;
        }),
      },
    };
  }
  return answer;
}

describeDb('listing index parity with the in-memory listing', () => {
  let prisma: PrismaClient;
  const stores: { store: EdgeStore; markets: boolean }[] = [];

  beforeAll(async () => {
    ({ prisma } = await openGuardedPrisma());
    for (const [slug, markets] of [
      ['nb-idx', false],
      ['nb-idx-m', true],
    ] as const) {
      await deleteEdgeStore(prisma, slug);
      const store = await seedEdgeStore(prisma, { slug, markets });
      await enableEdgeApp(prisma, store.storeId, 'supplier_sync');
      const s = buildListingServices(prisma);
      const result = await rebuildServiceOf(s).rebuildStore(store.storeId);
      expect(result.products).toBeGreaterThan(5);
      stores.push({ store, markets });
    }
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it('P1/P2/P3: every request of the matrix (default payload and card=1) answers the same on the edge stores', async () => {
    const problems: string[] = [];
    let compared = 0;
    let indexedAnswers = 0;
    for (const { store, markets } of stores) {
      const matrix = listingMatrix({
        markets,
        collectionId: store.collections.new,
        categoryId: edgeId('nb-edge-shared', 'category:tops'),
      });
      for (const req of matrix) {
        // card=2 is a different payload by contract: see the P6 test.
        if (req.filters.card === '2') continue;
        const key = `${store.slug} | ${req.name}`;
        const calls: PortCalls = { list: 0, answered: 0, declined: 0 };
        const legacy = buildListingServices(prisma);
        const indexed = buildListingServices(prisma, countingPort(calls));
        const shoot = async (s: typeof legacy) => {
          try {
            return plain(await runListing(s, store.slug, req));
          } catch (e) {
            return `ERROR ${(e as Error).message}`;
          }
        };
        const want = await shoot(legacy);
        const got = await shoot(indexed);
        compared += 1;
        if (engaged(req.filters)) {
          // An unknown base collection answers before the dispatch.
          if (calls.declined !== 0 || calls.list > 1)
            problems.push(
              `${key}: the index did not answer (${JSON.stringify(calls)})`,
            );
          indexedAnswers += calls.answered;
        } else if (calls.list !== 0) {
          problems.push(`${key}: the index was asked for an unfiltered list`);
        }
        try {
          expect(sortChildRows(normalize(got, want, req))).toEqual(
            sortChildRows(normalize(want, want, req)),
          );
        } catch (e) {
          problems.push(`${key}: ${(e as Error).message.slice(0, 1500)}`);
        }
      }
    }
    expect(problems).toEqual([]);
    expect(compared).toBeGreaterThan(100);
    expect(indexedAnswers).toBeGreaterThan(60);
  });

  it('P1: dataset A (load-test store) answers the same through the index', async () => {
    const slug = 'nb-loadtest';
    const store = await prisma.store.findUnique({
      where: { slug },
      select: { id: true },
    });
    if (!store) {
      // The load-test catalog is not generated on this database.
      console.warn('nb-loadtest store missing: dataset A parity skipped');
      return;
    }
    const app = await prisma.storeApp.findUnique({
      where: {
        store_id_app_key: { store_id: store.id, app_key: 'supplier_sync' },
      },
    });
    const state = await prisma.supplierListingState.findUnique({
      where: { store_id: store.id },
    });
    if (!app?.enabled || state?.status !== 'READY') {
      console.warn(
        'nb-loadtest index not enabled / READY: dataset A parity skipped',
      );
      return;
    }
    // Values of the real catalog, so the filters match something.
    const colors = (
      await prisma.supplierListingFacetValue.findMany({
        where: { store_id: store.id, dim: 'color', locale: '' },
        orderBy: { key: 'asc' },
        take: 4,
      })
    ).map((r) => r.key);
    const sizes = (
      await prisma.supplierListingFacetValue.findMany({
        where: { store_id: store.id, dim: 'size', locale: '' },
        orderBy: { key: 'asc' },
        take: 2,
      })
    ).map((r) => r.key);
    const base = {
      creator_category: 'roly',
      limit: '24',
      facets: '1',
      locale: 'sv',
    };
    const requests: ListingRequest[] = [
      { name: 'brand facets', filters: { ...base, page: '1' } },
      { name: 'brand last page', filters: { ...base, page: '75' } },
      {
        name: 'all products facets',
        filters: { page: '1', limit: '24', facets: '1' },
      },
      {
        name: 'colours',
        filters: { ...base, page: '2', color: colors.join(',') },
      },
      { name: 'sizes', filters: { ...base, page: '1', size: sizes.join(',') } },
      {
        name: 'colours + sizes + price',
        filters: {
          ...base,
          page: '1',
          color: colors.join(','),
          size: sizes.join(','),
          price_min: '50',
          price_max: '400',
        },
      },
      ...['newest', 'price_asc', 'price_desc', 'name'].map((sort) => ({
        name: `full filter sort=${sort}`,
        filters: {
          ...base,
          page: '1',
          sort,
          color: colors.join(','),
          size: sizes.join(','),
          price_min: '50',
          price_max: '400',
          in_stock: '1',
          card: '1',
        },
      })),
      { name: 'stock only p3', filters: { ...base, page: '3', in_stock: '1' } },
      {
        name: 'collection filter',
        filters: {
          page: '1',
          limit: '24',
          facets: '1',
          collection: 'herr,vaskor',
          sort: 'price_asc',
        },
      },
      {
        name: 'search',
        filters: {
          page: '1',
          limit: '24',
          facets: '1',
          search: 'a',
          sort: 'name',
          locale: 'sv',
        },
      },
      {
        name: 'limit mode',
        filters: { limit: '12', color: colors[0], sort: 'price_desc' },
      },
    ];
    const problems: string[] = [];
    for (const req of requests) {
      const calls: PortCalls = { list: 0, answered: 0, declined: 0 };
      const want = plain(
        await runListing(buildListingServices(prisma), slug, req),
      );
      const got = plain(
        await runListing(
          buildListingServices(prisma, countingPort(calls)),
          slug,
          req,
        ),
      );
      if (calls.answered !== 1)
        problems.push(`${req.name}: the index did not answer`);
      try {
        expect(sortChildRows(got)).toEqual(sortChildRows(want));
      } catch (e) {
        problems.push(`${req.name}: ${(e as Error).message.slice(0, 1500)}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('P6 (API side): a trimmed card carries the fields of the card=1 item and a summary of its variants', async () => {
    const problems: string[] = [];
    let cards = 0;
    for (const { store, markets } of stores) {
      const variants: {
        name: string;
        filters: Record<string, unknown>;
        market?: string;
      }[] = [
        { name: 'paged', filters: { page: '1', limit: '50', locale: 'en' } },
        {
          name: 'facets',
          filters: { page: '1', limit: '50', facets: '1', locale: 'sv' },
        },
        { name: 'limit', filters: { limit: '50' } },
        { name: 'all', filters: {} },
      ];
      if (markets) {
        variants.push({
          name: 'eu',
          filters: { page: '1', limit: '50', facets: '1' },
          market: 'eu',
        });
      }
      for (const v of variants) {
        const key = `${store.slug} | ${v.name}`;
        const s = buildListingServices(prisma, listingPortFactory);
        const read = async (card: string) => {
          const a = plain(
            await runListing(s, store.slug, {
              name: v.name,
              filters: { ...v.filters, card },
              market: v.market,
            }),
          ) as
            | { items?: Record<string, unknown>[] }
            | Record<string, unknown>[];
          return Array.isArray(a) ? a : (a.items ?? []);
        };
        const full = await read('1');
        const lean = await read('2');
        if (lean.map((x) => x.id).join() !== full.map((x) => x.id).join()) {
          problems.push(`${key}: different products or order`);
          continue;
        }
        for (const [i, card] of lean.entries()) {
          cards += 1;
          const ref = full[i] as Record<string, any>;
          const c = card as Record<string, any>;
          const allowed = new Set([
            'id',
            'base_price',
            'compare_at_price',
            'created_at',
            'requires_shipping',
            'translations',
            'images',
            'promotions',
            'tax_rate_bp',
            'card_summary',
          ]);
          const extra = Object.keys(c).filter((k) => !allowed.has(k));
          if (extra.length)
            problems.push(`${key} ${c.id}: extra fields ${extra.join(',')}`);
          for (const f of [
            'base_price',
            'compare_at_price',
            'created_at',
            'requires_shipping',
            'promotions',
            'tax_rate_bp',
          ]) {
            if (JSON.stringify(c[f]) !== JSON.stringify(ref[f]))
              problems.push(
                `${key} ${c.id}: ${f} ${JSON.stringify(c[f])} != ${JSON.stringify(ref[f])}`,
              );
          }
          const tr = (ref.translations as any[]).map((t) => ({
            locale: t.locale,
            title: t.title,
            slug: t.slug,
          }));
          const byLocale = (a: any[]) =>
            [...a].sort((x, y) => (x.locale < y.locale ? -1 : 1));
          if (
            JSON.stringify(byLocale(c.translations)) !==
            JSON.stringify(byLocale(tr))
          )
            problems.push(`${key} ${c.id}: translations differ`);
          const imgs = (ref.images as any[])
            .slice(0, 2)
            .map((im) => ({ url: im.url, alt_text: im.alt_text }));
          if (JSON.stringify(c.images) !== JSON.stringify(imgs))
            problems.push(`${key} ${c.id}: images differ`);
          // Summary against the variants of the full row.
          const vs = (ref.variants ?? []) as any[];
          const sum = c.card_summary;
          if (sum?.v !== 2) {
            problems.push(`${key} ${c.id}: no card_summary`);
            continue;
          }
          if (sum.has_variants !== vs.length > 0)
            problems.push(`${key} ${c.id}: has_variants`);
          if (vs.length) {
            const prices = vs.map((x) =>
              typeof x.price === 'number'
                ? x.price
                : Number(ref.base_price) + Number(x.price_adjustment ?? 0),
            );
            const lo = Math.min(...prices);
            const hi = Math.max(...prices);
            if (
              Math.abs(sum.price_from - lo) > 0.0005 ||
              Math.abs(sum.price_to - hi) > 0.0005
            )
              problems.push(
                `${key} ${c.id}: price range ${sum.price_from}..${sum.price_to}, variants ${lo}..${hi}`,
              );
            const anyOk = vs.some((x) => (x.stock_quantity ?? 999) > 0);
            if (sum.stock && sum.stock.sold_out !== !anyOk)
              problems.push(`${key} ${c.id}: sold_out`);
            if (!anyOk && !sum.stock)
              problems.push(`${key} ${c.id}: sold out not reported`);
          } else if (
            sum.price_from !== c.base_price ||
            sum.price_to !== c.base_price
          ) {
            problems.push(`${key} ${c.id}: price range without variants`);
          }
          if (sum.colors && sum.colors.items.length > 5)
            problems.push(`${key} ${c.id}: >5 swatches`);
          if (sum.sizes && sum.sizes.items.length > 8)
            problems.push(`${key} ${c.id}: >8 sizes`);
        }
      }
    }
    expect(problems).toEqual([]);
    expect(cards).toBeGreaterThan(40);
  });

  it('P6: the summary of a known product (p01: two colours, two sizes, one variant in stock per colour)', async () => {
    const { store } = stores[0];
    const s = buildListingServices(prisma, listingPortFactory);
    const answer = plain(
      await runListing(s, store.slug, {
        name: 'p01',
        filters: { page: '1', limit: '50', card: '2', locale: 'en' },
      }),
    ) as { items: Record<string, any>[] };
    const p01 = answer.items.find((x) => x.id === store.products.p01);
    expect(p01).toBeDefined();
    expect(p01!.variants).toBeUndefined();
    expect(p01!.variant_option_config).toBeUndefined();
    expect(p01!.card_summary).toEqual({
      v: 2,
      price_from: 100,
      price_to: 110,
      has_variants: true,
      // One variant has unknown stock: no count.
      stock: { sold_out: false, count: null },
      colors: {
        total: 2,
        items: [
          { value: 'Röd', css: '#c8102e', label: 'Red' },
          { value: 'Navy Blue', css: '#1b2a49' },
        ],
      },
      sizes: {
        total: 2,
        items: [
          { value: 'S', available: true },
          { value: 'M', available: false },
        ],
      },
    });
  });

  it('S1 (smart_search): ranked search ids answer the same through the index as in memory', async () => {
    const problems: string[] = [];
    let indexedAnswers = 0;
    for (const { store } of stores) {
      await enableEdgeApp(prisma, store.storeId, 'smart_search');
      try {
        // A fixed ranking over every second product of the store, plus an
        // id that is no product (a stale search row).
        const ranked = [
          ...Object.values(store.products)
            .sort()
            .filter((_, i) => i % 2 === 0)
            .reverse(),
          'not-a-product',
        ];
        const searchPort = {
          match: () =>
            Promise.resolve({
              ids: [...ranked],
              customIds: [],
              rank: new Map(ranked.map((id, i) => [id, i])),
              meta: { mode: 'exact' },
              capped: false,
            }),
        };
        const requests: ListingRequest[] = [
          ['relevance', { page: '1', limit: '3', facets: '1' }],
          ['relevance p2', { page: '2', limit: '3', facets: '1' }],
          ['relevance in stock', { page: '1', limit: '50', in_stock: '1' }],
          ['limit', { limit: '4', in_stock: '1' }],
          ['price', { page: '1', limit: '50', facets: '1', sort: 'price_asc' }],
          ['name', { page: '1', limit: '50', facets: '1', sort: 'name' }],
          ['newest', { page: '1', limit: '50', facets: '1', sort: 'newest' }],
          [
            'collection',
            {
              page: '1',
              limit: '50',
              facets: '1',
              creator_category_id: store.collections.new,
            },
          ],
        ].map(([name, filters]) => ({
          name: name as string,
          filters: { ...(filters as object), search: 'anything' },
        }));
        for (const req of requests) {
          const key = `${store.slug} | ${req.name}`;
          const calls: PortCalls = { list: 0, answered: 0, declined: 0 };
          const memory = buildListingServices(prisma, undefined, searchPort);
          const indexed = buildListingServices(
            prisma,
            countingPort(calls),
            searchPort,
          );
          const want = plain(await runListing(memory, store.slug, req));
          const got = plain(await runListing(indexed, store.slug, req));
          if (calls.answered !== 1)
            problems.push(
              `${key}: the index did not answer (${JSON.stringify(calls)})`,
            );
          indexedAnswers += calls.answered;
          try {
            expect(sortChildRows(normalize(got, want, req))).toEqual(
              sortChildRows(normalize(want, want, req)),
            );
            const items = Array.isArray(want) ? want : (want as Row).items;
            expect((items as Row[]).length).toBeGreaterThan(0);
            if (!Array.isArray(want))
              expect((want as Row).search_meta).toEqual({ mode: 'exact' });
          } catch (e) {
            problems.push(`${key}: ${(e as Error).message.slice(0, 1500)}`);
          }
        }
      } finally {
        await prisma.storeApp.deleteMany({
          where: { store_id: store.storeId, app_key: 'smart_search' },
        });
      }
    }
    expect(problems).toEqual([]);
    expect(indexedAnswers).toBeGreaterThan(10);
  });
});
