import {
  BODY_MAX_TOKENS,
  buildSearchDocs,
  CODES_MAX,
  displayOf,
  SPELLINGS_PER_TOKEN,
  supplierCodeOf,
  type SearchSource,
  type SpellingCounts,
} from './search-doc-builder';

const base = (over: Partial<SearchSource> = {}): SearchSource => ({
  kind: 'p',
  id: 'p1',
  translations: [
    {
      locale: 'sv',
      title: 'Tröja med tryck',
      description: '<p>En <b>mjuk</b> tröja i ekologisk bomull.</p>',
      short_description: '<p>Unisex, normal passform</p>',
    },
  ],
  brand: 'Nordic Wear',
  codes: ['TR-1001', null, 'tr1001', '7350001234567'],
  tags: ['Nyhet', 'Höst 2026'],
  collections: [
    { sv: 'Kläder', en: 'Clothing' },
    { sv: 'Presenter till barn' },
  ],
  category: { sv: 'Tröjor', en: 'Sweaters' },
  variantOptions: [
    { Färg: 'Svart', Storlek: 'M' },
    { Färg: 'Vit', Storlek: 'XL' },
    null,
  ],
  ...over,
});

describe('buildSearchDocs', () => {
  it('builds one document per translated locale with every field folded', () => {
    const [doc, ...rest] = buildSearchDocs(base());
    expect(rest).toEqual([]);
    expect(doc).toMatchObject({
      kind: 'p',
      ref_id: 'p1',
      locale: 'sv',
      title_norm: 'troja med tryck',
      title_tokens: ['troja', 'med', 'tryck'],
      codes: ['7350001234567', 'tr1001'],
    });
    // Collections, tags, brand, category, option names and values, short
    // description; sorted and distinct.
    expect(doc.key_tokens).toEqual(
      [
        'klader',
        'presenter',
        'till',
        'barn',
        'nyhet',
        'host',
        '2026',
        'nordic',
        'wear',
        'trojor',
        'farg',
        'storlek',
        'svart',
        'vit',
        'xl',
        'unisex',
        'normal',
        'passform',
      ].sort(),
    );
    // The description without HTML and without Swedish stop words.
    expect(doc.body_tokens).toEqual(['mjuk', 'troja', 'ekologisk', 'bomull']);
    expect(doc.source_hash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('uses the names of the document locale, and any name when it has none', () => {
    const docs = buildSearchDocs(
      base({
        translations: [
          { locale: 'sv', title: 'Tröja' },
          { locale: 'en', title: 'Sweater' },
        ],
      }),
    );
    const en = docs.find((d) => d.locale === 'en')!;
    const sv = docs.find((d) => d.locale === 'sv')!;
    expect(en.key_tokens).toEqual(
      expect.arrayContaining(['clothing', 'sweaters']),
    );
    expect(en.key_tokens).not.toContain('klader');
    // The second collection has a Swedish name only: used for English too.
    expect(en.key_tokens).toContain('barn');
    expect(sv.key_tokens).toEqual(expect.arrayContaining(['klader', 'trojor']));
    expect(sv.key_tokens).not.toContain('clothing');
  });

  it('adds the option labels of the locale to the canonical values', () => {
    const [en] = buildSearchDocs(
      base({
        translations: [
          {
            locale: 'en',
            title: 'Sweater',
            variant_option_labels: {
              names: { Färg: 'Colour' },
              values: { Färg: { Svart: 'Black', Vit: 'White', Rosa: 'Pink' } },
            },
          },
        ],
      }),
    );
    expect(en.key_tokens).toEqual(
      expect.arrayContaining(['colour', 'black', 'white', 'svart', 'farg']),
    );
    // A label of a value no variant has is not indexed.
    expect(en.key_tokens).not.toContain('pink');
  });

  it('skips translations without a title and repeated locales', () => {
    expect(
      buildSearchDocs(
        base({
          translations: [
            { locale: 'sv', title: '  ' },
            { locale: 'en', title: 'Sweater' },
            { locale: 'en', title: 'Other' },
            { locale: '', title: 'No locale' },
          ],
        }),
      ).map((d) => [d.locale, d.title_norm]),
    ).toEqual([['en', 'sweater']]);
    expect(buildSearchDocs(base({ translations: [] }))).toEqual([]);
  });

  it('the hash follows the content, not the order of the rows', () => {
    const [a] = buildSearchDocs(base());
    const [b] = buildSearchDocs(
      base({
        tags: ['Höst 2026', 'Nyhet'],
        codes: ['7350001234567', 'TR-1001'],
        collections: [
          { sv: 'Presenter till barn' },
          { en: 'Clothing', sv: 'Kläder' },
        ],
        variantOptions: [
          { Storlek: 'XL', Färg: 'Vit' },
          { Storlek: 'M', Färg: 'Svart' },
        ],
      }),
    );
    expect(b.source_hash).toBe(a.source_hash);
    const [c] = buildSearchDocs(base({ tags: ['Nyhet'] }));
    expect(c.source_hash).not.toBe(a.source_hash);
    const [d] = buildSearchDocs(base({ brand: 'Annan' }));
    expect(d.source_hash).not.toBe(a.source_hash);
  });

  it('bounds the body and the codes', () => {
    const words = Array.from({ length: 3000 }, (_, i) => `ord${i}`).join(' ');
    const [doc] = buildSearchDocs(
      base({
        translations: [{ locale: 'sv', title: 'Lång', description: words }],
        codes: Array.from({ length: 900 }, (_, i) => `SKU-${i}`),
      }),
    );
    expect(doc.body_tokens.length).toBeLessThanOrEqual(BODY_MAX_TOKENS);
    expect(doc.codes).toHaveLength(CODES_MAX);
  });

  it('a custom product keeps its kind', () => {
    const [doc] = buildSearchDocs(base({ kind: 'cp', id: 'cp1' }));
    expect(doc).toMatchObject({ kind: 'cp', ref_id: 'cp1' });
  });
});

describe('spellings (StoreSearchTerm.display)', () => {
  it('counts how the indexed texts write each token, lower case', () => {
    const spellings: SpellingCounts = new Map();
    const withCounts = buildSearchDocs(base(), spellings);
    // The documents are the same with or without the counting.
    expect(withCounts).toEqual(buildSearchDocs(base()));
    // Title + description.
    expect(spellings.get('troja')).toEqual(new Map([['tröja', 2]]));
    // Collection name, option name, tag: all fields are counted.
    expect(displayOf('klader', spellings)).toBe('kläder');
    expect(displayOf('farg', spellings)).toBe('färg');
    expect(displayOf('host', spellings)).toBe('höst');
    // Written like the token: nothing to store.
    expect(displayOf('tryck', spellings)).toBe('');
    expect(displayOf('unknown', spellings)).toBe('');
  });

  it('the most frequent spelling wins; a tie is decided the same way every time', () => {
    const spellings: SpellingCounts = new Map();
    buildSearchDocs(
      base({
        translations: [
          {
            locale: 'sv',
            title: 'TRÖJA',
            description: 'Troja, tröja och Tröja. Blå eller bla.',
          },
        ],
      }),
      spellings,
    );
    expect(displayOf('troja', spellings)).toBe('tröja');
    // "blå" once, "bla" once: the same pick whatever the order.
    const first = displayOf('bla', spellings);
    const reversed: SpellingCounts = new Map([
      ['bla', new Map([...spellings.get('bla')!].reverse())],
    ]);
    expect(displayOf('bla', reversed)).toBe(first);
  });

  it('keeps Arabic letter forms and the article of the store’s spelling', () => {
    const spellings: SpellingCounts = new Map();
    buildSearchDocs(
      base({
        translations: [
          { locale: 'ar', title: 'قهوة الكوب', description: 'الكوب' },
        ],
        collections: [],
        tags: [],
        brand: null,
        category: null,
        variantOptions: [],
      }),
      spellings,
    );
    expect(displayOf('قهوه', spellings)).toBe('قهوة');
    expect(displayOf('كوب', spellings)).toBe('الكوب');
  });

  it('counts a bounded number of spellings per token', () => {
    const spellings: SpellingCounts = new Map();
    buildSearchDocs(
      base({
        translations: [
          {
            locale: 'sv',
            title: 'aaa',
            description: 'áaa àaa âaa äaa ãaa åaa',
          },
        ],
      }),
      spellings,
    );
    expect(spellings.get('aaa')!.size).toBe(SPELLINGS_PER_TOKEN);
  });
});

describe('supplierCodeOf', () => {
  it('reads the article number / model code of a supplier reference', () => {
    expect(supplierCodeOf('sup:roly:variant:PO6632-01-02')).toBe(
      'PO6632-01-02',
    );
    expect(supplierCodeOf('sup:roly:model:PO6632')).toBe('PO6632');
    // A code may hold a colon itself.
    expect(supplierCodeOf('sup:x:variant:AB:12')).toBe('AB:12');
  });

  it('null for every other reference', () => {
    expect(supplierCodeOf(null)).toBeNull();
    expect(supplierCodeOf('')).toBeNull();
    expect(supplierCodeOf('woo:example.com:variation:12')).toBeNull();
    expect(supplierCodeOf('sup:roly:cat:12')).toBeNull();
    expect(supplierCodeOf('sup:roly:variant:')).toBeNull();
  });
});
