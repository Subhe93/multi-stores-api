import {
  buildCardSummary,
  cardSummaryStock,
  isCardColorOption,
  isCardSizeOption,
  resolveCardColor,
  type CardOptionValueRow,
  type CardSummarySource,
  type CardVariantAggregate,
} from './listing-card-summary';

// Test P5 of plans/namez-business/LISTING-FIX-DESIGN.md: the card summary
// follows the storefront's card rules. The vectors are the ones of
// multi-stores-web/src/lib/productCard/options.spec.ts and stock.spec.ts,
// fed as the aggregates the two SQL statements return for the same variants
// (active variants only; a variant whose stock is null reaches the web as
// the 999 "untracked" sentinel, so it is untracked here too).

interface V {
  options: Record<string, unknown>;
  stock?: number | null;
  is_active?: boolean;
}

const v = (
  options: Record<string, unknown>,
  stock: number | null = 5,
  is_active = true,
): V => ({ options, stock, is_active });

/** What the two aggregate statements answer for these variants. */
function aggregates(variants: V[]): {
  aggregate?: CardVariantAggregate;
  values: CardOptionValueRow[];
} {
  const active = variants
    .map((x, i) => ({ ...x, id: `v${String(i).padStart(3, '0')}` }))
    .filter((x) => x.is_active !== false);
  if (!active.length) return { values: [] };
  const eff = (x: V) => x.stock ?? 999;
  const values = new Map<string, CardOptionValueRow>();
  for (const x of active) {
    for (const [name, value] of Object.entries(x.options)) {
      if (typeof value !== 'string' || !value) continue;
      const k = `${name}\n${value}`;
      const row = values.get(k) ?? {
        name,
        value,
        available: false,
        first_id: x.id,
      };
      row.available ||= eff(x) > 0;
      values.set(k, row);
    }
  }
  return {
    aggregate: {
      n: active.length,
      any_ok: active.some((x) => eff(x) > 0),
      any_untracked: active.some((x) => eff(x) >= 999),
      total: active.reduce((s, x) => s + Math.max(0, x.stock ?? 0), 0),
    },
    // The database returns the groups in no particular order.
    values: [...values.values()].reverse(),
  };
}

const source = (
  variants: V[],
  over: Partial<CardSummarySource> = {},
): CardSummarySource => ({
  variant_option_config: null,
  track_inventory: false,
  stock_quantity: null,
  labels: null,
  price_from: 100,
  price_to: 100,
  ...aggregates(variants),
  ...over,
});

const summary = (variants: V[], over: Partial<CardSummarySource> = {}) =>
  buildCardSummary(source(variants, over));

describe('option keys and colours (web lib/optionKeys.ts, lib/swatches.ts)', () => {
  it('recognises size options in the supported languages', () => {
    for (const k of [
      'Size',
      'Storlek',
      'Größe',
      'Taille',
      'Beden',
      'المقاس',
      'قياس',
    ])
      expect(isCardSizeOption(k)).toBe(true);
    expect(isCardSizeOption('Color')).toBe(false);
  });
  it('keeps the colour keywords of the product page picker', () => {
    for (const k of ['Color', 'Colour', 'اللون', 'Farbe', 'Couleur', 'Renk'])
      expect(isCardColorOption(k)).toBe(true);
    expect(isCardColorOption('Size')).toBe(false);
  });
  it('resolves names and literals', () => {
    expect(resolveCardColor('Black')).toBe('#000000');
    expect(resolveCardColor('#abc')).toBe('#abc');
    expect(resolveCardColor('rgb(1,2,3)')).toBe('rgb(1,2,3)');
    expect(resolveCardColor('Sand')).toBeNull();
    // Not an own key of the colour map.
    expect(resolveCardColor('constructor')).toBeNull();
  });
});

describe('colours of a card summary (web cardSwatches)', () => {
  it('is null without variants or without a colour option', () => {
    expect(summary([]).colors).toBeNull();
    expect(summary([v({ Size: 'S' })]).colors).toBeNull();
  });

  it('reads the colour option in the seller order with the seller colours', () => {
    const out = summary(
      [
        v({ Color: 'Black', Size: 'S' }),
        v({ Color: 'Sand', Size: 'S' }),
        v({ Color: 'Duo', Size: 'M' }),
      ],
      {
        variant_option_config: [
          {
            name: 'Color',
            style: 'color',
            values: ['Sand', 'Duo', 'Black'],
            colorMap: { Sand: '#d8c7a8' },
            dualColorMap: { Duo: ['#111111', '#ffffff'] },
          },
        ],
      },
    );
    expect(out.colors).toEqual({
      total: 3,
      items: [
        { value: 'Sand', css: '#d8c7a8' },
        { value: 'Duo', css: '#111111', css2: '#ffffff' },
        { value: 'Black', css: '#000000' },
      ],
    });
  });

  it('caps the dots at five and keeps the total', () => {
    const names = ['Black', 'White', 'Red', 'Blue', 'Green', 'Pink', 'Navy'];
    const out = summary(names.map((n) => v({ Colour: n })));
    expect(out.colors?.items).toHaveLength(5);
    expect(out.colors?.items.map((c) => c.value)).toEqual(names.slice(0, 5));
    expect(out.colors?.total).toBe(7);
  });

  it('gives no dots when one value has no colour ("N colours")', () => {
    expect(
      summary([v({ Color: 'Black' }), v({ Color: 'Dune' })]).colors,
    ).toEqual({
      total: 2,
      items: [],
    });
  });

  it('uses the swatch image of an image-styled colour option', () => {
    const out = summary([v({ Color: 'Dune' }), v({ Color: 'Black' })], {
      variant_option_config: [
        {
          name: 'Color',
          style: 'image',
          swatchMap: { Dune: '/uploads/dune.jpg' },
        },
      ],
    });
    expect(out.colors?.items).toEqual([
      { value: 'Dune', image: '/uploads/dune.jpg' },
      { value: 'Black', css: '#000000' },
    ]);
  });

  it('prefers the swatch image over the gallery image of a value', () => {
    const out = summary([v({ Color: 'A' }), v({ Color: 'B' })], {
      variant_option_config: [
        {
          name: 'Color',
          style: 'image',
          swatchMap: { A: 's.png' },
          imageMap: { A: 'i.png', B: 'b.png' },
        },
      ],
    });
    expect(out.colors?.items).toEqual([
      { value: 'A', image: 's.png' },
      { value: 'B', image: 'b.png' },
    ]);
  });

  it('takes an option styled as colour whatever its name, reads a keyed config and skips hidden variants', () => {
    const out = summary([v({ Shade: 'Red' }), v({ Shade: 'Blue' }, 3, false)], {
      variant_option_config: { Shade: { style: 'color' } },
    });
    expect(out.colors).toEqual({
      total: 1,
      items: [{ value: 'Red', css: '#ef4444' }],
    });
  });

  it('adds the label of the request locale only when it differs', () => {
    const out = summary([v({ Färg: 'Röd' }), v({ Färg: 'Black' })], {
      variant_option_config: [
        { name: 'Färg', style: 'color', colorMap: { Röd: '#c8102e' } },
      ],
      labels: { values: { Färg: { Röd: 'Red' } } },
    });
    expect(out.colors?.items).toEqual([
      { value: 'Röd', css: '#c8102e', label: 'Red' },
      { value: 'Black', css: '#000000' },
    ]);
  });

  it('ignores values that are not text', () => {
    const out = summary([v({ Color: 'Black', Size: 7 }), v({ Color: '' })]);
    expect(out.colors).toEqual({
      total: 1,
      items: [{ value: 'Black', css: '#000000' }],
    });
    expect(out.sizes).toBeNull();
  });
});

describe('sizes of a card summary (web cardSizes)', () => {
  it('is null without a size option', () => {
    expect(summary([]).sizes).toBeNull();
    expect(summary([v({ Color: 'Black' })]).sizes).toBeNull();
  });

  it('keeps the seller order and marks sizes without stock', () => {
    const out = summary(
      [
        v({ Size: 'M', Color: 'Black' }, 0),
        v({ Size: 'S', Color: 'Black' }, 2),
        v({ Size: 'L', Color: 'Black' }, 0),
        v({ Size: 'L', Color: 'Sand' }, 1),
        v({ Size: 'XL', Color: 'Sand' }, 4, false),
      ],
      {
        variant_option_config: [
          { name: 'Size', style: 'text', values: ['S', 'M', 'L', 'XL'] },
        ],
      },
    );
    expect(out.sizes).toEqual({
      total: 3,
      items: [
        { value: 'S', available: true },
        { value: 'M', available: false },
        { value: 'L', available: true },
      ],
    });
  });

  it('counts unknown stock as available and caps at eight', () => {
    const out = summary(
      Array.from({ length: 10 }, (_, i) =>
        v({ Storlek: String(36 + i) }, null),
      ),
    );
    expect(out.sizes?.items).toHaveLength(8);
    expect(out.sizes?.items.every((s) => s.available)).toBe(true);
    expect(out.sizes?.items.map((s) => s.value)).toEqual([
      '36',
      '37',
      '38',
      '39',
      '40',
      '41',
      '42',
      '43',
    ]);
    expect(out.sizes?.total).toBe(10);
  });
});

describe('stock of a card summary (web cardStock)', () => {
  const simple = (
    track_inventory: boolean | null | undefined,
    stock_quantity?: number | null,
  ) => cardSummaryStock({ track_inventory, stock_quantity });
  const variants = (list: V[], over: Partial<CardSummarySource> = {}) =>
    cardSummaryStock(source(list, over));
  const s = (stock: number | null, is_active = true) => v({}, stock, is_active);

  it('says nothing about an untracked simple product', () => {
    expect(simple(undefined)).toBeNull();
    expect(simple(false, 0)).toBeNull();
    expect(simple(true)).toBeNull();
    expect(simple(true, null)).toBeNull();
  });

  it('reads a tracked simple product', () => {
    expect(simple(true, 0)).toEqual({ sold_out: true, count: null });
    expect(simple(true, -2)).toEqual({ sold_out: true, count: null });
    expect(simple(true, 2)).toEqual({ sold_out: false, count: 2 });
    expect(simple(true, 10)).toEqual({ sold_out: false, count: 10 });
  });

  it('never reports a number above the cap', () => {
    expect(simple(true, 11)).toEqual({ sold_out: false, count: null });
    expect(variants([s(6), s(5)])).toEqual({ sold_out: false, count: null });
  });

  it('lets the variants decide when there are any', () => {
    expect(
      variants([s(4)], { track_inventory: true, stock_quantity: 0 }),
    ).toEqual({
      sold_out: false,
      count: 4,
    });
    expect(variants([s(1), s(2), s(0)])).toEqual({ sold_out: false, count: 3 });
    expect(variants([s(0), s(0)])).toEqual({ sold_out: true, count: null });
  });

  it('ignores inactive variants', () => {
    expect(variants([s(0), s(5, false)])).toEqual({
      sold_out: true,
      count: null,
    });
    expect(variants([s(2), s(50, false)])).toEqual({
      sold_out: false,
      count: 2,
    });
  });

  it('gives no count when an active variant is untracked (999 sentinel or unknown)', () => {
    expect(variants([s(1), s(999)])).toEqual({ sold_out: false, count: null });
    expect(variants([s(0), s(999)])).toEqual({ sold_out: false, count: null });
    expect(variants([s(2), s(999, false)])).toEqual({
      sold_out: false,
      count: 2,
    });
    expect(variants([s(2), s(null)])).toEqual({ sold_out: false, count: null });
    expect(variants([s(null)])).toEqual({ sold_out: false, count: null });
  });

  it('a product whose variants are all inactive is read as a simple product (the list payload carries no inactive variant)', () => {
    expect(variants([s(3, false)])).toBeNull();
    expect(
      variants([s(3, false)], { track_inventory: true, stock_quantity: 0 }),
    ).toEqual({
      sold_out: true,
      count: null,
    });
  });
});

describe('buildCardSummary', () => {
  it('carries the version, the price range and whether there are variants', () => {
    expect(summary([], { price_from: 80, price_to: 80 })).toEqual({
      v: 2,
      price_from: 80,
      price_to: 80,
      has_variants: false,
      stock: null,
      colors: null,
      sizes: null,
    });
    const out = summary([v({ Size: 'S' }, 1)], {
      price_from: 90,
      price_to: 120,
    });
    expect(out).toMatchObject({
      v: 2,
      price_from: 90,
      price_to: 120,
      has_variants: true,
    });
  });
});
