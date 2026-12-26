import {
  EMBED_DESC_CHARS,
  EMBED_TEXT_MAX_CHARS,
  collectionPathOf,
  pathStartOf,
  pickTranslation,
  vectorText,
  vectorTextHash,
  type VectorCollection,
} from './vector-text';

const collections = new Map<string, VectorCollection>([
  ['root', { parent_id: null, public: true, names: { sv: 'Hem', en: 'Home' } }],
  ['mugs', { parent_id: 'root', public: true, names: { sv: 'Muggar' } }],
  // A private label of the creator and an inactive row.
  ['internal', { parent_id: 'mugs', public: false, names: { sv: 'INKÖP-Q3' } }],
  ['loop-a', { parent_id: 'loop-b', public: true, names: { sv: 'A' } }],
  ['loop-b', { parent_id: 'loop-a', public: true, names: { sv: 'B' } }],
]);

describe('vector text', () => {
  it('is title, collection path and the start of the description', () => {
    expect(
      vectorText({
        title: '  Kaffemugg   vit ',
        collectionPath: ['Hem', 'Muggar'],
        description: '<p>Klassisk <b>mugg</b> i porslin.</p>',
      }),
    ).toBe('Kaffemugg vit. Hem > Muggar. Klassisk mugg i porslin.');
  });

  it('prefers the short description and leaves empty parts out', () => {
    expect(
      vectorText({
        title: 'Mugg',
        collectionPath: [],
        short_description: 'Kort text',
        description: 'Lång text',
      }),
    ).toBe('Mugg. Kort text');
    expect(vectorText({ title: 'Mugg', collectionPath: [] })).toBe('Mugg');
    expect(vectorText({ title: '  ', collectionPath: ['Hem'] })).toBe('');
  });

  it('cuts the description to 300 characters and the text to 600', () => {
    const text = vectorText({
      title: 'T',
      collectionPath: [],
      description: 'a'.repeat(1000),
    });
    expect(text).toBe(`T. ${'a'.repeat(EMBED_DESC_CHARS)}`);
    const long = vectorText({
      title: 'b'.repeat(500),
      collectionPath: ['c'.repeat(200)],
      description: 'a'.repeat(1000),
    });
    expect(long).toHaveLength(EMBED_TEXT_MAX_CHARS);
  });

  it('holds no price, stock or code field (only the three inputs)', () => {
    const text = vectorText({
      title: 'Mugg',
      collectionPath: ['Hem'],
      description: 'Text',
      ...({ price: 99, sku: 'SECRET-1', cost_price: 10 } as object),
    });
    expect(text).toBe('Mugg. Hem. Text');
  });
});

describe('translation choice', () => {
  const rows = [
    { locale: 'sv', title: 'Mugg' },
    { locale: 'en', title: 'Mug' },
    { locale: 'ar', title: '' },
  ];
  it('takes the primary locale, else the first by locale', () => {
    expect(pickTranslation(rows, 'sv')?.locale).toBe('sv');
    expect(pickTranslation(rows, 'de')?.locale).toBe('en');
    expect(pickTranslation(rows, null)?.locale).toBe('en');
    // A translation without a title is never chosen.
    expect(pickTranslation(rows, 'ar')?.locale).toBe('en');
    expect(pickTranslation([{ locale: 'sv', title: ' ' }], 'sv')).toBeNull();
    expect(pickTranslation([], 'sv')).toBeNull();
  });
});

describe('collection path', () => {
  it('walks from the root down, in the locale', () => {
    expect(collectionPathOf('mugs', collections, 'sv')).toEqual([
      'Hem',
      'Muggar',
    ]);
    // No Swedish-only name leaks into another locale's text.
    expect(collectionPathOf('mugs', collections, 'en')).toEqual(['Home']);
    expect(collectionPathOf(null, collections, 'sv')).toEqual([]);
    expect(collectionPathOf('gone', collections, 'sv')).toEqual([]);
  });

  it('never takes the name of an INTERNAL or inactive collection', () => {
    expect(collectionPathOf('internal', collections, 'sv')).toEqual([
      'Hem',
      'Muggar',
    ]);
    expect(
      vectorText({
        title: 'Mugg',
        collectionPath: collectionPathOf('internal', collections, 'sv'),
      }),
    ).not.toContain('INKÖP');
  });

  it('survives a parent loop', () => {
    expect(collectionPathOf('loop-a', collections, 'sv')).toEqual(['B', 'A']);
  });

  it('starts at the primary collection, else the lowest public linked id', () => {
    expect(pathStartOf('mugs', ['root'], collections)).toBe('mugs');
    expect(pathStartOf('internal', ['root', 'mugs'], collections)).toBe('mugs');
    expect(pathStartOf(null, ['root', 'internal'], collections)).toBe('root');
    expect(pathStartOf(null, ['internal'], collections)).toBeNull();
    expect(pathStartOf(null, [], collections)).toBeNull();
  });
});

describe('vector text hash', () => {
  it('changes with the text and with the model key', () => {
    const a = vectorTextHash('me5s-q8-v1', 'Mugg');
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(vectorTextHash('me5s-q8-v1', 'Mugg')).toBe(a);
    expect(vectorTextHash('me5s-q8-v1', 'Mugg ')).not.toBe(a);
    expect(vectorTextHash('me5s-q8-v2', 'Mugg')).not.toBe(a);
  });
});
