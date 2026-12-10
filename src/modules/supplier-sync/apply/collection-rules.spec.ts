import {
  AUTO_RULES,
  GENDER_CODE_MAP,
  isPendingCollectionId,
  pendingCollectionId,
  type AudienceKey,
  type CategoryMode,
} from './apply.constants';
import type {
  CollectionPlan,
  CollectionState,
  LedgerAutoCollectionView,
  LedgerCategoryView,
  ShopCollection,
} from './apply.types';
import { categoryLinkIds, CollectionRules } from './collection-rules';
import { collectionHash } from './hash';
import { ModelPlanner } from './model-planner';
import {
  executePlan,
  fourVariants,
  LANG,
  makeIndex,
  makeModel,
  makeSettings,
  planInput,
  type Rows,
} from './planner-fixtures.mockspec';

// T-U4: collections of the import (PHASE2-DESIGN 3.6).

const rules = new CollectionRules();
const settings = makeSettings();

const cat = (
  id: string,
  parent: string | null,
  over: Partial<LedgerCategoryView> & { name?: string | null } = {},
): LedgerCategoryView => {
  const { name, ...rest } = over;
  return {
    id: `row-${id}`,
    supplier_cat_id: id,
    parent_cat_id: parent,
    name_src: { [LANG]: name === undefined ? `CATEGORY ${id}` : name },
    brand: 'roly',
    sort_order: Number(id) || 0,
    state: 'ACTIVE',
    creator_category_id: null,
    mode: 'AUTO' as CategoryMode,
    applied_hash: null,
    ...rest,
  };
};

const state = (
  categories: LedgerCategoryView[],
  shop: ShopCollection[] = [],
  auto: LedgerAutoCollectionView[] = [],
): CollectionState => ({
  categories,
  auto,
  shop: new Map(shop.map((c) => [c.id, c])),
});

const itemOf = (plan: CollectionPlan, key: string) =>
  plan.items.find((i) => i.key === key);
const targetOf = (plan: CollectionPlan, key: string) =>
  plan.targets.find((t) => t.key === key);

/** The state after a writer executed a plan: every created collection exists. */
function written(
  before: CollectionState,
  plan: CollectionPlan,
): CollectionState {
  const shop = new Map(before.shop);
  const idOf = new Map<string, string>();
  for (const item of plan.items) {
    const id = item.creator_category_id ?? `col-${item.external_ref}`;
    idOf.set(item.external_ref, id);
    if (item.action === 'CREATE') {
      shop.set(id, {
        id,
        external_ref: item.external_ref,
        parent_id: item.parent_ref ? idOf.get(item.parent_ref)! : null,
        slug: item.slug_base,
        name: item.name,
      });
    } else if (item.action === 'UPDATE') {
      const row = { ...shop.get(id)! };
      if (item.set?.name) row.name = item.name;
      if (item.set?.parent) {
        row.parent_id = item.parent_ref ? idOf.get(item.parent_ref)! : null;
      }
      shop.set(id, row);
    }
  }
  const hashOf = (ref: string) =>
    plan.items.find((i) => i.external_ref === ref);
  return {
    shop,
    categories: before.categories.map((row) => {
      const item = hashOf(`sup:roly:cat:${row.supplier_cat_id}`);
      return item && item.action !== 'NONE'
        ? {
            ...row,
            creator_category_id: idOf.get(item.external_ref)!,
            applied_hash: item.applied_hash,
          }
        : row;
    }),
    auto: AUTO_RULES.map((rule) => {
      const item = hashOf(`sup:roly:auto:${rule.rule_key}`);
      const old = before.auto.find((a) => a.rule_key === rule.rule_key);
      if (!item) return old;
      return item.action === 'NONE' && old
        ? old
        : {
            id: old?.id ?? `auto-${rule.rule_key}`,
            rule_key: rule.rule_key,
            creator_category_id: idOf.get(item.external_ref)!,
            applied_hash: item.applied_hash,
          };
    }).filter((a): a is LedgerAutoCollectionView => a !== undefined),
  };
}

describe('collection rules: rule collections', () => {
  it('plans the two groups, parents first, with names of the primary locale', () => {
    const plan = rules.planCollections(state([]), settings);
    expect(
      plan.items.map((i) => [i.key, i.action, i.parent_ref, i.depth, i.name]),
    ).toEqual([
      ['brands', 'CREATE', null, 0, 'Varumärken'],
      ['brand:roly', 'CREATE', 'sup:roly:auto:brands', 1, 'Roly'],
      ['brand:stamina', 'CREATE', 'sup:roly:auto:brands', 1, 'Stamina'],
      ['audience', 'CREATE', null, 0, 'Målgrupp'],
      ['audience:men', 'CREATE', 'sup:roly:auto:audience', 1, 'Herr'],
      ['audience:women', 'CREATE', 'sup:roly:auto:audience', 1, 'Dam'],
      ['audience:unisex', 'CREATE', 'sup:roly:auto:audience', 1, 'Unisex'],
      ['audience:kids', 'CREATE', 'sup:roly:auto:audience', 1, 'Barn'],
    ]);
    expect(itemOf(plan, 'brand:roly')).toMatchObject({
      kind: 'auto',
      ledger_id: null,
      external_ref: 'sup:roly:auto:brand:roly',
      creator_category_id: null,
      slug_base: 'roly',
      applied_hash: collectionHash('Roly', 'sup:roly:auto:brands'),
    });
    // Products are linked to the children only.
    expect(plan.targets.map((t) => t.key)).toEqual([
      'brand:roly',
      'brand:stamina',
      'audience:men',
      'audience:women',
      'audience:unisex',
      'audience:kids',
    ]);
    const en = rules.planCollections(
      state([]),
      makeSettings({ scope: { primary_locale: 'de' } }),
    );
    expect(itemOf(en, 'audience:kids')!.name).toBe('Kids');
  });

  it('plans nothing for collections that were written (a second run)', () => {
    const first = state([cat('1', null), cat('2', '1')]);
    const plan = rules.planCollections(first, settings);
    const again = rules.planCollections(written(first, plan), settings);
    expect(again.items.length).toBe(plan.items.length);
    expect(again.items.every((i) => i.action === 'NONE')).toBe(true);
    expect(again.items.every((i) => i.creator_category_id !== null)).toBe(true);
    expect(again.targets.every((t) => t.creator_category_id !== null)).toBe(
      true,
    );
  });

  it('gives the brand rule of a known origin and none otherwise', () => {
    expect(rules.brandRule(makeModel({ origin: 'roly' }))).toBe('brand:roly');
    expect(rules.brandRule(makeModel({ origin: 'Stamina' }))).toBe(
      'brand:stamina',
    );
    expect(rules.brandRule(makeModel({ origin: 'toString' }))).toBeNull();
    expect(rules.brandRule(makeModel({ origin: null }))).toBeNull();
  });
});

describe('collection rules: audience', () => {
  const map = GENDER_CODE_MAP as Record<string, AudienceKey>;
  beforeAll(() => {
    // The real table holds the supplier's codes; the test adds its own.
    expect(GENDER_CODE_MAP).toEqual({ HO: 'men', MU: 'women', UN: 'unisex' });
    map.M = 'men';
    map.W = 'women';
  });
  afterAll(() => {
    delete map.M;
    delete map.W;
  });

  it('maps a gender code through the table', () => {
    expect(rules.audience(makeModel({ gender: 'M' }))).toEqual({
      keys: ['men'],
      unmapped_code: null,
    });
    expect(rules.audience(makeModel({ gender: null }))).toEqual({
      keys: [],
      unmapped_code: null,
    });
  });

  it('links nothing for an unmapped code and names the code', () => {
    expect(rules.audience(makeModel({ gender: 'X9' }))).toEqual({
      keys: [],
      unmapped_code: 'X9',
    });
    // An inherited member name is not a mapped code.
    expect(rules.audience(makeModel({ gender: 'constructor' })).keys).toEqual(
      [],
    );
  });

  it('files a children’s model under kids only, whatever its gender code', () => {
    const kids = makeModel({ gender: 'X9', raw: { is_for_children: true } });
    expect(rules.audience(kids)).toEqual({
      keys: ['kids'],
      unmapped_code: null,
    });
  });

  it('files a model that mixes child and adult sizes under kids and its gender', () => {
    const mixed = makeModel({
      gender: 'W',
      raw: { is_for_children: null, children_mixed: true },
    });
    expect(rules.audience(mixed)).toEqual({
      keys: ['kids', 'women'],
      unmapped_code: null,
    });
    const unmapped = makeModel({
      gender: 'X9',
      raw: { is_for_children: null, children_mixed: true },
    });
    expect(rules.audience(unmapped)).toEqual({
      keys: ['kids'],
      unmapped_code: 'X9',
    });
  });

  it('turns rules and categories into link ids, categories first', () => {
    const index = makeIndex(
      { '20': { id: 'col-20', sort: 2 }, '10': { id: 'col-10', sort: 1 } },
      {
        'brand:roly': 'col-roly',
        'audience:men': 'col-men',
        'audience:kids': 'col-kids',
      },
    );
    const model = makeModel({
      gender: 'M',
      raw: { category_ids: ['20', '10', '99'] },
    });
    expect(rules.wantedLinks(model, index)).toEqual({
      ids: ['col-10', 'col-20', 'col-roly', 'col-men'],
      issues: [],
    });
    expect(categoryLinkIds(model, index)).toEqual(['col-10', 'col-20']);
  });

  it('raises GENDER_UNMAPPED with the code as the field, and links no audience', () => {
    const index = makeIndex(
      {},
      { 'brand:roly': 'col-roly', 'audience:men': 'col-men' },
    );
    const out = rules.wantedLinks(makeModel({ gender: 'X9' }), index);
    expect(out.ids).toEqual(['col-roly']);
    expect(out.issues).toEqual([
      {
        level: 'WARN',
        code: 'GENDER_UNMAPPED',
        ref: 'CA6554',
        field: 'gender:X9',
        message: expect.any(String) as string,
      },
    ]);
  });
});

describe('collection rules: supplier categories', () => {
  it('plans the supplier tree, parents first, roots at level 0', () => {
    const plan = rules.planCollections(
      state([cat('3', '2'), cat('2', '1'), cat('1', null)]),
      settings,
    );
    const cats = plan.items.filter((i) => i.kind === 'category');
    expect(
      cats.map((i) => [i.key, i.action, i.parent_ref, i.depth, i.name]),
    ).toEqual([
      ['1', 'CREATE', null, 0, 'Category 1'],
      ['2', 'CREATE', 'sup:roly:cat:1', 1, 'Category 2'],
      ['3', 'CREATE', 'sup:roly:cat:2', 2, 'Category 3'],
    ]);
    expect(cats[0]).toMatchObject({
      ledger_id: 'row-1',
      external_ref: 'sup:roly:cat:1',
      slug_base: 'category-1',
      sort_order: 1,
    });
    expect(plan.issues).toEqual([]);
  });

  it('creates no collection below level 2 and links to the ancestor at level 2', () => {
    const plan = rules.planCollections(
      state([
        cat('1', null),
        cat('2', '1'),
        cat('3', '2'),
        cat('4', '3'),
        cat('5', '4'),
      ]),
      settings,
    );
    expect(itemOf(plan, '4')).toBeUndefined();
    expect(itemOf(plan, '5')).toBeUndefined();
    expect(targetOf(plan, '4')).toMatchObject({
      external_ref: 'sup:roly:cat:3',
    });
    expect(targetOf(plan, '5')).toMatchObject({
      external_ref: 'sup:roly:cat:3',
    });
    expect(plan.issues.map((i) => [i.code, i.ref, i.level])).toEqual([
      ['CATEGORY_DEPTH_FLATTENED', '4', 'INFO'],
      ['CATEGORY_DEPTH_FLATTENED', '5', 'INFO'],
    ]);
    // In a dry run both link to the collection that would be created.
    const index = rules.previewIndex(plan);
    expect(index.by_category.get('5')!.creator_category_id).toBe(
      pendingCollectionId('sup:roly:cat:3'),
    );
  });

  it('links a MAPPED category to the owner’s collection and never plans that collection', () => {
    const mine: ShopCollection = {
      id: 'col-mine',
      external_ref: null,
      parent_id: null,
      slug: 'mine',
      name: 'Mine',
    };
    const plan = rules.planCollections(
      state(
        [
          cat('1', null, { mode: 'MAPPED', creator_category_id: 'col-mine' }),
          cat('2', '1'),
        ],
        [mine],
      ),
      settings,
    );
    expect(itemOf(plan, '1')).toBeUndefined();
    expect(targetOf(plan, '1')).toEqual({
      source: 'category',
      key: '1',
      external_ref: null,
      creator_category_id: 'col-mine',
      sort_order: 1,
    });
    // Its child is a root of the import's own tree.
    expect(itemOf(plan, '2')).toMatchObject({ parent_ref: null, depth: 0 });
    expect(plan.items.some((i) => i.creator_category_id === 'col-mine')).toBe(
      false,
    );
  });

  it('reports a MAPPED category whose collection is gone and links nothing', () => {
    const plan = rules.planCollections(
      state([cat('1', null, { mode: 'MAPPED', creator_category_id: 'gone' })]),
      settings,
    );
    expect(targetOf(plan, '1')).toBeUndefined();
    expect(plan.issues.map((i) => [i.code, i.ref])).toEqual([
      ['CATEGORY_UNMAPPED', '1'],
    ]);
  });

  it('plans no collection and no link for an IGNORED category', () => {
    const plan = rules.planCollections(
      state([cat('1', null, { mode: 'IGNORED' }), cat('2', '1')]),
      settings,
    );
    expect(itemOf(plan, '1')).toBeUndefined();
    expect(targetOf(plan, '1')).toBeUndefined();
    expect(itemOf(plan, '2')).toMatchObject({ parent_ref: null, depth: 0 });
    expect(plan.issues).toEqual([]);
  });

  it('rewrites name and parent only while they are what the import wrote', () => {
    const first = state([cat('1', null), cat('2', '1')]);
    const done = written(first, rules.planCollections(first, settings));
    // The supplier renames category 2.
    const renamed: CollectionState = {
      ...done,
      categories: done.categories.map((c) =>
        c.supplier_cat_id === '2'
          ? { ...c, name_src: { [LANG]: 'NEW NAME' } }
          : c,
      ),
    };
    const plan = rules.planCollections(renamed, settings);
    expect(itemOf(plan, '2')).toMatchObject({
      action: 'UPDATE',
      set: { name: true },
      name: 'New Name',
      applied_hash: collectionHash('New Name', 'sup:roly:cat:1'),
    });
    expect(itemOf(plan, '1')!.action).toBe('NONE');

    // The owner renamed the collection first: it is left alone.
    const id = done.categories.find(
      (c) => c.supplier_cat_id === '2',
    )!.creator_category_id!;
    const edited: CollectionState = {
      ...renamed,
      shop: new Map(renamed.shop).set(id, {
        ...renamed.shop.get(id)!,
        name: 'Owner name',
      }),
    };
    const kept = rules.planCollections(edited, settings);
    expect(itemOf(kept, '2')!.action).toBe('NONE');
    expect(itemOf(kept, '2')!.set).toBeUndefined();
    // ... and is still used for links.
    expect(targetOf(kept, '2')!.creator_category_id).toBe(id);
  });

  it('moves a collection when the supplier moved the category, unless the owner moved it', () => {
    const first = state([cat('1', null), cat('2', null), cat('3', '1')]);
    const done = written(first, rules.planCollections(first, settings));
    const moved: CollectionState = {
      ...done,
      categories: done.categories.map((c) =>
        c.supplier_cat_id === '3' ? { ...c, parent_cat_id: '2' } : c,
      ),
    };
    expect(itemOf(rules.planCollections(moved, settings), '3')).toMatchObject({
      action: 'UPDATE',
      set: { parent: true },
      parent_ref: 'sup:roly:cat:2',
    });
    const id = done.categories.find(
      (c) => c.supplier_cat_id === '3',
    )!.creator_category_id!;
    const ownerMoved: CollectionState = {
      ...moved,
      shop: new Map(moved.shop).set(id, {
        ...moved.shop.get(id)!,
        parent_id: null,
      }),
    };
    expect(
      itemOf(rules.planCollections(ownerMoved, settings), '3')!.action,
    ).toBe('NONE');
  });

  it('adopts a collection that carries the reference when the ledger lost it', () => {
    const found: ShopCollection = {
      id: 'col-old',
      external_ref: 'sup:roly:cat:1',
      parent_id: null,
      slug: 'old',
      name: 'Owner name',
    };
    const plan = rules.planCollections(
      state([cat('1', null)], [found]),
      settings,
    );
    expect(itemOf(plan, '1')).toMatchObject({
      action: 'ADOPT',
      creator_category_id: 'col-old',
    });
    expect(itemOf(plan, '1')!.set).toBeUndefined();
    expect(targetOf(plan, '1')!.creator_category_id).toBe('col-old');
  });

  it('does not create again a collection the owner deleted', () => {
    const plan = rules.planCollections(
      state(
        [
          cat('1', null, { creator_category_id: 'deleted', applied_hash: 'h' }),
          cat('2', '1'),
        ],
        [],
        [
          {
            id: 'auto-1',
            rule_key: 'brand:stamina',
            creator_category_id: 'deleted-too',
            applied_hash: 'h',
          },
        ],
      ),
      settings,
    );
    expect(itemOf(plan, '1')).toBeUndefined();
    expect(targetOf(plan, '1')).toBeUndefined();
    expect(itemOf(plan, 'brand:stamina')).toBeUndefined();
    expect(targetOf(plan, 'brand:stamina')).toBeUndefined();
    expect(itemOf(plan, '2')).toMatchObject({
      action: 'CREATE',
      parent_ref: null,
    });
    expect(plan.issues.map((i) => [i.code, i.ref, i.field])).toEqual([
      ['CATEGORY_UNMAPPED', '1', 'deleted'],
    ]);
  });

  it('keeps the collection of a category the supplier dropped and makes none for one it never had', () => {
    const first = state([cat('1', null)]);
    const done = written(first, rules.planCollections(first, settings));
    const gone: CollectionState = {
      ...done,
      categories: [
        {
          ...done.categories[0],
          state: 'MISSING',
          name_src: { [LANG]: 'RENAMED' },
        },
        cat('2', null, { state: 'MISSING' }),
      ],
    };
    const plan = rules.planCollections(gone, settings);
    expect(itemOf(plan, '1')!.action).toBe('NONE');
    expect(targetOf(plan, '1')).toBeDefined();
    expect(itemOf(plan, '2')).toBeUndefined();
    expect(targetOf(plan, '2')).toBeUndefined();
  });

  it('cleans a category name and reports a category without one', () => {
    const nul = String.fromCharCode(0);
    const plan = rules.planCollections(
      state([
        cat('1', null, { name: `T-SHIRTS${nul} <B>&` }),
        cat('2', null, { name: 'NULL' }),
        { ...cat('3', null), name_src: { 'es-ES': 'CAMISETAS' } },
      ]),
      settings,
    );
    expect(itemOf(plan, '1')!.name).toBe('T-Shirts <b>&');
    expect(itemOf(plan, '1')!.slug_base).toBe('t-shirts');
    expect(itemOf(plan, '2')).toBeUndefined();
    // Another language is better than no collection.
    expect(itemOf(plan, '3')!.name).toBe('Camisetas');
    expect(plan.issues.map((i) => [i.code, i.ref, i.field])).toEqual([
      ['CATEGORY_UNMAPPED', '2', 'name'],
    ]);
  });

  it('names a category from the curated list before the supplier name', () => {
    const names = Object.assign(Object.create(null) as Record<string, string>, {
      '1': 'Nyheter',
      '2': '',
    });
    const rows = [
      cat('1', null, { name: 'Novedades' }),
      cat('2', null, { name: 'Camisetas y polos' }),
      cat('3', null, { name: null }),
    ];
    const plan = rules.planCollections(state(rows), {
      ...settings,
      category_names: names,
    });
    // Listed: the curated name wins.
    expect(itemOf(plan, '1')?.name).toBe('Nyheter');
    // A blank entry is no override: the supplier name stays.
    expect(itemOf(plan, '2')?.name).toBe('Camisetas y polos');
    // Not listed and no supplier name: reported as before.
    expect(itemOf(plan, '3')).toBeUndefined();

    // A collection the import wrote under the Spanish name is renamed.
    const before = rules.planCollections(state(rows), settings);
    const after = rules.planCollections(written(state(rows), before), {
      ...settings,
      category_names: names,
    });
    expect(itemOf(after, '1')).toMatchObject({
      action: 'UPDATE',
      name: 'Nyheter',
      set: { name: true },
    });
    expect(itemOf(after, '2')?.action).toBe('NONE');
  });

  it('plans exactly as before without a curated list', () => {
    const rows = [
      cat('1', null, { name: 'Novedades' }),
      cat('2', '1', { name: 'Camisetas y polos' }),
    ];
    const plain = rules.planCollections(state(rows), settings);
    expect(itemOf(plain, '1')?.name).toBe('Novedades');
    for (const category_names of [null, undefined]) {
      expect(
        rules.planCollections(state(rows), { ...settings, category_names }),
      ).toEqual(plain);
    }
    // A list that does not name the category changes nothing either.
    expect(
      rules.planCollections(state(rows), {
        ...settings,
        category_names: Object.create(null) as Record<string, string>,
      }),
    ).toEqual(plain);
  });

  it('survives a loop in the supplier tree', () => {
    const plan = rules.planCollections(
      state([cat('1', '2'), cat('2', '1')]),
      settings,
    );
    expect(itemOf(plan, '1')).toMatchObject({ depth: 0, parent_ref: null });
    expect(itemOf(plan, '2')).toMatchObject({ depth: 0, parent_ref: null });
  });

  it('builds the preview index with pending ids for collections not written yet', () => {
    const mine: ShopCollection = {
      id: 'col-mine',
      external_ref: null,
      parent_id: null,
      slug: 'mine',
      name: 'Mine',
    };
    const plan = rules.planCollections(
      state(
        [
          cat('1', null),
          cat('2', null, { mode: 'MAPPED', creator_category_id: 'col-mine' }),
        ],
        [mine],
      ),
      settings,
    );
    const index = rules.previewIndex(plan);
    expect(index.by_category.get('1')).toEqual({
      creator_category_id: 'pending:sup:roly:cat:1',
      sort_order: 1,
    });
    expect(index.by_category.get('2')).toEqual({
      creator_category_id: 'col-mine',
      sort_order: 2,
    });
    expect(index.by_rule.get('brand:roly')).toBe(
      'pending:sup:roly:auto:brand:roly',
    );
    expect(isPendingCollectionId(index.by_rule.get('audience:kids')!)).toBe(
      true,
    );
    expect(index.by_rule.has('brands')).toBe(false);
  });
});

describe('collection rules: links of a product (planner)', () => {
  const planner = new ModelPlanner(rules);
  const index = makeIndex(
    { '10': { id: 'col-10', sort: 1 }, '20': { id: 'col-20', sort: 2 } },
    { 'brand:roly': 'col-roly' },
  );
  const imported = (): Rows => {
    const rows: Rows = {
      model: makeModel({ raw: { category_ids: ['20', '10'] } }),
      variants: fourVariants(),
      shop: null,
    };
    const plan = planner.plan(planInput(rows, settings, index));
    expect(plan.links).toEqual({
      add: ['col-10', 'col-20', 'col-roly'],
      remove: [],
    });
    // The primary collection is the first supplier category, never a rule.
    expect(plan.product!.create!.primary_creator_category_id).toBe('col-10');
    return executePlan(rows, plan, settings);
  };

  it('removes a link only when the import added it', () => {
    const rows = imported();
    rows.shop!.link_ids.push('col-owner');
    // The model leaves category 20.
    rows.model = {
      ...rows.model,
      raw: { ...rows.model.raw, category_ids: ['10'] },
    };
    const plan = planner.plan(planInput(rows, settings, index));
    expect(plan.links).toEqual({ add: [], remove: ['col-20'] });
    const after = executePlan(rows, plan, settings);
    expect(after.shop!.link_ids.sort()).toEqual([
      'col-10',
      'col-owner',
      'col-roly',
    ]);
    expect(after.model.applied!.product!.links).toEqual(['col-10', 'col-roly']);
    expect(planner.plan(planInput(after, settings, index)).action).toBe(
      'UNCHANGED',
    );
  });

  it('never removes a link the owner added, even one the import no longer wants', () => {
    const rows = imported();
    rows.shop!.link_ids.push('col-owner');
    const plan = planner.plan(planInput(rows, settings, index));
    expect(plan.action).toBe('UNCHANGED');
    expect(plan.links).toEqual({ add: [], remove: [] });
  });

  it('does not add again a link the owner removed', () => {
    const rows = imported();
    rows.shop!.link_ids = rows.shop!.link_ids.filter((id) => id !== 'col-20');
    const plan = planner.plan(planInput(rows, settings, index));
    expect(plan.links).toEqual({ add: [], remove: [] });
    // The removal is remembered (a ledger write), then the model is stable.
    expect(plan.write).toBe(true);
    const after = executePlan(rows, plan, settings);
    expect(after.model.applied!.product!.links_dropped).toEqual(['col-20']);
    expect(after.model.applied!.product!.links).toEqual(['col-10', 'col-roly']);
    expect(planner.plan(planInput(after, settings, index)).action).toBe(
      'UNCHANGED',
    );
  });

  it('adds the link of a category the model joins later', () => {
    const rows = imported();
    const wider = makeIndex(
      {
        '10': { id: 'col-10', sort: 1 },
        '20': { id: 'col-20', sort: 2 },
        '30': { id: 'col-30', sort: 3 },
      },
      { 'brand:roly': 'col-roly' },
    );
    rows.model = {
      ...rows.model,
      raw: { ...rows.model.raw, category_ids: ['20', '10', '30'] },
    };
    const plan = planner.plan(planInput(rows, settings, wider));
    expect(plan.links).toEqual({ add: ['col-30'], remove: [] });
    // The primary collection is fixed at create.
    expect(plan.product).toBeUndefined();
  });
});
