import {
  buildListingStatement,
  pairKeys,
  PAIR_SEPARATOR,
  type ListingOrder,
  type ListingSqlInput,
} from './listing-index.sql';

// Test P4 of plans/namez-business/LISTING-FIX-DESIGN.md: the statement of
// the listing index, fragment by fragment. `text` is the statement with
// $n placeholders; `values` the bound parameters in order.

const input = (over: Partial<ListingSqlInput> = {}): ListingSqlInput => ({
  storeId: 'store-1',
  marketKey: 'base',
  baseLinks: null,
  categoryId: null,
  searchPattern: null,
  selectedLinks: null,
  types: [],
  colors: [],
  sizes: [],
  inStock: false,
  order: { kind: 'created' },
  limit: 24,
  offset: 0,
  facets: false,
  tagCollections: [],
  labelLocales: [''],
  ...over,
});

const build = (over: Partial<ListingSqlInput> = {}) => {
  const s = buildListingStatement(input(over));
  return { text: s.text, values: s.values };
};

/** The flags of `base`, as written. */
const flags = (text: string) =>
  Object.fromEntries(
    ['p_coll', 'p_type', 'p_price', 'o_full', 'o_stock'].map((f) => [
      f,
      new RegExp(`\\n\\s+(.*) AS ${f},?\\n`).exec(text)?.[1],
    ]),
  );

describe('buildListingStatement', () => {
  it('without filters: state, total and page ids only; every flag is true', () => {
    const { text, values } = build();
    expect(text).toMatchSnapshot();
    expect(values).toEqual(['base', 'store-1', 'store-1', 24, 0]);
    expect(flags(text)).toEqual({
      p_coll: 'true',
      p_type: 'true',
      p_price: 'true',
      o_full: 'true',
      o_stock: 'i.in_stock',
    });
    for (const facet of [
      'links',
      'tags',
      'types',
      'color_all',
      'colors',
      'size_all',
      'sizes',
      'in_stock',
      'labels',
    ])
      expect(text).not.toContain(`'${facet}'`);
  });

  it('with facets: every count, and each leaves its own filter out', () => {
    const { text } = build({ facets: true, labelLocales: ['', 'sv'] });
    expect(text).toMatchSnapshot();
    // collection counts: every flag but p_coll
    expect(text).toContain(
      'count(*) FILTER (WHERE p_type AND p_price AND o_full) AS n FROM base, unnest(link_ids)',
    );
    // type counts: every flag but p_type
    expect(text).toContain(
      'count(*) FILTER (WHERE p_coll AND p_price AND o_full) AS n FROM base WHERE category_id IS NOT NULL',
    );
    // price range: every flag but p_price
    expect(text).toContain('FROM base WHERE p_coll AND p_type AND o_full)');
    // stock count: stock forced on
    expect(text).toContain(
      'FROM base WHERE p_coll AND p_type AND p_price AND o_stock)',
    );
  });

  describe('base list', () => {
    it('base collection, category and search are bound', () => {
      const { text, values } = build({
        baseLinks: ['col-1', 'tag-2'],
        categoryId: 'cat-1',
        searchPattern: '%tröja%',
      });
      expect(text).toContain('i.link_ids && $3::text[]');
      expect(text).toContain('i.category_id = $4');
      expect(text).toContain('st.title ILIKE $5');
      expect(values.slice(1, 5)).toEqual([
        'store-1',
        ['col-1', 'tag-2'],
        'cat-1',
        '%tröja%',
      ]);
    });

    it('smart search ids: a bound id list instead of the title pattern', () => {
      const ids = ['p-3', 'p-1', 'p-2'];
      const { text, values } = build({ searchIds: ids });
      expect(text).toContain('i.product_id = ANY($3::text[])');
      expect(text).not.toContain('ILIKE');
      expect(values.slice(0, 3)).toEqual(['base', 'store-1', ids]);
      // Still under the store, and the default order unless asked.
      expect(text).toContain('WHERE i.store_id = $2 AND i.product_id = ANY(');
      expect(text).not.toContain('array_position');
    });

    it('smart search ids: an empty list matches nothing; null and absent add nothing', () => {
      const empty = build({ searchIds: [] });
      expect(empty.text).toContain('i.product_id = ANY($3::text[])');
      expect(empty.values[2]).toEqual([]);
      expect(build({ searchIds: null }).text).toBe(build().text);
      expect(build({ searchIds: null }).values).toEqual(build().values);
    });

    it('the market key is bound and hidden prices are not listed', () => {
      const { text, values } = build({ marketKey: 'market-eu' });
      expect(text).toContain('pr.market_key = $1 AND NOT pr.hidden');
      expect(values[0]).toBe('market-eu');
    });
  });

  describe('filter flags', () => {
    it('collection: overlap with the selected links; an empty selection matches nothing', () => {
      expect(flags(build({ selectedLinks: ['a', 'b'] }).text).p_coll).toBe(
        '(i.link_ids && $1::text[])',
      );
      const none = build({ selectedLinks: [] });
      expect(flags(none.text).p_coll).toBe('(i.link_ids && $1::text[])');
      expect(none.values[0]).toEqual([]);
    });

    it('type', () => {
      const { text, values } = build({ types: ['tops', 'bags'] });
      expect(flags(text).p_type).toBe('(i.category_key = ANY($1::text[]))');
      expect(values[0]).toEqual(['tops', 'bags']);
    });

    it('price: min, max and both, inclusive', () => {
      expect(flags(build({ priceMin: 10 }).text).p_price).toBe(
        '(pr.price >= $1::numeric)',
      );
      expect(flags(build({ priceMax: 20 }).text).p_price).toBe(
        '(pr.price <= $1::numeric)',
      );
      const both = build({ priceMin: 10, priceMax: 20 });
      expect(flags(both.text).p_price).toBe(
        '(pr.price >= $1::numeric AND pr.price <= $2::numeric)',
      );
      expect(both.values.slice(0, 2)).toEqual([10, 20]);
    });

    it.each([
      [
        { colors: ['red'] },
        '(i.color_keys && $1::text[])',
        '(i.color_keys_in && $2::text[])',
      ],
      [
        { sizes: ['s'] },
        '(i.size_keys && $1::text[])',
        '(i.size_keys_in && $2::text[])',
      ],
      [
        { colors: ['red'], sizes: ['s', 'm'] },
        '(i.pair_keys && $1::text[])',
        '(i.pair_keys_in && $2::text[])',
      ],
      [
        { colors: ['red'], inStock: true },
        '(i.color_keys_in && $1::text[])',
        '(i.color_keys_in && $2::text[])',
      ],
      [
        { sizes: ['s'], inStock: true },
        '(i.size_keys_in && $1::text[])',
        '(i.size_keys_in && $2::text[])',
      ],
      [
        { colors: ['red'], sizes: ['s'], inStock: true },
        '(i.pair_keys_in && $1::text[])',
        '(i.pair_keys_in && $2::text[])',
      ],
      [{ inStock: true }, 'i.in_stock', 'i.in_stock'],
    ])('options on the same variant: %j', (over, oFull, oStock) => {
      const f = flags(build(over).text);
      expect(f.o_full).toBe(oFull);
      expect(f.o_stock).toBe(oStock);
    });

    it('colour + size is the cross product of the chosen values as pair keys', () => {
      expect(pairKeys(['red', 'blue'], ['s', 'm'])).toEqual([
        `red${PAIR_SEPARATOR}s`,
        `red${PAIR_SEPARATOR}m`,
        `blue${PAIR_SEPARATOR}s`,
        `blue${PAIR_SEPARATOR}m`,
      ]);
      const { values } = build({ colors: ['red', 'blue'], sizes: ['s', 'm'] });
      expect(values[0]).toEqual(pairKeys(['red', 'blue'], ['s', 'm']));
    });
  });

  describe('facet counts of colour and size', () => {
    it('without the other option: the single arrays (the in-stock ones with in_stock)', () => {
      const plain = build({ facets: true }).text;
      expect(plain).toContain(
        'FROM base, unnest(color_keys) k WHERE p_coll AND p_type AND p_price GROUP BY k',
      );
      expect(plain).toContain(
        'FROM base, unnest(size_keys) k WHERE p_coll AND p_type AND p_price GROUP BY k',
      );
      const stock = build({ facets: true, inStock: true }).text;
      expect(stock).toContain('unnest(color_keys_in) k WHERE');
      expect(stock).toContain('unnest(size_keys_in) k WHERE');
      // Every value of the base list is still listed.
      expect(stock).toContain('unnest(color_keys) k ORDER BY k');
      expect(stock).toContain('unnest(size_keys) k ORDER BY k');
    });

    it('with a size filter the colour counts read the pairs of the chosen sizes (and the reverse)', () => {
      const bySize = build({ facets: true, sizes: ['s'] }).text;
      expect(bySize).toMatch(
        /'colors', \(SELECT .* split_part\(p, chr\(31\), 1\) AS k FROM unnest\(b\.pair_keys\) p WHERE split_part\(p, chr\(31\), 2\) = ANY\(\$\d+::text\[\]\)/,
      );
      expect(bySize).toContain(
        "'sizes', (SELECT jsonb_object_agg(s.k, s.n) FROM (SELECT k, count(*) AS n FROM base, unnest(size_keys) k",
      );
      const byColour = build({
        facets: true,
        colors: ['red'],
        inStock: true,
      }).text;
      expect(byColour).toMatch(
        /'sizes', \(SELECT .* split_part\(p, chr\(31\), 2\) AS k FROM unnest\(b\.pair_keys_in\) p WHERE split_part\(p, chr\(31\), 1\) = ANY\(\$\d+::text\[\]\)/,
      );
    });

    it('one pair of counts per TAGS collection', () => {
      const { text, values } = build({
        facets: true,
        tagCollections: [['t1', 't2'], ['t3']],
      });
      expect(
        text.match(/count\(\*\) FILTER \(WHERE link_ids && \$\d+::text\[\]\)/g),
      ).toHaveLength(2);
      expect(values).toEqual(expect.arrayContaining([['t1', 't2'], ['t3']]));
      expect(build({ facets: true }).text).toContain("'tags', '[]'::jsonb");
    });
  });

  describe('order: a closed map', () => {
    const orderOf = (order: ListingOrder) =>
      /FROM matched m (.*) LIMIT/.exec(build({ order }).text)?.[1];

    it.each<[ListingOrder, string]>([
      [
        { kind: 'created' },
        ' ORDER BY m.created_at DESC, m.product_id COLLATE "C" ASC',
      ],
      [
        { kind: 'price_asc' },
        ' ORDER BY m.price ASC, m.created_at DESC, m.product_id COLLATE "C" ASC',
      ],
      [
        { kind: 'price_desc' },
        ' ORDER BY m.price DESC, m.created_at DESC, m.product_id COLLATE "C" ASC',
      ],
    ])('%j', (order, sql) => {
      expect(orderOf(order)).toBe(sql);
    });

    it('name: the stored rank of the request locale, else of the ranks built without one', () => {
      const none = orderOf({ kind: 'name', locale: '', storeId: 'store-1' });
      expect(none).toBe(
        `LEFT JOIN "SupplierListingTitle" t ON t.product_id = m.product_id AND t.locale = '' ORDER BY t.name_rank ASC NULLS LAST, m.created_at DESC, m.product_id COLLATE "C" ASC`,
      );
      const { text, values } = build({
        order: { kind: 'name', locale: 'sv', storeId: 'store-1' },
      });
      expect(text).toContain(
        'ORDER BY t.name_rank ASC NULLS LAST, m.created_at DESC',
      );
      expect(text).toContain('THEN $');
      expect(values.filter((x) => x === 'sv')).toHaveLength(2);
    });

    it('manual: the live drag order of the base collection', () => {
      const { text, values } = build({
        order: { kind: 'manual', collectionId: 'col-9' },
      });
      expect(text).toMatch(
        /LEFT JOIN "ProductCreatorCategory" l ON l\.product_id = m\.product_id AND l\.creator_category_id = \$\d+ ORDER BY COALESCE\(l\.sort_order, 2147483647\) ASC, m\.created_at DESC/,
      );
      expect(values).toContain('col-9');
    });

    it('relevance: the position in the bound ranked ids, then the default tail', () => {
      const ids = ['p-3', 'p-1', 'p-2'];
      const { text, values } = build({
        searchIds: ids,
        order: { kind: 'relevance', ids },
      });
      expect(text).toMatch(
        /FROM matched m {2}ORDER BY array_position\(\$\d+::text\[\], m\.product_id\) ASC NULLS LAST, m\.created_at DESC, m\.product_id COLLATE "C" ASC LIMIT/,
      );
      // Bound twice (predicate and order), never written into the text.
      expect(values.filter((v) => v === ids)).toHaveLength(2);
      expect(text).not.toContain('p-3');
    });

    it('an unknown order kind falls back to the default order', () => {
      expect(orderOf({ kind: 'drop table' } as unknown as ListingOrder)).toBe(
        ' ORDER BY m.created_at DESC, m.product_id COLLATE "C" ASC',
      );
    });
  });

  it('no value of the request reaches the statement text', () => {
    const evil = `x'); DROP TABLE "Product"; --`;
    const { text, values } = build({
      storeId: evil,
      marketKey: evil,
      baseLinks: [evil],
      categoryId: evil,
      searchPattern: `%${evil}%`,
      selectedLinks: [evil],
      types: [evil],
      colors: [evil],
      sizes: [evil],
      priceMin: 1,
      priceMax: 2,
      inStock: true,
      order: { kind: 'name', locale: evil, storeId: evil },
      facets: true,
      tagCollections: [[evil]],
      labelLocales: [evil],
    });
    expect(text).not.toContain('DROP TABLE');
    expect(text).not.toContain(evil);
    expect(JSON.stringify(values)).toContain('DROP TABLE');
    // The only quoted literals are the fixed keys of the answer object.
    const literals = [...text.matchAll(/'([^']*)'/g)].map((m) => m[1]);
    expect([...new Set(literals)].sort()).toEqual(
      [
        '',
        'color_all',
        'colors',
        'ids',
        'in_stock',
        'labels',
        'links',
        'locales',
        'markets',
        'price',
        'size_all',
        'sizes',
        'state',
        'status',
        'tags',
        'total',
        'types',
        '{}',
      ].sort(),
    );
  });

  it('limit and offset are bound numbers', () => {
    const { text, values } = build({ limit: 12, offset: 36 });
    expect(text).toMatch(/LIMIT \$\d+ OFFSET \$\d+/);
    expect(values.slice(-2)).toEqual([12, 36]);
  });
});
