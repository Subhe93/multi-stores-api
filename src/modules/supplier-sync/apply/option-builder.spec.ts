import { validateOptionConfig } from '../../personalization/personalization-config.validator';
import { OPTION_VALUE_MAX } from './apply.constants';
import {
  buildOptionSpec,
  buildOptionValues,
  emptyOptionValues,
  mergeOptionConfig,
  orderedValues,
  planRenames,
  readOptionConfig,
  renameInConfig,
  storedValues,
} from './option-builder';
import {
  fourVariants,
  LANG,
  makeVariant,
  MEDIA_SUFFIXES,
} from './planner-fixtures.mockspec';

// T-U2: options of an imported product (PHASE2-DESIGN 3.4, 5.3).

const NAMES = { color: 'Färg', size: 'Storlek' };

const specOf = (
  variants: ReturnType<typeof fourVariants>,
  known?: ReturnType<typeof emptyOptionValues>,
  images = false,
) => {
  const built = buildOptionValues({ variants, lang: LANG, known });
  return {
    built,
    spec: buildOptionSpec({
      variants,
      values: built.values,
      names: NAMES,
      images: images ? { media_host_suffixes: MEDIA_SUFFIXES } : null,
    }),
  };
};

describe('option builder: values', () => {
  it('names colours in title case and sizes as sent, by supplier code', () => {
    const { values, duplicates } = buildOptionValues({
      variants: fourVariants(),
      lang: LANG,
    });
    expect({ ...values.color }).toEqual({ '01': 'White', '02': 'Black' });
    expect({ ...values.size }).toEqual({ '1': 'S', '2': 'M' });
    expect(duplicates).toEqual({ color: [], size: [] });
  });

  it('orders colours by colour code and sizes by the size rule', () => {
    const variants = [
      makeVariant('05', '4'),
      makeVariant('02', '3'),
      makeVariant('01', '1'),
      makeVariant('01', '2'),
      makeVariant('01', '9', { size_name: '3XL' }),
      makeVariant('01', '0', { size_name: 'XS' }),
    ];
    const { values } = buildOptionValues({ variants, lang: LANG });
    expect(orderedValues(values, 'color')).toEqual(['White', 'Black', 'Red']);
    expect(orderedValues(values, 'size')).toEqual([
      'XS',
      'S',
      'M',
      'L',
      'XL',
      '3XL',
    ]);
  });

  it('appends the code to every colour that shares its name', () => {
    const variants = [
      makeVariant('05', '1', { color_name: 'BLUE' }),
      makeVariant('55', '1', { color_name: 'Blue' }),
      makeVariant('01', '1'),
    ];
    const { values, duplicates } = buildOptionValues({ variants, lang: LANG });
    expect({ ...values.color }).toEqual({
      '01': 'White',
      '05': 'Blue (05)',
      '55': 'Blue (55)',
    });
    expect(duplicates.color).toEqual(['05', '55']);
  });

  it('falls back to the code for a colour or size without a name', () => {
    const variants = [
      makeVariant('77', '8', { color_name: null, size_name: 'NULL' }),
    ];
    const { values } = buildOptionValues({ variants, lang: LANG });
    expect(values.color['77']).toBe('77');
    expect(values.size['8']).toBe('8');
    // No text in the language at all: the same.
    const other = buildOptionValues({
      variants: fourVariants(),
      lang: 'sv-SE',
    });
    expect({ ...other.values.color }).toEqual({ '01': '01', '02': '02' });
  });

  it('keeps a value that was given before and dedupes a new one against it', () => {
    const known = emptyOptionValues();
    known.color['01'] = 'Vit';
    const variants = [
      makeVariant('01', '1'),
      makeVariant('09', '1', { color_name: 'vit' }),
    ];
    const { values, duplicates } = buildOptionValues({
      variants,
      lang: LANG,
      known,
    });
    expect(values.color['01']).toBe('Vit');
    expect(values.color['09']).toBe('vit (09)');
    expect(duplicates.color).toEqual(['09']);
    // A value the stored config holds for no known code is taken as well.
    const taken = buildOptionValues({
      variants: [makeVariant('02', '1')],
      lang: LANG,
      taken: { color: ['BLACK'], size: [] },
    });
    expect(taken.values.color['02']).toBe('Black (02)');
  });

  it('cleans a value and keeps it inside the cap', () => {
    const nul = String.fromCharCode(0);
    const variants = [
      makeVariant('01', '1', {
        color_name: `RE${nul}D <B>`,
        size_name: 'x'.repeat(400),
      }),
      makeVariant('02', '1', { color_name: 'Y'.repeat(400) }),
      makeVariant('03', '1', { color_name: 'Y'.repeat(400) }),
    ];
    const { values } = buildOptionValues({ variants, lang: LANG });
    expect(values.color['01']).toBe('Red <b>');
    expect(values.size['1'].length).toBe(OPTION_VALUE_MAX);
    expect(values.color['02'].length).toBeLessThanOrEqual(OPTION_VALUE_MAX);
    expect(values.color['02'].endsWith(' (02)')).toBe(true);
    expect(values.color['02']).not.toBe(values.color['03']);
  });

  it('survives supplier codes that are object member names', () => {
    const variants = [
      makeVariant('__proto__', 'constructor', {
        color_name: 'A',
        size_name: 'B',
      }),
      makeVariant('toString', 'constructor', {
        color_name: 'C',
        size_name: 'B',
      }),
    ];
    const { values } = buildOptionValues({ variants, lang: LANG });
    expect(Object.keys(values.color).sort()).toEqual(['__proto__', 'toString']);
    expect(values.color['__proto__']).toBe('A');
    expect(values.size['constructor']).toBe('B');
  });
});

describe('option builder: config', () => {
  it('builds two entries, colour first, with swatches from the hex codes', () => {
    const { spec } = specOf(fourVariants());
    const { config, changed } = mergeOptionConfig(null, spec);
    expect(changed).toBe(true);
    expect(config).toEqual([
      {
        name: 'Färg',
        style: 'color',
        values: ['White', 'Black'],
        colorMap: { White: '#ffffff', Black: '#000000' },
      },
      { name: 'Storlek', style: 'text', values: ['S', 'M'] },
    ]);
    expect(validateOptionConfig(config)).toEqual([]);
  });

  it('puts a two-tone colour into dualColorMap and gives no swatch without a hex', () => {
    const variants = [
      makeVariant('01', '1', {
        color_name: 'NAVY/WHITE',
        raw: { color_hex: '#1B2A49', color_hex2: 'ffffff' },
      }),
      makeVariant('05', '1', { raw: { color_hex: 'not-a-colour' } }),
    ];
    const { spec } = specOf(variants);
    const { config } = mergeOptionConfig(null, spec);
    expect(config[0].values).toEqual(['Navy/White', 'Red']);
    expect(config[0].colorMap).toEqual({ 'Navy/White': '#1b2a49' });
    expect(config[0].dualColorMap).toEqual({
      'Navy/White': ['#1b2a49', '#ffffff'],
    });
    expect(config[0].imageMap).toBeUndefined();
    expect(validateOptionConfig(config)).toEqual([]);
  });

  it('has only the size entry without colour codes, and only the colour entry without size codes', () => {
    const noColor = [makeVariant(null, '1'), makeVariant(null, '2')];
    const a = buildOptionSpec({
      variants: noColor,
      values: buildOptionValues({ variants: noColor, lang: LANG }).values,
      names: { color: null, size: 'Storlek' },
    });
    expect(a.color).toBeNull();
    expect(mergeOptionConfig(null, a).config.map((e) => e.name)).toEqual([
      'Storlek',
    ]);
    const noSize = [makeVariant('01', null), makeVariant('02', null)];
    const b = buildOptionSpec({
      variants: noSize,
      values: buildOptionValues({ variants: noSize, lang: LANG }).values,
      names: { color: 'Färg', size: null },
    });
    expect(b.size).toBeNull();
    expect(mergeOptionConfig(null, b).config.map((e) => e.name)).toEqual([
      'Färg',
    ]);
  });

  it('writes a picture per colour only when the spec is built with images', () => {
    const variants = [
      makeVariant('01', '1', {
        raw: { image: 'https://static.gorfactory.es/w.jpg' },
      }),
      makeVariant('02', '1', {
        raw: { image: 'https://evil.example.com/b.jpg' },
      }),
    ];
    expect(specOf(variants).spec.color!.imageMap).toEqual({});
    const { spec } = specOf(variants, undefined, true);
    expect({ ...spec.color!.imageMap }).toEqual({
      White: 'https://static.gorfactory.es/w.jpg',
    });
    expect(mergeOptionConfig(null, spec).config[0].imageMap).toEqual({
      White: 'https://static.gorfactory.es/w.jpg',
    });
  });

  it('merging what is stored already changes nothing', () => {
    const { spec } = specOf(fourVariants());
    const first = mergeOptionConfig(null, spec).config;
    const again = mergeOptionConfig(JSON.parse(JSON.stringify(first)), spec);
    expect(again.changed).toBe(false);
    expect(again.config).toEqual(first);
  });

  it('appends new values and keeps stored values, their order and the dashboard keys', () => {
    const stored = [
      {
        name: 'Storlek',
        style: 'text',
        values: ['M', 'S', 'Owner size'],
        card_layout: 'grid',
        valueMeta: { M: { label: 'Medium', badge: 'Top' } },
      },
      {
        name: 'Färg',
        style: 'color',
        values: ['Black', 'White'],
        colorMap: { Black: '#111111' },
        swatchMap: { White: '/uploads/white.png' },
      },
      { name: 'Owner option', values: ['x'] },
    ];
    const variants = [...fourVariants(), makeVariant('05', '3')];
    const known = emptyOptionValues();
    known.color['01'] = 'White';
    known.color['02'] = 'Black';
    known.size['1'] = 'S';
    known.size['2'] = 'M';
    const { spec } = specOf(variants, known);
    const { config, changed } = mergeOptionConfig(stored, spec);
    expect(changed).toBe(true);
    // Entry order as stored.
    expect(config.map((e) => e.name)).toEqual([
      'Storlek',
      'Färg',
      'Owner option',
    ]);
    expect(config[0]).toEqual({
      name: 'Storlek',
      style: 'text',
      values: ['M', 'S', 'Owner size', 'L'],
      card_layout: 'grid',
      valueMeta: { M: { label: 'Medium', badge: 'Top' } },
    });
    expect(config[1]).toEqual({
      name: 'Färg',
      style: 'color',
      values: ['Black', 'White', 'Red'],
      // The owner's black stays; white gets no swatch now (it is not new).
      colorMap: { Black: '#111111' },
      swatchMap: { White: '/uploads/white.png' },
    });
    expect(config[2]).toEqual({ name: 'Owner option', values: ['x'] });
    expect(validateOptionConfig(config)).toEqual([]);
    // The stored value was not touched.
    expect(stored[0].values).toEqual(['M', 'S', 'Owner size']);
  });

  it('adds a missing colour entry in front of the size entry', () => {
    const stored = [{ name: 'Storlek', style: 'text', values: ['S', 'M'] }];
    const { spec } = specOf(fourVariants());
    expect(mergeOptionConfig(stored, spec).config.map((e) => e.name)).toEqual([
      'Färg',
      'Storlek',
    ]);
  });

  it('never drops a stored value, whatever the ledger holds', () => {
    const { spec } = specOf([makeVariant('01', '1')]);
    const first = mergeOptionConfig(null, specOf(fourVariants()).spec).config;
    const { config, changed } = mergeOptionConfig(first, spec);
    expect(changed).toBe(false);
    expect(config[0].values).toEqual(['White', 'Black']);
    expect(config[1].values).toEqual(['S', 'M']);
  });

  it('reads an unusable stored config as empty', () => {
    expect(readOptionConfig(null)).toEqual([]);
    expect(readOptionConfig('x')).toEqual([]);
    expect(readOptionConfig([1, null, { values: [] }, { name: 'A' }])).toEqual([
      { name: 'A' },
    ]);
    expect(storedValues([{ name: 'A', values: ['x', 3, 'y'] }], 'A')).toEqual([
      'x',
      'y',
    ]);
    expect(storedValues(null, 'A')).toEqual([]);
  });
});

describe('option builder: rename of values (5.3)', () => {
  const stored = [
    {
      name: 'Färg',
      style: 'color',
      values: ['White', 'Black'],
      colorMap: { White: '#ffffff', Black: '#000000' },
      dualColorMap: { Black: ['#000000', '#ffffff'] },
      imageMap: { White: 'https://static.gorfactory.es/w.jpg' },
      swatchMap: { Black: '/b.png' },
      valueMeta: { White: { label: 'W' } },
    },
    { name: 'Storlek', style: 'text', values: ['S', 'M'] },
  ];

  it('renames the value keys of values and of every map', () => {
    const out = renameInConfig(stored, [
      { option: 'Färg', map: { White: 'Vit', Black: 'Svart' } },
    ]);
    expect(out[0]).toEqual({
      name: 'Färg',
      style: 'color',
      values: ['Vit', 'Svart'],
      colorMap: { Vit: '#ffffff', Svart: '#000000' },
      dualColorMap: { Svart: ['#000000', '#ffffff'] },
      imageMap: { Vit: 'https://static.gorfactory.es/w.jpg' },
      swatchMap: { Svart: '/b.png' },
      valueMeta: { Vit: { label: 'W' } },
    });
    expect(out[1]).toEqual(stored[1]);
    expect(stored[0].values).toEqual(['White', 'Black']);
  });

  it('plans one rename per option from the values written before to the new ones', () => {
    const before = emptyOptionValues();
    before.color['01'] = 'White';
    before.color['02'] = 'Black';
    before.size['1'] = 'S';
    const after = emptyOptionValues();
    after.color['01'] = 'Vit';
    after.color['02'] = 'Svart';
    after.size['1'] = 'S';
    const out = planRenames({
      names: NAMES,
      before,
      after,
      stored: { color: ['White', 'Black'], size: ['S'] },
    });
    expect(out.renames).toEqual([
      { option: 'Färg', map: { White: 'Vit', Black: 'Svart' } },
    ]);
    expect({ ...out.values.color }).toEqual({ '01': 'Vit', '02': 'Svart' });
    expect({ ...out.values.size }).toEqual({ '1': 'S' });
  });

  it('leaves a code alone when its new value would merge two values', () => {
    const before = emptyOptionValues();
    before.color['01'] = 'A';
    before.color['02'] = 'B';
    before.color['03'] = 'C';
    const after = emptyOptionValues();
    // 01 wants the old value of 02 (a chain), 03 wants an owner's value.
    after.color['01'] = 'B';
    after.color['02'] = 'D';
    after.color['03'] = 'Owner';
    const out = planRenames({
      names: NAMES,
      before,
      after,
      stored: { color: ['A', 'B', 'C', 'Owner'], size: [] },
    });
    expect(out.renames).toEqual([{ option: 'Färg', map: { B: 'D' } }]);
    expect({ ...out.values.color }).toEqual({
      '01': 'A',
      '02': 'D',
      '03': 'C',
    });
  });
});
