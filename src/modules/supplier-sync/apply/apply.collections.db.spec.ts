/*
 * The collections stage on a real database (plans/namez-business/
 * PHASE2-DESIGN.md, test T-D7): rule and supplier collections are created
 * once, the tree is at most three levels, a MAPPED target is never touched,
 * a collection the owner renamed is not renamed back, and a link the owner
 * removed is not added again.
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database (see listing-index/testing/loadtest-db.mockspec.ts). No supplier
 * call is made: the ledger rows are invented here. It writes only rows of
 * its own ids (`nb-p2c-*`) and removes them again.
 *
 * The tests share one store and build on each other: they are meant to run
 * in file order.
 *
 * The last test needs the model planner (apply/model-planner.ts, another
 * part of the phase): it is loaded when the test runs, so this file compiles
 * without it.
 */
import { join } from 'path';
import type { PrismaClient } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import {
  listingDbSpecsEnabled,
  openGuardedPrisma,
  type QueryLog,
} from '../listing-index/testing/loadtest-db.mockspec';
import { DEFAULT_APPLY_OPTIONS } from '../supplier-sync.constants';
import { seedPilotLedger } from '../testing/pilot-seed.mockspec';
import {
  autoRef,
  categoryRef,
  COLLECTION_MAX_DEPTH,
  isPendingCollectionId,
  LEDGER_MODEL_SELECT,
  LEDGER_VARIANT_SELECT,
  refPrefix,
} from './apply.constants';
import {
  ApplyRunLostError,
  NO_MODEL_PRICE,
  readApplied,
  toLedgerModelView,
  toLedgerVariantView,
  type ApplyCollectionRules,
  type ApplyPlanner,
  type ApplySettings,
  type CollectionApplyResult,
  type CollectionIndex,
  type CollectionPlan,
  type LedgerSeedFile,
  type ModelPlan,
  type WriteScope,
} from './apply.types';
import { CollectionRules } from './collection-rules';
import { CollectionWriter } from './collection-writer';
import { ProductWriter } from './product-writer';
import { ShopReader } from './shop-reader';
import { ApplyTx } from './tx';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(300_000);

const STORE = 'nb-p2c-store-a';
const STORE_B = 'nb-p2c-store-b';
const USER = 'nb-p2c-user-a';
const USER_B = 'nb-p2c-user-b';
const CREATOR = 'nb-p2c-creator-a';
const CREATOR_B = 'nb-p2c-creator-b';
const PLATFORM_CATEGORY = 'nb-p2c-category';
const OWNER = 'nb-p2c-runner';
/** The read every ledger row was "seen" by. */
const FETCH_RUN = 'nb-p2c-fetch-run';
const LANG = 'en-GB';
const MODEL = 'CA9001';

// Collections of the owner (never the import's).
const MINE = 'nb-p2c-col-mine';
const HAND = 'nb-p2c-col-hand';
const TAKEN = 'nb-p2c-col-taken';

const SUPPLIER_TABLES = [
  'SupplierSyncIssue',
  'SupplierSyncRun',
  'SupplierAutoCollection',
  'SupplierVariant',
  'SupplierModel',
  'SupplierCategoryMap',
  'SupplierConnection',
];

const category = (
  id: string,
  parent: string | null,
  name: string,
  sort: number,
): LedgerSeedFile['categories'][number] => ({
  supplier_cat_id: id,
  parent_cat_id: parent,
  name_src: { [LANG]: name },
  brand: 'roly',
  sort_order: sort,
  state: 'ACTIVE',
  source_hash: `nb-p2c-${id}`,
});

/** Invented ledger rows: one small tree and one model. */
const SEED: LedgerSeedFile = {
  langs: [LANG],
  categories: [
    category('100', null, 'Clothing', 1),
    category('110', '100', 'T-shirts', 1),
    category('111', '110', 'Short sleeve', 1),
    // Level 3: no collection of its own, linked to the collection of 111.
    category('1111', '111', 'Crew neck', 1),
    // Set to MAPPED and IGNORED below.
    category('200', null, 'Polos', 2),
    category('300', null, 'Caps', 3),
    category('400', null, 'Bags', 4),
    // No usable name: no collection.
    category('500', null, '', 5),
  ],
  models: [
    {
      supplier_code: MODEL,
      model_id: '9001',
      origin: 'roly',
      gender: null,
      family: 'CA',
      state: 'ACTIVE',
      missing_count: 0,
      source_hash: 'nb-p2c-model',
      variant_count: 2,
      raw: {
        text: {
          [LANG]: {
            title_src: 'COLLECTION TEST TEE',
            description: 'Invented description.',
            composition: '100% cotton',
            family: 'T-SHIRTS',
            gender: null,
          },
        },
        images: [],
        images_by_kind: {},
        category_ids: ['110', '200', '1111'],
        is_for_children: false,
        children_mixed: false,
        outlet: false,
        uncatalog: false,
      },
    },
  ],
  variants: ['01', '02'].map((size, i) => ({
    supplier_sku: `${MODEL}01${size}`,
    model_code: MODEL,
    color_code: '01',
    size_code: size,
    state: 'ACTIVE' as const,
    source_hash: `nb-p2c-variant-${size}`,
    raw: {
      text: { [LANG]: { color_src: 'WHITE', size: ['S', 'M'][i] } },
      color_hex: '#ffffff',
      color_hex2: null,
      image: null,
      outlet: false,
      uncatalog: false,
      moq: 1,
      step_qty: 1,
    },
  })),
};

const isWrite = (sql: string) => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql);

describeDb('collections stage on the database (T-D7)', () => {
  let prisma: PrismaClient;
  let log: QueryLog;
  let connectionId: string;
  let scope: WriteScope;
  let rules: ApplyCollectionRules;
  let writer: CollectionWriter;
  /** Rows nobody but the owner / the other store may change. */
  let ownerBefore: string;
  let bystanderBefore: string;
  let index: CollectionIndex;

  const service = () => prisma as unknown as PrismaService;

  const settings = (): ApplySettings => ({
    scope,
    options: { ...DEFAULT_APPLY_OPTIONS, source: 'ledger' },
    text_lang: LANG,
    text_lang_is_primary: false,
    platform_category_id: PLATFORM_CATEGORY,
    exclude_outlet: false,
    ledger_run_id: FETCH_RUN,
    archive_allowed: false,
    absence_trusted: false,
    images_allowed: false,
    media_host_suffixes: [],
  });

  const cleanup = async () => {
    await prisma.$executeRawUnsafe(
      `DELETE FROM "Product" WHERE "creator_id" IN ($1, $2)`,
      CREATOR,
      CREATOR_B,
    );
    await prisma.$executeRawUnsafe(
      `DELETE FROM "CreatorCategory" WHERE "creator_id" IN ($1, $2)`,
      CREATOR,
      CREATOR_B,
    );
    for (const table of SUPPLIER_TABLES) {
      await prisma.$executeRawUnsafe(
        `DELETE FROM "${table}" WHERE "store_id" IN ($1, $2)`,
        STORE,
        STORE_B,
      );
    }
    await prisma.$executeRawUnsafe(
      `DELETE FROM "Creator" WHERE "id" IN ($1, $2)`,
      CREATOR,
      CREATOR_B,
    );
    await prisma.$executeRawUnsafe(
      `DELETE FROM "User" WHERE "id" IN ($1, $2)`,
      USER,
      USER_B,
    );
    await prisma.$executeRawUnsafe(
      `DELETE FROM "Category" WHERE "id" = $1`,
      PLATFORM_CATEGORY,
    );
  };

  const addCreator = async (userId: string, creatorId: string) => {
    await prisma.user.create({
      data: {
        id: userId,
        email: `${userId}@example.invalid`,
        // Not a usable hash: nobody signs in to this account.
        password_hash: 'nb-p2c-no-login',
        role: 'CREATOR',
        status: 'ACTIVE',
      },
    });
    await prisma.creator.create({
      data: { id: creatorId, user_id: userId, display_name: creatorId },
    });
  };

  const addCollection = (
    id: string,
    creatorId: string,
    slug: string,
    name: string,
    externalRef: string | null = null,
  ) =>
    prisma.creatorCategory.create({
      data: {
        id,
        creator_id: creatorId,
        slug,
        external_ref: externalRef,
        translations: { create: { locale: 'sv', name } },
      },
    });

  /** Every column and name of some collections, row versions included. */
  const digest = async (where: object) =>
    JSON.stringify(
      await prisma.creatorCategory.findMany({
        where,
        orderBy: { id: 'asc' },
        include: { translations: { orderBy: { locale: 'asc' } } },
      }),
    );
  const ownerRows = () => digest({ id: { in: [MINE, HAND, TAKEN] } });
  const bystanderRows = async () =>
    JSON.stringify([
      await digest({ creator_id: CREATOR_B }),
      await prisma.supplierCategoryMap.findMany({
        where: { store_id: STORE_B },
      }),
      await prisma.supplierAutoCollection.findMany({
        where: { store_id: STORE_B },
      }),
    ]);

  /** The import's collections of the store, by reference. */
  const owned = async () => {
    const rows = await prisma.creatorCategory.findMany({
      where: {
        creator_id: CREATOR,
        external_ref: { startsWith: refPrefix('roly') },
      },
      include: { translations: true },
    });
    return new Map(rows.map((r) => [r.external_ref!, r]));
  };
  const idOf = async (ref: string) => (await owned()).get(ref)?.id ?? null;
  const cat = (id: string) => categoryRef('roly', id);

  /** One collections stage, as the executor runs it. */
  const run = async (): Promise<{
    plan: CollectionPlan;
    res: CollectionApplyResult;
    sql: string[];
  }> => {
    const state = await writer.readState(scope);
    const plan = rules.planCollections(state, settings());
    log.take();
    const res = await writer.apply(scope, state, plan);
    return { plan, res, sql: log.take() };
  };

  beforeAll(async () => {
    ({ prisma, log } = await openGuardedPrisma());
    await cleanup();
    await addCreator(USER, CREATOR);
    await addCreator(USER_B, CREATOR_B);
    await prisma.category.create({
      data: { id: PLATFORM_CATEGORY, slug: PLATFORM_CATEGORY },
    });

    // Collections of the owner: a mapping target, one linked by hand later,
    // and one that holds the slug a supplier category would like.
    await addCollection(MINE, CREATOR, 'mina-pikeer', 'Mina pikéer');
    await addCollection(HAND, CREATOR, 'utvalt', 'Utvalt');
    await addCollection(TAKEN, CREATOR, 't-shirts', 'Egna t-shirts');

    const connection = async (store: string) =>
      (
        await prisma.supplierConnection.create({
          data: {
            store_id: store,
            connector_key: 'roly',
            status: 'ACTIVE',
            config: {},
          },
          select: { id: true },
        })
      ).id;
    connectionId = await connection(STORE);
    await seedPilotLedger(
      prisma,
      { connectionId, storeId: STORE, runId: FETCH_RUN },
      SEED,
    );
    await prisma.supplierCategoryMap.updateMany({
      where: { connection_id: connectionId, supplier_cat_id: '200' },
      data: { mode: 'MAPPED', creator_category_id: MINE },
    });
    await prisma.supplierCategoryMap.updateMany({
      where: { connection_id: connectionId, supplier_cat_id: '300' },
      data: { mode: 'IGNORED' },
    });

    // The other store: the same connector, the same references and slugs.
    const connectionB = await connection(STORE_B);
    await addCollection(
      'nb-p2c-col-b-brands',
      CREATOR_B,
      'varumarken',
      'Varumärken',
      autoRef('roly', 'brands'),
    );
    await addCollection(
      'nb-p2c-col-b-roly',
      CREATOR_B,
      'roly',
      'Roly',
      autoRef('roly', 'brand:roly'),
    );
    await addCollection(
      'nb-p2c-col-b-100',
      CREATOR_B,
      'clothing',
      'Clothing',
      cat('100'),
    );
    await prisma.supplierCategoryMap.create({
      data: {
        connection_id: connectionB,
        store_id: STORE_B,
        supplier_cat_id: '100',
        name_src: { [LANG]: 'Clothing' },
        source_hash: 'nb-p2c-b-100',
        creator_category_id: 'nb-p2c-col-b-100',
        applied_hash: 'nb-p2c-b-hash',
      },
    });
    await prisma.supplierAutoCollection.create({
      data: {
        connection_id: connectionB,
        store_id: STORE_B,
        rule_key: 'brands',
        creator_category_id: 'nb-p2c-col-b-brands',
        applied_hash: 'nb-p2c-b-hash',
      },
    });

    const applyRun = await prisma.supplierSyncRun.create({
      data: {
        connection_id: connectionId,
        store_id: STORE,
        kind: 'IMPORT',
        mode: 'APPLY',
        status: 'RUNNING',
        claimed_by: OWNER,
        heartbeat_at: new Date(),
        options: {},
      },
      select: { id: true },
    });
    scope = {
      run_id: applyRun.id,
      owner: OWNER,
      connection_id: connectionId,
      connector_key: 'roly',
      store_id: STORE,
      creator_id: CREATOR,
      primary_locale: 'sv',
    };
    rules = new CollectionRules();
    writer = new CollectionWriter(service(), new ApplyTx(service()));
    ownerBefore = await ownerRows();
    bystanderBefore = await bystanderRows();
  });

  afterAll(async () => {
    if (!prisma) return;
    await cleanup();
    await prisma.$disconnect();
  });

  it('plans a dry run from three reads, without a write', async () => {
    log.take();
    const state = await writer.readState(scope);
    const reads = log.take();
    expect(reads.filter(isWrite)).toEqual([]);
    // Category map, rule rows, collections (the names come with a fourth).
    expect(reads.length).toBeLessThanOrEqual(4);
    expect([...state.shop.keys()]).toEqual([MINE]);

    const plan = rules.planCollections(state, settings());
    expect(plan.items.every((i) => i.action === 'CREATE')).toBe(true);
    expect(plan.items.map((i) => i.external_ref).sort()).toEqual(
      [
        autoRef('roly', 'brands'),
        autoRef('roly', 'brand:roly'),
        autoRef('roly', 'brand:stamina'),
        autoRef('roly', 'audience'),
        autoRef('roly', 'audience:men'),
        autoRef('roly', 'audience:women'),
        autoRef('roly', 'audience:unisex'),
        autoRef('roly', 'audience:kids'),
        cat('100'),
        cat('110'),
        cat('111'),
        cat('400'),
      ].sort(),
    );
    expect(plan.issues.map((i) => [i.code, i.ref]).sort()).toEqual([
      ['CATEGORY_DEPTH_FLATTENED', '1111'],
      ['CATEGORY_UNMAPPED', '500'],
    ]);
    const preview = rules.previewIndex(plan);
    expect(
      isPendingCollectionId(
        preview.by_category.get('110')!.creator_category_id,
      ),
    ).toBe(true);
    expect(preview.by_category.get('200')?.creator_category_id).toBe(MINE);
    expect(await owned()).toEqual(new Map());
  });

  it('commits nothing for a runner that lost the run', async () => {
    const state = await writer.readState(scope);
    const plan = rules.planCollections(state, settings());
    await prisma.supplierSyncRun.update({
      where: { id: scope.run_id },
      data: { claimed_by: 'nb-p2c-another-runner' },
    });
    try {
      await expect(writer.apply(scope, state, plan)).rejects.toBeInstanceOf(
        ApplyRunLostError,
      );
    } finally {
      await prisma.supplierSyncRun.update({
        where: { id: scope.run_id },
        data: { claimed_by: OWNER },
      });
    }
    expect(await owned()).toEqual(new Map());
    expect(
      await prisma.supplierAutoCollection.count({ where: { store_id: STORE } }),
    ).toBe(0);
  });

  it('creates the rule and supplier collections once, at most three levels deep', async () => {
    const { res, sql } = await run();
    index = res.index;

    expect(res).toMatchObject({
      created: 12,
      updated: 0,
      adopted: 0,
      public_changed: true,
    });
    // Budget of section 14: at most three statements per collection, plus
    // the two reads of the one transaction.
    expect(res.statements).toBeLessThanOrEqual(12 * 3 + 2);
    expect(
      sql.filter((q) =>
        /^\s*INSERT INTO (?:"\w+"\.)?"CreatorCategory"/i.test(q),
      ),
    ).toHaveLength(12);
    expect(
      sql.filter((q) =>
        /^\s*INSERT INTO (?:"\w+"\.)?"CreatorCategoryTranslation"/i.test(q),
      ),
    ).toHaveLength(12);
    expect(sql.filter((q) => /^\s*DELETE\b/i.test(q))).toEqual([]);

    const rows = await owned();
    expect(rows.size).toBe(12);
    const byId = new Map([...rows.values()].map((r) => [r.id, r]));
    for (const row of rows.values()) {
      expect(row).toMatchObject({
        creator_id: CREATOR,
        match_rule: 'MANUAL',
        visibility: 'PUBLIC',
        is_active: true,
        noindex_when_empty: true,
        thumbnail_url: null,
      });
      expect(row.translations.map((t) => t.locale)).toEqual(['sv']);
      // Depth: the whole chain is made of the import's own collections.
      let depth = 0;
      for (let at = row.parent_id; at !== null; depth += 1) {
        const parent = byId.get(at);
        expect(parent).toBeDefined();
        at = parent!.parent_id;
      }
      expect(depth).toBeLessThanOrEqual(COLLECTION_MAX_DEPTH);
    }
    const name = (ref: string) => rows.get(ref)?.translations[0]?.name;
    const parentRef = (ref: string) => {
      const parent = rows.get(ref)?.parent_id;
      return parent ? byId.get(parent)?.external_ref : null;
    };
    // Rule collections: names of the store's language, children under groups.
    expect(name(autoRef('roly', 'brands'))).toBe('Varumärken');
    expect(name(autoRef('roly', 'audience:kids'))).toBe('Barn');
    expect(parentRef(autoRef('roly', 'brand:roly'))).toBe(
      autoRef('roly', 'brands'),
    );
    expect(parentRef(autoRef('roly', 'audience:men'))).toBe(
      autoRef('roly', 'audience'),
    );
    // Supplier tree as sent, three levels.
    expect(name(cat('100'))).toBe('Clothing');
    expect(parentRef(cat('100'))).toBeNull();
    expect(parentRef(cat('110'))).toBe(cat('100'));
    expect(parentRef(cat('111'))).toBe(cat('110'));
    for (const none of ['1111', '200', '300', '500']) {
      expect(rows.has(cat(none))).toBe(false);
    }
    // Slugs: unique per creator. The other store's `roly` and `clothing` do
    // not count; the owner's `t-shirts` does.
    expect(rows.get(autoRef('roly', 'brand:roly'))?.slug).toBe('roly');
    expect(rows.get(cat('100'))?.slug).toBe('clothing');
    expect(rows.get(cat('110'))?.slug).toBe('t-shirts-clothing');
    expect(res.issues.map((i) => [i.code, i.ref])).toEqual([
      ['SLUG_COLLISION', '110'],
    ]);

    // Ledger rows.
    const map = await prisma.supplierCategoryMap.findMany({
      where: { connection_id: connectionId },
    });
    const mapOf = (id: string) => map.find((m) => m.supplier_cat_id === id)!;
    for (const id of ['100', '110', '111', '400']) {
      expect(mapOf(id).creator_category_id).toBe(rows.get(cat(id))?.id);
      expect(mapOf(id).applied_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(mapOf(id).mode).toBeNull();
    }
    expect(mapOf('1111').creator_category_id).toBeNull();
    expect(mapOf('200')).toMatchObject({
      mode: 'MAPPED',
      creator_category_id: MINE,
      applied_hash: null,
    });
    expect(mapOf('300').creator_category_id).toBeNull();
    const auto = await prisma.supplierAutoCollection.findMany({
      where: { connection_id: connectionId },
    });
    expect(auto).toHaveLength(8);
    for (const a of auto) {
      expect(a.store_id).toBe(STORE);
      expect(a.creator_category_id).toBe(
        rows.get(autoRef('roly', a.rule_key))?.id,
      );
    }

    // Where products are linked.
    const at = (id: string) => index.by_category.get(id)?.creator_category_id;
    expect(at('110')).toBe(rows.get(cat('110'))?.id);
    expect(at('1111')).toBe(rows.get(cat('111'))?.id);
    expect(at('200')).toBe(MINE);
    expect(index.by_category.has('300')).toBe(false);
    expect(index.by_category.has('500')).toBe(false);
    expect(index.by_rule.get('brand:roly')).toBe(
      rows.get(autoRef('roly', 'brand:roly'))?.id,
    );
    expect(index.by_rule.has('brands')).toBe(false);

    expect(await ownerRows()).toBe(ownerBefore);
    expect(await bystanderRows()).toBe(bystanderBefore);
  });

  it('writes nothing on the next run', async () => {
    const before = await digest({ creator_id: CREATOR });
    const ledger = async () =>
      JSON.stringify([
        await prisma.supplierCategoryMap.findMany({
          where: { connection_id: connectionId },
          orderBy: { supplier_cat_id: 'asc' },
        }),
        await prisma.supplierAutoCollection.findMany({
          where: { connection_id: connectionId },
          orderBy: { rule_key: 'asc' },
        }),
      ]);
    const ledgerBefore = await ledger();

    const { plan, res, sql } = await run();

    expect(plan.items).toHaveLength(12);
    expect(plan.items.every((i) => i.action === 'NONE')).toBe(true);
    expect(res).toMatchObject({
      created: 0,
      updated: 0,
      adopted: 0,
      statements: 0,
      public_changed: false,
    });
    // Not even a transaction: no statement at all.
    expect(sql).toEqual([]);
    expect([...res.index.by_category]).toEqual([...index.by_category]);
    expect([...res.index.by_rule]).toEqual([...index.by_rule]);
    expect(await digest({ creator_id: CREATOR })).toBe(before);
    expect(await ledger()).toBe(ledgerBefore);
  });

  it('adopts instead of inserting when the same plan is executed twice', async () => {
    // A state read before the collections existed, as a second attempt of a
    // run could hold it: every item is a CREATE again.
    const state = await writer.readState(scope);
    const stale = {
      ...state,
      shop: new Map([[MINE, state.shop.get(MINE)!]]),
      categories: state.categories.map((c) =>
        c.mode === 'AUTO'
          ? { ...c, creator_category_id: null, applied_hash: null }
          : c,
      ),
      auto: [],
    };
    const plan = rules.planCollections(stale, settings());
    expect(plan.items.every((i) => i.action === 'CREATE')).toBe(true);
    const before = await digest({ creator_id: CREATOR });
    log.take();

    const res = await writer.apply(scope, stale, plan);

    const sql = log.take();
    expect(res).toMatchObject({ created: 0, updated: 0, adopted: 12 });
    expect(sql.filter((q) => isWrite(q) && /"CreatorCategory/.test(q))).toEqual(
      [],
    );
    expect(await digest({ creator_id: CREATOR })).toBe(before);
    expect([...res.index.by_category]).toEqual([...index.by_category]);
  });

  it('keeps what the owner changed and follows the supplier elsewhere', async () => {
    const rows = await owned();
    const c100 = rows.get(cat('100'))!;
    const c110 = rows.get(cat('110'))!;
    const c400 = rows.get(cat('400'))!;
    const roly = rows.get(autoRef('roly', 'brand:roly'))!;
    // The owner renames two collections and moves a third under his own.
    await prisma.creatorCategoryTranslation.updateMany({
      where: { creator_category_id: c110.id, locale: 'sv' },
      data: { name: 'Tröjor' },
    });
    await prisma.creatorCategoryTranslation.updateMany({
      where: { creator_category_id: roly.id, locale: 'sv' },
      data: { name: 'Roly (original)' },
    });
    await prisma.creatorCategory.update({
      where: { id: c400.id },
      data: { parent_id: MINE },
    });
    // The supplier renames two categories.
    const rename = (id: string, name: string) =>
      prisma.supplierCategoryMap.updateMany({
        where: { connection_id: connectionId, supplier_cat_id: id },
        data: { name_src: { [LANG]: name } },
      });
    await rename('100', 'Apparel');
    await rename('110', 'Tees');
    const ownerNow = await ownerRows();

    const { plan, res, sql } = await run();

    const action = (ref: string) =>
      plan.items.find((i) => i.external_ref === ref)?.action;
    expect(action(cat('100'))).toBe('UPDATE');
    expect(action(cat('110'))).toBe('NONE');
    expect(action(cat('400'))).toBe('NONE');
    expect(action(autoRef('roly', 'brand:roly'))).toBe('NONE');
    expect(res).toMatchObject({ created: 0, updated: 1, adopted: 0 });
    expect(res.statements).toBeLessThanOrEqual(3);
    // No collection is made or removed (the name write may be an upsert).
    expect(
      sql.filter((q) =>
        /^\s*(?:DELETE\b|INSERT INTO (?:"\w+"\.)?"CreatorCategory")/i.test(q),
      ),
    ).toEqual([]);

    const after = await owned();
    const name = (ref: string) => after.get(ref)?.translations[0]?.name;
    // Untouched by the owner: follows the supplier. The slug stays.
    expect(name(cat('100'))).toBe('Apparel');
    expect(after.get(cat('100'))?.slug).toBe(c100.slug);
    // Renamed by the owner: not renamed back, not renamed to the new name.
    expect(name(cat('110'))).toBe('Tröjor');
    expect(name(autoRef('roly', 'brand:roly'))).toBe('Roly (original)');
    // Moved by the owner: stays where he put it.
    expect(after.get(cat('400'))?.parent_id).toBe(MINE);
    // Still the place its products are linked to.
    expect(res.index.by_category.get('110')?.creator_category_id).toBe(c110.id);
    expect(await ownerRows()).toBe(ownerNow);

    // And the run after that has nothing to do.
    const again = await run();
    expect(again.sql).toEqual([]);
    expect(name(cat('110'))).toBe('Tröjor');
  });

  it('keeps the collection of a category the supplier dropped, and makes no deleted one again', async () => {
    const rows = await owned();
    const c111 = rows.get(cat('111'))!;
    const c400 = rows.get(cat('400'))!;
    await prisma.supplierCategoryMap.updateMany({
      where: { connection_id: connectionId, supplier_cat_id: '111' },
      data: { state: 'MISSING', name_src: { [LANG]: 'Gone' } },
    });
    // The owner deletes a collection of the import.
    await prisma.creatorCategory.delete({ where: { id: c400.id } });

    const { plan, res, sql } = await run();

    expect(sql.filter(isWrite)).toEqual([]);
    expect(res.created).toBe(0);
    const after = await owned();
    expect(after.size).toBe(11);
    expect(after.get(cat('111'))?.translations[0]?.name).toBe('Short sleeve');
    expect(after.has(cat('400'))).toBe(false);
    expect(res.index.by_category.get('111')?.creator_category_id).toBe(c111.id);
    expect(res.index.by_category.get('1111')?.creator_category_id).toBe(
      c111.id,
    );
    expect(res.index.by_category.has('400')).toBe(false);
    expect(plan.issues.map((i) => [i.code, i.ref])).toContainEqual([
      'CATEGORY_UNMAPPED',
      '400',
    ]);
    index = res.index;
  });

  it('never adds a link again that the owner removed, and removes only its own', async () => {
    // The planner belongs to another part: loaded here, not at the top.
    const { ModelPlanner } = jest.requireActual<{
      ModelPlanner: new (rules: ApplyCollectionRules) => ApplyPlanner;
    }>(join(__dirname, 'model-planner'));
    const planner = new ModelPlanner(rules);
    const reader = new ShopReader(service());
    const products = new ProductWriter(service(), new ApplyTx(service()));

    /** One model through plan and write, as a batch of the executor does. */
    const applyModel = async (collections: CollectionIndex) => {
      const row = await prisma.supplierModel.findFirstOrThrow({
        where: { connection_id: connectionId, supplier_code: MODEL },
        select: LEDGER_MODEL_SELECT,
      });
      const model = toLedgerModelView(row);
      const variants = (
        await prisma.supplierVariant.findMany({
          where: { connection_id: connectionId, model_code: MODEL },
          select: LEDGER_VARIANT_SELECT,
          orderBy: { supplier_sku: 'asc' },
        })
      ).map(toLedgerVariantView);
      const shop = await reader.read(scope, [
        { supplier_code: MODEL, product_id: model.product_id },
      ]);
      const entry = shop.by_code.get(MODEL) ?? null;
      const plan: ModelPlan = planner.plan({
        model,
        variants,
        shop: entry,
        price: NO_MODEL_PRICE,
        collections,
        settings: settings(),
      });
      if (plan.write) {
        const out = await products.execute(scope, plan, entry);
        expect(out).toMatchObject({ ok: true });
      }
      return plan;
    };
    const links = async () => {
      const row = await prisma.supplierModel.findFirstOrThrow({
        where: { connection_id: connectionId, supplier_code: MODEL },
        select: { product_id: true, applied: true },
      });
      const found = await prisma.productCreatorCategory.findMany({
        where: { product_id: row.product_id! },
        select: { creator_category_id: true },
      });
      return {
        productId: row.product_id!,
        ids: found.map((l) => l.creator_category_id).sort(),
        applied: readApplied(row.applied)?.product ?? null,
      };
    };

    const c110 = (await idOf(cat('110')))!;
    const c111 = (await idOf(cat('111')))!;
    const roly = (await idOf(autoRef('roly', 'brand:roly')))!;

    // First import: the model's categories (110, the MAPPED 200, the too
    // deep 1111 through 111) and its brand.
    const first = await applyModel(index);
    expect(first.action).toBe('CREATE');
    const created = await links();
    expect(created.ids).toEqual([c110, c111, MINE, roly].sort());
    expect([...(created.applied?.links ?? [])].sort()).toEqual(created.ids);

    // The owner removes one link of the import and adds one of his own.
    await prisma.productCreatorCategory.delete({
      where: {
        product_id_creator_category_id: {
          product_id: created.productId,
          creator_category_id: c110,
        },
      },
    });
    await prisma.productCreatorCategory.create({
      data: { product_id: created.productId, creator_category_id: HAND },
    });

    const second = await applyModel(index);
    expect(second.links.add).not.toContain(c110);
    expect(second.links.remove).not.toContain(HAND);
    const kept = await links();
    expect(kept.ids).toEqual([c111, MINE, roly, HAND].sort());
    expect(kept.applied?.links_dropped).toContain(c110);
    expect(kept.applied?.links).not.toContain(HAND);

    // And not on the run after that either.
    const third = await applyModel(index);
    expect(third.links.add).not.toContain(c110);
    expect((await links()).ids).toEqual(kept.ids);

    // The owner ignores a category: the import takes back its own link to
    // the mapped collection, and leaves the link added by hand.
    await prisma.supplierCategoryMap.updateMany({
      where: { connection_id: connectionId, supplier_cat_id: '200' },
      data: { mode: 'IGNORED' },
    });
    const { res } = await run();
    expect(res.index.by_category.has('200')).toBe(false);
    const fourth = await applyModel(res.index);
    expect(fourth.links.remove).toEqual([MINE]);
    expect((await links()).ids).toEqual([c111, roly, HAND].sort());

    // The collections of the owner themselves were never written.
    expect(await ownerRows()).toBe(ownerBefore);
  });

  it('left the other store as it was', async () => {
    expect(await bystanderRows()).toBe(bystanderBefore);
  });
});
