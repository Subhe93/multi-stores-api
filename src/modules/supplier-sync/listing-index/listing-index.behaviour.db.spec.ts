/*
 * Behaviour of the listing index on a real database (plans/namez-business/
 * LISTING-FIX-DESIGN.md, tests B1, B2, B3, B4, B5 and B7).
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database (see testing/loadtest-db.mockspec.ts). It (re)creates one edge
 * store of its own there (`nb-idx-b`) and changes nothing else.
 */
import type { PrismaClient } from '@prisma/client';
import type { ListingIndexPort } from '../../../common/ports/listing-index.port';
import { compareName, titleFor } from '../../storefront/product-list-query';
import {
  listingDbSpecsEnabled,
  openGuardedPrisma,
} from './testing/loadtest-db.mockspec';
import {
  deleteEdgeStore,
  enableEdgeApp,
  seedEdgeStore,
  type EdgeStore,
} from './testing/edge-store.mockspec';
import {
  buildListingServices,
  runListing,
} from './testing/listing-harness.mockspec';
import {
  listingPortFactory,
  rebuildServiceOf,
} from './testing/listing-port.mockspec';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(300_000);

const SLUG = 'nb-idx-b';
const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Page {
  items: { id: string }[];
  total: number;
  facets?: Record<string, unknown>;
}

describeDb('listing index behaviour', () => {
  let prisma: PrismaClient;
  let store: EdgeStore;

  const services = () => buildListingServices(prisma, listingPortFactory);
  const rebuild = () => rebuildServiceOf(buildListingServices(prisma));
  const list = async (filters: Record<string, unknown>, market?: string) =>
    plain(
      await runListing(services(), SLUG, { name: 'x', filters, market }),
    ) as Page;
  /** The index rows of the store, without the columns a run stamps. */
  const dump = async () => {
    const id = store.storeId;
    const strip = (rows: Record<string, unknown>[]) =>
      rows.map(({ build_id: _b, indexed_at: _i, ...rest }) => rest);
    return plain({
      items: strip(
        await prisma.supplierListingItem.findMany({
          where: { store_id: id },
          orderBy: { product_id: 'asc' },
        }),
      ),
      prices: strip(
        await prisma.supplierListingPrice.findMany({
          where: { store_id: id },
          orderBy: [{ product_id: 'asc' }, { market_key: 'asc' }],
        }),
      ),
      titles: await prisma.supplierListingTitle.findMany({
        where: { store_id: id },
        orderBy: [{ product_id: 'asc' }, { locale: 'asc' }],
      }),
      labels: await prisma.supplierListingFacetValue.findMany({
        where: { store_id: id },
        orderBy: [{ dim: 'asc' }, { key: 'asc' }, { locale: 'asc' }],
      }),
    });
  };

  beforeAll(async () => {
    ({ prisma } = await openGuardedPrisma());
    await deleteEdgeStore(prisma, SLUG);
    store = await seedEdgeStore(prisma, { slug: SLUG, markets: true });
    await enableEdgeApp(prisma, store.storeId, 'supplier_sync');
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it('B7: the migration created the five tables and their indexes', async () => {
    const tables = await prisma.$queryRawUnsafe<{ tablename: string }[]>(
      `select tablename from pg_tables where schemaname = 'public' and tablename like 'SupplierListing%' order by 1`,
    );
    expect(tables.map((t) => t.tablename)).toEqual([
      'SupplierListingFacetValue',
      'SupplierListingItem',
      'SupplierListingPrice',
      'SupplierListingState',
      'SupplierListingTitle',
    ]);
    const indexes = await prisma.$queryRawUnsafe<{ indexname: string }[]>(
      `select indexname from pg_indexes where schemaname = 'public' and tablename like 'SupplierListing%' order by 1`,
    );
    expect(indexes.map((i) => i.indexname)).toEqual([
      'SupplierListingFacetValue_pkey',
      'SupplierListingItem_pkey',
      'SupplierListingItem_store_id_idx',
      'SupplierListingPrice_pkey',
      'SupplierListingPrice_store_id_market_key_idx',
      'SupplierListingState_pkey',
      'SupplierListingTitle_pkey',
      'SupplierListingTitle_store_id_locale_idx',
    ]);
    // No foreign key reaches an existing table.
    const fks = await prisma.$queryRawUnsafe<{ src: string; dst: string }[]>(
      `select c.conrelid::regclass::text as src, c.confrelid::regclass::text as dst
       from pg_constraint c where c.contype = 'f'
         and (c.conrelid::regclass::text like '%SupplierListing%' or c.confrelid::regclass::text like '%SupplierListing%')
       order by 1`,
    );
    expect(fks).toEqual([
      { src: '"SupplierListingPrice"', dst: '"SupplierListingItem"' },
      { src: '"SupplierListingTitle"', dst: '"SupplierListingItem"' },
    ]);
  });

  it('B3: without an index, and while it is BUILDING, the in-memory path answers', async () => {
    const filters = { page: '1', limit: '50', facets: '1', locale: 'sv' };
    const want = plain(
      await runListing(buildListingServices(prisma), SLUG, {
        name: 'x',
        filters,
      }),
    );
    // No state row at all.
    expect(
      await prisma.supplierListingState.findUnique({
        where: { store_id: store.storeId },
      }),
    ).toBeNull();
    expect(await list(filters)).toEqual(want);
    // A state row that is not READY.
    await prisma.supplierListingState.create({
      data: { store_id: store.storeId, status: 'BUILDING' },
    });
    expect(await list(filters)).toEqual(want);
  });

  it('B1: a rebuild lists every published product, is idempotent, and ends READY', async () => {
    const first = await rebuild().rebuildStore(store.storeId);
    const published = await prisma.product.count({
      where: { creator_id: store.creatorId, status: 'PUBLISHED' },
    });
    expect(first.products).toBe(published);
    expect(first.removed).toBe(0);
    expect(first.markets.sort()).toEqual(
      [
        'base',
        store.markets.default,
        store.markets.eu,
        store.markets.fx,
      ].sort(),
    );
    const state = await prisma.supplierListingState.findUnique({
      where: { store_id: store.storeId },
    });
    expect(state).toMatchObject({
      status: 'READY',
      product_count: published,
      ranks_dirty: false,
      last_error: null,
    });
    expect(state!.locales).toEqual(expect.arrayContaining(['', 'sv', 'en']));
    const a = await dump();
    expect(a.items).toHaveLength(published);
    expect(a.prices).toHaveLength(published * 4);
    const second = await rebuild().rebuildStore(store.storeId);
    expect(second.products).toBe(published);
    expect(second.removed).toBe(0);
    expect(await dump()).toEqual(a);
  });

  it('B1: the stored name ranks are the order of compareName, per locale', async () => {
    const products = await prisma.product.findMany({
      where: { creator_id: store.creatorId, status: 'PUBLISHED' },
      select: {
        id: true,
        created_at: true,
        translations: { select: { locale: true, title: true } },
      },
    });
    for (const locale of ['sv', 'en', '']) {
      const want = products
        .map((p) => ({
          kind: 'p' as const,
          id: p.id,
          created_at: p.created_at,
          price: 0,
          title: titleFor(p.translations, locale || undefined),
        }))
        .sort(compareName(locale || undefined))
        .map((k) => k.id);
      const got = await prisma.supplierListingTitle.findMany({
        where: { store_id: store.storeId, locale },
        orderBy: { name_rank: 'asc' },
        select: { product_id: true, name_rank: true },
      });
      expect(got.map((r) => r.product_id)).toEqual(want);
      expect(got.map((r) => r.name_rank)).toEqual(want.map((_, i) => i));
    }
  });

  it('B1: rebuildProducts writes the rows a full rebuild writes', async () => {
    const full = await dump();
    const ids = [store.products.p01, store.products.p02, store.products.p03];
    // Damage the rows of three products, then re-index only those.
    await prisma.supplierListingItem.updateMany({
      where: { product_id: { in: ids } },
      data: { color_keys: ['wrong'], in_stock: false, link_ids: [] },
    });
    await prisma.supplierListingPrice.updateMany({
      where: { product_id: { in: ids } },
      data: { price: 1, hidden: true },
    });
    await prisma.supplierListingTitle.updateMany({
      where: { product_id: { in: ids } },
      data: { title: 'wrong', sort_title: 'wrong' },
    });
    const r = await rebuild().rebuildProducts(store.storeId, ids);
    expect(r).toEqual({ indexed: 3, removed: 0 });
    const state = await prisma.supplierListingState.findUnique({
      where: { store_id: store.storeId },
    });
    expect(state!.ranks_dirty).toBe(true);
    await rebuild().refreshRanks(store.storeId);
    expect(await dump()).toEqual(full);
    expect(
      (await prisma.supplierListingState.findUnique({
        where: { store_id: store.storeId },
      }))!.ranks_dirty,
    ).toBe(false);
  });

  it('B5: the unpaged list is capped by the store setting, in the order of the full list', async () => {
    const full = plain(
      await runListing(buildListingServices(prisma), SLUG, {
        name: 'x',
        filters: { limit: '100' },
      }),
    ) as { id: string }[];
    expect(full.length).toBeGreaterThan(5);
    // Default cap (100): the whole small catalog.
    expect(((await list({})) as unknown as unknown[]).length).toBe(full.length);
    await enableEdgeApp(prisma, store.storeId, 'supplier_sync', {
      listing_unpaged_cap: 4,
    });
    const capped = (await list({})) as unknown as { id: string }[];
    expect(Array.isArray(capped)).toBe(true);
    expect(capped.map((x) => x.id)).toEqual(full.slice(0, 4).map((x) => x.id));
    const filtered = (await list({ in_stock: '1' })) as unknown as {
      id: string;
    }[];
    expect(filtered.length).toBe(4);
    // A named window is not capped.
    expect(((await list({ limit: '9' })) as unknown as unknown[]).length).toBe(
      9,
    );
    await enableEdgeApp(prisma, store.storeId, 'supplier_sync');
  });

  it('B4: a changed market rate answers from the old rows and starts one background reprice', async () => {
    const s = services();
    const port = listingPortFactory(s) as ListingIndexPort;
    const spy = jest.spyOn(
      (
        port as unknown as {
          rebuild: { rebuildPrices: (...a: unknown[]) => Promise<unknown> };
        }
      ).rebuild,
      'rebuildPrices',
    );
    const storefront = buildListingServices(prisma, () => port).storefront;
    const ask = async () =>
      plain(
        await storefront.getProducts(
          SLUG,
          { page: '1', limit: '50', sort: 'price_asc', facets: '1' },
          'eu',
        ),
      ) as unknown as Page & { items: { id: string; base_price: number }[] };
    const before = await ask();
    expect(spy).not.toHaveBeenCalled();
    const facetPrice = before.facets!.price;

    await prisma.market.update({
      where: { id: store.markets.eu },
      data: {
        price_rule: {
          mode: 'convert',
          source: 'manual',
          rate: 0.5,
          rounding: { ending: '.99' },
        },
      },
    });
    // Fresh services: the market cache of the first ones holds the old rate.
    const s2 = services();
    const port2 = listingPortFactory(s2) as ListingIndexPort;
    const rebuildSvc = (
      port2 as unknown as {
        rebuild: { rebuildPrices: (...a: unknown[]) => Promise<unknown> };
      }
    ).rebuild;
    const spy2 = jest.spyOn(rebuildSvc, 'rebuildPrices');
    const storefront2 = buildListingServices(prisma, () => port2).storefront;
    const ask2 = async () =>
      plain(
        await storefront2.getProducts(
          SLUG,
          { page: '1', limit: '50', sort: 'price_asc', facets: '1' },
          'eu',
        ),
      ) as unknown as Page & { items: { id: string; base_price: number }[] };
    const [stale, stale2] = await Promise.all([ask2(), ask2()]);
    // Filter data is still the old one (same order, same price facet)…
    expect(stale.items.map((x) => x.id)).toEqual(before.items.map((x) => x.id));
    expect(stale.facets!.price).toEqual(facetPrice);
    expect(stale2.total).toBe(before.total);
    // …and exactly one reprice of that market was started.
    expect(spy2).toHaveBeenCalledTimes(1);
    expect(spy2).toHaveBeenCalledWith(store.storeId, store.markets.eu);
    await spy2.mock.results[0].value;
    await wait(50);
    const fresh = await ask2();
    expect(fresh.facets!.price).not.toEqual(facetPrice);
    expect(spy2).toHaveBeenCalledTimes(1);
    // The refreshed rows agree with the in-memory listing again.
    const want = plain(
      await buildListingServices(prisma).storefront.getProducts(
        SLUG,
        { page: '1', limit: '50', sort: 'price_asc', facets: '1' },
        'eu',
      ),
    );
    expect(fresh).toEqual(want);

    await prisma.market.update({
      where: { id: store.markets.eu },
      data: {
        price_rule: {
          mode: 'convert',
          source: 'manual',
          rate: 0.09,
          rounding: { ending: '.99' },
        },
      },
    });
    await rebuild().rebuildPrices(store.storeId, store.markets.eu);
    spy.mockRestore();
  });

  it('B2: an edit after the rebuild is not seen by the filters; an unpublished product is dropped at hydration; the sweep removes it', async () => {
    const filters = { page: '1', limit: '50', facets: '1', locale: 'sv' };
    const before = await list(filters);
    const victim = store.products.p02;
    expect(before.items.map((x) => x.id)).toContain(victim);

    await prisma.product.update({
      where: { id: victim },
      data: { status: 'DRAFT' },
    });
    const stale = await list(filters);
    // Dropped from the page, still counted (documented difference 2).
    expect(stale.items.map((x) => x.id)).toEqual(
      before.items.map((x) => x.id).filter((id) => id !== victim),
    );
    expect(stale.total).toBe(before.total);
    expect(stale.facets).toEqual(before.facets);

    // rebuildProducts of an id that is no longer listed removes its rows.
    const r = await rebuild().rebuildProducts(store.storeId, [victim]);
    expect(r).toEqual({ indexed: 0, removed: 1 });
    expect(
      await prisma.supplierListingPrice.count({
        where: { product_id: victim },
      }),
    ).toBe(0);
    expect(
      await prisma.supplierListingTitle.count({
        where: { product_id: victim },
      }),
    ).toBe(0);
    const after = await list(filters);
    expect(after.total).toBe(before.total - 1);

    // Sweep of a full rebuild: unpublish another one, rebuild the store.
    const second = store.products.p03;
    await prisma.product.update({
      where: { id: second },
      data: { status: 'DRAFT' },
    });
    const result = await rebuild().rebuildStore(store.storeId);
    expect(result.removed).toBe(1);
    expect(
      await prisma.supplierListingItem.count({ where: { product_id: second } }),
    ).toBe(0);
    const want = plain(
      await runListing(buildListingServices(prisma), SLUG, {
        name: 'x',
        filters,
      }),
    );
    expect(await list(filters)).toEqual(want);
  });

  it('R1: a locale that only part of the index has titles for is not published; name sort falls back to the ranks without a locale', async () => {
    const one = store.products.p05;
    await prisma.productTranslation.deleteMany({
      where: { product_id: one, locale: 'fi' },
    });
    const src = await prisma.productTranslation.findFirstOrThrow({
      where: { product_id: one },
      orderBy: { locale: 'asc' },
    });
    await prisma.productTranslation.create({
      data: {
        ...(src as unknown as Record<string, unknown>),
        id: `${src.id}-fi`,
        locale: 'fi',
        title: 'Aaa finsk titel',
        slug: `${src.slug}-fi`,
      } as never,
    });
    await rebuild().rebuildProducts(store.storeId, [one]);
    await rebuild().refreshRanks(store.storeId);
    const partial = await prisma.supplierListingState.findUniqueOrThrow({
      where: { store_id: store.storeId },
    });
    expect(partial.locales).not.toContain('fi');
    expect(partial.locales).toContain('');
    expect(
      await prisma.supplierListingTitle.count({
        where: { store_id: store.storeId, locale: 'fi' },
      }),
    ).toBe(1);
    const sorted = {
      page: '1',
      limit: '50',
      sort: 'name',
      in_stock: '0',
      facets: '1',
    };
    const noLocale = await list(sorted);
    const fi = await list({ ...sorted, locale: 'fi' });
    // Not "the one product with a Finnish row first, the rest by date".
    expect(fi.items.map((x) => x.id)).toEqual(noLocale.items.map((x) => x.id));

    // A full rebuild completes the locale: published, and the order is the
    // in-memory one again.
    await rebuild().rebuildStore(store.storeId);
    const full = await prisma.supplierListingState.findUniqueOrThrow({
      where: { store_id: store.storeId },
    });
    expect(full.locales).toContain('fi');
    const want = plain(
      await runListing(buildListingServices(prisma), SLUG, {
        name: 'x',
        filters: { ...sorted, locale: 'fi' },
      }),
    ) as Page;
    expect(
      (await list({ ...sorted, locale: 'fi' })).items.map((x) => x.id),
    ).toEqual(want.items.map((x) => x.id));
  });

  it('R2: rows a product rebuild writes while a full rebuild runs survive its sweep', async () => {
    const one = store.products.p06;
    const full = rebuild();
    const other = rebuild();
    const inner = full as unknown as {
      writeBatch: (...args: unknown[]) => Promise<void>;
    };
    const writeBatch = inner.writeBatch.bind(full) as (
      ...args: unknown[]
    ) => Promise<void>;
    let raced = false;
    inner.writeBatch = async (...args: unknown[]) => {
      await writeBatch(...args);
      if (raced) return;
      raced = true;
      // The walk is past the product: another writer (a sync batch in
      // another process) re-indexes it with the previous build id.
      await other.rebuildProducts(store.storeId, [one]);
    };
    const result = await full.rebuildStore(store.storeId);
    expect(raced).toBe(true);
    const row = await prisma.supplierListingItem.findUnique({
      where: { product_id: one },
      select: { build_id: true },
    });
    expect(row).not.toBeNull();
    expect(row!.build_id).not.toBe(result.buildId);
    expect(result.removed).toBe(0);
    // The next run adopts the row.
    const next = await rebuild().rebuildStore(store.storeId);
    expect(next.removed).toBe(0);
    expect(
      (await prisma.supplierListingItem.findUnique({
        where: { product_id: one },
        select: { build_id: true },
      }))!.build_id,
    ).toBe(next.buildId);
  });

  it('R3: a NUL character in a facet value matches nothing instead of failing', async () => {
    for (const filters of [
      { page: '1', limit: '50', facets: '1', color: 'a\u0000b' },
      {
        page: '1',
        limit: '50',
        facets: '1',
        size: 'a\u0000b',
        color: 'a\u0000b',
      },
      { page: '1', limit: '50', facets: '1', type: '\u0000' },
    ]) {
      const want = plain(
        await runListing(buildListingServices(prisma), SLUG, {
          name: 'x',
          filters,
        }),
      ) as Page;
      const got = await list(filters);
      expect(got.total).toBe(0);
      expect(got).toEqual(want);
    }
  });
});
