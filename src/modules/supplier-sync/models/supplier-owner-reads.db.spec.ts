/*
 * The raw statements of the models and categories screens on a real
 * database (PHASE2-DESIGN 17): the effective state of a model computed in
 * SQL must agree with effectiveModelState (apply/apply.types.ts), the
 * search and the paging must hold, and the model count per supplier
 * category must be the count of the ledger. The memory doubles of the unit
 * specs answer these statements themselves, so only this spec runs the SQL.
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database (see listing-index/testing/loadtest-db.mockspec.ts), with the
 * migrations applied (20261216120000_supplier_sync_apply included). Run
 * with --runInBand. Every row is written under a store id made for this
 * run and removed afterwards (the connection row cascades to its ledger).
 * No shop table is written.
 */
import { randomUUID } from 'crypto';
import type { PrismaClient } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import { effectiveModelState, readApplied } from '../apply/apply.types';
import { SupplierCategoriesService } from '../categories/supplier-categories.service';
import type { SupplierConnectionService } from '../connection/supplier-connection.service';
import { ConnectorRegistry } from '../connectors/connector-registry';
import {
  listingDbSpecsEnabled,
  openGuardedPrisma,
  type QueryLog,
} from '../listing-index/testing/loadtest-db.mockspec';
import { CONNECTION_VIEW_SELECT } from '../supplier-sync.views';
import { SupplierModelsService } from './supplier-models.service';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(120_000);

const product = (extra: object = {}) => ({
  text_lang: 'en-GB',
  fields: {},
  status: 'DRAFT',
  status_before_archive: null,
  archived: null,
  option_names: { color: 'Colour', size: 'Size' },
  option_values: { color: {}, size: {} },
  links: [],
  links_dropped: [],
  image_mode: 'none',
  no_active_runs: [],
  translated: false,
  ...extra,
});

/** Every shape of `state` / `applied` the reader of the stored state knows. */
const CASES: { code: string; state: string; applied: unknown }[] = [
  { code: 'AA0001', state: 'ACTIVE', applied: null },
  { code: 'AA0002', state: 'MISSING', applied: null },
  { code: 'AA0003', state: 'ARCHIVED', applied: null },
  { code: 'AA0004', state: 'EXCLUDED', applied: null },
  { code: 'AA0005', state: 'ACTIVE', applied: { v: 1, product: product() } },
  {
    code: 'AB0006',
    state: 'ACTIVE',
    applied: {
      v: 1,
      excluded: { reason: 'owner', run_id: null },
      product: null,
    },
  },
  {
    code: 'AB0007',
    state: 'MISSING',
    applied: {
      v: 1,
      excluded: { reason: 'product_deleted', run_id: 'r' },
      product: product(),
    },
  },
  {
    code: 'AB0008',
    state: 'ACTIVE',
    applied: {
      v: 1,
      product: product({
        status: 'ARCHIVED',
        archived: { reason: 'missing', run_id: 'run-9' },
      }),
    },
  },
  // An exclusion wins over an archive.
  {
    code: 'AB0009',
    state: 'ARCHIVED',
    applied: {
      v: 1,
      excluded: { reason: 'owner', run_id: null },
      product: product({ archived: { reason: 'missing', run_id: 'run-9' } }),
    },
  },
  // Unreadable marks are no marks: another version, a null mark, an
  // archive without a run, a product the reader cannot read.
  {
    code: 'AC0010',
    state: 'ACTIVE',
    applied: { v: 2, excluded: { reason: 'owner' }, product: null },
  },
  {
    code: 'AC0011',
    state: 'MISSING',
    applied: { v: 1, excluded: null, product: null },
  },
  {
    code: 'AC0012',
    state: 'ACTIVE',
    applied: {
      v: 1,
      product: product({ archived: { reason: 'missing', run_id: '' } }),
    },
  },
  {
    code: 'AC0013',
    state: 'ACTIVE',
    applied: {
      v: 1,
      product: { archived: { reason: 'missing', run_id: 'run-9' } },
    },
  },
  { code: 'AC0014', state: 'ACTIVE', applied: [] },
  { code: 'A%0015', state: 'ACTIVE', applied: 'text' },
];

describeDb('owner reads of the import writer on a real database', () => {
  let prisma: PrismaClient;
  let log: QueryLog;
  let models: SupplierModelsService;
  let categories: SupplierCategoriesService;
  const storeId = `owner-reads-${randomUUID()}`;
  const otherStore = `owner-reads-${randomUUID()}`;
  let connectionId: string;

  const expected = (c: (typeof CASES)[number]) =>
    effectiveModelState(c.state, readApplied(c.applied));

  beforeAll(async () => {
    ({ prisma, log } = await openGuardedPrisma());
    const connect = async (store: string) =>
      (
        await prisma.supplierConnection.create({
          data: {
            store_id: store,
            connector_key: 'roly',
            status: 'ACTIVE',
            config: { source_langs: ['en-GB'] },
          },
        })
      ).id;
    connectionId = await connect(storeId);
    const otherConnection = await connect(otherStore);
    const model = (
      connection: string,
      store: string,
      c: (typeof CASES)[number],
      i: number,
    ) => ({
      connection_id: connection,
      store_id: store,
      supplier_code: c.code,
      model_id: String(7000 + i),
      origin: 'roly',
      source_hash: 'h'.repeat(64),
      state: c.state,
      variant_count: i,
      raw: {
        text: {
          'en-GB': { title_src: `Name ${c.code} ${'x'.repeat(300)}` },
        },
        // Not every stored payload holds a list.
        category_ids: i % 5 === 0 ? null : i % 2 === 0 ? ['10', '20'] : ['10'],
      },
      ...(c.applied === null ? {} : { applied: c.applied as object }),
    });
    await prisma.supplierModel.createMany({
      data: [
        ...CASES.map((c, i) => model(connectionId, storeId, c, i)),
        // The other store's ledger must never be counted or listed.
        ...CASES.slice(0, 4).map((c, i) =>
          model(otherConnection, otherStore, c, i),
        ),
      ],
    });
    await prisma.supplierCategoryMap.createMany({
      data: [
        { id: '10', parent: null, sort: 1 },
        { id: '20', parent: '10', sort: 1 },
        { id: '30', parent: '20', sort: 1 },
      ].map((c) => ({
        connection_id: connectionId,
        store_id: storeId,
        supplier_cat_id: c.id,
        parent_cat_id: c.parent,
        name_src: { 'en-GB': `Category ${c.id}` },
        sort_order: c.sort,
        source_hash: 'h'.repeat(64),
      })),
    });
    // The services under test on the real client; the connection service
    // is reduced to its two reads (the store rows do not exist here).
    const connections = {
      assertIndependent: () => Promise.resolve(),
      findRow: (store: string) =>
        prisma.supplierConnection.findFirst({
          where: { store_id: store },
          select: CONNECTION_VIEW_SELECT,
        }),
    } as unknown as SupplierConnectionService;
    const registry = new ConnectorRegistry();
    const service = prisma as unknown as PrismaService;
    models = new SupplierModelsService(service, connections, registry);
    categories = new SupplierCategoriesService(service, connections, registry);
  });

  afterAll(async () => {
    if (prisma) {
      await prisma.supplierConnection.deleteMany({
        where: { store_id: { in: [storeId, otherStore] } },
      });
      await prisma.$disconnect();
    }
  });

  it('computes the same state in SQL as the reader of the stored state', async () => {
    const all = await models.list(storeId, { limit: 100 });
    expect(all.total).toBe(CASES.length);
    expect(Object.fromEntries(all.items.map((i) => [i.code, i.state]))).toEqual(
      Object.fromEntries(CASES.map((c) => [c.code, expected(c)])),
    );
    const counts: Record<string, number> = {
      ACTIVE: 0,
      MISSING: 0,
      ARCHIVED: 0,
      EXCLUDED: 0,
    };
    for (const c of CASES) counts[expected(c)] += 1;
    expect(all.by_state).toEqual(counts);
    // The filter of every state returns exactly the models of that state.
    for (const state of Object.keys(counts)) {
      const page = await models.list(storeId, { state, limit: 100 });
      expect(page.total).toBe(counts[state]);
      expect(page.items.map((i) => i.code).sort()).toEqual(
        CASES.filter((c) => expected(c) === state)
          .map((c) => c.code)
          .sort(),
      );
    }
  });

  it('searches, pages and cuts the name in SQL', async () => {
    const ab = await models.list(storeId, { q: 'ab' });
    expect(ab.items.map((i) => i.code)).toEqual([
      'AB0006',
      'AB0007',
      'AB0008',
      'AB0009',
    ]);
    expect(ab.total).toBe(4);
    // By the start of the model id; a wildcard is taken literally.
    expect((await models.list(storeId, { q: '7003' })).items).toHaveLength(1);
    expect(
      (await models.list(storeId, { q: 'a%' })).items.map((i) => i.code),
    ).toEqual(['A%0015']);
    expect((await models.list(storeId, { q: '_' })).total).toBe(0);
    const both = await models.list(storeId, { q: 'AB', state: 'EXCLUDED' });
    expect(both.items.map((i) => i.code)).toEqual([
      'AB0006',
      'AB0007',
      'AB0009',
    ]);
    const page = await models.list(storeId, { page: 2, limit: 4 });
    expect(page).toMatchObject({ total: CASES.length, page: 2, limit: 4 });
    expect(page.items.map((i) => i.code)).toEqual(
      CASES.map((c) => c.code)
        .sort()
        .slice(4, 8),
    );
    expect(page.items[0].name).toHaveLength(200);
    expect(page.items[0].name).toMatch(/^Name /);
    expect(page.items[0].last_seen_at).toBeInstanceOf(Date);
  });

  it('sends read statements only, on the own tables, without a cost column', async () => {
    log.take();
    await models.list(storeId, { q: 'A', state: 'ACTIVE' });
    await categories.list(storeId);
    const statements = log.take();
    expect(statements.length).toBeGreaterThanOrEqual(4);
    for (const sql of statements) {
      expect(sql).toMatch(/^\s*SELECT/i);
      expect(sql).not.toMatch(
        /cost_amount|price_base_amount|price_detail|"ean"/,
      );
      expect(sql).not.toMatch(/credentials_enc/);
      const tables = [
        ...sql.matchAll(
          /(?:FROM|JOIN)\s+"public"\."(\w+)"|(?:FROM|JOIN)\s+"(\w+)"/g,
        ),
      ]
        .map((m) => m[1] ?? m[2])
        .filter((t) => t !== 'public');
      for (const table of tables) {
        expect(table).toMatch(/^Supplier(Model|CategoryMap|Connection)$/);
      }
    }
  });

  it('counts the ledger models of each supplier category of the own store', async () => {
    const answer = await categories.list(storeId);
    const want = { '10': 0, '20': 0 };
    CASES.forEach((_, i) => {
      if (i % 5 === 0) return;
      want['10'] += 1;
      if (i % 2 === 0) want['20'] += 1;
    });
    expect(
      answer.items.map((i) => [i.id, i.depth, i.model_count, i.mode]),
    ).toEqual([
      ['10', 0, want['10'], 'AUTO'],
      ['20', 1, want['20'], 'AUTO'],
      ['30', 2, 0, 'AUTO'],
    ]);
    expect(await categories.list(otherStore)).toEqual({ items: [], total: 0 });
  });
});
