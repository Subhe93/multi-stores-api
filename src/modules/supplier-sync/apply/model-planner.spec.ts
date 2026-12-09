import { MAX_VARIANTS_PER_MODEL } from './apply.constants';
import type {
  ApplySettings,
  CollectionIndex,
  LedgerVariantView,
  ModelPlan,
} from './apply.types';
import { CollectionRules } from './collection-rules';
import { appliedHash, fieldHash } from './hash';
import { ModelPlanner } from './model-planner';
import {
  deepKeys,
  executePlan,
  fourVariants,
  LANG,
  makeIndex,
  makeModel,
  makeSettings,
  makeVariant,
  planInput,
  READ_ID,
  RUN_ID,
  type Rows,
} from './planner-fixtures.mockspec';

// T-U3: the plan of one model (PHASE2-DESIGN 5, 8, 12).

const planner = new ModelPlanner(new CollectionRules());
const index = makeIndex(
  { '10': { id: 'col-10', sort: 1 } },
  { 'brand:roly': 'col-roly' },
);
const base = makeSettings();

const fresh = (variants = fourVariants()): Rows => ({
  model: makeModel({ raw: { category_ids: ['10'] } }),
  variants,
  shop: null,
});
const plan = (
  rows: Rows,
  settings: ApplySettings = base,
  collections: CollectionIndex = index,
): ModelPlan => planner.plan(planInput(rows, settings, collections));
/** Plans and "writes" (the stand-in writer of the fixtures). */
const run = (
  rows: Rows,
  settings: ApplySettings = base,
): { rows: Rows; plan: ModelPlan } => {
  const p = plan(rows, settings);
  return { rows: executePlan(rows, p, settings), plan: p };
};
const imported = (variants = fourVariants()): Rows => {
  const out = run(fresh(variants));
  expect(out.plan.action).toBe('CREATE');
  return out.rows;
};
/** The next whole read saw every row of `rows` except the item codes given. */
const nextRead = (
  rows: Rows,
  readId: string,
  missing: string[] = [],
): Rows => ({
  ...rows,
  // A fetch that sees the model writes the state column ACTIVE again.
  model: {
    ...rows.model,
    state: 'ACTIVE',
    missing_count: 0,
    last_seen_run_id: readId,
  },
  variants: rows.variants.map((v) =>
    missing.includes(v.supplier_sku)
      ? { ...v, state: 'MISSING' }
      : { ...v, state: 'ACTIVE', last_seen_run_id: readId },
  ),
});
const withRead = (
  readId: string,
  over: Parameters<typeof makeSettings>[0] = {},
) => makeSettings({ ...over, ledger_run_id: readId });
const shopVariant = (rows: Rows, sku: string) =>
  rows.shop!.variants.find(
    (v) => v.external_ref === `sup:roly:variant:${sku}`,
  )!;
const codes = (p: ModelPlan) => p.issues.map((i) => i.code);

describe('model planner: first import', () => {
  it('creates the product, its text, its variants and its links', () => {
    const p = plan(fresh());
    expect(p.action).toBe('CREATE');
    expect(p.write).toBe(true);
    expect(p.product_id).toBeNull();
    expect(p.product!.create).toMatchObject({
      external_ref: 'sup:roly:model:CA6554',
      status: 'DRAFT',
      base_price: '0',
      primary_creator_category_id: 'col-10',
    });
    expect(p.product!.create!.variant_option_config.map((e) => e.name)).toEqual(
      ['Färg', 'Storlek'],
    );
    expect(p.text!.create!.title).toBe('Beagle T-Shirt');
    expect(p.variants.create.map((v) => v.external_ref)).toEqual([
      'sup:roly:variant:CA6554101',
      'sup:roly:variant:CA6554102',
      'sup:roly:variant:CA6554201',
      'sup:roly:variant:CA6554202',
    ]);
    expect(p.variants.create.every((v) => v.is_active)).toBe(true);
    expect(p.variants).toMatchObject({
      activate: [],
      deactivate: [],
      relink: [],
    });
    expect(p.links).toEqual({ add: ['col-10', 'col-roly'], remove: [] });
    expect(p.images).toBeUndefined();
    expect(p.publish).toBeUndefined();
    expect(p.locks_new).toEqual([]);
    expect(p.issues).toEqual([]);
    expect(p.preview).toEqual({
      before: null,
      after: {
        title: 'Beagle T-Shirt',
        status: 'DRAFT',
        variants: 4,
        active_variants: 4,
        colors: ['White', 'Black'],
        sizes: ['S', 'M'],
        links: 2,
      },
    });
  });

  it('computes the whole applied state and its hash', () => {
    const p = plan(fresh());
    expect(p.ledger.state).toBeUndefined();
    expect(p.ledger.applied).toEqual({
      v: 1,
      excluded: null,
      product: {
        text_lang: LANG,
        fields: {
          title: fieldHash('Beagle T-Shirt'),
          description: fieldHash(p.text!.create!.description),
          brand: fieldHash('Roly'),
          mpn: fieldHash('CA6554'),
        },
        status: 'DRAFT',
        status_before_archive: null,
        archived: null,
        option_names: { color: 'Färg', size: 'Storlek' },
        option_values: {
          color: { '01': 'White', '02': 'Black' },
          size: { '1': 'S', '2': 'M' },
        },
        links: ['col-10', 'col-roly'],
        links_dropped: [],
        image_mode: 'none',
        no_active_runs: [],
        translated: false,
      },
    });
    expect(p.ledger.applied_hash).toBe(appliedHash(p.ledger.applied!));
    expect(p.ledger.applied_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('creates a variant the supplier lost, or a left-out outlet item, inactive', () => {
    const variants = [
      makeVariant('01', '1'),
      makeVariant('01', '2', { state: 'MISSING' }),
      makeVariant('02', '1', { raw: { outlet: true } }),
      makeVariant('02', '2', { last_seen_run_id: 'older-read' }),
    ];
    const p = plan(fresh(variants));
    expect(
      p.variants.create.map((v) => [v.is_active, v.sync_deactivated]),
    ).toEqual([
      [true, false],
      [false, true],
      [false, true],
      [false, true],
    ]);
  });

  it('skips a model without a name in the text language', () => {
    const p = plan(fresh(), makeSettings({ text_lang: 'sv-SE' }));
    expect(p).toMatchObject({
      action: 'SKIP',
      skip_reason: 'TITLE_MISSING',
      write: false,
      ledger: {},
    });
    expect(p.issues.map((i) => [i.code, i.level, i.ref])).toEqual([
      ['TITLE_MISSING', 'WARN', 'CA6554'],
    ]);
  });

  it('skips a model that is too large', () => {
    const variants: LedgerVariantView[] = [];
    for (let i = 0; i <= MAX_VARIANTS_PER_MODEL; i += 1) {
      variants.push(makeVariant('01', String(i), { size_name: `S${i}` }));
    }
    const p = plan(fresh(variants));
    expect(p).toMatchObject({
      action: 'SKIP',
      skip_reason: 'MODEL_TOO_LARGE',
      write: false,
    });
    expect(p.variants.create).toEqual([]);
    expect(codes(p)).toEqual(['MODEL_TOO_LARGE']);
    // Exactly the cap is still written.
    expect(plan(fresh(variants.slice(1))).action).toBe('CREATE');
  });

  it('does not import a model the read did not see', () => {
    const rows = fresh();
    rows.model = { ...rows.model, state: 'MISSING', missing_count: 3 };
    expect(plan(rows)).toMatchObject({ action: 'UNCHANGED', write: false });
    const stale = fresh();
    stale.model = { ...stale.model, last_seen_run_id: 'older-read' };
    expect(plan(stale)).toMatchObject({ action: 'UNCHANGED', write: false });
  });

  it('skips an excluded model without an issue and without a write', () => {
    const rows = fresh();
    rows.model = {
      ...rows.model,
      applied: {
        v: 1,
        excluded: { reason: 'owner', run_id: null },
        product: null,
      },
    };
    const p = plan(rows);
    expect(p).toMatchObject({
      action: 'SKIP',
      skip_reason: 'MODEL_EXCLUDED',
      write: false,
      issues: [],
    });
    // The state column alone excludes as well.
    const byColumn = fresh();
    byColumn.model = { ...byColumn.model, state: 'EXCLUDED' };
    expect(plan(byColumn).skip_reason).toBe('MODEL_EXCLUDED');
  });

  it('reports a model without colour or size codes and duplicate colour names', () => {
    const noColor = plan(
      fresh([makeVariant(null, '1'), makeVariant(null, '2')]),
    );
    expect(noColor.action).toBe('CREATE');
    expect(noColor.issues.map((i) => [i.code, i.level, i.field])).toEqual([
      ['OPTION_MISSING', 'INFO', 'color'],
    ]);
    expect(noColor.variants.create[0].options).toEqual({ Storlek: 'S' });
    const dup = plan(
      fresh([
        makeVariant('05', '1', { color_name: 'BLUE' }),
        makeVariant('55', '1', { color_name: 'BLUE' }),
      ]),
    );
    expect(dup.issues.map((i) => [i.code, i.level, i.field])).toEqual([
      ['COLOR_NAME_DUPLICATE', 'INFO', 'color'],
    ]);
    expect(dup.variants.create.map((v) => v.options['Färg'])).toEqual([
      'Blue (05)',
      'Blue (55)',
    ]);
  });

  it('writes supplier image addresses only when the limits passed in code', () => {
    const withImages = (): Rows => {
      const rows = fresh([
        makeVariant('01', '1', {
          raw: { image: 'https://static.gorfactory.es/w.jpg' },
        }),
      ]);
      rows.model = {
        ...rows.model,
        raw: {
          ...rows.model.raw,
          images: [
            'https://static.gorfactory.es/1.jpg',
            'https://evil.example.com/2.jpg',
            'https://static.gorfactory.es/3.jpg',
          ],
        },
      };
      return rows;
    };
    // The option alone is not enough.
    const refused = plan(
      withImages(),
      makeSettings({ options: { image_mode: 'supplier_url' } }),
    );
    expect(refused.images).toBeUndefined();
    expect(
      refused.product!.create!.variant_option_config[0].imageMap,
    ).toBeUndefined();
    expect(refused.ledger.applied!.product!.image_mode).toBe('none');
    // Nor is the permission without the option.
    expect(
      plan(withImages(), makeSettings({ images_allowed: true })).images,
    ).toBeUndefined();

    const settings = makeSettings({
      options: { image_mode: 'supplier_url' },
      images_allowed: true,
    });
    const p = plan(withImages(), settings);
    expect(p.images).toEqual({
      create: [
        {
          url: 'https://static.gorfactory.es/1.jpg',
          sort_order: 0,
          is_featured: true,
        },
        {
          url: 'https://static.gorfactory.es/3.jpg',
          sort_order: 1,
          is_featured: false,
        },
      ],
      remove_ids: [],
    });
    expect(p.product!.create!.variant_option_config[0].imageMap).toEqual({
      White: 'https://static.gorfactory.es/w.jpg',
    });
    expect(p.issues.map((i) => [i.code, i.level])).toEqual([
      ['IMAGE_REFUSED', 'WARN'],
    ]);
    expect(p.ledger.applied!.product!.image_mode).toBe('supplier_url');
    // Written once: the next run plans no image.
    const after = executePlan(withImages(), p, settings);
    expect(plan(after, settings)).toMatchObject({
      action: 'UNCHANGED',
      write: false,
    });
  });
});

describe('model planner: a later run', () => {
  it('plans UNCHANGED with no write for a model it already wrote', () => {
    const rows = imported();
    const p = plan(rows);
    expect(p).toMatchObject({
      action: 'UNCHANGED',
      write: false,
      product_id: rows.shop!.id,
      ledger: {},
      links: { add: [], remove: [] },
      locks_new: [],
      issues: [],
    });
    expect(p.product).toBeUndefined();
    expect(p.text).toBeUndefined();
    expect(p.option_config).toBeUndefined();
    expect(p.option_renames).toBeUndefined();
    expect(p.variants).toEqual({
      create: [],
      activate: [],
      deactivate: [],
      relink: [],
    });
    expect(p.preview.before).toEqual(p.preview.after);
  });

  it('is stable for every shape of model: plan, write, plan again', () => {
    const shapes: LedgerVariantView[][] = [
      fourVariants(),
      [makeVariant(null, '1'), makeVariant(null, '2')],
      [makeVariant('01', null)],
      [makeVariant(null, null)],
      [
        makeVariant('05', '1', { color_name: 'BLUE' }),
        makeVariant('55', '1', { color_name: 'BLUE' }),
        makeVariant('77', '2', { color_name: null, raw: { outlet: true } }),
        makeVariant('01', '3', { state: 'MISSING' }),
      ],
    ];
    for (const variants of shapes) {
      const rows = imported(variants);
      expect(plan(rows)).toMatchObject({ action: 'UNCHANGED', write: false });
    }
  });

  it('creates a variant that is new at the supplier and appends its values', () => {
    const rows = imported();
    rows.variants = [...rows.variants, makeVariant('05', '3')];
    const out = run(rows);
    expect(out.plan.action).toBe('UPDATE');
    expect(out.plan.variants.create).toEqual([
      {
        supplier_sku: 'CA6554305',
        external_ref: 'sup:roly:variant:CA6554305',
        options: { Färg: 'Red', Storlek: 'L' },
        price_adjustment: '0',
        is_active: true,
        sync_deactivated: false,
        recreated: false,
      },
    ]);
    expect(out.plan.option_config!.map((e) => e.values)).toEqual([
      ['White', 'Black', 'Red'],
      ['S', 'M', 'L'],
    ]);
    expect(out.plan.product).toBeUndefined();
    expect(out.plan.text).toBeUndefined();
    expect(out.plan.preview.after).toMatchObject({
      variants: 5,
      active_variants: 5,
    });
    expect(out.rows.model.applied!.product!.option_values.color['05']).toBe(
      'Red',
    );
    expect(plan(out.rows).action).toBe('UNCHANGED');
  });

  it('sets a variant the supplier lost inactive, and active again when it is back', () => {
    const rows = imported();
    const sku = 'CA6554101';
    const lost = run(nextRead(rows, 'read-2', [sku]), withRead('read-2'));
    expect(lost.plan.action).toBe('UPDATE');
    expect(lost.plan.variants.deactivate).toEqual([
      { variant_id: shopVariant(rows, sku).id, supplier_sku: sku },
    ]);
    expect(lost.plan.variants.create).toEqual([]);
    expect(shopVariant(lost.rows, sku).is_active).toBe(false);
    expect(
      lost.rows.variants.find((v) => v.supplier_sku === sku)!.sync_deactivated,
    ).toBe(true);
    expect(plan(lost.rows, withRead('read-2')).action).toBe('UNCHANGED');

    const back = run(nextRead(lost.rows, 'read-3'), withRead('read-3'));
    expect(back.plan.variants.activate).toEqual([
      { variant_id: shopVariant(rows, sku).id, supplier_sku: sku },
    ]);
    expect(shopVariant(back.rows, sku).is_active).toBe(true);
    expect(plan(back.rows, withRead('read-3')).action).toBe('UNCHANGED');
  });

  it('treats a row an older read saw last as missing (R2)', () => {
    const rows = imported();
    // The run writes from another read than the one that saw the variants.
    const stale: Rows = {
      ...rows,
      model: { ...rows.model, last_seen_run_id: 'read-2' },
      variants: rows.variants.map((v, i) =>
        i === 0 ? v : { ...v, last_seen_run_id: 'read-2' },
      ),
    };
    const p = plan(stale, withRead('read-2'));
    expect(p.variants.deactivate.map((v) => v.supplier_sku)).toEqual([
      'CA6554101',
    ]);
  });

  it('keeps a variant the owner switched off inactive', () => {
    const rows = imported();
    shopVariant(rows, 'CA6554101').is_active = false;
    const p = plan(rows);
    expect(p).toMatchObject({ action: 'UNCHANGED', write: false });
    expect(p.variants.activate).toEqual([]);
    // Also across a round of missing and back.
    const lost = run(
      nextRead(rows, 'read-2', ['CA6554101']),
      withRead('read-2'),
    );
    expect(lost.plan.variants.deactivate).toEqual([]);
    const back = plan(nextRead(lost.rows, 'read-3'), withRead('read-3'));
    expect(back.variants.activate).toEqual([]);
  });

  it('switches a left-out outlet item off and on with the connection setting', () => {
    const rows = imported();
    rows.variants = rows.variants.map((v, i) =>
      i === 0 ? { ...v, raw: { ...v.raw, outlet: true } } : v,
    );
    const off = run(rows);
    expect(off.plan.variants.deactivate.map((v) => v.supplier_sku)).toEqual([
      'CA6554101',
    ]);
    const on = plan(off.rows, makeSettings({ exclude_outlet: false }));
    expect(on.variants.activate.map((v) => v.supplier_sku)).toEqual([
      'CA6554101',
    ]);
  });

  it('recreates variants a dashboard save deleted, under the same reference', () => {
    const rows = imported();
    const deleted = rows.shop!.variants.splice(0, 2);
    const out = run(rows);
    expect(out.plan.action).toBe('UPDATE');
    expect(
      out.plan.variants.create.map((v) => [v.external_ref, v.recreated]),
    ).toEqual(deleted.map((v) => [v.external_ref, true]));
    expect(out.plan.issues.map((i) => [i.code, i.level])).toEqual([
      ['VARIANT_RECREATED', 'INFO'],
    ]);
    // The option config already holds their values.
    expect(out.plan.option_config).toBeUndefined();
    expect(out.rows.shop!.variants.length).toBe(4);
    expect(plan(out.rows).action).toBe('UNCHANGED');
  });

  it('repairs the ledger link of a variant without a shop write', () => {
    const rows = imported();
    rows.variants = rows.variants.map((v, i) =>
      i === 0 ? { ...v, variant_id: null } : v,
    );
    const out = run(rows);
    expect(out.plan.action).toBe('UPDATE');
    expect(out.plan.variants.relink).toEqual([
      {
        variant_id: shopVariant(rows, 'CA6554101').id,
        supplier_sku: 'CA6554101',
      },
    ]);
    expect(out.plan.variants.create).toEqual([]);
    expect(plan(out.rows).action).toBe('UNCHANGED');
  });

  it('leaves a variant the owner added alone', () => {
    const rows = imported();
    rows.shop!.variants.push({
      id: 'owner-variant',
      external_ref: null,
      options: { Färg: 'Gold', Storlek: 'S' },
      is_active: true,
      price_adjustment: '0',
    });
    expect(plan(rows)).toMatchObject({ action: 'UNCHANGED', write: false });
  });

  it('keeps a value the owner renamed in the shop', () => {
    const rows = imported();
    for (const v of rows.shop!.variants) {
      const options = v.options as Record<string, string>;
      if (options['Färg'] === 'White') options['Färg'] = 'Vit';
    }
    rows.shop!.variant_option_config = [
      { name: 'Färg', style: 'color', values: ['Vit', 'Black'] },
      { name: 'Storlek', style: 'text', values: ['S', 'M'] },
    ];
    rows.variants = [...rows.variants, makeVariant('01', '3')];
    const out = run(rows);
    expect(out.plan.variants.create[0].options).toEqual({
      Färg: 'Vit',
      Storlek: 'L',
    });
    expect(out.plan.option_config![0].values).toEqual(['Vit', 'Black']);
    expect(out.rows.model.applied!.product!.option_values.color['01']).toBe(
      'Vit',
    );
    expect(plan(out.rows).action).toBe('UNCHANGED');
  });
});

describe('model planner: text and owner edits (5.3)', () => {
  const refresh = makeSettings({ options: { refresh_text: true } });
  const changedSupplierText = (rows: Rows): Rows => ({
    ...rows,
    model: {
      ...rows.model,
      raw: {
        ...rows.model.raw,
        text: {
          [LANG]: {
            title_src: 'BEAGLE PLUS',
            description: 'A new description.',
            composition: '100% cotton',
            family: 'T-SHIRT',
          },
        },
      },
    },
  });

  it('writes no text without refresh_text, whatever the supplier changed', () => {
    const rows = changedSupplierText(imported());
    rows.shop!.translation!.title = 'Owner title';
    const p = plan(rows);
    expect(p).toMatchObject({
      action: 'UNCHANGED',
      write: false,
      locks_new: [],
    });
    expect(p.text).toBeUndefined();
    expect(p.product).toBeUndefined();
  });

  it('rewrites unedited text with refresh_text', () => {
    const out = run(changedSupplierText(imported()), refresh);
    expect(out.plan.action).toBe('UPDATE');
    expect(out.plan.text).toEqual({
      set: {
        title: 'Beagle Plus T-Shirt',
        description:
          '<p>A new description.</p><p><strong>Material:</strong> 100% cotton</p>',
      },
    });
    expect(out.plan.product).toBeUndefined();
    expect(out.plan.locks_new).toEqual([]);
    expect(out.rows.model.applied!.product!.fields.title).toBe(
      fieldHash('Beagle Plus T-Shirt'),
    );
    expect(plan(out.rows, refresh).action).toBe('UNCHANGED');
  });

  it('locks a title the owner edited and still rewrites the other fields', () => {
    const rows = changedSupplierText(imported());
    rows.shop!.translation!.title = 'Owner title';
    rows.shop!.brand = 'Owner brand';
    const out = run(rows, refresh);
    expect(out.plan.text).toEqual({
      set: {
        description:
          '<p>A new description.</p><p><strong>Material:</strong> 100% cotton</p>',
      },
    });
    expect(out.plan.product).toBeUndefined();
    expect(out.plan.locks_new).toEqual(['title', 'brand']);
    expect(out.plan.issues.map((i) => [i.code, i.level, i.field])).toEqual([
      ['FIELD_LOCKED', 'INFO', 'title'],
      ['FIELD_LOCKED', 'INFO', 'brand'],
    ]);
    expect(out.rows.shop!.translation!.title).toBe('Owner title');
    expect(out.rows.model.locks).toMatchObject({
      title: { run_id: RUN_ID },
      brand: { run_id: RUN_ID },
    });
    // The lock is recorded once; the next run does not report it again.
    const again = plan(out.rows, refresh);
    expect(again).toMatchObject({
      action: 'UNCHANGED',
      write: false,
      issues: [],
    });
  });

  it('writes a field again once its lock and its recorded hash are released', () => {
    const rows = changedSupplierText(imported());
    rows.shop!.translation!.title = 'Owner title';
    const locked = run(rows, refresh).rows;
    // "Use the supplier's text again": the lock entry and the hash are cleared.
    const fields = { ...locked.model.applied!.product!.fields };
    delete fields.title;
    const released: Rows = {
      ...locked,
      model: {
        ...locked.model,
        locks: null,
        applied: {
          ...locked.model.applied!,
          product: { ...locked.model.applied!.product!, fields },
        },
      },
    };
    const out = run(released, refresh);
    expect(out.plan.text).toEqual({ set: { title: 'Beagle Plus T-Shirt' } });
    expect(out.plan.locks_new).toEqual([]);
    expect(plan(out.rows, refresh).action).toBe('UNCHANGED');
  });

  it('drops a lock when the owner’s value equals the supplier’s again', () => {
    const rows = changedSupplierText(imported());
    rows.shop!.translation!.title = 'Owner title';
    const locked = run(rows, refresh).rows;
    locked.shop!.translation!.title = 'Beagle Plus T-Shirt';
    const out = run(locked, refresh);
    expect(out.plan.ledger.locks_clear).toEqual(['title']);
    expect(out.plan.text).toBeUndefined();
    expect(out.rows.model.locks).toBeNull();
    expect(plan(out.rows, refresh).action).toBe('UNCHANGED');
  });

  it('never changes the slug, the category or the primary collection', () => {
    const out = run(changedSupplierText(imported()), refresh);
    const keys = deepKeys([out.plan.product, out.plan.text]);
    for (const key of [
      'slug',
      'slug_base',
      'category_id',
      'primary_creator_category_id',
    ]) {
      expect(keys.has(key)).toBe(false);
    }
  });

  it('records a status the owner set, once, and never changes it', () => {
    const rows = imported();
    rows.shop!.status = 'PUBLISHED';
    const out = run(rows);
    expect(out.plan.action).toBe('UPDATE');
    expect(out.plan.product).toBeUndefined();
    expect(out.plan.locks_new).toEqual(['status']);
    expect(out.rows.shop!.status).toBe('PUBLISHED');
    expect(plan(out.rows)).toMatchObject({ action: 'UNCHANGED', write: false });
  });

  it('renames the option values and refreshes the text when the language changes', () => {
    const rows = imported();
    const sv = 'sv-SE';
    const translated: Rows = {
      ...rows,
      model: {
        ...rows.model,
        raw: {
          ...rows.model.raw,
          text: {
            ...rows.model.raw.text,
            [sv]: {
              title_src: 'BEAGLE',
              family: 'T-SHIRT',
              description: 'Kortärmad.',
            },
          },
        },
      },
      variants: rows.variants.map((v) => ({
        ...v,
        raw: {
          ...v.raw,
          text: {
            ...v.raw.text,
            [sv]: {
              color_src: v.color_code === '01' ? 'VIT' : 'SVART',
              size: v.raw.text![LANG]!.size,
            },
          },
        },
      })),
    };
    const settings = makeSettings({
      text_lang: sv,
      text_lang_is_primary: true,
    });
    const out = run(translated, settings);
    expect(out.plan.action).toBe('UPDATE');
    expect(out.plan.option_renames).toEqual([
      { option: 'Färg', map: { White: 'Vit', Black: 'Svart' } },
    ]);
    expect(out.plan.option_config![0]).toMatchObject({
      values: ['Vit', 'Svart'],
      colorMap: { Vit: '#ffffff', Svart: '#000000' },
    });
    expect(out.plan.text).toEqual({
      set: { description: '<p>Kortärmad.</p>' },
    });
    expect(out.rows.model.applied!.product!.text_lang).toBe(sv);
    expect(
      out.rows.shop!.variants.map(
        (v) => (v.options as Record<string, string>)['Färg'],
      ),
    ).toEqual(['Vit', 'Svart', 'Vit', 'Svart']);
    expect(plan(out.rows, settings).action).toBe('UNCHANGED');
    // A model without a name in the new language stays in its own.
    const untranslated = plan(rows, settings);
    expect(untranslated).toMatchObject({ action: 'UNCHANGED', write: false });
  });
});

describe('model planner: deleted and adopted products (5.2)', () => {
  it('excludes a model whose product the owner deleted and never recreates it', () => {
    const rows = imported();
    const deleted: Rows = { ...rows, shop: null };
    const out = run(deleted);
    expect(out.plan).toMatchObject({
      action: 'SKIP',
      skip_reason: 'PRODUCT_DELETED_BY_OWNER',
      write: true,
      product_id: null,
    });
    expect(out.plan.product).toBeUndefined();
    expect(out.plan.variants.create).toEqual([]);
    expect(out.plan.ledger.state).toBe('EXCLUDED');
    expect(out.plan.ledger.applied!.excluded).toEqual({
      reason: 'product_deleted',
      run_id: RUN_ID,
    });
    expect(out.plan.issues.map((i) => [i.code, i.level])).toEqual([
      ['PRODUCT_DELETED_BY_OWNER', 'INFO'],
    ]);
    // A fetch writes the state column ACTIVE again; the mark still holds.
    const refetched: Rows = {
      ...out.rows,
      model: { ...out.rows.model, state: 'ACTIVE' },
    };
    expect(plan(refetched)).toMatchObject({
      action: 'SKIP',
      skip_reason: 'MODEL_EXCLUDED',
      write: false,
    });
    // "Import again" clears the mark, the product id and the product record.
    const included: Rows = {
      ...refetched,
      model: {
        ...refetched.model,
        product_id: null,
        applied: { v: 1, excluded: null, product: null },
      },
      variants: refetched.variants.map((v) => ({ ...v, variant_id: null })),
    };
    expect(plan(included).action).toBe('CREATE');
  });

  it('adopts a product that carries the reference when the ledger lost its link', () => {
    const rows = imported();
    const lost: Rows = {
      ...rows,
      model: {
        ...rows.model,
        product_id: null,
        applied: null,
        applied_hash: null,
      },
      variants: rows.variants.map((v) => ({ ...v, variant_id: null })),
    };
    // The owner had edited the title meanwhile.
    lost.shop!.translation!.title = 'Owner title';
    const out = run(lost);
    expect(out.plan.action).toBe('UPDATE');
    expect(out.plan.write).toBe(true);
    expect(out.plan.product_id).toBe(rows.shop!.id);
    expect(out.plan.product).toBeUndefined();
    expect(out.plan.text).toBeUndefined();
    expect(out.plan.variants.create).toEqual([]);
    expect(out.plan.variants.relink.length).toBe(4);
    expect(out.rows.model.product_id).toBe(rows.shop!.id);
    expect(out.rows.model.applied!.product!.option_values).toEqual({
      color: { '01': 'White', '02': 'Black' },
      size: { '1': 'S', '2': 'M' },
    });
    expect(plan(out.rows).action).toBe('UNCHANGED');
    // What the import would have written is recorded, so the owner's title
    // is locked, not overwritten, by a later refresh.
    const refreshed = plan(
      out.rows,
      makeSettings({ options: { refresh_text: true } }),
    );
    expect(refreshed.text).toBeUndefined();
    expect(refreshed.locks_new).toEqual(['title']);
  });
});

describe('model planner: removed by the supplier (12, R1)', () => {
  const missing = (rows: Rows, count: number): Rows => ({
    ...rows,
    model: { ...rows.model, state: 'MISSING', missing_count: count },
    variants: rows.variants.map((v) => ({ ...v, state: 'MISSING' })),
  });

  it('archives after two whole reads without the model, and restores when it is back', () => {
    const rows = imported();
    rows.shop!.status = 'PUBLISHED';
    const published = run(rows).rows; // the owner's status is recorded

    const once = run(missing(published, 1), withRead('read-2'));
    expect(once.plan.action).toBe('UPDATE');
    expect(once.plan.variants.deactivate.length).toBe(4);
    expect(once.plan.product).toBeUndefined();
    expect(once.rows.shop!.status).toBe('PUBLISHED');

    const twice = run(missing(once.rows, 2), withRead('read-3'));
    expect(twice.plan.action).toBe('ARCHIVE');
    // Also over a status the owner set by hand.
    expect(twice.plan.product).toEqual({ set: { status: 'ARCHIVED' } });
    expect(twice.plan.ledger.state).toBe('ARCHIVED');
    expect(twice.plan.issues.map((i) => [i.code, i.level])).toEqual([
      ['MODEL_ARCHIVED', 'WARN'],
    ]);
    expect(twice.rows.model.applied!.product).toMatchObject({
      status: 'ARCHIVED',
      status_before_archive: 'PUBLISHED',
      archived: { reason: 'missing', run_id: RUN_ID },
    });
    expect(plan(missing(twice.rows, 3), withRead('read-4'))).toMatchObject({
      action: 'UNCHANGED',
      write: false,
    });

    const back = run(nextRead(twice.rows, 'read-5'), withRead('read-5'));
    expect(back.plan.action).toBe('RESTORE');
    expect(back.plan.product).toEqual({ set: { status: 'PUBLISHED' } });
    // A restore is not the publish pass of section 8.
    expect(back.plan.publish).toBeUndefined();
    expect(back.plan.ledger.state).toBe('ACTIVE');
    expect(back.plan.variants.activate.length).toBe(4);
    expect(back.plan.issues.map((i) => [i.code, i.level])).toEqual([
      ['MODEL_RESTORED', 'INFO'],
    ]);
    expect(back.rows.model.applied!.product).toMatchObject({
      status: 'PUBLISHED',
      status_before_archive: null,
      archived: null,
    });
    expect(plan(back.rows, withRead('read-5'))).toMatchObject({
      action: 'UNCHANGED',
      write: false,
    });
  });

  it('never archives when the run may not (a read that is not whole, or not production)', () => {
    const rows = missing(imported(), 5);
    const p = plan(rows, withRead('read-2', { archive_allowed: false }));
    expect(p.action).toBe('UPDATE');
    expect(p.product).toBeUndefined();
    expect(p.ledger.state).toBeUndefined();
    expect(p.ledger.applied!.product!.archived).toBeNull();
    expect(p.ledger.applied!.product!.no_active_runs).toEqual([]);
  });

  it('does not archive on the counter alone while the read saw the model', () => {
    const rows = imported();
    rows.model = { ...rows.model, missing_count: 4 };
    expect(plan(rows)).toMatchObject({ action: 'UNCHANGED', write: false });
  });

  it('leaves a status the owner set on an archived product when the model returns', () => {
    const rows = imported();
    const archived = run(
      missing(run(missing(rows, 1), withRead('read-2')).rows, 2),
      withRead('read-3'),
    ).rows;
    expect(archived.shop!.status).toBe('ARCHIVED');
    archived.shop!.status = 'DRAFT';
    const back = run(nextRead(archived, 'read-4'), withRead('read-4'));
    expect(back.plan.action).toBe('RESTORE');
    expect(back.plan.product).toBeUndefined();
    expect(back.plan.publish).toBeUndefined();
    expect(back.rows.shop!.status).toBe('DRAFT');
    expect(plan(back.rows, withRead('read-4')).action).toBe('UNCHANGED');
  });

  it('archives a model whose every variant the supplier dropped, after two whole reads', () => {
    const rows = imported();
    const skus = rows.variants.map((v) => v.supplier_sku);
    const first = run(nextRead(rows, 'read-2', skus), withRead('read-2'));
    expect(first.plan.action).toBe('UPDATE');
    expect(first.plan.variants.deactivate.length).toBe(4);
    expect(first.rows.model.applied!.product!.no_active_runs).toEqual([
      'read-2',
    ]);
    // The same read again counts once.
    expect(plan(first.rows, withRead('read-2')).action).toBe('UNCHANGED');

    const second = run(
      nextRead(first.rows, 'read-3', skus),
      withRead('read-3'),
    );
    expect(second.plan.action).toBe('ARCHIVE');
    expect(second.rows.model.applied!.product!.archived).toEqual({
      reason: 'no_active_variant',
      run_id: RUN_ID,
    });
    // Still nothing to order: it stays archived.
    expect(
      plan(nextRead(second.rows, 'read-4', skus), withRead('read-4')).action,
    ).toBe('UNCHANGED');
    const back = run(nextRead(second.rows, 'read-5'), withRead('read-5'));
    expect(back.plan.action).toBe('RESTORE');
    expect(back.rows.shop!.status).toBe('DRAFT');
    expect(back.rows.model.applied!.product!.no_active_runs).toEqual([]);
  });

  it('does not archive a model whose variants only the owner switched off', () => {
    const rows = imported();
    for (const v of rows.shop!.variants) v.is_active = false;
    for (const read of ['read-2', 'read-3', 'read-4']) {
      const p = plan(nextRead(rows, read), withRead(read));
      expect(p).toMatchObject({ action: 'UNCHANGED', write: false });
    }
  });
});

describe('model planner: findings of the phase 2 review', () => {
  /** The owner renamed an option in the dashboard: config entry and variant keys. */
  const renameOption = (rows: Rows, from: string, to: string): Rows => {
    const out: Rows = JSON.parse(JSON.stringify(rows)) as Rows;
    for (const v of out.shop!.variants) {
      const options = v.options as Record<string, string>;
      if (!Object.hasOwn(options, from)) continue;
      const next: Record<string, string> = {};
      for (const [k, value] of Object.entries(options)) {
        next[k === from ? to : k] = value;
      }
      v.options = next;
    }
    for (const entry of out.shop!.variant_option_config as {
      name: string;
    }[]) {
      if (entry.name === from) entry.name = to;
    }
    return out;
  };
  const optionNames = (rows: Rows) =>
    (rows.shop!.variant_option_config as { name: string }[]).map((e) => e.name);

  it('follows an option the owner renamed and never adds a second one', () => {
    const renamed = renameOption(imported(), 'Färg', 'Kulör');
    // Nothing new at the supplier: only the ledger learns the new name.
    const quiet = run(renamed);
    expect(quiet.plan.option_config).toBeUndefined();
    expect(quiet.plan.variants.create).toEqual([]);
    expect(optionNames(quiet.rows)).toEqual(['Kulör', 'Storlek']);
    expect(quiet.rows.model.applied!.product!.option_names).toEqual({
      color: 'Kulör',
      size: 'Storlek',
    });
    expect(plan(quiet.rows).action).toBe('UNCHANGED');
    // A new variant carries the owner's option name.
    const grown: Rows = {
      ...renamed,
      variants: [...renamed.variants, makeVariant('05', '1')],
    };
    const out = run(grown);
    expect(out.plan.action).toBe('UPDATE');
    expect(out.plan.variants.create.map((v) => v.options)).toEqual([
      { Kulör: 'Red', Storlek: 'S' },
    ]);
    expect(optionNames(out.rows)).toEqual(['Kulör', 'Storlek']);
    expect(plan(out.rows).action).toBe('UNCHANGED');
  });

  it('follows both options when the owner renamed both', () => {
    const renamed = renameOption(
      renameOption(imported(), 'Färg', 'Kulör'),
      'Storlek',
      'Mått',
    );
    const out = run({
      ...renamed,
      variants: [...renamed.variants, makeVariant('05', '1')],
    });
    expect(out.plan.variants.create.map((v) => v.options)).toEqual([
      { Kulör: 'Red', Mått: 'S' },
    ]);
    expect(optionNames(out.rows)).toEqual(['Kulör', 'Mått']);
  });

  it('does not touch a product whose renamed option cannot be matched', () => {
    const renamed = renameOption(imported(), 'Färg', 'Kulör');
    // The owner renamed the values too: nothing ties the entry to the import.
    for (const v of renamed.shop!.variants) {
      const options = v.options as Record<string, string>;
      options['Kulör'] = `${options['Kulör']} X`;
    }
    const p = plan({
      ...renamed,
      variants: [...renamed.variants, makeVariant('05', '1')],
    });
    expect(p).toMatchObject({
      action: 'SKIP',
      write: false,
      skip_reason: 'OPTION_CONFIG_INVALID',
    });
  });

  it('adds a removed option again when no variant row is left to look at', () => {
    const rows = imported();
    rows.shop!.variants = [];
    rows.shop!.variant_option_config = [];
    const out = run(rows);
    expect(out.plan.variants.create).toHaveLength(4);
    expect(optionNames(out.rows)).toEqual(['Färg', 'Storlek']);
  });

  it('switches no variant off for a row a read after a settings change did not see (R1)', () => {
    const rows = imported();
    // A whole read after a brand change: it saw none of the rows.
    const untrusted = withRead('read-2', {
      archive_allowed: false,
      absence_trusted: false,
    });
    expect(plan(rows, untrusted)).toMatchObject({
      action: 'UNCHANGED',
      write: false,
    });
    // It saw the model and three of its four variants: the fourth stays on.
    const partly = nextRead(rows, 'read-2', ['CA6554101']);
    partly.variants = partly.variants.map((v) =>
      v.supplier_sku === 'CA6554101' ? { ...v, state: 'ACTIVE' } : v,
    );
    const p = plan(partly, untrusted);
    expect(p.variants.deactivate).toEqual([]);
    // The same rows under a read that is comparable with the one before it.
    const trusted = plan(partly, withRead('read-2'));
    expect(trusted.variants.deactivate.map((v) => v.supplier_sku)).toEqual([
      'CA6554101',
    ]);
    expect(plan(rows, withRead('read-2')).variants.deactivate).toHaveLength(4);
  });

  it('still switches a left-out outlet item off under a read after a settings change', () => {
    const rows = imported();
    const seen = nextRead(rows, 'read-2');
    seen.variants = seen.variants.map((v) =>
      v.supplier_sku === 'CA6554101'
        ? { ...v, raw: { ...v.raw, outlet: true } }
        : v,
    );
    const p = plan(
      seen,
      withRead('read-2', { archive_allowed: false, absence_trusted: false }),
    );
    expect(p.variants.deactivate.map((v) => v.supplier_sku)).toEqual([
      'CA6554101',
    ]);
  });

  it('never renames an option value to a bare supplier code when the language changes', () => {
    const rows = imported();
    const sv = 'sv-SE';
    // The model has a name in the new language, its variants have none.
    const translated: Rows = {
      ...rows,
      model: {
        ...rows.model,
        raw: {
          ...rows.model.raw,
          text: {
            ...rows.model.raw.text,
            [sv]: { title_src: 'BEAGLE', family: 'T-SHIRT' },
          },
        },
      },
    };
    const settings = makeSettings({ text_lang: sv });
    const out = run(translated, settings);
    expect(out.plan.option_renames).toBeUndefined();
    expect(
      out.rows.shop!.variants.map(
        (v) => (v.options as Record<string, string>)['Färg'],
      ),
    ).toEqual(['White', 'Black', 'White', 'Black']);
    expect(out.rows.model.applied!.product!.option_values.color).toEqual({
      '01': 'White',
      '02': 'Black',
    });
  });

  it('does not double variants a dashboard save replaced by rows without a reference', () => {
    const rows = imported();
    // The save deleted the import's rows and created the same combinations
    // again, without the reference.
    rows.shop!.variants = rows.shop!.variants.map((v, i) => ({
      ...v,
      id: `owner-variant-${i}`,
      external_ref: null,
    }));
    const out = run(rows);
    expect(out.plan.variants.create).toEqual([]);
    expect(codes(out.plan)).toEqual(['VARIANT_UNLINKED']);
    expect(out.plan.issues[0].level).toBe('WARN');
    expect(out.rows.shop!.variants).toHaveLength(4);
    // A combination the shop does not hold is still created.
    out.rows.shop!.variants.pop();
    const repaired = plan(out.rows);
    expect(repaired.variants.create.map((v) => v.supplier_sku)).toEqual([
      'CA6554202',
    ]);
  });

  it('locks the text an owner wrote on a product adopted without a translation', () => {
    const rows = imported();
    const lost: Rows = {
      ...rows,
      model: {
        ...rows.model,
        product_id: null,
        applied: null,
        applied_hash: null,
      },
      shop: { ...rows.shop!, translation: null },
    };
    const adopted = run(lost);
    expect(adopted.plan.action).toBe('UPDATE');
    expect(adopted.rows.model.applied!.product!.fields).toMatchObject({
      title: fieldHash('Beagle T-Shirt'),
    });
    // The owner writes the text afterwards.
    adopted.rows.shop!.translation = {
      locale: 'sv',
      title: 'Owner title',
      description: '<p>Owner text</p>',
      slug: 'owner-title',
    };
    const refreshed = plan(
      adopted.rows,
      makeSettings({ options: { refresh_text: true } }),
    );
    expect(refreshed.text).toBeUndefined();
    expect([...refreshed.locks_new].sort()).toEqual(['description', 'title']);
  });
});

describe('model planner: what it never does', () => {
  it('names no price and no supplier text in an issue', () => {
    const rows = imported();
    rows.shop!.translation!.title = 'Owner title';
    const p = plan(
      {
        ...rows,
        model: {
          ...rows.model,
          gender: 'X9',
          raw: {
            ...rows.model.raw,
            text: {
              [LANG]: { title_src: 'SECRET NAME', description: 'SECRET TEXT' },
            },
          },
        },
      },
      makeSettings({ options: { refresh_text: true } }),
    );
    expect(p.issues.length).toBeGreaterThan(0);
    const text = JSON.stringify(p.issues);
    expect(text).not.toMatch(/secret|price|amount/i);
  });

  it('is a pure function: the same input gives the same plan and is not changed', () => {
    const rows = imported();
    rows.variants = [...rows.variants, makeVariant('05', '3')];
    const input = planInput(rows, base, index);
    const frozen = JSON.stringify([input.model, input.variants, input.shop]);
    const a = planner.plan(input);
    const b = planner.plan(input);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(JSON.stringify([input.model, input.variants, input.shop])).toBe(
      frozen,
    );
  });

  it('plans from the read id of the settings, not from a clock', () => {
    expect(base.ledger_run_id).toBe(READ_ID);
    expect(plan(fresh()).ledger.applied!.product!.no_active_runs).toEqual([]);
  });
});
