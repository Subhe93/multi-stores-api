import type { TextQueuedSettings } from '../supplier-sync.constants';
import { buildTermMap } from '../translate/resolver';
import {
  emptyTextTermMap,
  type TextTermMap,
} from '../translate/translate.types';
import type {
  AppliedState,
  LedgerModelView,
  LedgerVariantView,
} from './apply.types';
import { makeModel, makeVariant } from './planner-fixtures.mockspec';
import { overlayResolution, overlayText } from './text-overlay';
import { buildTitle } from './text';
import { cleanTermOverrides } from '../translate/term-overrides';

// T-U9 (branch (a) form): the overlay of the supplier's Swedish text over
// the ledger views (PHASE8-DESIGN 7.1).

const EN = 'en-GB';
const SV = 'sv-SE';
const queued: TextQueuedSettings = {
  enabled: true,
  mode: 'supplier_first',
  source_lang: EN,
  target_lang: SV,
  untranslated: 'source_draft',
};
const EN_DESC = 'Short sleeve t-shirt with side seams and a ribbed collar.';
const SV_DESC = 'Kortärmad t-shirt med sidsömmar och ribbstickad krage.';
const SV_FULL = {
  title_src: 'BEAGLE',
  description: SV_DESC,
  composition: '100% bomull',
  family: 'T-SHIRT',
};

function model(
  sv: Record<string, unknown> | null,
  over: Partial<LedgerModelView> = {},
): LedgerModelView {
  const base = makeModel(over);
  const text: Record<string, unknown> = {
    [EN]: { ...base.raw.text?.[EN], description: EN_DESC },
  };
  if (sv !== null) text[SV] = sv;
  return {
    ...base,
    raw: { ...base.raw, text: text as LedgerModelView['raw']['text'] },
  };
}

function variant(
  color: string,
  size: string,
  sv: Record<string, unknown> | null,
  state = 'ACTIVE',
): LedgerVariantView {
  const v = makeVariant(color, size, { state });
  const text: Record<string, unknown> = { ...v.raw.text };
  if (sv !== null) text[SV] = sv;
  return {
    ...v,
    raw: { ...v.raw, text: text as LedgerVariantView['raw']['text'] },
  };
}

const appliedIn = (lang: string): AppliedState =>
  ({
    v: 1,
    excluded: null,
    product: {
      text_lang: lang,
      fields: {},
      status: 'DRAFT',
      status_before_archive: null,
      archived: null,
      option_names: { color: 'Färg', size: 'Storlek' },
      option_values: { color: {}, size: {} },
      links: [],
      links_dropped: [],
      image_mode: 'none',
      no_active_runs: [],
      translated: false,
    },
  }) as AppliedState;

const run = (
  models: LedgerModelView[],
  variants: LedgerVariantView[],
  terms: TextTermMap = emptyTextTermMap(),
) =>
  overlayText({
    models,
    variants: new Map([[models[0].supplier_code, variants]]),
    terms,
    queued,
  });

describe('overlayText', () => {
  it('lays complete Swedish text over the model and names every variant', () => {
    const m = model(SV_FULL);
    const vs = [
      variant('01', '1', { color_src: 'VIT', size: 'S' }),
      variant('02', '1', { color_src: 'SVART', size: 'S' }),
    ];
    const out = run([m], vs);
    const view = out.models[0];
    expect(view.text_status).toBe('complete');
    expect(view.raw.text?.[SV]).toEqual({
      title_src: 'BEAGLE',
      family: 'T-Shirt',
      gender: null,
      description: SV_DESC,
      composition: '100% bomull',
    });
    // The source language stays as it was.
    expect(view.raw.text?.[EN]).toEqual(m.raw.text?.[EN]);
    const named = out.variants.get(m.supplier_code)!;
    expect(named.map((v) => v.raw.text?.[SV])).toEqual([
      { color_src: 'Vit', size: 'S' },
      { color_src: 'Svart', size: 'S' },
    ]);
    expect(out.counts).toEqual({ complete: 1, held: 0, untranslated: 0 });
    expect(overlayResolution(view)?.complete).toBe(true);
    expect(out.resolved.get(m.supplier_code)?.origin).toBe('supplier');
  });

  it('replaces a supplier entry by the connection-wide names', () => {
    const m = model(SV_FULL);
    const vs = [variant('02', '1', { color_src: 'KOLSVART', size: 'S' })];
    const terms = buildTermMap([
      {
        kind: 'color',
        code: '02',
        name: 'SVART',
        source_name: 'BLACK',
        count: 50,
      },
    ]);
    const out = run([m], vs, terms);
    expect(out.variants.get(m.supplier_code)![0].raw.text?.[SV]).toMatchObject({
      color_src: 'Svart',
    });
  });

  it('removes partial Swedish text of an untranslated model', () => {
    const m = model({ ...SV_FULL, description: EN_DESC });
    const vs = [variant('01', '1', { color_src: 'VIT', size: 'S' })];
    const out = run([m], vs);
    const view = out.models[0];
    expect(view.text_status).toBe('untranslated');
    expect(view.raw.text && Object.hasOwn(view.raw.text, SV)).toBe(false);
    expect(view.raw.text?.[EN]).toEqual(m.raw.text?.[EN]);
    const v = out.variants.get(m.supplier_code)![0];
    expect(v.raw.text && Object.hasOwn(v.raw.text, SV)).toBe(false);
    expect(out.counts).toEqual({ complete: 0, held: 0, untranslated: 1 });
  });

  it('holds a product already in Swedish whose text is not usable now', () => {
    const m = model(
      { ...SV_FULL, description: EN_DESC },
      { applied: appliedIn(SV) },
    );
    const vs = [
      variant('01', '1', { color_src: 'VIT', size: 'S' }),
      // A new colour of the model: named in Swedish when a name exists.
      variant('05', '1', { color_src: 'RÖD', size: 'S' }),
    ];
    const out = run([m], vs);
    const view = out.models[0];
    expect(view.text_status).toBe('held');
    // The model text is not replaced (the planner keeps the stored text).
    expect(view.raw.text?.[SV]).toEqual(m.raw.text?.[SV]);
    expect(out.variants.get(m.supplier_code)![1].raw.text?.[SV]).toMatchObject({
      color_src: 'Röd',
    });
    expect(out.counts.held).toBe(1);
  });

  it('judges completeness on the active variants only', () => {
    const m = model(SV_FULL);
    const vs = [
      variant('01', '1', { color_src: 'VIT', size: 'S' }),
      variant('07', '1', null, 'MISSING'),
    ];
    const out = run([m], vs);
    expect(out.models[0].text_status).toBe('complete');
    // The missing variant keeps what it had: no Swedish name is invented.
    const missing = out.variants.get(m.supplier_code)![1];
    expect(missing.raw.text?.[SV]).toEqual({ size: 'S' });
  });

  it('never changes the input views', () => {
    const m = model(SV_FULL);
    const vs = [variant('01', '1', { color_src: 'VIT', size: 'S' })];
    const before = JSON.stringify({ m, vs });
    run([m], vs);
    run([model({ ...SV_FULL, family: null })], vs);
    expect(JSON.stringify({ m, vs })).toBe(before);
    expect(overlayResolution(m)).toBeUndefined();
  });
});

describe('overlayText with curated overrides', () => {
  const overrides = cleanTermOverrides({
    colors: { '01': 'Snövit' },
    sizes: { '1': 'Liten' },
    families: { 'T-SHIRT': 'T-tröja' },
    genders: { H: 'Herr' },
  });
  const noFamily = cleanTermOverrides({ families: { 'T-SHIRT': '' } });

  it('writes the curated family, gender and option names; the title uses the family', () => {
    const m = model(SV_FULL, { gender: 'H' });
    const vs = [variant('01', '1', { color_src: 'BLANCO', size: 'S' })];
    const out = overlayText({
      models: [m],
      variants: new Map([[m.supplier_code, vs]]),
      terms: buildTermMap([], overrides),
      queued,
      overrides,
    });
    const view = out.models[0];
    expect(view.text_status).toBe('complete');
    expect(view.raw.text?.[SV]).toMatchObject({
      family: 'T-tröja',
      gender: 'Herr',
    });
    expect(buildTitle(view, SV)).toBe('Beagle T-tröja');
    expect(out.variants.get(m.supplier_code)![0].raw.text?.[SV]).toEqual({
      color_src: 'Snövit',
      size: 'Liten',
    });
  });

  it('a dropped family: complete, no family written, the title is the model name', () => {
    const m = model(SV_FULL, { gender: 'H' });
    const vs = [variant('01', '1', { color_src: 'VIT', size: 'S' })];
    const out = overlayText({
      models: [m],
      variants: new Map([[m.supplier_code, vs]]),
      terms: emptyTextTermMap(),
      queued,
      overrides: noFamily,
    });
    const view = out.models[0];
    expect(view.text_status).toBe('complete');
    expect(view.raw.text?.[SV]?.family).toBeNull();
    expect(buildTitle(view, SV)).toBe('Beagle');
  });

  it('names the variants of a held model with the overrides too', () => {
    const m = model(
      { ...SV_FULL, description: null },
      { applied: appliedIn(SV) },
    );
    const vs = [variant('01', '1', { color_src: 'BLANCO', size: 'S' })];
    const out = overlayText({
      models: [m],
      variants: new Map([[m.supplier_code, vs]]),
      terms: emptyTextTermMap(),
      queued,
      overrides,
    });
    expect(out.models[0].text_status).toBe('held');
    expect(out.variants.get(m.supplier_code)![0].raw.text?.[SV]).toEqual({
      color_src: 'Snövit',
      size: 'Liten',
    });
  });
});
