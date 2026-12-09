import { SupplierConnectionService } from '../connection/supplier-connection.service';
import { ConnectorRegistry } from '../connectors/connector-registry';
import { MemoryPrisma } from '../testing/memory-prisma.mockspec';
import {
  emptyShop,
  ownerPrisma,
  type OwnerShop,
} from '../testing/owner-memory.mockspec';
import {
  allStrings,
  expectNoSecrets,
} from '../testing/supplier-harness.mockspec';
import { likePrefix, SupplierModelsService } from './supplier-models.service';

const STORE = 'store-a';
const OTHER = 'store-b';
const CREATOR = 'creator-a';

async function failure(
  p: Promise<unknown>,
): Promise<{ status: number; code: string }> {
  try {
    await p;
  } catch (e) {
    const err = e as { getStatus(): number; getResponse(): { code: string } };
    return { status: err.getStatus(), code: err.getResponse().code };
  }
  throw new Error('expected a rejection');
}

/** What the import stores after it wrote a product. */
const appliedProduct = (extra: object = {}) => ({
  text_lang: 'en-GB',
  fields: { title: 'h-title', description: 'h-desc', brand: 'h-brand' },
  status: 'DRAFT',
  status_before_archive: null,
  archived: null,
  option_names: { color: 'Colour', size: 'Size' },
  option_values: { color: { '01': 'White' }, size: { '03': 'M' } },
  links: ['col-1'],
  links_dropped: [],
  image_mode: 'none',
  no_active_runs: [],
  translated: false,
  ...extra,
});

describe('SupplierModelsService', () => {
  let db: MemoryPrisma;
  let shop: OwnerShop;
  let service: SupplierModelsService;
  let conn: string;
  let otherConn: string;

  const addModel = async (
    code: string,
    data: Record<string, unknown> = {},
    connection = conn,
    store = STORE,
  ) =>
    db.supplierModel.create({
      data: {
        connection_id: connection,
        store_id: store,
        supplier_code: code,
        model_id: code.replace(/\D/g, ''),
        origin: 'roly',
        variant_count: 12,
        raw: {
          text: {
            'en-GB': { title_src: `Name of ${code}`, description: 'd' },
          },
          category_ids: ['10'],
        },
        last_seen_at: new Date('2026-12-01T10:00:00Z'),
        ...data,
      },
    });
  const modelRow = (code: string, connection = conn) =>
    db.supplierModel.rows.find(
      (r) => r.supplier_code === code && r.connection_id === connection,
    )!;

  beforeEach(async () => {
    db = new MemoryPrisma();
    shop = emptyShop();
    const stores = db.stores as Map<string, Record<string, string>>;
    stores.set(STORE, { store_type: 'INDEPENDENT', creator_id: CREATOR });
    stores.set(OTHER, { store_type: 'INDEPENDENT', creator_id: 'creator-b' });
    stores.set('store-creator', { store_type: 'CREATOR' });
    const prisma = ownerPrisma(db, shop);
    const registry = new ConnectorRegistry();
    const connections = new SupplierConnectionService(
      prisma,
      null as never,
      null as never,
      null as never,
      registry,
    );
    service = new SupplierModelsService(prisma, connections, registry);
    const add = async (store: string) =>
      (
        await db.supplierConnection.create({
          data: {
            store_id: store,
            connector_key: 'roly',
            status: 'ACTIVE',
            config: { source_langs: ['en-GB'] },
          },
        })
      ).id as string;
    conn = await add(STORE);
    otherConn = await add(OTHER);
  });

  describe('list', () => {
    beforeEach(async () => {
      await addModel('CA6554', {
        product_id: 'prod-1',
        applied: { v: 1, product: appliedProduct() },
        locks: {
          title: { at: '2026-12-02T08:00:00.000Z', run_id: 'run-3' },
          status: { at: '2026-12-03T08:00:00.000Z', run_id: 'run-4' },
        },
        last_apply_action: 'UPDATE',
        last_apply_run_id: 'run-4',
        applied_at: new Date('2026-12-03T08:00:00Z'),
      });
      await addModel('CA6627', { state: 'MISSING', missing_count: 1 });
      // Excluded by the owner; a later fetch wrote the column back to ACTIVE.
      await addModel('PA0410', {
        state: 'ACTIVE',
        applied: {
          v: 1,
          excluded: { reason: 'owner', run_id: null },
          product: null,
        },
      });
      // Archived by the import.
      await addModel('PO0401', {
        state: 'ACTIVE',
        product_id: 'prod-2',
        applied: {
          v: 1,
          product: appliedProduct({
            status: 'ARCHIVED',
            status_before_archive: 'PUBLISHED',
            archived: { reason: 'missing', run_id: 'run-9' },
          }),
        },
      });
      // Its product was deleted by the owner.
      await addModel('SU1018', {
        state: 'EXCLUDED',
        product_id: 'prod-gone',
        applied: {
          v: 1,
          excluded: { reason: 'product_deleted', run_id: 'run-5' },
          product: appliedProduct(),
        },
      });
      await addModel('ZZ0001', {}, otherConn, OTHER);
      shop.products.set('prod-1', { creator_id: CREATOR, status: 'PUBLISHED' });
      shop.products.set('prod-2', { creator_id: CREATOR, status: 'ARCHIVED' });
    });

    it('lists the models of the own connection with state, product, locks and last action', async () => {
      const answer = await service.list(STORE, {});
      expect(answer).toMatchObject({ total: 5, page: 1, limit: 50 });
      expect(answer.by_state).toEqual({
        ACTIVE: 1,
        MISSING: 1,
        ARCHIVED: 1,
        EXCLUDED: 2,
      });
      expect(answer.items.map((i) => [i.code, i.state])).toEqual([
        ['CA6554', 'ACTIVE'],
        ['CA6627', 'MISSING'],
        ['PA0410', 'EXCLUDED'],
        ['PO0401', 'ARCHIVED'],
        ['SU1018', 'EXCLUDED'],
      ]);
      expect(answer.items[0]).toEqual({
        code: 'CA6554',
        model_id: '6554',
        brand: 'roly',
        name: 'Name of CA6554',
        state: 'ACTIVE',
        excluded_reason: null,
        variant_count: 12,
        missing_count: 0,
        product_id: 'prod-1',
        product_status: 'PUBLISHED',
        locks: [
          { field: 'title', at: '2026-12-02T08:00:00.000Z' },
          { field: 'status', at: '2026-12-03T08:00:00.000Z' },
        ],
        last_apply_action: 'UPDATE',
        last_apply_run_id: 'run-4',
        applied_at: new Date('2026-12-03T08:00:00Z'),
        last_seen_at: new Date('2026-12-01T10:00:00Z'),
      });
      expect(answer.items.map((i) => i.excluded_reason)).toEqual([
        null,
        null,
        'owner',
        null,
        'product_deleted',
      ]);
      // A product that no longer exists has no status.
      expect(answer.items[4]).toMatchObject({
        product_id: 'prod-gone',
        product_status: null,
      });
    });

    it('holds no cost, no price, no supplier address and no login (R14)', async () => {
      const answer = await service.list(STORE, {});
      expect(Object.keys(answer.items[0]).sort()).toEqual([
        'applied_at',
        'brand',
        'code',
        'excluded_reason',
        'last_apply_action',
        'last_apply_run_id',
        'last_seen_at',
        'locks',
        'missing_count',
        'model_id',
        'name',
        'product_id',
        'product_status',
        'state',
        'variant_count',
      ]);
      const text = allStrings(answer).join(' ');
      expect(text).not.toMatch(/cost|price|\bean\b|https?:|h-title/i);
      expectNoSecrets(answer);
      // The statements select no cost column and name the app's own table.
      for (const q of shop.raw) {
        expect(q.sql).not.toMatch(/cost|price|"ean"|credentials/i);
        expect(q.sql).toMatch(/FROM "SupplierModel" m/);
        expect(q.sql).not.toMatch(/"Product|"Store"|"Creator/);
      }
    });

    it('bounds every statement by the connection and the store', async () => {
      await service.list(STORE, { state: 'ACTIVE', q: 'ca' });
      expect(shop.raw).toHaveLength(3);
      for (const q of shop.raw) {
        expect(q.values).toContain(conn);
        expect(q.values).toContain(STORE);
        expect(q.sql).toMatch(/m\."connection_id" = \? AND m\."store_id" = \?/);
      }
      // The product read is scoped by the store's own creator.
      const products = shop.reads.filter((r) => r.call === 'product.findMany');
      expect(products).toHaveLength(1);
      expect(products[0].args).toMatchObject({
        where: { creator_id: CREATOR },
        select: { id: true, status: true },
      });
    });

    it('never shows the status of a product of another creator', async () => {
      shop.products.set('prod-1', { creator_id: 'creator-b', status: 'DRAFT' });
      const answer = await service.list(STORE, { q: 'CA6554' });
      expect(answer.items[0]).toMatchObject({
        product_id: 'prod-1',
        product_status: null,
      });
    });

    it('filters by the effective state, not by the column', async () => {
      const excluded = await service.list(STORE, { state: 'EXCLUDED' });
      expect(excluded.total).toBe(2);
      expect(excluded.items.map((i) => i.code)).toEqual(['PA0410', 'SU1018']);
      const active = await service.list(STORE, { state: 'ACTIVE' });
      expect(active.items.map((i) => i.code)).toEqual(['CA6554']);
      const archived = await service.list(STORE, { state: 'ARCHIVED' });
      expect(archived.items.map((i) => i.code)).toEqual(['PO0401']);
      // The tabs always count the whole connection.
      expect(archived.by_state).toEqual(excluded.by_state);
    });

    it('searches by the start of the model code or the model id, any case', async () => {
      expect(
        (await service.list(STORE, { q: 'ca' })).items.map((i) => i.code),
      ).toEqual(['CA6554', 'CA6627']);
      expect(
        (await service.list(STORE, { q: ' 0410 ' })).items.map((i) => i.code),
      ).toEqual(['PA0410']);
      expect(
        await service.list(STORE, { q: 'CA', state: 'MISSING' }),
      ).toMatchObject({ total: 1, items: [{ code: 'CA6627' }] });
      expect(await service.list(STORE, { q: 'nothing' })).toMatchObject({
        total: 0,
        items: [],
      });
      // Wildcards of the search text are taken literally.
      expect(likePrefix('50%_a\\b')).toBe('50\\%\\_a\\\\b%');
      expect((await service.list(STORE, { q: '%' })).total).toBe(0);
    });

    it('pages, with a bounded page size', async () => {
      const page2 = await service.list(STORE, { page: 2, limit: 2 });
      expect(page2).toMatchObject({ total: 5, page: 2, limit: 2 });
      expect(page2.items.map((i) => i.code)).toEqual(['PA0410', 'PO0401']);
      expect((await service.list(STORE, { limit: 5000 })).limit).toBe(100);
    });

    it('refuses an unknown state and a store that is not independent', async () => {
      expect(await failure(service.list(STORE, { state: 'DELETED' }))).toEqual({
        status: 400,
        code: 'SUPPLIER_MODELS_QUERY_INVALID',
      });
      expect(await failure(service.list('store-creator', {}))).toEqual({
        status: 403,
        code: 'SUPPLIER_SYNC_INDEPENDENT_ONLY',
      });
    });

    it('answers an empty list without a connection, and reads nothing', async () => {
      db.supplierConnection.rows = db.supplierConnection.rows.filter(
        (r) => r.id !== conn,
      );
      expect(await service.list(STORE, {})).toEqual({
        items: [],
        total: 0,
        page: 1,
        limit: 50,
        by_state: { ACTIVE: 0, MISSING: 0, ARCHIVED: 0, EXCLUDED: 0 },
      });
      expect(shop.raw).toEqual([]);
      expect(shop.reads).toEqual([]);
    });
  });

  describe('exclude and include', () => {
    it('excludes a model that was never imported: the mark is durable', async () => {
      await addModel('CA6554');
      const view = await service.exclude(STORE, 'CA6554');
      expect(view).toMatchObject({
        code: 'CA6554',
        name: 'Name of CA6554',
        state: 'EXCLUDED',
        excluded_reason: 'owner',
      });
      expect(modelRow('CA6554')).toMatchObject({
        state: 'EXCLUDED',
        applied: {
          v: 1,
          excluded: { reason: 'owner', run_id: null },
          product: null,
        },
      });
      // A fetch that sees the model writes the column back: still excluded.
      modelRow('CA6554').state = 'ACTIVE';
      expect((await service.list(STORE, {})).items[0].state).toBe('EXCLUDED');
    });

    it('keeps everything the import stored about the product', async () => {
      const product = appliedProduct();
      await addModel('CA6554', {
        product_id: 'prod-1',
        applied_hash: 'hash-1',
        applied: { v: 1, product, later_key: 'kept' },
      });
      shop.products.set('prod-1', { creator_id: CREATOR, status: 'PUBLISHED' });
      const view = await service.exclude(STORE, 'CA6554');
      expect(view).toMatchObject({
        state: 'EXCLUDED',
        product_id: 'prod-1',
        product_status: 'PUBLISHED',
      });
      expect(modelRow('CA6554')).toMatchObject({
        product_id: 'prod-1',
        applied_hash: 'hash-1',
        applied: {
          v: 1,
          product,
          later_key: 'kept',
          excluded: { reason: 'owner', run_id: null },
        },
      });
      // The API wrote the ledger row only: no shop table has a write fake.
      expect(shop.reads.map((r) => r.call)).toEqual(['product.findMany']);

      const back = await service.include(STORE, 'CA6554');
      expect(back).toMatchObject({ state: 'ACTIVE', excluded_reason: null });
      expect(modelRow('CA6554')).toMatchObject({
        state: 'ACTIVE',
        product_id: 'prod-1',
        applied_hash: 'hash-1',
        applied: { v: 1, product, later_key: 'kept', excluded: null },
      });
    });

    it('does not turn "its product was deleted" into the owner\'s choice', async () => {
      await addModel('SU1018', {
        state: 'EXCLUDED',
        product_id: 'prod-gone',
        applied: {
          v: 1,
          excluded: { reason: 'product_deleted', run_id: 'run-5' },
          product: appliedProduct(),
        },
      });
      const view = await service.exclude(STORE, 'SU1018');
      expect(view.excluded_reason).toBe('product_deleted');
    });

    it('"import again" after a deleted product drops the link to it', async () => {
      await addModel('SU1018', {
        state: 'ACTIVE',
        product_id: 'prod-gone',
        applied_hash: 'hash-1',
        applied: {
          v: 1,
          excluded: { reason: 'product_deleted', run_id: 'run-5' },
          product: appliedProduct(),
        },
        locks: { title: { at: '2026-12-02T08:00:00.000Z', run_id: 'run-3' } },
        last_apply_action: 'SKIP',
      });
      const view = await service.include(STORE, 'SU1018');
      expect(view).toMatchObject({
        state: 'ACTIVE',
        excluded_reason: null,
        product_id: null,
        product_status: null,
        locks: [],
        // What the last run did stays on the row.
        last_apply_action: 'SKIP',
      });
      expect(modelRow('SU1018')).toMatchObject({
        product_id: null,
        applied_hash: null,
        locks: null,
        applied: { v: 1, excluded: null, product: null },
      });
    });

    it('including a model the supplier no longer lists leaves it missing', async () => {
      await addModel('CA6627', {
        state: 'MISSING',
        missing_count: 1,
        applied: {
          v: 1,
          excluded: { reason: 'owner', run_id: null },
          product: null,
        },
      });
      const view = await service.include(STORE, 'CA6627');
      expect(view.state).toBe('MISSING');
      expect(modelRow('CA6627').state).toBe('MISSING');
    });

    it('is idempotent', async () => {
      await addModel('CA6554');
      const before = db.supplierModel.writes.length;
      await service.include(STORE, 'CA6554');
      expect(db.supplierModel.writes).toHaveLength(before);
      await service.exclude(STORE, 'CA6554');
      const once = JSON.stringify(modelRow('CA6554'));
      await service.exclude(STORE, 'CA6554');
      expect(JSON.stringify(modelRow('CA6554'))).toBe(once);
    });
  });

  describe('unlock', () => {
    const LOCKS = {
      title: { at: '2026-12-02T08:00:00.000Z', run_id: 'run-3' },
      status: { at: '2026-12-03T08:00:00.000Z', run_id: 'run-4' },
    };

    beforeEach(async () => {
      await addModel('CA6554', {
        product_id: 'prod-1',
        applied: { v: 1, product: appliedProduct() },
        locks: LOCKS,
      });
      shop.products.set('prod-1', { creator_id: CREATOR, status: 'PUBLISHED' });
    });

    it('releases a text lock and forgets the hash the edit was found by', async () => {
      const view = await service.unlock(STORE, 'CA6554', 'title');
      expect(view.locks).toEqual([
        { field: 'status', at: '2026-12-03T08:00:00.000Z' },
      ]);
      const row = modelRow('CA6554');
      expect(row.locks).toEqual({ status: LOCKS.status });
      const product = (row.applied as { product: Record<string, unknown> })
        .product;
      // Without the hash the next run with refresh_text writes the field
      // instead of finding the owner's edit again.
      expect(product.fields).toEqual({
        description: 'h-desc',
        brand: 'h-brand',
      });
      expect(product).toMatchObject({ status: 'DRAFT', links: ['col-1'] });
    });

    it("releases the status lock by taking the current status as the import's own", async () => {
      const view = await service.unlock(STORE, 'CA6554', 'status');
      expect(view.locks).toEqual([
        { field: 'title', at: '2026-12-02T08:00:00.000Z' },
      ]);
      const row = modelRow('CA6554');
      expect(row.locks).toEqual({ title: LOCKS.title });
      expect(row.applied).toMatchObject({
        product: { status: 'PUBLISHED', fields: appliedProduct().fields },
      });
    });

    it('clears the column with the last lock, and leaves a group without a lock alone', async () => {
      await service.unlock(STORE, 'CA6554', 'title');
      await service.unlock(STORE, 'CA6554', 'status');
      expect(modelRow('CA6554').locks).toBeNull();
      const writes = db.supplierModel.writes.length;
      const view = await service.unlock(STORE, 'CA6554', 'brand');
      expect(view.locks).toEqual([]);
      expect(db.supplierModel.writes).toHaveLength(writes);
    });

    it('refuses an unknown field group', async () => {
      for (const field of ['slug', 'price', '', '__proto__']) {
        expect(await failure(service.unlock(STORE, 'CA6554', field))).toEqual({
          status: 400,
          code: 'SUPPLIER_LOCK_FIELD_INVALID',
        });
      }
      expect(modelRow('CA6554').locks).toEqual(LOCKS);
    });
  });

  describe('gates of the three actions', () => {
    const actions = (code: string, store = STORE) => [
      () => service.exclude(store, code),
      () => service.include(store, code),
      () => service.unlock(store, code, 'title'),
    ];

    beforeEach(async () => {
      await addModel('CA6554', {
        applied: {
          v: 1,
          excluded: { reason: 'owner', run_id: null },
          product: null,
        },
        locks: { title: { at: '2026-12-02T08:00:00.000Z', run_id: 'run-3' } },
      });
      await addModel('ZZ0001', {}, otherConn, OTHER);
    });

    it('answer 404 for an unknown model and for a model of another store', async () => {
      const nf = { status: 404, code: 'SUPPLIER_MODEL_NOT_FOUND' };
      for (const code of ['NOPE', 'ZZ0001', '', 'x'.repeat(65)]) {
        for (const act of actions(code)) {
          expect(await failure(act())).toEqual(nf);
        }
      }
      expect(modelRow('ZZ0001', otherConn).applied ?? null).toBeNull();
    });

    it('are refused while a run of the connection is queued or running', async () => {
      const run = await db.supplierSyncRun.create({
        data: {
          connection_id: conn,
          store_id: STORE,
          kind: 'IMPORT',
          mode: 'APPLY',
          status: 'QUEUED',
        },
      });
      const before = JSON.stringify(modelRow('CA6554'));
      for (const status of ['QUEUED', 'RUNNING']) {
        db.supplierSyncRun.rows[0].status = status;
        for (const act of actions('CA6554')) {
          expect(await failure(act())).toEqual({
            status: 409,
            code: 'SUPPLIER_RUN_ACTIVE',
          });
        }
      }
      expect(JSON.stringify(modelRow('CA6554'))).toBe(before);
      // A run of another store's connection does not block.
      db.supplierSyncRun.rows[0].status = 'SUCCEEDED';
      await db.supplierSyncRun.create({
        data: {
          connection_id: otherConn,
          store_id: OTHER,
          kind: 'IMPORT',
          mode: 'APPLY',
          status: 'RUNNING',
        },
      });
      expect(run.id).toBeDefined();
      await expect(service.include(STORE, 'CA6554')).resolves.toMatchObject({
        state: 'ACTIVE',
      });
    });

    it('are refused for a store that is not independent', async () => {
      for (const act of actions('CA6554', 'store-creator')) {
        expect(await failure(act())).toEqual({
          status: 403,
          code: 'SUPPLIER_SYNC_INDEPENDENT_ONLY',
        });
      }
    });
  });
});
