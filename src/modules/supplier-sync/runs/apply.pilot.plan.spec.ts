/*
 * The 30-model pilot through the real collection rules and the real planner,
 * without a database (plans/namez-business/PHASE2-DESIGN.md, sections 3, 5
 * and 16). It fixes the numbers the database specs of the pilot assert
 * (apply.pilot.db.spec.ts, T-D1): how many products, variants, collections
 * and links a first import plans, that nothing it plans carries a price, a
 * `sku` or a cost, and that a second plan over the written rows is empty
 * (section 5.4).
 *
 * "Written" here is the in-memory stand-in of the product writer
 * (apply/planner-fixtures.mockspec.ts); the real writer is proven by the DB
 * specs.
 */
import { modelRef, variantRef } from '../apply/apply.constants';
import {
  NO_MODEL_PRICE,
  toLedgerCategoryView,
  toLedgerModelView,
  toLedgerVariantView,
  type CollectionState,
  type LedgerCategoryRow,
  type LedgerModelRow,
  type LedgerVariantRow,
  type ModelPlan,
} from '../apply/apply.types';
import { CollectionRules } from '../apply/collection-rules';
import { ModelPlanner } from '../apply/model-planner';
import {
  deepKeys,
  executePlan,
  makeSettings,
  type Rows,
} from '../apply/planner-fixtures.mockspec';
import { PILOT_EXPECTED } from '../testing/pilot-roly.mockspec';
import { loadPilotLedger } from '../testing/pilot-seed.mockspec';

const READ = 'run-read-pilot';

describe('the pilot through the real rules and planner (no database)', () => {
  const file = loadPilotLedger();
  const settings = makeSettings({
    text_lang: file.langs[0],
    ledger_run_id: READ,
  });
  const rules = new CollectionRules();
  const planner = new ModelPlanner(rules);

  const state: CollectionState = {
    categories: file.categories.map((c, i) =>
      toLedgerCategoryView({
        id: `cat-row-${i}`,
        ...c,
        creator_category_id: null,
        mode: null,
        applied_hash: null,
      } as unknown as LedgerCategoryRow),
    ),
    auto: [],
    shop: new Map(),
  };
  const collections = rules.planCollections(state, settings);
  const index = rules.previewIndex(collections);

  const rowsOf = (code: string): Rows => {
    const m = file.models.find((x) => x.supplier_code === code)!;
    return {
      model: toLedgerModelView({
        id: `model-row-${code}`,
        ...m,
        last_seen_run_id: READ,
        product_id: null,
        applied_hash: null,
        applied: null,
        locks: null,
        applied_at: null,
        last_apply_run_id: null,
        last_apply_action: null,
      } as unknown as LedgerModelRow),
      variants: file.variants
        .filter((v) => v.model_code === code)
        .map((v) =>
          toLedgerVariantView({
            id: `variant-row-${v.supplier_sku}`,
            ...v,
            last_seen_run_id: READ,
            variant_id: null,
            sync_deactivated: null,
          } as unknown as LedgerVariantRow),
        ),
      shop: null,
    };
  };

  const plan = (rows: Rows): ModelPlan =>
    planner.plan({
      model: rows.model,
      variants: rows.variants,
      shop: rows.shop,
      price: NO_MODEL_PRICE,
      collections: index,
      settings,
    });

  const first = new Map<string, { rows: Rows; plan: ModelPlan }>();
  for (const m of file.models) {
    const rows = rowsOf(m.supplier_code);
    first.set(m.supplier_code, { rows, plan: plan(rows) });
  }
  const plans = [...first.values()].map((x) => x.plan);
  const creates = plans.filter((p) => p.action === 'CREATE');

  it('plans one draft product per model that has a title', () => {
    expect(plans).toHaveLength(PILOT_EXPECTED.models);
    expect(creates).toHaveLength(PILOT_EXPECTED.products);
    expect(
      plans.filter((p) => p.action === 'SKIP').map((p) => p.supplier_code),
    ).toEqual([...PILOT_EXPECTED.skipped]);
    for (const p of creates) {
      expect(p.write).toBe(true);
      expect(p.product?.create?.status).toBe('DRAFT');
      expect(p.product?.create?.external_ref).toBe(
        modelRef('roly', p.supplier_code),
      );
      expect(p.publish ?? false).toBe(false);
    }
  });

  it('plans every ledger variant of those models once, by its reference', () => {
    const refs = creates.flatMap((p) =>
      p.variants.create.map((v) => v.external_ref),
    );
    expect(refs).toHaveLength(PILOT_EXPECTED.variants);
    expect(new Set(refs).size).toBe(refs.length);
    const want = file.variants
      .filter(
        (v) =>
          !(PILOT_EXPECTED.skipped as readonly string[]).includes(v.model_code),
      )
      .map((v) => variantRef('roly', v.supplier_sku));
    expect([...refs].sort()).toEqual([...want].sort());
  });

  it('plans the collections and the links the database specs count', () => {
    expect(collections.items.filter((i) => i.action === 'CREATE')).toHaveLength(
      PILOT_EXPECTED.collections,
    );
    expect(collections.items.every((i) => i.depth <= 2)).toBe(true);
    expect(creates.reduce((n, p) => n + p.links.add.length, 0)).toBe(
      PILOT_EXPECTED.links,
    );
    expect(creates.every((p) => p.links.remove.length === 0)).toBe(true);
  });

  it('plans no price, no sku, no cost and no image', () => {
    const keys = deepKeys(plans);
    for (const forbidden of [
      'sku',
      'cost_price',
      'compare_at_price',
      'stock_quantity',
      'gtin',
      'cost_amount',
      'price_base_amount',
      'price_detail',
      'ean',
    ]) {
      expect([forbidden, keys.has(forbidden)]).toEqual([forbidden, false]);
    }
    for (const p of creates) {
      expect(String(p.product?.create?.base_price)).toBe('0');
      for (const v of p.variants.create) {
        expect(String(v.price_adjustment)).toBe('0');
      }
      expect(p.images?.create ?? []).toEqual([]);
    }
  });

  it('a second plan over the written rows writes nothing (section 5.4)', () => {
    for (const { rows, plan: firstPlan } of first.values()) {
      const written = executePlan(rows, firstPlan, settings);
      const again = plan(written);
      expect([again.supplier_code, again.write]).toEqual([
        firstPlan.supplier_code,
        false,
      ]);
      expect(again.variants.create).toEqual([]);
      expect(again.links).toEqual({ add: [], remove: [] });
      expect(['UNCHANGED', 'SKIP']).toContain(again.action);
    }
  });

  it('a run with refresh_text over untouched rows writes nothing either', () => {
    const refresh = makeSettings({
      text_lang: file.langs[0],
      ledger_run_id: READ,
      options: { refresh_text: true },
    });
    for (const { rows, plan: firstPlan } of first.values()) {
      const written = executePlan(rows, firstPlan, settings);
      const again = planner.plan({
        model: written.model,
        variants: written.variants,
        shop: written.shop,
        price: NO_MODEL_PRICE,
        collections: index,
        settings: refresh,
      });
      expect([again.supplier_code, again.write]).toEqual([
        firstPlan.supplier_code,
        false,
      ]);
      expect(again.locks_new).toEqual([]);
    }
  });
});
