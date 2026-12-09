import { SupplierConnectionService } from '../connection/supplier-connection.service';
import { ConnectorRegistry } from '../connectors/connector-registry';
import type { UpdateCategoryMapDto } from '../dto/categories.dto';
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
import {
  orderCategoryTree,
  SupplierCategoriesService,
} from './supplier-categories.service';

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

describe('SupplierCategoriesService', () => {
  let db: MemoryPrisma;
  let shop: OwnerShop;
  let service: SupplierCategoriesService;
  let conn: string;
  let otherConn: string;

  const addCategory = async (
    id: string,
    data: Record<string, unknown> = {},
    connection = conn,
    store = STORE,
  ) =>
    db.supplierCategoryMap.create({
      data: {
        connection_id: connection,
        store_id: store,
        supplier_cat_id: id,
        parent_cat_id: null,
        name_src: { 'en-GB': `Category ${id}`, 'nb-NO': `Kategori ${id}` },
        brand: 'roly',
        sort_order: 0,
        mode: null,
        creator_category_id: null,
        applied_hash: null,
        ...data,
      },
    });
  const catRow = (id: string, connection = conn) =>
    db.supplierCategoryMap.rows.find(
      (r) => r.supplier_cat_id === id && r.connection_id === connection,
    )!;
  const addModel = (code: string, categoryIds: unknown) =>
    db.supplierModel.create({
      data: {
        connection_id: conn,
        store_id: STORE,
        supplier_code: code,
        raw: { category_ids: categoryIds },
      },
    });
  const put = (id: string, dto: object, store = STORE) =>
    service.update(store, id, dto as UpdateCategoryMapDto);

  beforeEach(async () => {
    db = new MemoryPrisma();
    shop = emptyShop();
    const stores = db.stores as Map<string, Record<string, string>>;
    stores.set(STORE, { store_type: 'INDEPENDENT', creator_id: CREATOR });
    stores.set(OTHER, { store_type: 'INDEPENDENT', creator_id: 'creator-b' });
    stores.set('store-creator', { store_type: 'CREATOR' });
    shop.locales.set(STORE, 'sv');
    const prisma = ownerPrisma(db, shop);
    const registry = new ConnectorRegistry();
    const connections = new SupplierConnectionService(
      prisma,
      null as never,
      null as never,
      null as never,
      registry,
    );
    service = new SupplierCategoriesService(prisma, connections, registry);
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
    shop.collections.push(
      {
        id: 'col-auto',
        creator_id: CREATOR,
        slug: 't-shirts',
        external_ref: 'sup:roly:cat:10',
        names: { sv: 'T-shirts', en: 'T-shirts (en)' },
      },
      {
        id: 'col-own',
        creator_id: CREATOR,
        slug: 'kampanj',
        external_ref: null,
        names: { sv: 'Kampanj' },
      },
      {
        id: 'col-woo',
        creator_id: CREATOR,
        slug: 'gammal',
        external_ref: 'woo:example.se:product_cat:4',
        names: {},
      },
      {
        id: 'col-foreign',
        creator_id: 'creator-b',
        slug: 'theirs',
        external_ref: null,
        names: { sv: 'Deras' },
      },
    );
  });

  describe('orderCategoryTree', () => {
    const row = (id: string, parent: string | null, sort: number | null) => ({
      supplier_cat_id: id,
      parent_cat_id: parent,
      sort_order: sort,
    });

    it('lists parents before children, siblings by sort order then id', () => {
      const ordered = orderCategoryTree([
        row('30', '10', 2),
        row('20', null, 2),
        row('31', '10', 1),
        row('10', null, 1),
        row('40', '31', null),
        row('32', '10', 1),
      ]);
      expect(ordered.map((o) => [o.row.supplier_cat_id, o.depth])).toEqual([
        ['10', 0],
        ['31', 1],
        ['40', 2],
        ['32', 1],
        ['30', 1],
        ['20', 0],
      ]);
    });

    it('survives a missing parent, a self parent and a parent loop', () => {
      const ordered = orderCategoryTree([
        row('a', 'gone', 1),
        row('b', 'b', 2),
        row('x', 'y', 1),
        row('y', 'x', 2),
      ]);
      expect(ordered.map((o) => o.row.supplier_cat_id).sort()).toEqual([
        'a',
        'b',
        'x',
        'y',
      ]);
      expect(
        ordered.slice(0, 2).map((o) => [o.row.supplier_cat_id, o.depth]),
      ).toEqual([
        ['a', 0],
        ['b', 0],
      ]);
    });
  });

  describe('list', () => {
    beforeEach(async () => {
      await addCategory('10', {
        sort_order: 1,
        creator_category_id: 'col-auto',
        applied_hash: 'hash-10',
      });
      await addCategory('11', { parent_cat_id: '10', sort_order: 2 });
      await addCategory('12', {
        parent_cat_id: '10',
        sort_order: 1,
        mode: 'MAPPED',
        creator_category_id: 'col-own',
      });
      await addCategory('20', {
        sort_order: 2,
        brand: 'stamina',
        state: 'MISSING',
        mode: 'IGNORED',
        creator_category_id: 'col-auto',
        name_src: { 'nb-NO': 'Bare norsk' },
      });
      await addCategory('99', {}, otherConn, OTHER);
      await addModel('CA6554', ['10', '12']);
      await addModel('CA6627', ['10']);
      await addModel('PA0410', null);
    });

    it('lists the categories of the own connection as a tree, with mode, collection and model count', async () => {
      const answer = await service.list(STORE);
      expect(answer.total).toBe(4);
      expect(answer.items).toEqual([
        {
          id: '10',
          parent_id: null,
          name: 'Category 10',
          brand: 'roly',
          sort_order: 1,
          depth: 0,
          state: 'ACTIVE',
          mode: 'AUTO',
          collection: {
            id: 'col-auto',
            name: 'T-shirts',
            slug: 't-shirts',
            managed: true,
          },
          model_count: 2,
        },
        {
          id: '12',
          parent_id: '10',
          name: 'Category 12',
          brand: 'roly',
          sort_order: 1,
          depth: 1,
          state: 'ACTIVE',
          mode: 'MAPPED',
          collection: {
            id: 'col-own',
            name: 'Kampanj',
            slug: 'kampanj',
            managed: false,
          },
          model_count: 1,
        },
        {
          id: '11',
          parent_id: '10',
          name: 'Category 11',
          brand: 'roly',
          sort_order: 2,
          depth: 1,
          state: 'ACTIVE',
          mode: 'AUTO',
          collection: null,
          model_count: 0,
        },
        {
          id: '20',
          parent_id: null,
          // No name in the first source language: any name the supplier sent.
          name: 'Bare norsk',
          brand: 'stamina',
          sort_order: 2,
          depth: 0,
          state: 'MISSING',
          mode: 'IGNORED',
          // An ignored category points at no collection.
          collection: null,
          model_count: 0,
        },
      ]);
    });

    it("reads only the store's own collections, in its primary locale", async () => {
      catRow('11').creator_category_id = 'col-foreign';
      catRow('12').creator_category_id = 'col-woo';
      const answer = await service.list(STORE);
      const byId = new Map(answer.items.map((i) => [i.id, i]));
      // A collection of another creator is never shown.
      expect(byId.get('11')!.collection).toBeNull();
      // Imported from elsewhere: not managed by this import; no name in sv.
      expect(byId.get('12')!.collection).toEqual({
        id: 'col-woo',
        name: null,
        slug: 'gammal',
        managed: false,
      });
      const read = shop.reads.find(
        (r) => r.call === 'creatorCategory.findMany',
      )!;
      expect(read.args).toMatchObject({
        where: { creator_id: CREATOR },
        select: { translations: { where: { locale: 'sv' } } },
      });
      // Reads only: no shop table has a write fake.
      expect([...new Set(shop.reads.map((r) => r.call))].sort()).toEqual([
        'creatorCategory.findMany',
        'storeLanguageConfig.findUnique',
      ]);
    });

    it('holds no cost, no price and no login, and counts models in the own table', async () => {
      const answer = await service.list(STORE);
      const text = allStrings(answer).join(' ');
      expect(text).not.toMatch(/cost|price|\bean\b|hash-10/i);
      expectNoSecrets(answer);
      expect(shop.raw).toHaveLength(1);
      expect(shop.raw[0].sql).toMatch(/FROM "SupplierModel" m/);
      expect(shop.raw[0].sql).not.toMatch(/cost|price|"Product|"Creator/i);
      expect(shop.raw[0].values).toEqual([conn, STORE]);
    });

    it('answers an empty list without a connection or without categories', async () => {
      expect(await service.list(OTHER)).toMatchObject({ total: 1 });
      db.supplierCategoryMap.rows = [];
      expect(await service.list(STORE)).toEqual({ items: [], total: 0 });
      db.supplierConnection.rows = [];
      expect(await service.list(STORE)).toEqual({ items: [], total: 0 });
      expect(await failure(service.list('store-creator'))).toEqual({
        status: 403,
        code: 'SUPPLIER_SYNC_INDEPENDENT_ONLY',
      });
    });
  });

  describe('update', () => {
    beforeEach(async () => {
      await addCategory('10', {
        creator_category_id: 'col-auto',
        applied_hash: 'hash-10',
      });
      await addCategory('99', {}, otherConn, OTHER);
    });

    it('maps a category to a collection of the store: the import will not edit it', async () => {
      const view = await put('10', {
        mode: 'MAPPED',
        creator_category_id: 'col-own',
      });
      expect(view).toMatchObject({
        id: '10',
        mode: 'MAPPED',
        collection: { id: 'col-own', managed: false },
      });
      expect(catRow('10')).toMatchObject({
        mode: 'MAPPED',
        creator_category_id: 'col-own',
        applied_hash: null,
      });
      // The only write is the app's own mapping row.
      expect(db.supplierCategoryMap.writes.map((w) => w.op)).toEqual([
        'create',
        'create',
        'update',
      ]);
    });

    it("leaving MAPPED drops the pointer, so the owner's collection is never taken for the import's own", async () => {
      await put('10', { mode: 'MAPPED', creator_category_id: 'col-own' });
      for (const mode of ['AUTO', 'IGNORED']) {
        catRow('10').mode = 'MAPPED';
        catRow('10').creator_category_id = 'col-own';
        const view = await put('10', { mode });
        expect(view).toMatchObject({ mode, collection: null });
        expect(catRow('10')).toMatchObject({
          mode,
          creator_category_id: null,
          applied_hash: null,
        });
      }
    });

    it("ignoring and resuming keeps the import's own collection and its hash", async () => {
      const ignored = await put('10', { mode: 'IGNORED' });
      expect(ignored).toMatchObject({ mode: 'IGNORED', collection: null });
      expect(catRow('10')).toMatchObject({
        mode: 'IGNORED',
        creator_category_id: 'col-auto',
        applied_hash: 'hash-10',
      });
      const auto = await put('10', { mode: 'AUTO' });
      expect(auto).toMatchObject({
        mode: 'AUTO',
        collection: { id: 'col-auto', managed: true },
      });
      expect(catRow('10')).toMatchObject({
        creator_category_id: 'col-auto',
        applied_hash: 'hash-10',
      });
    });

    it("refuses a collection that is not the store's own", async () => {
      const nf = { status: 404, code: 'SUPPLIER_COLLECTION_NOT_FOUND' };
      for (const dto of [
        { mode: 'MAPPED' },
        { mode: 'MAPPED', creator_category_id: 'col-foreign' },
        { mode: 'MAPPED', creator_category_id: 'no-such-collection' },
      ]) {
        expect(await failure(put('10', dto))).toEqual(nf);
      }
      expect(catRow('10')).toMatchObject({
        mode: null,
        creator_category_id: 'col-auto',
      });
    });

    it('refuses an unknown mode, and a collection with a mode that takes none', async () => {
      const bad = { status: 400, code: 'SUPPLIER_CATEGORY_MODE_INVALID' };
      for (const dto of [
        { mode: 'auto' },
        { mode: 'DELETE' },
        { mode: 'AUTO', creator_category_id: 'col-own' },
        { mode: 'IGNORED', creator_category_id: 'col-own' },
      ]) {
        expect(await failure(put('10', dto))).toEqual(bad);
      }
    });

    it('answers 404 for an unknown category and for one of another store', async () => {
      const nf = { status: 404, code: 'SUPPLIER_CATEGORY_NOT_FOUND' };
      for (const id of ['nope', '99', '', 'x'.repeat(65)]) {
        expect(await failure(put(id, { mode: 'IGNORED' }))).toEqual(nf);
      }
      expect(catRow('99', otherConn).mode).toBeNull();
    });

    it('is refused while a run of the connection is queued or running', async () => {
      await db.supplierSyncRun.create({
        data: {
          connection_id: conn,
          store_id: STORE,
          kind: 'IMPORT',
          mode: 'APPLY',
          status: 'QUEUED',
        },
      });
      for (const status of ['QUEUED', 'RUNNING']) {
        db.supplierSyncRun.rows[0].status = status;
        expect(await failure(put('10', { mode: 'IGNORED' }))).toEqual({
          status: 409,
          code: 'SUPPLIER_RUN_ACTIVE',
        });
      }
      expect(catRow('10').mode).toBeNull();
      db.supplierSyncRun.rows[0].status = 'FAILED';
      await expect(put('10', { mode: 'IGNORED' })).resolves.toMatchObject({
        mode: 'IGNORED',
      });
    });

    it('is refused for a store that is not independent', async () => {
      expect(
        await failure(put('10', { mode: 'IGNORED' }, 'store-creator')),
      ).toEqual({ status: 403, code: 'SUPPLIER_SYNC_INDEPENDENT_ONLY' });
    });
  });
});
