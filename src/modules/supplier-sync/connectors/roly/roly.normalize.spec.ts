import {
  normalizeCategoryLink,
  normalizeCategoryRow,
  normalizeListRow,
  normalizeModelRow,
  normalizeStockRow,
  normalizeVariantRow,
} from './roly.normalize';

const MEDIA = ['.gorfactory.es'];
const IMG = 'https://static.gorfactory.es/synthetic';

describe('Roly normalizer', () => {
  it('normalizes a model row', () => {
    const m = normalizeModelRow(
      {
        SKU: 6502,
        TITLE: '  ROCK   WOMAN ',
        DESCRIPTION: 'Short sleeve\n t-shirt.',
        COMPOSITION: 'NULL',
        OBSERVATIONS: '',
        GENDER: 'WOMAN',
        FAMILY: 'T-SHIRTS',
        IMAGES: `${IMG}/a.jpg, ${IMG}/b.jpg,${IMG}/a.jpg,https://example.invalid/c.jpg`,
        MEASURE_IMAGES: null,
        LASTMODIFIED: '2026-11-01T10:00:00',
        VIDEO_URL: `${IMG}/v.mp4`,
        NESTED: { a: 1 },
      },
      { catalog: 'roly_stamina', mediaHostSuffixes: MEDIA },
    );
    expect(m).toEqual({
      code: '6502',
      origin: null,
      gender: 'Woman',
      gender_src: 'WOMAN',
      family: 'T-Shirts',
      family_src: 'T-SHIRTS',
      last_modified: '2026-11-01T10:00:00',
      text: {
        title: 'Rock Woman',
        title_src: 'ROCK WOMAN',
        description: 'Short sleeve t-shirt.',
        composition: null,
        observations: null,
      },
      images: [`${IMG}/a.jpg`, `${IMG}/b.jpg`],
      measure_images: [],
      images_dropped: 1,
      // Unknown scalar fields only; nested values are left out.
      extra: { VIDEO_URL: `${IMG}/v.mp4` },
    });
  });

  it('takes the origin from a single-brand catalog only', () => {
    const row = { SKU: 'A' };
    const of = (catalog: string) =>
      normalizeModelRow(row, { catalog, mediaHostSuffixes: MEDIA })?.origin;
    expect(of('roly')).toBe('roly');
    expect(of('stamina')).toBe('stamina');
    expect(of('roly_stamina')).toBeNull();
  });

  it('normalizes a variant row and keeps the sku as a code', () => {
    const v = normalizeVariantRow(
      {
        PARENT_SKU: 'CA6502',
        CHILD_SKU: 'CA650201M',
        TITLE: 'ROCK',
        PRICE: '3,45',
        COLOR: 'NAVY BLUE',
        COLORCODE: 1,
        COLORHEX: '#001F5B',
        COLORCOMPHEX: 'NULL',
        SIZE: 'M',
        SIZECODE: '02',
        EAN: '8420000000017',
        IMAGE: `${IMG}/p.jpg`,
        WEIGHT: 0.15,
        BOX: 50,
        SHOP_ORIGINAL: 'ROLY',
        UNITS_PACK: 5,
      },
      { mediaHostSuffixes: MEDIA },
    );
    expect(v).toEqual({
      sku: 'CA650201M',
      model_code: 'CA6502',
      color_code: '1',
      size_code: '02',
      ean: '8420000000017',
      price: '3.45',
      price_state: 'ok',
      text: {
        title: 'Rock',
        title_src: 'ROCK',
        color: 'Navy Blue',
        color_src: 'NAVY BLUE',
        size: 'M',
      },
      color_hex: '#001f5b',
      color_hex2: null,
      image: `${IMG}/p.jpg`,
      image_dropped: false,
      weight: '0.15',
      box: '50',
      shop_original: 'ROLY',
      extra: { UNITS_PACK: 5 },
    });
  });

  it.each([
    [0, '0', 'zero'],
    ['0,00', '0', 'zero'],
    ['N/A', null, 'unparsed'],
    [-2, null, 'unparsed'],
    [null, null, 'empty'],
    ['NULL', null, 'empty'],
    [undefined, null, 'empty'],
  ])('price %p -> %p (%s)', (input, price, state) => {
    const v = normalizeVariantRow(
      { PARENT_SKU: 'A', CHILD_SKU: 'A1', PRICE: input },
      { mediaHostSuffixes: MEDIA },
    );
    expect(v?.price).toBe(price);
    expect(v?.price_state).toBe(state);
  });

  it('drops a variant image on a foreign host and an invalid EAN / hex', () => {
    const v = normalizeVariantRow(
      {
        PARENT_SKU: 'A',
        CHILD_SKU: 'A1',
        IMAGE: 'https://example.invalid/p.jpg',
        EAN: '12',
        COLORHEX: 'white',
      },
      { mediaHostSuffixes: MEDIA },
    );
    expect(v).toMatchObject({
      image: null,
      image_dropped: true,
      ean: null,
      color_hex: null,
    });
  });

  it('answers null for a row without its key', () => {
    expect(
      normalizeModelRow(
        { SKU: 'NULL' },
        { catalog: 'roly', mediaHostSuffixes: MEDIA },
      ),
    ).toBeNull();
    expect(
      normalizeVariantRow(
        { PARENT_SKU: 'A', CHILD_SKU: ' ' },
        { mediaHostSuffixes: MEDIA },
      ),
    ).toBeNull();
    expect(normalizeListRow({ CODE: '' })).toBeNull();
    expect(normalizeCategoryRow({ ID: null })).toBeNull();
    expect(normalizeCategoryLink({ MODEL: 'A' })).toBeNull();
    expect(normalizeStockRow({ STOCK: 1 })).toBeNull();
  });

  it('normalizes list, category, link and stock rows', () => {
    expect(normalizeListRow({ CODE: 6502, LASTMODIFIED: 'NULL' })).toEqual({
      code: '6502',
      lastModified: null,
    });
    expect(
      normalizeCategoryRow({
        ID: 12,
        CATEGORY: 'SHORT SLEEVE',
        PARENT_ID: 'NULL',
      }),
    ).toEqual({
      id: '12',
      parent_id: null,
      name: 'Short Sleeve',
      name_src: 'SHORT SLEEVE',
    });
    expect(normalizeCategoryLink({ MODEL: 'A', ID: 'T1' })).toEqual({
      modelCode: 'A',
      categoryId: 'T1',
    });
    expect(normalizeStockRow({ PRODUCT: 'A1', STOCK: '12' })).toEqual({
      sku: 'A1',
      quantity: 12,
    });
    expect(normalizeStockRow({ PRODUCT: 'A1', STOCK: -3 })).toEqual({
      sku: 'A1',
      quantity: null,
    });
  });

  it('bounds the unknown fields it keeps', () => {
    const row: Record<string, unknown> = { SKU: 'A', LONG: 'x'.repeat(1000) };
    for (let i = 0; i < 40; i++) row[`EXTRA_${i}`] = i;
    const m = normalizeModelRow(row, {
      catalog: 'roly',
      mediaHostSuffixes: MEDIA,
    });
    expect(Object.keys(m!.extra)).toHaveLength(20);
    expect((m!.extra.LONG as string).length).toBe(200);
  });
});
