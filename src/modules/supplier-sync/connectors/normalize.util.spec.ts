import {
  canonicalJson,
  cleanCode,
  cleanText,
  cutText,
  flagWord,
  isAllowedMediaUrl,
  isDouble,
  isEmptyValue,
  jsonTypeOf,
  normalizeEan,
  normalizeFlag,
  normalizeHex,
  normalizePrice,
  normalizeQty,
  normalizeStock,
  pgSafeJson,
  pgSafeText,
  sameAmount,
  sourceHash,
  splitImages,
  splitList,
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
      separators: [','],
    });
    expect(splitImages('NULL', ['.gorfactory.es'])).toEqual({
      urls: [],
      dropped: 0,
      separators: [],
    });
    expect(splitImages(null, ['.gorfactory.es'])).toEqual({
      urls: [],
      dropped: 0,
      separators: [],
    });
    expect(
      splitImages(
        ['https://static.gorfactory.es/1.jpg', 7],
        ['.gorfactory.es'],
      ),
    ).toEqual({
      urls: ['https://static.gorfactory.es/1.jpg'],
      dropped: 1,
      separators: [],
    });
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

  describe('lists in one string (the separator is not documented)', () => {
    it.each([
      ['a,b,c', ['a', 'b', 'c'], [',']],
      ['a;b;c', ['a', 'b', 'c'], [';']],
      ['a|b', ['a', 'b'], ['|']],
      ['a b\tc\nd', ['a', 'b', 'c', 'd'], ['space']],
      // Whitespace next to another separator separates nothing itself.
      ['a, b ; c', ['a', 'b', 'c'], [',', ';']],
      ['a,b|c', ['a', 'b', 'c'], [',', '|']],
    ])('splits %p', (text, parts, separators) => {
      expect(splitList(text)).toEqual({ parts, separators });
    });

    it('reports no separator for one entry, a trailing separator or nothing', () => {
      expect(splitList('a')).toEqual({ parts: ['a'], separators: [] });
      expect(splitList(' a, ')).toEqual({ parts: ['a'], separators: [] });
      expect(splitList(',;|')).toEqual({ parts: [], separators: [] });
      for (const v of [null, undefined, '', '  ', 'NULL', 5, ['a']]) {
        expect(splitList(v)).toEqual({ parts: [], separators: [] });
      }
    });

    it('caps an image list without losing the count of dropped entries', () => {
      const list = Array.from(
        { length: 10 },
        (_x, i) => `https://static.gorfactory.es/${i}.jpg`,
      );
      const out = splitImages(
        [...list, 'https://example.invalid/x.jpg'].join(';'),
        ['.gorfactory.es'],
        4,
      );
      expect(out.urls).toEqual(list.slice(0, 4));
      expect(out.dropped).toBe(1);
      expect(out.separators).toEqual([';']);
    });
  });

  describe('yes / no fields sent as text', () => {
    it.each(['true', 'TRUE', ' 1 ', 'y', 'Yes', 's', 'si', 'Sí', 'SÍ'])(
      'reads %p as yes',
      (word) => {
        expect(normalizeFlag(word)).toEqual({ ok: true, value: true });
      },
    );

    it.each(['false', 'False', '0', 'n', 'NO', '', '  ', 'NULL', null])(
      'reads %p as no',
      (word) => {
        expect(normalizeFlag(word)).toEqual({ ok: true, value: false });
      },
    );

    it('takes real booleans and the numbers 0 and 1', () => {
      expect(normalizeFlag(true)).toEqual({ ok: true, value: true });
      expect(normalizeFlag(false)).toEqual({ ok: true, value: false });
      expect(normalizeFlag(1)).toEqual({ ok: true, value: true });
      expect(normalizeFlag(0)).toEqual({ ok: true, value: false });
    });

    it('never guesses an unknown word', () => {
      for (const v of ['maybe', 'X', '2', 'yes!', 2, -1, {}, []]) {
        expect(normalizeFlag(v)).toEqual({ ok: false, value: null });
      }
    });

    it('names a flag word for the report without copying free text', () => {
      expect(flagWord('YES')).toBe('yes');
      expect(flagWord(' Sí ')).toBe('sí');
      expect(flagWord(1)).toBe('1');
      expect(flagWord(false)).toBe('false');
      expect(flagWord('')).toBe('(empty)');
      expect(flagWord(null)).toBe('(empty)');
      expect(flagWord('a sentence of the payload')).toBe('(other)');
      expect(flagWord('thirteenchars')).toBe('(other)');
      expect(flagWord('<b>')).toBe('(other)');
      expect(flagWord({})).toBe('(other)');
    });
  });

  describe('quantities and amounts', () => {
    it('reads a whole quantity from text or a number', () => {
      expect(normalizeQty('12')).toBe(12);
      expect(normalizeQty(' 12 ')).toBe(12);
      expect(normalizeQty('12.0')).toBe(12);
      expect(normalizeQty('12,00')).toBe(12);
      expect(normalizeQty(12)).toBe(12);
      expect(normalizeQty(0)).toBe(0);
      expect(normalizeQty('0')).toBe(0);
    });

    it('is null for a fraction, a negative, a word or nothing', () => {
      for (const v of [
        '12.5',
        '12,5',
        '-1',
        '1e3',
        'twelve',
        '1 000',
        '1.000,0',
        '12345678901',
        12.5,
        -1,
        1e10,
        NaN,
        '',
        'NULL',
        null,
        undefined,
        true,
        {},
      ]) {
        expect(normalizeQty(v)).toBeNull();
      }
    });

    it('compares decimal strings exactly, never as floats', () => {
      expect(isDouble('3.4', '6.8')).toBe(true);
      expect(isDouble('0.1', '0.2')).toBe(true);
      expect(isDouble('3.4125', '6.825')).toBe(true);
      expect(isDouble('3.4', '6.8001')).toBe(false);
      expect(isDouble('0', '0')).toBe(true);
      expect(sameAmount('3.40', '3.4')).toBe(true);
      expect(sameAmount('3', '3.0000')).toBe(true);
      expect(sameAmount('3.4', '3.4001')).toBe(false);
    });
  });

  describe('characters the database or a page must never get', () => {
    const NUL = '\u0000';
    const LONE_HIGH = '\ud83d';
    const LONE_LOW = '\udc00';

    it('a code with a control, bidi or zero-width character or a line break is not a code', () => {
      for (const bad of [
        `CA${NUL}6424`,
        'CA\u001f6424',
        'CA\u007f6424',
        'CA\u00856424',
        'CA\u202e6424',
        'CA\u200b6424',
        'CA\ufeff6424',
        'CA\n6424',
        'CA\t6424',
        `CA${LONE_HIGH}6424`,
        `CA${LONE_LOW}6424`,
      ]) {
        expect(cleanCode(bad)).toBeNull();
      }
      // Ordinary codes are kept as sent.
      for (const ok of [
        'CA6424',
        ' CA 64/24-x.1_+ ',
        'ÑÜ-01',
        '\ud83d\ude00',
      ]) {
        expect(cleanCode(ok)).toBe(ok.trim());
      }
    });

    it('text loses them and keeps everything else', () => {
      expect(cleanText(`a${NUL}b\u202ec\u200bd\u2066e\ufefff`)).toBe('abcdef');
      expect(cleanText(`x${LONE_HIGH}y${LONE_LOW}z`)).toBe('xyz');
      expect(cleanText('ok \ud83d\ude00 ok')).toBe('ok \ud83d\ude00 ok');
      expect(cleanText('\u202e\u200b')).toBeNull();
    });

    it('a cut never ends inside a surrogate pair', () => {
      const text = `ab\ud83d\ude00cd`;
      expect(cutText(text, 3)).toBe('ab');
      expect(cutText(text, 4)).toBe('ab\ud83d\ude00');
      expect(cutText(text, 99)).toBe(text);
      expect(cleanText(text, 3)).toBe('ab');
    });

    it('pgSafeText and pgSafeJson remove what PostgreSQL refuses, in values and keys', () => {
      expect(pgSafeText(`a${NUL}b${LONE_HIGH}c`)).toBe('abc');
      const input = {
        [`k${NUL}ey`]: `v${NUL}alue`,
        list: [`x${LONE_LOW}`, 1, null, { deep: `d${NUL}` }],
        n: 2,
        pair: '\ud83d\ude00',
      };
      const out = pgSafeJson(input);
      expect(out).toEqual({
        key: 'value',
        list: ['x', 1, null, { deep: 'd' }],
        n: 2,
        pair: '\ud83d\ude00',
      });
      const json = JSON.stringify(out);
      expect(json).not.toContain('\\u0000');
      expect(json).not.toMatch(/\\ud[89a-f]/i);
      // The input is not changed.
      expect(Object.keys(input)[0]).toBe(`k${NUL}ey`);
      // `__proto__` stays an own key, never the prototype.
      const proto = pgSafeJson(
        JSON.parse('{"__proto__":{"a":1}}') as Record<string, unknown>,
      );
      expect(Object.getPrototypeOf(proto)).toBe(Object.prototype);
      expect(Object.keys(proto as object)).toEqual(['__proto__']);
    });

    it('a media address over the length cap or with a hidden character is dropped, never cut', () => {
      const base = 'https://static.gorfactory.es/a.jpg';
      expect(isAllowedMediaUrl(base, ['.gorfactory.es'])).toBe(true);
      const long = `${base}?${'x'.repeat(2000)}`;
      expect(isAllowedMediaUrl(long, ['.gorfactory.es'])).toBe(false);
      expect(isAllowedMediaUrl(`${base}\u202e`, ['.gorfactory.es'])).toBe(
        false,
      );
      expect(splitImages(`${base},${long}`, ['.gorfactory.es'])).toMatchObject({
        urls: [base],
        dropped: 1,
      });
    });
  });
});
