import type { TextQueuedSettings } from '../supplier-sync.constants';
import { buildTermMap } from '../translate/resolver';
import {
  emptyTextTermMap,
  type TextTermMap,
} from '../translate/translate.types';
import type {
  ApplySettings,
  LedgerModelView,
  LedgerVariantView,
  ModelPlan,
} from './apply.types';
import { CollectionRules } from './collection-rules';
import { ModelPlanner } from './model-planner';
import {
  executePlan,
  makeIndex,
  makeModel,
  makeSettings,
  makeVariant,
  planInput,
  type Rows,
} from './planner-fixtures.mockspec';
import { isReady } from './readiness';
import { overlayText } from './text-overlay';

// T-P1, T-P2, T-P4, T-P5 (branch (a) form): the planner with the supplier's
// Swedish text laid over the ledger (PHASE8-DESIGN 7.3, 12, 13).

const EN = 'en-GB';
const SV = 'sv-SE';
const EN_DESC = 'Short sleeve t-shirt with side seams and a ribbed collar.';
const SV_DESC = 'Kortärmad t-shirt med sidsömmar och ribbstickad krage.';
const SV_TEXT = {
  title_src: 'BEAGLE',
  description: SV_DESC,
  composition: '100% bomull',
  family: 'T-TRÖJA',
};

const planner = new ModelPlanner(new CollectionRules());
const index = makeIndex();
const queued: TextQueuedSettings = {
  enabled: true,
  mode: 'supplier_first',
  source_lang: EN,
  target_lang: SV,
  untranslated: 'source_draft',
};

/** Settings of a run with `translation` (what ApplyExecutor.prepare builds). */
const textSettings = (over: Partial<ApplySettings> = {}): ApplySettings =>
  makeSettings({
    text_lang: SV,
    text_lang_is_primary: true,
    text_lang_fallback: EN,
    untranslated: 'source_draft',
    ...over,
  });
/** Settings of a phase 2 run that reads only English. */
const englishSettings = makeSettings({
  text_lang: EN,
  text_lang_is_primary: false,
});

function model(sv: Record<string, unknown> | null): LedgerModelView {
  const base = makeModel({ raw: { category_ids: [] } });
  const text: Record<string, unknown> = {
    [EN]: { ...base.raw.text?.[EN], description: EN_DESC },
  };
  if (sv !== null) text[SV] = sv;
  return {
    ...base,
    raw: { ...base.raw, text: text as LedgerModelView['raw']['text'] },
  };
}

const SV_COLORS: Record<string, string> = { '01': 'VIT', '02': 'SVART' };

function variants(withSwedish: boolean): LedgerVariantView[] {
  return [
    ['01', '1'],
    ['01', '2'],
    ['02', '1'],
    ['02', '2'],
  ].map(([c, s]) => {
    const v = makeVariant(c, s);
    if (!withSwedish) return v;
    return {
      ...v,
      raw: {
        ...v.raw,
        text: {
          ...v.raw.text,
          [SV]: { color_src: SV_COLORS[c], size: s === '1' ? 'S' : 'M' },
        },
      },
    };
  });
}

/** Overlays, plans and "writes" one model, as stage B does. */
function step(
  rows: Rows,
  settings: ApplySettings,
  terms: TextTermMap = emptyTextTermMap(),
  withOverlay = true,
): { rows: Rows; plan: ModelPlan } {
  let input = rows;
  if (withOverlay) {
    const out = overlayText({
      models: [rows.model],
      variants: new Map([[rows.model.supplier_code, rows.variants]]),
      terms,
      queued,
    });
    input = {
      ...rows,
      model: out.models[0],
      variants: out.variants.get(rows.model.supplier_code)!,
    };
  }
  const plan = planner.plan(planInput(input, settings, index));
  const written = executePlan(input, plan, settings);
  // The ledger keeps the source rows; only the columns the plan wrote move.
  return {
    plan,
    rows: {
      model: {
        ...rows.model,
        product_id: written.model.product_id,
        applied: written.model.applied,
        applied_hash: written.model.applied_hash,
        locks: written.model.locks,
      },
      variants: rows.variants.map((v, i) => ({
        ...v,
        variant_id: written.variants[i].variant_id,
        sync_deactivated: written.variants[i].sync_deactivated,
      })),
      shop: written.shop,
    },
  };
}

const colorsOf = (rows: Rows): string[] =>
  rows.shop!.variants.map((v) => (v.options as Record<string, string>)['Färg']);

describe('first import with Swedish text (T-P1)', () => {
  it('creates the product in Swedish, marked supplier text', () => {
    const { plan, rows } = step(
      { model: model(SV_TEXT), variants: variants(true), shop: null },
      textSettings(),
    );
    expect(plan.action).toBe('CREATE');
    expect(plan.text?.create?.title).toBe('Beagle T-Tröja');
    expect(plan.text?.create?.description).toContain('Kortärmad');
    expect(plan.text?.create?.description).toContain('100% bomull');
    expect(colorsOf(rows).sort()).toEqual(['Svart', 'Svart', 'Vit', 'Vit']);
    const product = plan.ledger.applied!.product!;
    expect(product.text_lang).toBe(SV);
    expect(product.text_origin).toBe('supplier');
    expect(product.text_rev).toMatch(/^[0-9a-f]{64}$/);
    expect(product.translated).toBe(false);
    expect(plan.issues.map((i) => i.code)).not.toContain('TEXT_UNTRANSLATED');
  });

  it('a second plan of the written model is UNCHANGED', () => {
    const first = step(
      { model: model(SV_TEXT), variants: variants(true), shop: null },
      textSettings(),
    );
    const again = step(first.rows, textSettings());
    expect(again.plan.action).toBe('UNCHANGED');
    expect(again.plan.write).toBe(false);
  });

  it('is ready on text once Swedish (readiness unchanged, T-P5)', () => {
    expect(
      isReady({
        has_title: true,
        has_color_option: true,
        has_size_option: true,
        base_price: '10.00',
        variants: [{ is_active: true, price_adjustment: '0' }],
        text_lang_is_primary: true,
        translated: false,
      }),
    ).toBe(true);
  });
});

describe('no complete Swedish text (T-P2)', () => {
  it('creates the model in English as an unready draft', () => {
    const { plan } = step(
      {
        model: model({ ...SV_TEXT, description: EN_DESC }),
        variants: variants(true),
        shop: null,
      },
      textSettings(),
    );
    expect(plan.action).toBe('CREATE');
    expect(plan.text?.create?.title).toBe('Beagle T-Shirt');
    expect(plan.text?.create?.description).toContain('Short sleeve');
    const product = plan.ledger.applied!.product!;
    expect(product.text_lang).toBe(EN);
    expect(product.text_rev).toBeUndefined();
    const issue = plan.issues.find((i) => i.code === 'TEXT_UNTRANSLATED');
    expect(issue?.level).toBe('INFO');
    expect(issue?.message).toContain('description');
    // No supplier text in the issue.
    expect(issue?.message).not.toContain('Short sleeve');
  });

  it('English option values on an English draft', () => {
    const { rows } = step(
      { model: model(null), variants: variants(true), shop: null },
      textSettings(),
    );
    expect(colorsOf(rows).sort()).toEqual(['Black', 'Black', 'White', 'White']);
  });

  it("with untranslated 'skip' nothing is written", () => {
    const { plan } = step(
      { model: model(null), variants: variants(false), shop: null },
      textSettings({ untranslated: 'skip' }),
    );
    expect(plan.action).toBe('SKIP');
    expect(plan.skip_reason).toBe('TEXT_UNTRANSLATED');
    expect(plan.write).toBe(false);
  });

  it('an English product stays English while the Swedish text is partial', () => {
    const imported = step(
      { model: model(null), variants: variants(false), shop: null },
      textSettings(),
    ).rows;
    const later = step(
      {
        ...imported,
        model: {
          ...imported.model,
          raw: model({ ...SV_TEXT, family: null }).raw,
        },
      },
      textSettings({
        options: { refresh_text: true } as ApplySettings['options'],
      }),
    );
    expect(later.plan.option_renames).toBeUndefined();
    expect(later.plan.text?.set?.title).toBeUndefined();
    expect(later.rows.model.applied!.product!.text_lang).toBe(EN);
    expect(later.plan.issues.map((i) => i.code)).toContain('TEXT_UNTRANSLATED');
  });
});

describe('an English product gets complete Swedish text', () => {
  /** Imported in English; the next read brings complete Swedish text. */
  const imported = (): Rows => {
    const rows = step(
      { model: model(null), variants: variants(true), shop: null },
      englishSettings,
      emptyTextTermMap(),
      false,
    ).rows;
    return { ...rows, model: { ...rows.model, raw: model(SV_TEXT).raw } };
  };

  it('renames the values and writes the Swedish title and description', () => {
    const later = step(imported(), textSettings());
    expect(later.plan.option_renames).toEqual([
      { option: 'Färg', map: { White: 'Vit', Black: 'Svart' } },
    ]);
    expect(later.plan.text?.set?.title).toBe('Beagle T-Tröja');
    expect(later.rows.model.applied!.product!.text_lang).toBe(SV);
    expect(later.rows.model.applied!.product!.text_origin).toBe('supplier');
    expect(colorsOf(later.rows).sort()).toEqual([
      'Svart',
      'Svart',
      'Vit',
      'Vit',
    ]);
  });

  it('keeps a title the owner edited, and a colour value the owner renamed (T-P4)', () => {
    const rows = imported();
    rows.shop!.translation!.title = 'My own title';
    for (const v of rows.shop!.variants) {
      const o = v.options as Record<string, string>;
      if (o['Färg'] === 'White') o['Färg'] = 'Snow';
    }
    rows.shop!.variant_option_config = (
      rows.shop!.variant_option_config as { name: string; values: string[] }[]
    ).map((e) =>
      e.name === 'Färg'
        ? { ...e, values: e.values.map((x) => (x === 'White' ? 'Snow' : x)) }
        : e,
    );
    const later = step(rows, textSettings());
    expect(later.plan.text?.set?.title).toBeUndefined();
    expect(later.plan.locks_new).toContain('title');
    expect(later.plan.option_renames).toEqual([
      { option: 'Färg', map: { Black: 'Svart' } },
    ]);
    expect(colorsOf(later.rows).sort()).toEqual([
      'Snow',
      'Snow',
      'Svart',
      'Svart',
    ]);
    const locked = later.plan.issues.filter((i) => i.code === 'FIELD_LOCKED');
    expect(locked.map((i) => i.field).sort()).toEqual(['color', 'title']);
  });

  it('names a colour the same as every other model (connection map)', () => {
    const terms = buildTermMap([
      {
        kind: 'color',
        code: '02',
        name: 'KOLSVART',
        source_name: 'BLACK',
        count: 300,
      },
    ]);
    const later = step(imported(), textSettings(), terms);
    expect(colorsOf(later.rows).sort()).toEqual([
      'Kolsvart',
      'Kolsvart',
      'Vit',
      'Vit',
    ]);
  });
});

describe('a Swedish product whose text stops being usable (never backwards)', () => {
  it('keeps the Swedish text and raises TRANSLATION_PENDING', () => {
    const swedish = step(
      { model: model(SV_TEXT), variants: variants(true), shop: null },
      textSettings(),
    ).rows;
    const later = step(
      {
        ...swedish,
        model: {
          ...swedish.model,
          raw: model({ ...SV_TEXT, description: EN_DESC }).raw,
        },
      },
      textSettings({
        options: { refresh_text: true } as ApplySettings['options'],
      }),
    );
    expect(later.plan.text).toBeUndefined();
    expect(later.plan.option_renames).toBeUndefined();
    expect(later.rows.model.applied!.product!.text_lang).toBe(SV);
    const pending = later.plan.issues.find(
      (i) => i.code === 'TRANSLATION_PENDING',
    );
    expect(pending?.level).toBe('WARN');
    expect(later.rows.shop!.translation!.description).toContain('Kortärmad');
  });
});

describe('without translation (phase 2 behaviour)', () => {
  it('plans exactly as before: no text marks, no new issues', () => {
    const { plan } = step(
      { model: model(SV_TEXT), variants: variants(true), shop: null },
      englishSettings,
      emptyTextTermMap(),
      false,
    );
    const product = plan.ledger.applied!.product!;
    expect(Object.hasOwn(product, 'text_rev')).toBe(false);
    expect(Object.hasOwn(product, 'text_origin')).toBe(false);
    expect(plan.issues.map((i) => i.code)).not.toContain('TEXT_UNTRANSLATED');
  });
});
