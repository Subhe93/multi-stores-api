/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument -- in-memory Prisma fake rows are untyped in tests */
import type { PrismaService } from '../../../prisma/prisma.service';

/**
 * In-memory PrismaService for the index and worker specs: just the calls
 * SearchIndexService, SearchDirtyService and SearchIndexWorker make, with
 * the where shapes they use. Product reads honour creator_id, status, the
 * id cursor and `take`, so the specs prove which rows the index reads.
 */

type Row = Record<string, any>;

export interface FakeDb {
  stores: Row[];
  products: Row[];
  customProducts: Row[];
  creatorCategories: Row[];
  categoryTranslations: Row[];
  storeApps: Row[];
  docs: Row[];
  terms: Row[];
  states: Row[];
  dirty: Row[];
  /** StoreSearchVector / StoreSearchVectorState (stage 2). */
  vectors: Row[];
  vectorStates: Row[];
  /** StoreLanguageConfig rows. */
  languageConfigs: Row[];
  /** Advisory lock held by "another instance". */
  lockHeld: boolean;
  /** Every write as `<model>.<method>`, with its arguments. */
  writes: { op: string; args: any }[];
  /** Product read arguments. */
  productReads: any[];
  /** Makes the next product read reject. */
  failProductRead: Error | null;
}

export function emptyDb(): FakeDb {
  return {
    stores: [],
    products: [],
    customProducts: [],
    creatorCategories: [],
    categoryTranslations: [],
    storeApps: [],
    docs: [],
    terms: [],
    states: [],
    dirty: [],
    vectors: [],
    vectorStates: [],
    languageConfigs: [],
    lockHeld: false,
    writes: [],
    productReads: [],
    failProductRead: null,
  };
}

/** Field conditions used by the services: equality, in, lt, lte, not. */
function matches(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'OR') return (cond as Row[]).some((w) => matches(row, w));
    // Compound primary key of StoreSearchVector.
    if (key === 'store_id_kind_ref_id') return matches(row, cond as Row);
    const value = row[key];
    if (cond === null) return value === null || value === undefined;
    if (cond instanceof Date) return value?.getTime?.() === cond.getTime();
    if (typeof cond === 'object') {
      if ('in' in cond) return (cond.in as unknown[]).includes(value);
      if ('lt' in cond) return value != null && value < cond.lt;
      if ('lte' in cond) return value != null && value <= cond.lte;
      if ('not' in cond)
        return cond.not === null ? value != null : value !== cond.not;
      // Relation filter (StoreApp.store): matched against the store row.
      return matches(row.__store ?? {}, cond as Row);
    }
    return value === cond;
  });
}

function applyData(row: Row, data: Row): void {
  for (const [key, value] of Object.entries(data)) {
    if (value && typeof value === 'object' && 'increment' in value) {
      row[key] = (row[key] ?? 0) + (value.increment as number);
    } else {
      row[key] = value;
    }
  }
}

function pick(row: Row, select: Row | undefined): Row {
  if (!select) return { ...row };
  const out: Row = {};
  for (const key of Object.keys(select)) out[key] = row[key];
  return out;
}

export function fakePrisma(db: FakeDb): PrismaService {
  const log = (op: string, args: any) => db.writes.push({ op, args });

  const table = (name: string, rows: () => Row[], keys: string[]) => ({
    findMany: ({ where, select, orderBy, take }: Row = {}) => {
      let out = rows().filter((r) => matches(r, where));
      if (orderBy) {
        const [field] = Object.keys(orderBy);
        out = [...out].sort((a, b) =>
          a[field] < b[field] ? -1 : a[field] > b[field] ? 1 : 0,
        );
      }
      if (take) out = out.slice(0, take);
      return Promise.resolve(out.map((r) => pick(r, select)));
    },
    findUnique: ({ where, select }: Row) => {
      const row = rows().find((r) => matches(r, where));
      return Promise.resolve(row ? pick(row, select) : null);
    },
    findFirst: ({ where, select }: Row) => {
      const row = rows().find((r) => matches(r, where));
      return Promise.resolve(row ? pick(row, select) : null);
    },
    createMany: ({ data }: { data: Row[] }) => {
      log(`${name}.createMany`, { data });
      for (const row of data) {
        if (rows().some((r) => keys.every((k) => r[k] === row[k]))) continue;
        rows().push({ updated_at: new Date(), ...row });
      }
      return Promise.resolve({ count: data.length });
    },
    updateMany: ({ where, data }: Row) => {
      log(`${name}.updateMany`, { where, data });
      const hit = rows().filter((r) => matches(r, where));
      for (const row of hit)
        applyData(row, { updated_at: new Date(), ...data });
      return Promise.resolve({ count: hit.length });
    },
    update: ({ where, data }: Row) => {
      log(`${name}.update`, { where, data });
      const row = rows().find((r) => matches(r, where));
      if (!row) return Promise.reject(new Error(`${name}: row not found`));
      applyData(row, { updated_at: new Date(), ...data });
      return Promise.resolve({ ...row });
    },
    upsert: ({ where, create, update }: Row) => {
      log(`${name}.upsert`, { where, create, update });
      const row = rows().find((r) => matches(r, where));
      if (row) applyData(row, update);
      else rows().push({ updated_at: new Date(), ...create });
      return Promise.resolve({});
    },
    deleteMany: ({ where }: Row = {}) => {
      log(`${name}.deleteMany`, { where });
      const all = rows();
      const keep = all.filter((r) => !matches(r, where));
      const count = all.length - keep.length;
      all.length = 0;
      all.push(...keep);
      return Promise.resolve({ count });
    },
  });

  /** Cursor paging by id over rows filtered with equality conditions. */
  const paged = (rows: () => Row[]) => ({
    findMany: (args: Row) => {
      db.productReads.push(args);
      if (db.failProductRead) {
        const err = db.failProductRead;
        db.failProductRead = null;
        return Promise.reject(err);
      }
      let out = rows()
        .filter((r) => matches(r, args.where))
        .sort((a, b) => (a.id < b.id ? -1 : 1));
      if (args.cursor) out = out.filter((r) => r.id > args.cursor.id);
      return Promise.resolve(out.slice(0, args.take ?? out.length));
    },
  });

  const client: Row = {
    store: table('store', () => db.stores, ['id']),
    storeApp: {
      ...table('storeApp', () => db.storeApps, ['store_id', 'app_key']),
      findFirst: ({ where, select }: Row) => {
        const row = db.storeApps
          .map((r) => ({
            ...r,
            __store: db.stores.find((s) => s.id === r.store_id),
          }))
          .find((r) => matches(r, where));
        return Promise.resolve(row ? pick(row, select) : null);
      },
    },
    product: paged(() => db.products),
    customProduct: paged(() => db.customProducts),
    creatorCategory: table('creatorCategory', () => db.creatorCategories, [
      'id',
    ]),
    categoryTranslation: table(
      'categoryTranslation',
      () => db.categoryTranslations,
      ['category_id', 'locale'],
    ),
    storeSearchDoc: table('storeSearchDoc', () => db.docs, [
      'store_id',
      'kind',
      'ref_id',
      'locale',
    ]),
    storeSearchTerm: table('storeSearchTerm', () => db.terms, [
      'store_id',
      'term',
    ]),
    storeSearchState: table('storeSearchState', () => db.states, ['store_id']),
    storeSearchDirty: table('storeSearchDirty', () => db.dirty, ['store_id']),
    storeSearchVector: table('storeSearchVector', () => db.vectors, [
      'store_id',
      'kind',
      'ref_id',
    ]),
    storeSearchVectorState: table(
      'storeSearchVectorState',
      () => db.vectorStates,
      ['store_id'],
    ),
    storeLanguageConfig: table(
      'storeLanguageConfig',
      () => db.languageConfigs,
      ['store_id'],
    ),
  };
  // Vector state rows get their column defaults on create.
  const vectorStateUpsert = client.storeSearchVectorState.upsert;
  client.storeSearchVectorState.upsert = (args: Row) =>
    vectorStateUpsert({
      ...args,
      create: {
        status: 'EMPTY',
        model_key: '',
        vec_version: 0,
        vec_count: 0,
        pending_count: 0,
        synced_doc_version: -1,
        built_at: null,
        build_started_at: null,
        last_error: null,
        ...args.create,
      },
    });
  // State rows get their column defaults on create.
  const stateUpsert = client.storeSearchState.upsert;
  client.storeSearchState.upsert = (args: Row) =>
    stateUpsert({
      ...args,
      create: {
        status: 'EMPTY',
        doc_version: 0,
        doc_count: 0,
        term_count: 0,
        built_at: null,
        build_started_at: null,
        last_error: null,
        ...args.create,
      },
    });
  client.$transaction = async (fn: (tx: Row) => Promise<unknown>) => {
    let took = false;
    const tx = {
      ...client,
      $queryRaw: () => {
        if (db.lockHeld) return Promise.resolve([{ locked: false }]);
        db.lockHeld = true;
        took = true;
        return Promise.resolve([{ locked: true }]);
      },
    };
    try {
      return await fn(tx);
    } finally {
      if (took) db.lockHeld = false;
    }
  };
  return client as unknown as PrismaService;
}

/** A PUBLISHED product row of a creator, as the index service selects it. */
export function productRow(
  id: string,
  creatorId: string,
  title: string,
  extra: Row = {},
): Row {
  return {
    id,
    creator_id: creatorId,
    status: 'PUBLISHED',
    sku: null,
    mpn: null,
    gtin: null,
    brand: null,
    category_id: 'cat-1',
    translations: [
      { locale: 'sv', title, description: '', short_description: null },
    ],
    tags: [],
    variants: [],
    creator_categories: [],
    ...extra,
  };
}
