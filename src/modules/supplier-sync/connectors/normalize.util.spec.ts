import {
  canonicalJson,
  cleanCode,
  cleanText,
  isAllowedMediaUrl,
  isEmptyValue,
  jsonTypeOf,
  normalizeEan,
  normalizeHex,
  normalizePrice,
  normalizeStock,
  sourceHash,
  splitImages,
  titleCase,
} from './normalize.util';

describe('normalize.util', () => {
  it('treats null, empty, whitespace and the literal NULL as empty', () => {
    for (const v of [null, undefined, '', '   ', 'NULL', 'null', ' Null ']) {
      expect(isEmptyValue(v)).toBe(true);
      expect(cleanText(v)).toBeNull();
      expect(cleanCode(v)).toBeNull();
    }
    expect(isEmptyValue('NULLABLE')).toBe(false);
    expect(isEmptyValue(0)).toBe(false);
  });

  it('cleans text: trims, collapses whitespace, removes control characters', () => {
    expect(cleanText('  A\u0000B \t\n  C\u0007 ')).toBe('AB C');
    expect(cleanText(12)).toBe('12');
    expect(cleanText('abcdef', 3)).toBe('abc');
    expect(cleanText({})).toBeNull();
  });

  it('keeps codes as codes: numbers become text, case is kept', () => {
    expect(cleanCode(6502)).toBe('6502');
    expect(cleanCode(' Ab01 ')).toBe('Ab01');
    expect(cleanCode(true)).toBeNull();
  });

  it('title-cases names sent in capitals', () => {
    expect(titleCase('ROCK WOMAN')).toBe('Rock Woman');
    expect(titleCase('T-SHIRTS / KIDS (NEW)')).toBe('T-Shirts / Kids (New)');
    expect(titleCase('ÅRE ÖST')).toBe('Åre Öst');
    expect(titleCase(null)).toBeNull();
  });

  it.each([
    [3.45, '3.45'],
    ['3.45', '3.45'],
    ['3,45', '3.45'],
    [' 12 ', '12'],
    ['0012.5000', '12.5'],
    ['1.23456789', '1.2345'],
    [0.1 + 0.2, '0.3'],
    [1234567.8912, '1234567.8912'],
  ])('price %p -> %s', (input, amount) => {
    expect(normalizePrice(input)).toEqual({ ok: true, amount, zero: false });
  });

  it('keeps zero as zero and flags it', () => {
    for (const v of [0, '0', '0,00', '0.0000']) {
      expect(normalizePrice(v)).toEqual({ ok: true, amount: '0', zero: true });
    }
  });

  it('refuses negative and unparsable prices, and tells empty apart', () => {
    for (const v of [
      -1,
      '-1',
      'N/A',
      '1.2.3',
      '1 000',
      NaN,
      Infinity,
      {},
      [],
    ]) {
      expect(normalizePrice(v)).toEqual({ ok: false, empty: false });
    }
    for (const v of [null, '', 'NULL']) {
      expect(normalizePrice(v)).toEqual({ ok: false, empty: true });
    }
  });

  it('normalizes EAN, colour hex and stock', () => {
    expect(normalizeEan('8420000000000')).toBe('8420000000000');
    expect(normalizeEan(84200000)).toBe('84200000');
    expect(normalizeEan('84-2000')).toBeNull();
    expect(normalizeEan('1234567')).toBeNull();
    expect(normalizeHex('#FFAA00')).toBe('#ffaa00');
    expect(normalizeHex('ffaa00')).toBe('#ffaa00');
    expect(normalizeHex('#FFF')).toBeNull();
    expect(normalizeStock(12)).toBe(12);
    expect(normalizeStock('12')).toBe(12);
    expect(normalizeStock(0)).toBe(0);
    for (const v of [-1, 1.5, 'many', null, '']) {
      expect(normalizeStock(v)).toBeNull();
    }
  });

  it('accepts only https media addresses on a supplier host', () => {
    const hosts = ['.gorfactory.es'];
    expect(isAllowedMediaUrl('https://static.gorfactory.es/a.jpg', hosts)).toBe(
      true,
    );
    for (const bad of [
      'http://static.gorfactory.es/a.jpg',
      'https://gorfactory.es.evil.test/a.jpg',
      'https://evil.test/static.gorfactory.es/a.jpg',
      'https://user:pw@static.gorfactory.es/a.jpg',
      'ftp://static.gorfactory.es/a.jpg',
      'not a url',
    ]) {
      expect(isAllowedMediaUrl(bad, hosts)).toBe(false);
    }
  });

  it('splits an image list: trimmed, de-duplicated in order, foreign hosts dropped', () => {
    const out = splitImages(
      ' https://static.gorfactory.es/1.jpg, https://static.gorfactory.es/2.jpg,' +
        'https://static.gorfactory.es/1.jpg,,https://example.invalid/x.jpg, http://static.gorfactory.es/3.jpg',
      ['.gorfactory.es'],
    );
    expect(out).toEqual({
      urls: [
        'https://static.gorfactory.es/1.jpg',
        'https://static.gorfactory.es/2.jpg',
      ],
      dropped: 2,
    });
    expect(splitImages('NULL', ['.gorfactory.es'])).toEqual({
      urls: [],
      dropped: 0,
    });
    expect(splitImages(null, ['.gorfactory.es'])).toEqual({
      urls: [],
      dropped: 0,
    });
    expect(
      splitImages(
        ['https://static.gorfactory.es/1.jpg', 7],
        ['.gorfactory.es'],
      ),
    ).toEqual({ urls: ['https://static.gorfactory.es/1.jpg'], dropped: 1 });
  });

  it('hashes canonically: key order does not matter, values do', () => {
    const a = { b: 1, a: [1, { y: 2, x: null }], c: 'x' };
    const b = { c: 'x', a: [1, { x: null, y: 2 }], b: 1 };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(canonicalJson(a)).toBe('{"a":[1,{"x":null,"y":2}],"b":1,"c":"x"}');
    expect(sourceHash(a)).toBe(sourceHash(b));
    expect(sourceHash(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(sourceHash({ ...a, b: 2 })).not.toBe(sourceHash(a));
    expect(canonicalJson({ a: undefined, b: 1 })).toBe('{"b":1}');
  });

  it('names JSON types', () => {
    expect([null, [], {}, 'x', 1, true].map(jsonTypeOf)).toEqual([
      'null',
      'array',
      'object',
      'string',
      'number',
      'boolean',
    ]);
  });
});
