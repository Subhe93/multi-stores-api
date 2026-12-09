/* eslint-disable @typescript-eslint/no-unsafe-member-access -- the query arguments of the in-memory client are untyped */
/*
 * The collection writer on an in-memory database (plans/namez-business/
 * PHASE2-DESIGN.md, sections 3.6, 6 and 15.3). The plans are written by hand
 * here: what the rules decide is the business of collection-rules.spec.ts,
 * this file proves what the writer does with a plan, and above all what it
 * refuses. The same paths on PostgreSQL: apply.collections.db.spec.ts.
 */
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import { autoRef, categoryRef, COLLECTIONS_PER_TX } from './apply.constants';
import {
  ApplyOwnershipError,
  ApplyRunLostError,
  ApplyTxRunner,
  type CollectionPlan,
  type CollectionPlanItem,
  type CollectionTarget,
  type WriteScope,
} from './apply.types';
import { CollectionWriter } from './collection-writer';

const CREATOR = 'creator-a';
const OTHER_CREATOR = 'creator-b';
const CONNECTION = 'conn-a';

const scope: WriteScope = {
  run_id: 'run-1',
  owner: 'runner-1',
  connection_id: CONNECTION,
  connector_key: 'roly',
  store_id: 'store-a',
  creator_id: CREATOR,
  primary_locale: 'sv',
};

interface Cat {
  id: string;
  creator_id: string;
  parent_id: string | null;
  slug: string;
  sort_order: number;
  external_ref: string | null;
  match_rule?: string;
  visibility?: string;
  is_active?: boolean;
  noindex_when_empty?: boolean;
  updated_at?: Date;
}
interface Tr {
  id: string;
  creator_category_id: string;
  locale: string;
  name: string;
}
interface MapRow {
  id: string;
  connection_id: string;
  store_id: string;
  supplier_cat_id: string;
  parent_cat_id: string | null;
  name_src: unknown;
  brand: string | null;
  sort_order: number | null;
  state: string;
  creator_category_id: string | null;
  mode: string | null;
  applied_hash: string | null;
}
interface AutoRow {
  id: string;
  connection_id: string;
  store_id: string;
  rule_key: string;
  creator_category_id: string | null;
  applied_hash: string | null;
}

type Where = Record<string, any>;

/** The few delegate calls the writer makes, on arrays. Records every call. */
class FakeDb {
  cats: Cat[] = [];
  trs: Tr[] = [];
  map: MapRow[] = [];
  auto: AutoRow[] = [];
  calls: string[] = [];
  private seq = 0;

  private matchCat(c: Cat, where: Where): boolean {
    if (where.creator_id !== undefined && c.creator_id !== where.creator_id) {
      return false;
    }
    if (where.id !== undefined) {
      if (typeof where.id === 'string') {
        if (c.id !== where.id) return false;
      } else if (!(where.id.in as string[]).includes(c.id)) return false;
    }
    if (where.external_ref !== undefined) {
      const ref = c.external_ref;
      if (where.external_ref.in) {
        if (!ref || !(where.external_ref.in as string[]).includes(ref)) {
          return false;
        }
      } else if (
        !ref ||
        !ref.startsWith(where.external_ref.startsWith as string)
      ) {
        return false;
      }
    }
    if (where.OR) {
      return (where.OR as Where[]).some((w) => this.matchCat(c, w));
    }
    return true;
  }

  creatorCategory = {
    findMany: (args: { where: Where; select: Where }) => {
      this.calls.push('creatorCategory.findMany');
      // Every read of a collection must name the creator.
      expect(typeof args.where.creator_id).toBe('string');
      return Promise.resolve(
        this.cats
          .filter((c) => this.matchCat(c, args.where))
          .map((c) => ({
            ...c,
            translations: args.select.translations
              ? this.trs.filter(
                  (t) =>
                    t.creator_category_id === c.id &&
                    t.locale === args.select.translations.where.locale,
                )
              : undefined,
          })),
      );
    },
    findFirst: (args: { where: Where }) => {
      this.calls.push('creatorCategory.findFirst');
      expect(typeof args.where.creator_id).toBe('string');
      return Promise.resolve(
        this.cats.find((c) => this.matchCat(c, args.where)) ?? null,
      );
    },
    create: (args: { data: Omit<Cat, 'id'> }) => {
      this.calls.push('creatorCategory.create');
      if (
        this.cats.some(
          (c) =>
            c.creator_id === args.data.creator_id &&
            (c.slug === args.data.slug ||
              (c.external_ref !== null &&
                c.external_ref === args.data.external_ref)),
        )
      ) {
        throw new Error('unique violation');
      }
      const row: Cat = { ...args.data, id: `cat-${++this.seq}` };
      this.cats.push(row);
      return Promise.resolve({ id: row.id });
    },
    updateMany: (args: { where: Where; data: Partial<Cat> }) => {
      this.calls.push('creatorCategory.updateMany');
      expect(typeof args.where.creator_id).toBe('string');
      const hit = this.cats.filter((c) => this.matchCat(c, args.where));
      for (const c of hit) Object.assign(c, args.data);
      return Promise.resolve({ count: hit.length });
    },
  };

  creatorCategoryTranslation = {
    create: (args: { data: Omit<Tr, 'id'> }) => {
      this.calls.push('creatorCategoryTranslation.create');
      this.trs.push({ ...args.data, id: `tr-${++this.seq}` });
      return Promise.resolve({ id: `tr-${this.seq}` });
    },
    upsert: (args: {
      where: { creator_category_id_locale: Omit<Tr, 'id' | 'name'> };
      create: Omit<Tr, 'id'>;
      update: { name: string };
    }) => {
      this.calls.push('creatorCategoryTranslation.upsert');
      const k = args.where.creator_category_id_locale;
      const row = this.trs.find(
        (t) =>
          t.creator_category_id === k.creator_category_id &&
          t.locale === k.locale,
      );
      if (row) row.name = args.update.name;
      else this.trs.push({ ...args.create, id: `tr-${++this.seq}` });
      return Promise.resolve({ id: 'x' });
    },
  };

  supplierCategoryMap = {
    findMany: (args: { where: Where }) => {
      this.calls.push('supplierCategoryMap.findMany');
      return Promise.resolve(
        this.map
          .filter((r) => r.connection_id === args.where.connection_id)
          .sort((a, b) => a.supplier_cat_id.localeCompare(b.supplier_cat_id)),
      );
    },
    updateMany: (args: { where: Where; data: Partial<MapRow> }) => {
      this.calls.push('supplierCategoryMap.updateMany');
      const hit = this.map.filter(
        (r) =>
          r.id === args.where.id &&
          r.connection_id === args.where.connection_id,
      );
      for (const r of hit) Object.assign(r, args.data);
      return Promise.resolve({ count: hit.length });
    },
  };

  supplierAutoCollection = {
    findMany: (args: { where: Where }) => {
      this.calls.push('supplierAutoCollection.findMany');
      return Promise.resolve(
        this.auto.filter((r) => r.connection_id === args.where.connection_id),
      );
    },
    upsert: (args: {
      where: {
        connection_id_rule_key: { connection_id: string; rule_key: string };
      };
      create: Omit<AutoRow, 'id'>;
      update: Partial<AutoRow>;
    }) => {
      this.calls.push('supplierAutoCollection.upsert');
      const k = args.where.connection_id_rule_key;
      const row = this.auto.find(
        (r) => r.connection_id === k.connection_id && r.rule_key === k.rule_key,
      );
      if (row) Object.assign(row, args.update);
      else this.auto.push({ ...args.create, id: `auto-${++this.seq}` });
      return Promise.resolve({ id: 'x' });
    },
  };

  /** Calls that change a shop table. */
  shopWrites(): string[] {
    return this.calls.filter((c) =>
      /^creatorCategory(Translation)?\.(create|update|upsert)/.test(c),
    );
  }
}

/** Runs the callback on the fake; counts the transactions. */
class FakeTx extends ApplyTxRunner {
  runs = 0;
  fail: Error | null = null;
  constructor(private readonly db: FakeDb) {
    super();
  }
  run<T>(
    _scope: WriteScope,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    this.runs += 1;
    if (this.fail) return Promise.reject(this.fail);
    return fn(this.db as unknown as Prisma.TransactionClient);
  }
}

const autoItem = (
  key: string,
  parent: string | null,
  over: Partial<CollectionPlanItem> = {},
): CollectionPlanItem => ({
  kind: 'auto',
  key,
  ledger_id: null,
  external_ref: autoRef('roly', key),
  action: 'CREATE',
  creator_category_id: null,
  parent_ref: parent === null ? null : autoRef('roly', parent),
  depth: parent === null ? 0 : 1,
  name: key,
  slug_base: key.replace(':', '-'),
  sort_order: 0,
  applied_hash: `hash-${key}`,
  ...over,
});

const catItem = (
  id: string,
  ledgerId: string,
  parentRef: string | null,
  over: Partial<CollectionPlanItem> = {},
): CollectionPlanItem => ({
  kind: 'category',
  key: id,
  ledger_id: ledgerId,
  external_ref: categoryRef('roly', id),
  action: 'CREATE',
  creator_category_id: null,
  parent_ref: parentRef,
  depth: parentRef === null ? 0 : 1,
  name: `Category ${id}`,
  slug_base: `category-${id}`,
  sort_order: 0,
  applied_hash: `hash-cat-${id}`,
  ...over,
});

const target = (
  item: CollectionPlanItem,
  over: Partial<CollectionTarget> = {},
): CollectionTarget => ({
  source: item.kind,
  key: item.key,
  external_ref: item.external_ref,
  creator_category_id: item.creator_category_id,
  sort_order: item.sort_order,
  ...over,
});

const planOf = (
  items: CollectionPlanItem[],
  targets: CollectionTarget[] = items.map((i) => target(i)),
): CollectionPlan => ({ items, targets, issues: [] });

function setup() {
  const db = new FakeDb();
  const tx = new FakeTx(db);
  const writer = new CollectionWriter(db as unknown as PrismaService, tx);
  const mapRow = (id: string, over: Partial<MapRow> = {}): MapRow => {
    const row: MapRow = {
      id: `map-${id}`,
      connection_id: CONNECTION,
      store_id: 'store-a',
      supplier_cat_id: id,
      parent_cat_id: null,
      name_src: { 'en-GB': `Category ${id}` },
      brand: 'roly',
      sort_order: 0,
      state: 'ACTIVE',
      creator_category_id: null,
      mode: null,
      applied_hash: null,
      ...over,
    };
    db.map.push(row);
    return row;
  };
  const cat = (id: string, over: Partial<Cat> = {}, name?: string): Cat => {
    const row: Cat = {
      id,
      creator_id: CREATOR,
      parent_id: null,
      slug: id,
      sort_order: 0,
      external_ref: null,
      ...over,
    };
    db.cats.push(row);
    if (name !== undefined) {
      db.trs.push({
        id: `tr-${id}`,
        creator_category_id: id,
        locale: 'sv',
        name,
      });
    }
    return row;
  };
  return { db, tx, writer, mapRow, cat };
}

describe('CollectionWriter.readState', () => {
  it('reads the map, the rule rows and only collections of the creator', async () => {
    const { db, writer, mapRow, cat } = setup();
    mapRow('10', { creator_category_id: 'mapped-1', mode: 'MAPPED' });
    mapRow('11', { creator_category_id: 'foreign-1', mode: 'MAPPED' });
    db.map.push({ ...db.map[0], id: 'map-x', connection_id: 'conn-other' });
    db.auto.push({
      id: 'auto-1',
      connection_id: CONNECTION,
      store_id: 'store-a',
      rule_key: 'brands',
      creator_category_id: 'own-1',
      applied_hash: 'h',
    });
    cat('own-1', { external_ref: autoRef('roly', 'brands') }, 'Varumärken');
    cat('mapped-1', {}, 'Mina tröjor');
    cat('unrelated', {}, 'Annat');
    cat('woo-1', { external_ref: 'woo:host:product_cat:1' }, 'Woo');
    cat('foreign-1', { creator_id: OTHER_CREATOR }, 'Foreign');
    cat(
      'foreign-ref',
      { creator_id: OTHER_CREATOR, external_ref: autoRef('roly', 'brands') },
      'Foreign',
    );
    db.trs.push({
      id: 'tr-en',
      creator_category_id: 'own-1',
      locale: 'en',
      name: 'Brands',
    });

    const state = await writer.readState(scope);

    expect(state.categories.map((c) => c.supplier_cat_id)).toEqual([
      '10',
      '11',
    ]);
    expect(state.categories[0].mode).toBe('MAPPED');
    expect(state.auto.map((a) => a.rule_key)).toEqual(['brands']);
    expect([...state.shop.keys()].sort()).toEqual(['mapped-1', 'own-1']);
    expect(state.shop.get('own-1')?.name).toBe('Varumärken');
    expect(db.calls).toHaveLength(3);
    expect(db.shopWrites()).toEqual([]);
  });
});

describe('CollectionWriter.apply', () => {
  it('creates a tree once, parents first, with the ledger rows and the index', async () => {
    const { db, tx, writer, mapRow } = setup();
    mapRow('10');
    mapRow('20', { parent_cat_id: '10' });
    const items = [
      autoItem('brands', null, { name: 'Varumärken', slug_base: 'varumarken' }),
      autoItem('brand:roly', 'brands', { name: 'Roly', slug_base: 'roly' }),
      catItem('10', 'map-10', null, { sort_order: 3 }),
      catItem('20', 'map-20', categoryRef('roly', '10')),
    ];
    const state = await writer.readState(scope);
    db.calls = [];

    const res = await writer.apply(scope, state, planOf(items));

    expect(tx.runs).toBe(1);
    expect(res).toMatchObject({
      created: 4,
      updated: 0,
      adopted: 0,
      public_changed: true,
      issues: [],
    });
    const byRef = new Map(db.cats.map((c) => [c.external_ref, c]));
    const brands = byRef.get('sup:roly:auto:brands')!;
    const roly = byRef.get('sup:roly:auto:brand:roly')!;
    const c10 = byRef.get('sup:roly:cat:10')!;
    const c20 = byRef.get('sup:roly:cat:20')!;
    expect(brands).toMatchObject({
      creator_id: CREATOR,
      parent_id: null,
      slug: 'varumarken',
      match_rule: 'MANUAL',
      visibility: 'PUBLIC',
      noindex_when_empty: true,
    });
    expect(roly.parent_id).toBe(brands.id);
    expect(c20.parent_id).toBe(c10.id);
    expect(c10.sort_order).toBe(3);
    expect(db.trs.map((t) => [t.locale, t.name])).toEqual([
      ['sv', 'Varumärken'],
      ['sv', 'Roly'],
      ['sv', 'Category 10'],
      ['sv', 'Category 20'],
    ]);
    // Ledger: the rule rows are created, the map rows only gain two columns.
    expect(db.auto.map((a) => [a.rule_key, a.creator_category_id])).toEqual([
      ['brands', brands.id],
      ['brand:roly', roly.id],
    ]);
    expect(db.auto[0]).toMatchObject({
      connection_id: CONNECTION,
      store_id: 'store-a',
      applied_hash: 'hash-brands',
    });
    expect(db.map.map((m) => [m.creator_category_id, m.applied_hash])).toEqual([
      [c10.id, 'hash-cat-10'],
      [c20.id, 'hash-cat-20'],
    ]);
    expect(db.map[0].mode).toBeNull();
    // Index.
    expect(res.index.by_rule.get('brand:roly')).toBe(roly.id);
    expect(res.index.by_category.get('10')).toEqual({
      creator_category_id: c10.id,
      sort_order: 3,
    });
    // Budget: three statements per collection, two reads per transaction.
    expect(res.statements).toBe(4 * 3 + 2);
    expect(db.calls).toHaveLength(res.statements);
    // No data object names a column the import must not write.
    expect(JSON.stringify(db.cats)).not.toMatch(/thumbnail|match_tags/);
  });

  it('writes nothing to the shop when called again, even with the old state', async () => {
    const { db, tx, writer, mapRow } = setup();
    mapRow('10');
    const items = [autoItem('brands', null), catItem('10', 'map-10', null)];
    const stale = await writer.readState(scope);
    const first = await writer.apply(scope, stale, planOf(items));
    const cats = JSON.stringify(db.cats);
    const trs = JSON.stringify(db.trs);
    db.calls = [];

    // Same state object as before the first call: both items still CREATE.
    const again = await writer.apply(scope, stale, planOf(items));

    expect(again).toMatchObject({ created: 0, updated: 0, adopted: 2 });
    expect(again.public_changed).toBe(false);
    expect(db.shopWrites()).toEqual([]);
    expect(JSON.stringify(db.cats)).toBe(cats);
    expect(JSON.stringify(db.trs)).toBe(trs);
    expect([...again.index.by_rule]).toEqual([...first.index.by_rule]);
    expect([...again.index.by_category]).toEqual([...first.index.by_category]);

    // A fresh state and an all-NONE plan: no transaction and no statement.
    const fresh = await writer.readState(scope);
    const none = items.map((i) => ({
      ...i,
      action: 'NONE' as const,
      creator_category_id: db.cats.find(
        (c) => c.external_ref === i.external_ref,
      )!.id,
    }));
    db.calls = [];
    tx.runs = 0;
    const third = await writer.apply(scope, fresh, planOf(none));
    expect(tx.runs).toBe(0);
    expect(db.calls).toEqual([]);
    expect(third).toMatchObject({
      created: 0,
      updated: 0,
      adopted: 0,
      statements: 0,
      public_changed: false,
    });
    expect([...third.index.by_rule]).toEqual([...first.index.by_rule]);
  });

  it('renames only when the plan says so, bounded by the creator', async () => {
    const { db, writer, mapRow, cat } = setup();
    const ref = categoryRef('roly', '10');
    cat('own-10', { external_ref: ref, slug: 'old-slug' }, 'Old name');
    cat('own-parent', { external_ref: categoryRef('roly', '5') }, 'Parent');
    mapRow('10', { creator_category_id: 'own-10', applied_hash: 'old' });
    mapRow('5', { creator_category_id: 'own-parent', applied_hash: 'p' });
    const parent = catItem('5', 'map-5', null, {
      action: 'NONE',
      creator_category_id: 'own-parent',
    });
    const state = await writer.readState(scope);
    db.calls = [];

    const res = await writer.apply(
      scope,
      state,
      planOf([
        parent,
        catItem('10', 'map-10', parent.external_ref, {
          action: 'UPDATE',
          creator_category_id: 'own-10',
          name: 'New name',
          set: { name: true },
        }),
      ]),
    );

    expect(res).toMatchObject({ created: 0, updated: 1, public_changed: true });
    expect(db.trs.find((t) => t.creator_category_id === 'own-10')?.name).toBe(
      'New name',
    );
    const row = db.cats.find((c) => c.id === 'own-10')!;
    // Not moved (the plan did not name the parent), slug fixed at create.
    expect(row.parent_id).toBeNull();
    expect(row.slug).toBe('old-slug');
    expect(db.map.find((m) => m.id === 'map-10')?.applied_hash).toBe(
      'hash-cat-10',
    );
    expect(res.statements).toBe(3);

    // Now the parent too.
    const state2 = await writer.readState(scope);
    await writer.apply(
      scope,
      state2,
      planOf([
        parent,
        catItem('10', 'map-10', parent.external_ref, {
          action: 'UPDATE',
          creator_category_id: 'own-10',
          set: { parent: true },
        }),
      ]),
    );
    expect(row.parent_id).toBe('own-parent');
    expect(db.trs.find((t) => t.creator_category_id === 'own-10')?.name).toBe(
      'New name',
    );
  });

  it('adopts a collection found under its reference: only the ledger row', async () => {
    const { db, writer, mapRow, cat } = setup();
    cat('own-10', { external_ref: categoryRef('roly', '10') }, 'Renamed');
    mapRow('10');
    const state = await writer.readState(scope);
    db.calls = [];

    const res = await writer.apply(
      scope,
      state,
      planOf([
        catItem('10', 'map-10', null, {
          action: 'ADOPT',
          creator_category_id: 'own-10',
        }),
      ]),
    );

    expect(res).toMatchObject({ created: 0, updated: 0, adopted: 1 });
    expect(res.public_changed).toBe(false);
    expect(db.shopWrites()).toEqual([]);
    expect(db.map[0].creator_category_id).toBe('own-10');
    expect(db.trs[0].name).toBe('Renamed');
  });

  it('links a MAPPED category to the collection of the owner and never edits it', async () => {
    const { db, writer, mapRow, cat } = setup();
    cat('mine', { slug: 'mine' }, 'Mina tröjor');
    mapRow('10', { creator_category_id: 'mine', mode: 'MAPPED' });
    const before = JSON.stringify([db.cats, db.trs, db.map]);
    const state = await writer.readState(scope);
    db.calls = [];

    const res = await writer.apply(scope, state, {
      items: [],
      targets: [
        {
          source: 'category',
          key: '10',
          external_ref: null,
          creator_category_id: 'mine',
          sort_order: 2,
        },
      ],
      issues: [],
    });

    expect(res.index.by_category.get('10')).toEqual({
      creator_category_id: 'mine',
      sort_order: 2,
    });
    expect(db.calls).toEqual([]);
    expect(JSON.stringify([db.cats, db.trs, db.map])).toBe(before);
  });

  it('only links to a collection of the owner that an unwritten item names', async () => {
    const { db, writer, mapRow, cat } = setup();
    cat('mine', { slug: 'mine' }, 'Mine');
    // Put back to AUTO while the row still names the owner's collection.
    mapRow('10', { creator_category_id: 'mine' });
    const state = await writer.readState(scope);
    const before = JSON.stringify([db.cats, db.trs, db.map]);
    db.calls = [];

    const res = await writer.apply(
      scope,
      state,
      planOf([
        catItem('10', 'map-10', null, {
          action: 'NONE',
          creator_category_id: 'mine',
        }),
      ]),
    );

    expect(res.index.by_category.get('10')?.creator_category_id).toBe('mine');
    expect(db.calls).toEqual([]);
    expect(JSON.stringify([db.cats, db.trs, db.map])).toBe(before);
  });

  describe('ownership', () => {
    const refused = async (
      build: (h: ReturnType<typeof setup>) => CollectionPlan,
    ) => {
      const h = setup();
      h.cat('mine', { slug: 'mine' }, 'Mine');
      h.cat('own-10', { external_ref: categoryRef('roly', '10') }, 'Own');
      h.cat('foreign', { creator_id: OTHER_CREATOR }, 'Foreign');
      h.mapRow('10', { creator_category_id: 'own-10' });
      h.mapRow('11', { creator_category_id: 'mine', mode: 'MAPPED' });
      h.db.map.push({
        ...h.db.map[0],
        id: 'map-other',
        connection_id: 'conn-other',
      });
      const state = await h.writer.readState(scope);
      const plan = build(h);
      const before = JSON.stringify([h.db.cats, h.db.trs, h.db.map, h.db.auto]);
      h.db.calls = [];
      await expect(h.writer.apply(scope, state, plan)).rejects.toBeInstanceOf(
        ApplyOwnershipError,
      );
      // Refused before the first statement and before any transaction.
      expect(h.db.calls).toEqual([]);
      expect(h.tx.runs).toBe(0);
      expect(JSON.stringify([h.db.cats, h.db.trs, h.db.map, h.db.auto])).toBe(
        before,
      );
    };

    it('refuses an id that was not read under the creator', () =>
      refused(() =>
        planOf([
          catItem('10', 'map-10', null, {
            action: 'UPDATE',
            creator_category_id: 'foreign',
            set: { name: true },
          }),
        ]),
      ));

    it('refuses to rename or adopt a collection of the owner', async () => {
      for (const action of ['UPDATE', 'ADOPT'] as const) {
        await refused(() =>
          planOf([
            catItem('11', 'map-11', null, {
              action,
              creator_category_id: 'mine',
              set: { name: true },
            }),
          ]),
        );
      }
    });

    it('refuses a reference of another source', () =>
      refused(() =>
        planOf([
          catItem('10', 'map-10', null, {
            external_ref: 'woo:host:product_cat:10',
          }),
        ]),
      ));

    it('refuses a reference of another connector', () =>
      refused(() =>
        planOf([
          catItem('10', 'map-10', null, { external_ref: 'sup:other:cat:10' }),
        ]),
      ));

    it('refuses a map row of another connection, or none', async () => {
      await refused(() => planOf([catItem('10', 'map-other', null)]));
      await refused(() =>
        planOf([catItem('10', 'map-10', null, { ledger_id: null })]),
      );
    });

    it('refuses an update without a collection', () =>
      refused(() =>
        planOf([catItem('10', 'map-10', null, { action: 'UPDATE' })]),
      ));

    it('refuses a target that names a collection it did not read', async () => {
      const h = setup();
      h.cat('foreign', { creator_id: OTHER_CREATOR }, 'Foreign');
      const state = await h.writer.readState(scope);
      await expect(
        h.writer.apply(scope, state, {
          items: [],
          targets: [
            {
              source: 'category',
              key: '10',
              external_ref: null,
              creator_category_id: 'foreign',
              sort_order: 0,
            },
          ],
          issues: [],
        }),
      ).rejects.toBeInstanceOf(ApplyOwnershipError);
      await expect(
        h.writer.apply(scope, state, {
          items: [],
          targets: [
            {
              source: 'auto',
              key: 'brands',
              external_ref: null,
              creator_category_id: 'pending:sup:roly:auto:brands',
              sort_order: 0,
            },
          ],
          issues: [],
        }),
      ).rejects.toBeInstanceOf(ApplyOwnershipError);
    });
  });

  it('takes a free slug when the wanted one is used, and says so', async () => {
    const { db, writer, cat } = setup();
    cat('mine', { slug: 'roly' }, 'Roly by hand');
    const state = await writer.readState(scope);

    const res = await writer.apply(
      scope,
      state,
      planOf([
        autoItem('brands', null, { slug_base: 'varumarken' }),
        autoItem('brand:roly', 'brands', { slug_base: 'roly' }),
      ]),
    );

    const created = db.cats.find(
      (c) => c.external_ref === 'sup:roly:auto:brand:roly',
    )!;
    // The hierarchical rule of the shop: `<slug>-<parent>` before `-2`.
    expect(created.slug).toBe('roly-varumarken');
    expect(res.issues).toEqual([
      expect.objectContaining({
        code: 'SLUG_COLLISION',
        level: 'INFO',
        ref: 'brand:roly',
      }),
    ]);
    expect(db.cats.find((c) => c.id === 'mine')?.slug).toBe('roly');
  });

  it('creates no collection below the third level, whatever the plan says', async () => {
    const { db, writer, mapRow, cat } = setup();
    // The owner moved the import's collection two levels down.
    cat('top', { slug: 'top' }, 'Top');
    cat('mid', { slug: 'mid', parent_id: 'top' }, 'Mid');
    cat(
      'own-10',
      { external_ref: categoryRef('roly', '10'), parent_id: 'mid' },
      'Ten',
    );
    mapRow('10', { creator_category_id: 'own-10', applied_hash: 'h' });
    mapRow('20', { parent_cat_id: '10' });
    mapRow('30', { parent_cat_id: '20' });
    const state = await writer.readState(scope);
    expect(state.shop.has('mid')).toBe(false);
    const p10 = catItem('10', 'map-10', null, {
      action: 'NONE',
      creator_category_id: 'own-10',
    });
    const p20 = catItem('20', 'map-20', p10.external_ref);
    const p30 = catItem('30', 'map-30', p20.external_ref, { depth: 2 });

    const res = await writer.apply(scope, state, planOf([p10, p20, p30]));

    expect(res.created).toBe(0);
    expect(db.cats).toHaveLength(3);
    expect(db.map.find((m) => m.id === 'map-20')?.creator_category_id).toBe(
      null,
    );
    // Their products are linked to the nearest collection that exists.
    expect(res.index.by_category.get('20')?.creator_category_id).toBe('own-10');
    expect(res.index.by_category.get('30')?.creator_category_id).toBe('own-10');
    expect(res.issues.map((i) => [i.code, i.ref])).toEqual([
      ['CATEGORY_DEPTH_FLATTENED', '20'],
      ['CATEGORY_DEPTH_FLATTENED', '30'],
    ]);
  });

  it('does not move a collection where its children would be too deep', async () => {
    const { db, writer, mapRow, cat } = setup();
    cat('a', { external_ref: categoryRef('roly', '1') }, 'A');
    cat('b', { external_ref: categoryRef('roly', '2'), parent_id: 'a' }, 'B');
    cat('c', { external_ref: categoryRef('roly', '3') }, 'C');
    cat('d', { external_ref: categoryRef('roly', '4'), parent_id: 'c' }, 'D');
    cat('e', { external_ref: categoryRef('roly', '5'), parent_id: 'd' }, 'E');
    for (const [n, id] of [
      ['1', 'a'],
      ['2', 'b'],
      ['3', 'c'],
      ['4', 'd'],
      ['5', 'e'],
    ]) {
      mapRow(n, { creator_category_id: id });
    }
    const state = await writer.readState(scope);
    const none = (n: string, id: string, parent: string | null) =>
      catItem(n, `map-${n}`, parent, {
        action: 'NONE',
        creator_category_id: id,
      });
    const r = (n: string) => categoryRef('roly', n);

    const res = await writer.apply(
      scope,
      state,
      planOf([
        none('1', 'a', null),
        none('2', 'b', r('1')),
        // C (with D and E below it) under B would make five levels.
        catItem('3', 'map-3', r('2'), {
          action: 'UPDATE',
          creator_category_id: 'c',
          set: { parent: true },
        }),
        // A under its own grandchild would make a loop.
        catItem('1', 'map-1', r('2'), {
          action: 'UPDATE',
          creator_category_id: 'a',
          set: { parent: true },
        }),
      ]),
    );

    expect(db.cats.find((x) => x.id === 'c')?.parent_id).toBeNull();
    expect(db.cats.find((x) => x.id === 'a')?.parent_id).toBeNull();
    expect(res.updated).toBe(0);
    expect(db.shopWrites()).toEqual([]);
    expect(res.issues.map((i) => i.code)).toEqual([
      'CATEGORY_DEPTH_FLATTENED',
      'CATEGORY_DEPTH_FLATTENED',
    ]);
  });

  it('cleans and bounds a name, and leaves out a collection without one', async () => {
    const { db, writer, mapRow } = setup();
    mapRow('10');
    mapRow('11');
    mapRow('12', { parent_cat_id: '11' });
    const state = await writer.readState(scope);
    const bad = catItem('11', 'map-11', null, { name: ' \u0000 ' });

    const res = await writer.apply(
      scope,
      state,
      planOf([
        catItem('10', 'map-10', null, {
          name: `Tr\u0000öjor\ud800 ${'x'.repeat(400)}`,
        }),
        bad,
        catItem('12', 'map-12', bad.external_ref),
      ]),
    );

    expect(db.cats).toHaveLength(1);
    expect(db.trs[0].name.startsWith('Tröjor x')).toBe(true);
    expect(db.trs[0].name).toHaveLength(200);
    expect(res.created).toBe(1);
    expect(res.index.by_category.has('11')).toBe(false);
    expect(res.index.by_category.has('12')).toBe(false);
    expect(res.issues.map((i) => [i.code, i.ref])).toEqual([
      ['CATEGORY_UNMAPPED', '11'],
      ['CATEGORY_UNMAPPED', '12'],
    ]);
    // An issue never carries the name.
    expect(JSON.stringify(res.issues)).not.toContain('Tröjor');
  });

  it('writes at most COLLECTIONS_PER_TX collections per transaction', async () => {
    const { db, tx, writer, mapRow } = setup();
    const items: CollectionPlanItem[] = [];
    for (let i = 0; i < COLLECTIONS_PER_TX * 2 + 20; i += 1) {
      mapRow(String(1000 + i));
      items.push(catItem(String(1000 + i), `map-${1000 + i}`, null));
    }
    const state = await writer.readState(scope);

    const res = await writer.apply(scope, state, planOf(items));

    expect(tx.runs).toBe(3);
    expect(res.created).toBe(items.length);
    expect(new Set(db.cats.map((c) => c.slug)).size).toBe(items.length);
    // One slug read for the whole call, one reference read per transaction.
    expect(res.statements).toBe(items.length * 3 + 1 + 3);
  });

  it('lets a lost run or a lock timeout of the transaction through', async () => {
    const { db, tx, writer } = setup();
    const state = await writer.readState(scope);
    tx.fail = new ApplyRunLostError();
    await expect(
      writer.apply(scope, state, planOf([autoItem('brands', null)])),
    ).rejects.toBeInstanceOf(ApplyRunLostError);
    expect(db.cats).toEqual([]);
    expect(tx.runs).toBe(1);
  });

  it('does not write when the collection was deleted since the read', async () => {
    const { db, writer, mapRow, cat } = setup();
    cat('own-10', { external_ref: categoryRef('roly', '10') }, 'Ten');
    mapRow('10', { creator_category_id: 'own-10', applied_hash: 'old' });
    const state = await writer.readState(scope);
    db.cats = [];
    db.trs = [];

    const res = await writer.apply(
      scope,
      state,
      planOf([
        catItem('10', 'map-10', null, {
          action: 'UPDATE',
          creator_category_id: 'own-10',
          name: 'New',
          set: { name: true },
        }),
      ]),
    );

    expect(res.updated).toBe(0);
    expect(db.trs).toEqual([]);
    expect(db.map[0].applied_hash).toBe('old');
  });
});
