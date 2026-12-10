import { makeModel, makeVariant } from '../apply/planner-fixtures.mockspec';
import type { LedgerModelView, LedgerVariantView } from '../apply/apply.types';
import {
  buildTermMap,
  isCodeLikeSize,
  isReallyTarget,
  normalizeForCompare,
  resolveModel,
  termFor,
  wordCount,
} from './resolver';
import { emptyTextTermMap, type TermNameCount } from './translate.types';

// T-U5 (branch (a) form): the "really Swedish" test, the connection-wide
// option names, the per-field decision (PHASE8-DESIGN 2, 3, 6).

const EN = 'en-GB';
const SV = 'sv-SE';
const EN_DESC = 'Short sleeve t-shirt with side seams and a ribbed collar.';
const SV_DESC = 'Kortärmad t-shirt med sidsömmar och ribbstickad krage.';

function model(
  sv: Record<string, unknown> | null,
  en: Record<string, unknown> = {
    title_src: 'BEAGLE',
    description: EN_DESC,
    composition: '100% cotton',
    family: 'T-SHIRT',
    gender: 'MEN',
  },
): LedgerModelView {
  return makeModel({
    raw: {
      text: sv === null ? { [EN]: en } : { [EN]: en, [SV]: sv },
    },
  });
}

function variant(
  color: string,
  size: string,
  sv: { color_src?: string | null; size?: string | null } | null,
  en: { color_src?: string | null; size?: string | null } = {},
  over: Partial<LedgerVariantView> = {},
): LedgerVariantView {
  const v = makeVariant(color, size, over);
  const text: Record<string, unknown> = {
    [EN]: { ...v.raw.text?.[EN], ...en },
  };
  if (sv !== null) text[SV] = sv;
  return {
    ...v,
    raw: { ...v.raw, text: text as LedgerVariantView['raw']['text'] },
  };
}

const SV_FULL = {
  title_src: 'BEAGLE',
  description: SV_DESC,
  composition: '100% bomull',
  family: 'T-SHIRT',
  gender: 'HERR',
};

describe('the really-target test', () => {
  it('normalises white space, case and Unicode form', () => {
    expect(normalizeForCompare('  Röd  BLÅ \n')).toBe('röd blå');
    expect(normalizeForCompare('Café')).toBe(normalizeForCompare('Café'));
  });

  it('counts words that hold a letter or a digit', () => {
    expect(wordCount('100 % bomull, 180 g/m²')).toBe(4);
    expect(wordCount('  ')).toBe(0);
  });

  it('refuses an empty target', () => {
    expect(isReallyTarget(null, 'x')).toBe(false);
    expect(isReallyTarget('   ', 'x')).toBe(false);
  });

  it('accepts a short text equal to the source (names, materials)', () => {
    expect(isReallyTarget('Polyester', 'Polyester')).toBe(true);
    expect(isReallyTarget('T-shirt med krage', 'T-shirt med krage')).toBe(true);
  });

  it('refuses a text of six words or more that equals the source', () => {
    expect(isReallyTarget(EN_DESC, EN_DESC)).toBe(false);
    expect(isReallyTarget(` ${EN_DESC.toUpperCase()} `, EN_DESC)).toBe(false);
  });

  it('accepts a long text that differs, and one without a source', () => {
    expect(isReallyTarget(SV_DESC, EN_DESC)).toBe(true);
    expect(isReallyTarget(SV_DESC, null)).toBe(true);
  });
});

describe('code-like sizes', () => {
  it.each(['XS', '3XL', '38', '11/12', 'S/M', '40-42', 'xl'])(
    '%s is a code',
    (label) => expect(isCodeLikeSize(label)).toBe(true),
  );
  it.each(['ONE SIZE', '3/4 YEARS', '6 MONTHS', '', '1234567890123'])(
    '%s is a word',
    (label) => expect(isCodeLikeSize(label)).toBe(false),
  );
  it('null is not a code', () => expect(isCodeLikeSize(null)).toBe(false));
});

describe('buildTermMap', () => {
  const row = (
    kind: 'color' | 'size',
    code: string,
    name: string,
    count: number,
  ): TermNameCount => ({ kind, code, name, source_name: null, count });

  it('takes the name most variants carry, per code', () => {
    const map = buildTermMap([
      row('color', '01', 'VIT', 40),
      row('color', '01', 'VITT', 3),
      row('color', '02', 'SVART', 10),
      row('size', '3', 'M', 7),
    ]);
    expect(map.colors['01']).toBe('Vit');
    expect(map.colors['02']).toBe('Svart');
    expect(map.sizes['3']).toBe('M');
    expect(map.varies).toEqual({ colors: ['01'], sizes: [] });
  });

  it('adds the counts of names that clean to the same value', () => {
    const map = buildTermMap([
      row('color', '05', 'MARINBLÅ', 2),
      row('color', '05', 'Marin', 3),
      row('color', '05', 'Marinblå', 2),
    ]);
    // "MARINBLÅ" is shown as "Marinblå": 4 against 3.
    expect(map.colors['05']).toBe('Marinblå');
  });

  it('never lets English fall-back rows outvote a real Swedish name', () => {
    const map = buildTermMap([
      {
        kind: 'color',
        code: '01',
        name: 'WHITE',
        source_name: 'WHITE',
        count: 500,
      },
      {
        kind: 'color',
        code: '01',
        name: 'VIT',
        source_name: 'WHITE',
        count: 3,
      },
      {
        kind: 'color',
        code: '31',
        name: 'ORANGE',
        source_name: 'ORANGE',
        count: 9,
      },
    ]);
    expect(map.colors['01']).toBe('Vit');
    // A name that is the same in both languages is kept when it is the only one.
    expect(map.colors['31']).toBe('Orange');
    expect(map.varies.colors).toEqual([]);
  });

  it('breaks a tie on the smallest name', () => {
    const map = buildTermMap([
      row('color', '09', 'Röd', 2),
      row('color', '09', 'Cerise', 2),
    ]);
    expect(map.colors['09']).toBe('Cerise');
  });

  it('ignores empty names, zero counts, unknown kinds and empty codes', () => {
    const map = buildTermMap([
      row('color', '01', '   ', 5),
      row('color', '02', 'Svart', 0),
      row('color', '', 'Vit', 5),
      {
        kind: 'family' as 'color',
        code: '03',
        name: 'X',
        source_name: null,
        count: 1,
      },
    ]);
    expect(Object.keys(map.colors)).toEqual([]);
  });

  it('keeps a code named like an object key as its own entry', () => {
    const map = buildTermMap([row('color', '__proto__', 'Grå', 1)]);
    expect(Object.hasOwn(map.colors, '__proto__')).toBe(true);
    expect(map.colors['__proto__']).toBe('Grå');
  });
});

describe('termFor', () => {
  const vs = [
    variant('01', '1', { color_src: 'VIT', size: null }, { size: 'S' }),
    variant(
      '02',
      '2',
      { color_src: 'SVART', size: 'Ett' },
      { size: 'ONE SIZE' },
    ),
  ];

  it('prefers the connection map', () => {
    const terms = emptyTextTermMap();
    terms.colors['01'] = 'Snövit';
    expect(termFor('color', '01', vs, terms, SV, EN)).toBe('Snövit');
  });

  it("falls back to the model's own target name", () => {
    expect(termFor('color', '02', vs, emptyTextTermMap(), SV, EN)).toBe(
      'Svart',
    );
  });

  it('uses a code-like source size when the target has none', () => {
    expect(termFor('size', '1', vs, emptyTextTermMap(), SV, EN)).toBe('S');
  });

  it('never uses a source size that is a word', () => {
    const only = [
      variant(
        '02',
        '2',
        { color_src: 'SVART', size: null },
        { size: 'ONE SIZE' },
      ),
    ];
    expect(termFor('size', '2', only, emptyTextTermMap(), SV, EN)).toBeNull();
  });
});

describe('resolveModel', () => {
  const vs = [
    variant('01', '1', { color_src: 'VIT', size: 'S' }),
    variant('02', '1', { color_src: 'SVART', size: 'S' }),
  ];
  const resolve = (
    m: LedgerModelView,
    variants = vs,
    terms = emptyTextTermMap(),
  ) =>
    resolveModel({
      model: m,
      variants,
      terms,
      source_lang: EN,
      target_lang: SV,
    });

  it('is complete with the supplier text of every field', () => {
    const r = resolve(model(SV_FULL));
    expect(r.complete).toBe(true);
    expect(r.origin).toBe('supplier');
    expect(r.text).toMatchObject({
      title_src: 'BEAGLE',
      description: SV_DESC,
      composition: '100% bomull',
      family: 'T-Shirt',
      gender: 'Herr',
    });
    expect({ ...r.text.colors }).toEqual({ '01': 'Vit', '02': 'Svart' });
    expect({ ...r.text.sizes }).toEqual({ '1': 'S' });
    expect(r.missing).toEqual({ fields: [], colors: [], sizes: [] });
    expect(r.not_target).toEqual([]);
    expect(r.text.rev).toMatch(/^[0-9a-f]{64}$/);
  });

  it('copies the model name from the source language', () => {
    const r = resolve(model({ ...SV_FULL, title_src: 'BEAGLE SV' }));
    expect(r.text.title_src).toBe('BEAGLE');
  });

  it('is not complete when the description repeats the English text', () => {
    const r = resolve(model({ ...SV_FULL, description: EN_DESC }));
    expect(r.complete).toBe(false);
    expect(r.missing.fields).toEqual(['description']);
    expect(r.not_target).toEqual(['description']);
    expect(r.text.description).toBeNull();
  });

  it('is not complete without a Swedish family name', () => {
    const r = resolve(model({ ...SV_FULL, family: null }));
    expect(r.complete).toBe(false);
    expect(r.missing.fields).toEqual(['family']);
  });

  it('is not complete without any Swedish entry', () => {
    const r = resolve(model(null), [variant('01', '1', null)]);
    expect(r.complete).toBe(false);
    expect(r.missing.fields).toEqual(['description', 'family']);
    expect(r.missing.colors).toEqual(['01']);
    // A code-like size reads the same in every language.
    expect(r.missing.sizes).toEqual([]);
  });

  it('falls back to the source composition and gender: complete, mixed', () => {
    const r = resolve(model({ ...SV_FULL, composition: null, gender: '' }));
    expect(r.complete).toBe(true);
    expect(r.origin).toBe('mixed');
    expect(r.text.composition).toBe('100% cotton');
    expect(r.text.gender).toBe('Men');
    expect(r.origins.composition).toBe('source');
  });

  it('needs nothing for a field neither language has', () => {
    const r = resolve(
      model(
        { ...SV_FULL, composition: null },
        {
          title_src: 'BEAGLE',
          description: EN_DESC,
          family: 'T-SHIRT',
          gender: 'MEN',
        },
      ),
    );
    expect(r.complete).toBe(true);
    expect(r.origin).toBe('supplier');
    expect(r.text.composition).toBeNull();
  });

  it('lists colour codes with no Swedish name anywhere', () => {
    const r = resolve(model(SV_FULL), [
      variant('01', '1', { color_src: 'VIT', size: 'S' }),
      variant('07', '1', { color_src: null, size: 'S' }),
    ]);
    expect(r.complete).toBe(false);
    expect(r.missing.colors).toEqual(['07']);
  });

  it('names colours from the connection map, so models agree', () => {
    const terms = buildTermMap([
      {
        kind: 'color',
        code: '02',
        name: 'SVART',
        source_name: 'BLACK',
        count: 90,
      },
    ]);
    const r = resolve(
      model(SV_FULL),
      [variant('02', '1', { color_src: 'KOLSVART', size: 'S' })],
      terms,
    );
    expect(r.text.colors['02']).toBe('Svart');
  });

  it('gives the same revision for the same text, another for a change', () => {
    const a = resolve(model(SV_FULL)).text.rev;
    expect(resolve(model(SV_FULL)).text.rev).toBe(a);
    const b = resolve(
      model({ ...SV_FULL, composition: '100% ekologisk bomull' }),
    ).text.rev;
    expect(b).not.toBe(a);
  });

  it('keeps no supplier text outside the resolved fields', () => {
    const r = resolve(model({ ...SV_FULL, observations: 'secret note' }));
    expect(JSON.stringify(r)).not.toContain('secret note');
  });
});
