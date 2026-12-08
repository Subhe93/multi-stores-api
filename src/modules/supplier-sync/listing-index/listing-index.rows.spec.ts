import type { MarketContext } from '../../markets/market-context';
import { toFacetRow } from '../../storefront/product-list-facets';
import {
  BASE_MARKET_KEY,
  NO_LOCALE,
  buildProductEntry,
  buildTitleRows,
  marketFingerprint,
  searchPattern,
  toItemArrays,
  type IndexSourceProduct,
} from './listing-index.rows';
import { PAIR_SEPARATOR } from './listing-index.sql';

const pair = (c: string, s: string) => c + PAIR_SEPARATOR + s;

const product = (
  over: Partial<IndexSourceProduct> = {},
): IndexSourceProduct => ({
  id: 'p1',
  created_at: new Date('2026-11-01T10:00:00Z'),
  category_id: 'cat',
  track_inventory: false,
  stock_quantity: null,
  variant_option_config: [
    {
      name: 'Färg',
      style: 'color',
      colorMap: { Röd: '#c8102e' },
      dualColorMap: { 'Svart/Vit': ['#000000', '#ffffff'] },
    },
    { name: 'Storlek', style: 'text' },
  ],
  variants: [
    {
      options: { Färg: 'Röd', Storlek: 'S' },
      stock_quantity: 5,
      is_active: true,
    },
    {
      options: { Färg: 'Röd', Storlek: 'M' },
      stock_quantity: 0,
      is_active: true,
    },
    {
      options: { Färg: 'Svart/Vit', Storlek: 'M' },
      stock_quantity: null,
      is_active: true,
    },
    {
      options: { Färg: 'Grön', Storlek: 'XL' },
      stock_quantity: 9,
      is_active: false,
    },
  ] as IndexSourceProduct['variants'],
  links: ['col-1'],
  translations: [{ locale: 'sv', title: 'Tröja' }],
  ...over,
});

describe('listing index rows', () => {
  it('flattens the facet row of the storefront: keys, pairs and their in-stock subsets', () => {
    const { arrays } = buildProductEntry(product());
    expect(arrays).toEqual({
      has_variants: true,
      in_stock: true,
      color_keys: ['röd', 'svart/vit'],
      size_keys: ['s', 'm'],
      pair_keys: [pair('röd', 's'), pair('röd', 'm'), pair('svart/vit', 'm')],
      // "Röd / M" has no stock; unknown stock counts as in stock.
      color_keys_in: ['röd', 'svart/vit'],
      size_keys_in: ['s', 'm'],
      pair_keys_in: [pair('röd', 's'), pair('svart/vit', 'm')],
    });
  });

  it('is the storefront toFacetRow, not a second rule: same variants, same in_stock', () => {
    const p = product();
    const row = toFacetRow({
      kind: 'p',
      id: p.id,
      created_at: p.created_at,
      price: 0,
      category_id: p.category_id,
      links: p.links,
      track_inventory: p.track_inventory,
      stock_quantity: p.stock_quantity,
      variants: p.variants,
      variant_option_config: p.variant_option_config,
      optionLabels: null,
    });
    expect(buildProductEntry(p).arrays).toEqual(toItemArrays(row));
  });

  it('a product without variants keeps the product-level stock rule', () => {
    const none = { variants: [] as IndexSourceProduct['variants'] };
    expect(buildProductEntry(product({ ...none })).arrays).toMatchObject({
      has_variants: false,
      in_stock: true,
      color_keys: [],
      pair_keys: [],
    });
    expect(
      buildProductEntry(
        product({ ...none, track_inventory: true, stock_quantity: 0 }),
      ).arrays.in_stock,
    ).toBe(false);
  });

  it('an option on one side only gives a pair with an empty side', () => {
    const { arrays } = buildProductEntry(
      product({
        variants: [
          { options: { Färg: 'Röd' }, stock_quantity: 1, is_active: true },
        ] as IndexSourceProduct['variants'],
      }),
    );
    expect(arrays.pair_keys).toEqual([pair('röd', '')]);
    expect(arrays.size_keys).toEqual([]);
  });

  it('the pair separator never survives inside a key', () => {
    const { arrays, labels } = buildProductEntry(
      product({
        variants: [
          {
            options: { Färg: `Rö${PAIR_SEPARATOR}d`, Storlek: 'S' },
            stock_quantity: 1,
            is_active: true,
          },
        ] as IndexSourceProduct['variants'],
      }),
    );
    expect(arrays.color_keys).toHaveLength(1);
    expect(arrays.color_keys[0]).not.toContain(PAIR_SEPARATOR);
    expect(arrays.pair_keys[0].split(PAIR_SEPARATOR)).toHaveLength(2);
    expect(labels.find((l) => l.dim === 'color')?.key).toBe(
      arrays.color_keys[0],
    );
  });

  it('label candidates: as typed with swatches, and one per locale that translates a value', () => {
    const { labels } = buildProductEntry(
      product({
        translations: [
          { locale: 'sv', title: 'Tröja' },
          {
            locale: 'en',
            title: 'Sweater',
            variant_option_labels: { values: { Färg: { Röd: 'Red' } } },
          },
        ],
      }),
    );
    expect(labels).toEqual(
      expect.arrayContaining([
        {
          dim: 'color',
          key: 'röd',
          locale: NO_LOCALE,
          label: 'Röd',
          swatch: '#c8102e',
        },
        {
          dim: 'color',
          key: 'svart/vit',
          locale: NO_LOCALE,
          label: 'Svart/Vit',
          swatch: '#000000',
          swatch2: '#ffffff',
        },
        { dim: 'size', key: 's', locale: NO_LOCALE, label: 'S' },
        { dim: 'color', key: 'röd', locale: 'en', label: 'Red' },
      ]),
    );
    // Untranslated values get no row for the locale.
    expect(labels.filter((l) => l.locale === 'en')).toHaveLength(1);
  });

  it('title rows: own title for search, fallback title for the name order', () => {
    const rows = buildTitleRows(
      [
        { locale: 'sv', title: 'Tröja' },
        { locale: 'en', title: 'Sweater' },
      ],
      [NO_LOCALE, 'sv', 'en', 'de'],
    );
    expect(rows).toEqual([
      { locale: '', title: null, sort_title: 'Sweater' },
      { locale: 'sv', title: 'Tröja', sort_title: 'Tröja' },
      { locale: 'en', title: 'Sweater', sort_title: 'Sweater' },
      { locale: 'de', title: null, sort_title: 'Sweater' },
    ]);
  });

  it('market fingerprint changes with currency, rate, mode and rounding only', () => {
    const m = (over: Record<string, unknown> = {}) =>
      ({
        id: 'm1',
        currency: 'EUR',
        rate: 0.09,
        priceRule: { mode: 'convert', rounding: { ending: '.99' } },
        ...over,
      }) as unknown as MarketContext;
    expect(marketFingerprint(null)).toBe(BASE_MARKET_KEY);
    const fp = marketFingerprint(m());
    expect(marketFingerprint(m({ id: 'other' }))).toBe(fp);
    expect(marketFingerprint(m({ rate: 0.1 }))).not.toBe(fp);
    expect(marketFingerprint(m({ currency: 'USD' }))).not.toBe(fp);
    expect(marketFingerprint(m({ priceRule: { mode: 'fixed' } }))).not.toBe(fp);
    expect(
      marketFingerprint(
        m({ priceRule: { mode: 'convert', rounding: { ending: '.00' } } }),
      ),
    ).not.toBe(fp);
  });

  it('the search pattern is the text between two wildcards (as Prisma contains)', () => {
    expect(searchPattern('tröja')).toBe('%tröja%');
  });
});
