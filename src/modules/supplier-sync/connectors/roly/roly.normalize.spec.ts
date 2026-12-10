import { pickPrice, priceDetail } from '../price-pick';
import {
  CATEGORY_DEPTH_MAX,
  CATEGORY_NODES_MAX,
  groupModel,
  IMAGES_PER_KIND_MAX,
  normalizeCatalogRow,
  normalizeCategoryTree,
  normalizeColorData,
  normalizeModelId,
  normalizePriceRow,
  normalizeStockRow,
  type NormalizedCatalogRow,
} from './roly.normalize';

const MEDIA = ['.gorfactory.es'];
const IMG = 'https://static.gorfactory.es/documented-fixture';
const opts = { mediaHostSuffixes: MEDIA };

type Row = Record<string, unknown>;

/** A catalogue row of the model CA6424 (item code = CA + 6424 + size + colour). */
function row(over: Row = {}): Row {
  return {
    itemcode: 'CA64240402',
    itemname: 'DOGO PREMIUM BLACK XL',
    eancode: '8410000000011',
    eanpack: '1810000000011',
    eanbox: '2810000000011',
    measures: `${IMG}/measures.jpg`,
    modelcode: 'CA6424',
    modelid: '6424',
    modelname: 'DOGO PREMIUM',
    description: 'Short sleeve t-shirt.',
    composition: '100% cotton',
    observations: 'A note.',
    moq: '1',
    stepqty: '1',
    packunits: '5',
    boxunits: '50',
    familycode: 'CA',
    family: 'T-SHIRTS',
    gendercode: '01',
    gender: 'Man',
    sizecode: '04',
    sizename: 'XL',
    colorcode: '02',
    colorname: 'BLACK',
    collections: 'ROLY 2027',
    productimage: `${IMG}/p_02.jpg`,
    modelimage: `${IMG}/m.jpg`,
    childimage: null,
    detailsimages: `${IMG}/d1.jpg,${IMG}/d2.jpg`,
    viewsimages: `${IMG}/v1.jpg`,
    otherimages: null,
    isforchildren: '0',
    isnovelty: '0',
    isoutlet: '0',
    uncatalog: '0',
    packincr: '5',
    unitsincr: '5',
    boxsize: '60x40x30',
    weight: '0.150',
    weightunit: 'kg',
    volume: '0.072',
    width: '40',
    height: '30',
    length: '60',
    taric: '61091000',
    madein: 'BD',
    canondigital: null,
    brand: 'Roly',
    originalbrand: 'ROLY',
    categories: 'T-shirts,Short sleeve',
    categoriesids: '100,110',
    categorytree: [
      { id: '100', category: 'T-shirts', subcategory: [{ id: '110' }] },
    ],
    colordata: { hexcode: '000000', comphexcode: null, url: null },
    ...over,
  };
}

const norm = (over: Row = {}): NormalizedCatalogRow => {
  const out = normalizeCatalogRow(row(over), opts);
  if (!out) throw new Error('the row is not usable');
  return out;
};

function group(rows: Row[]) {
  const parts = rows.map((r) => {
    const out = normalizeCatalogRow(r, opts);
    if (!out) throw new Error('the row is not usable');
    return out;
  });
  return groupModel(
    parts.map((p) => p.model),
    parts.map((p) => p.variant),
    opts,
  );
}

describe('Roly normalize (WSCLIENTS rows)', () => {
  describe('model id of the id list', () => {
    it('takes text and number ids, refuses anything unsafe for a query string', () => {
      expect(normalizeModelId('6424')).toEqual({ id: '6424' });
      expect(normalizeModelId(' 0407 ')).toEqual({ id: '0407' });
      expect(normalizeModelId(6424)).toEqual({ id: '6424' });
      for (const bad of ['', ' ', '64;24', '64 24', '64&x=1', 'a'.repeat(33)]) {
        expect(normalizeModelId(bad)).toBeNull();
      }
      expect(normalizeModelId(null)).toBeNull();
      expect(normalizeModelId({ id: '6424' })).toBeNull();
    });
  });

  describe('catalogue row -> variant', () => {
    it('reads the codes from their own fields and the documented variant fields', () => {
      const { variant, composition_ok } = norm();
      expect(variant).toMatchObject({
        sku: 'CA64240402',
        model_code: 'CA6424',
        color_code: '02',
        size_code: '04',
        ean: '8410000000011',
        ean_pack: '1810000000011',
        ean_box: '2810000000011',
        text: {
          title: 'Dogo Premium Black Xl',
          title_src: 'DOGO PREMIUM BLACK XL',
          color: 'Black',
          color_src: 'BLACK',
          size: 'XL',
        },
        color_hex: '#000000',
        color_hex2: null,
        color_hexes: ['#000000'],
        color_swatch_url: null,
        image: `${IMG}/p_02.jpg`,
        image_dropped: false,
        moq: 1,
        step_qty: 1,
        pack_units: 5,
        box_units: 50,
        weight: '0.150',
        weight_unit: 'kg',
        box_size: '60x40x30',
        volume: '0.072',
        width: '40',
        height: '30',
        length: '60',
        pack_incr: '5',
        units_incr: '5',
        gender_code: '01',
        is_for_children: false,
        outlet: false,
        uncatalog: false,
        extra: {},
      });
      // CA + 6424 + 04 + 02.
      expect(composition_ok).toBe(true);
    });

    it('refuses a row without a usable item or model code', () => {
      expect(normalizeCatalogRow(row({ itemcode: '' }), opts)).toBeNull();
      expect(normalizeCatalogRow(row({ itemcode: 'NULL' }), opts)).toBeNull();
      expect(normalizeCatalogRow(row({ modelcode: '  ' }), opts)).toBeNull();
      // An over-long code is refused, never cut (two codes could collide).
      expect(
        normalizeCatalogRow(row({ itemcode: 'X'.repeat(65) }), opts),
      ).toBeNull();
      expect(
        normalizeCatalogRow(row({ modelcode: 'X'.repeat(65) }), opts),
      ).toBeNull();
      expect(
        normalizeCatalogRow(row({ itemcode: 'X'.repeat(64) }), opts),
      ).not.toBeNull();
    });

    it('checks the item code composition without cutting codes out of it', () => {
      const off = norm({ itemcode: 'CA64240402B' });
      expect(off.composition_ok).toBe(false);
      // The codes still come from their own fields.
      expect(off.variant).toMatchObject({ size_code: '04', color_code: '02' });
      // A missing part: nothing to compare.
      expect(norm({ familycode: null }).composition_ok).toBeNull();
    });

    it.each([
      ['true', true],
      ['TRUE', true],
      ['1', true],
      ['y', true],
      ['Yes', true],
      ['s', true],
      ['si', true],
      ['SÍ', true],
      ['false', false],
      ['0', false],
      ['n', false],
      ['No', false],
      ['', false],
      [null, false],
    ])('reads the flag word %p as %p', (word, expected) => {
      const out = norm({
        isoutlet: word,
        uncatalog: word,
        isforchildren: word,
      });
      expect(out.variant.outlet).toBe(expected);
      expect(out.variant.uncatalog).toBe(expected);
      expect(out.variant.is_for_children).toBe(expected);
      expect(out.flags_unparsed).toEqual([]);
    });

    it('keeps an unknown flag word as null and names the field, never the word', () => {
      const out = norm({ isoutlet: 'quizás 123', isnovelty: 'maybe' });
      expect(out.variant.outlet).toBeNull();
      expect(out.flags_unparsed.sort()).toEqual(['isnovelty', 'isoutlet']);
      // The vocabulary list takes short words only; free text is '(other)'.
      expect(out.flag_words).toMatchObject({
        isoutlet: '(other)',
        isnovelty: 'maybe',
        uncatalog: '0',
        isforchildren: '0',
      });
    });

    it('a row of v2.3 (without the five v2.4 fields) has no uncatalog flag', () => {
      const old = row();
      for (const f of ['uncatalog', 'volume', 'width', 'height', 'length']) {
        delete old[f];
      }
      const out = normalizeCatalogRow(old, opts)!;
      expect(out.variant.uncatalog).toBeNull();
      expect(out.variant.volume).toBeNull();
      expect(out.flags_unparsed).toEqual([]);
      expect('uncatalog' in out.flag_words).toBe(false);
    });

    it('parses quantities as whole numbers, with a decimal comma or point', () => {
      const out = norm({
        moq: '12',
        stepqty: '12.0',
        packunits: '12,0',
        boxunits: ' 120 ',
      });
      expect(out.variant).toMatchObject({
        moq: 12,
        step_qty: 12,
        pack_units: 12,
        box_units: 120,
      });
      const bad = norm({
        moq: '1.5',
        stepqty: '-1',
        packunits: 'twelve',
        boxunits: null,
      });
      expect(bad.variant).toMatchObject({
        moq: null,
        step_qty: null,
        pack_units: null,
        box_units: null,
      });
    });

    it('keeps the variant picture only when it is https on a supplier media host', () => {
      for (const url of [
        'http://static.gorfactory.es/p.jpg',
        'https://example.invalid/p.jpg',
        'https://static.gorfactory.es.example.invalid/p.jpg',
        'https://static.gorfactory.es:8443/p.jpg',
        'https://user:pw@static.gorfactory.es/p.jpg',
        'javascript:alert(1)',
      ]) {
        const out = norm({ productimage: url });
        expect(out.variant.image).toBeNull();
        expect(out.variant.image_dropped).toBe(true);
      }
      const none = norm({ productimage: null });
      expect(none.variant.image).toBeNull();
      expect(none.variant.image_dropped).toBe(false);
    });

    it('cleans text: control characters out, lengths capped, markup stays text', () => {
      const out = norm({
        itemname: `  A\u0000B\u0007  C  `,
        colorname: 'x'.repeat(500),
        sizename: 'y'.repeat(500),
        description: `<script>alert(1)</script>${'d'.repeat(9000)}`,
        composition: 'c'.repeat(3000),
        observations: 'NULL',
        modelname: 'm'.repeat(400),
      });
      expect(out.variant.text.title_src).toBe('AB C');
      expect(out.variant.text.color_src).toHaveLength(200);
      expect(out.variant.text.size).toHaveLength(64);
      const s = out.model.scalars;
      // Never interpreted, never stripped: text in, the same text out.
      expect(s.description).toHaveLength(8000);
      expect(s.description?.startsWith('<script>alert(1)</script>')).toBe(true);
      expect(s.composition).toHaveLength(2000);
      expect(s.observations).toBeNull();
      expect(s.modelTitle).toHaveLength(300);
    });

    it('keeps unknown scalar fields in a bounded extra, safely', () => {
      const out = norm({
        videourl: 'v'.repeat(500),
        newcount: 3,
        nested: { a: 1 },
        __proto__x: 'ok',
        canondigital: '0.24',
      });
      expect(out.variant.extra).toEqual({
        videourl: 'v'.repeat(200),
        newcount: 3,
        __proto__x: 'ok',
        canondigital: '0.24',
      });
    });
  });

  describe('hostile characters and price-like unknown fields', () => {
    it('a row whose item code or model code holds U+0000 or another control character is skipped', () => {
      for (const over of [
        { itemcode: 'CA6424\u00000402' },
        { modelcode: 'CA\u00006424' },
        { itemcode: 'CA6424\u202e0402' },
        { itemcode: 'CA6424\n0402' },
      ]) {
        expect(normalizeCatalogRow(row(over), opts)).toBeNull();
      }
    });

    it('a colour or size code with such a character is dropped, the row is kept', () => {
      const out = norm({ colorcode: '0\u00002', sizecode: '04' });
      expect(out.variant.color_code).toBeNull();
      expect(out.variant.size_code).toBe('04');
    });

    it('unknown fields are cleaned like any text, names too; nothing PostgreSQL refuses is left', () => {
      const out = norm({
        'video\u0000url': 'v\u0000a\u202eb',
        emoji: `${'x'.repeat(199)}\ud83d\ude00`,
        nan: Number.NaN,
      });
      expect(out.variant.extra).toEqual({
        videourl: 'vab',
        // Cut at 200 without splitting the pair.
        emoji: 'x'.repeat(199),
      });
      expect(JSON.stringify(out)).not.toContain('\\u0000');
    });

    it('an undocumented field that looks like a price never lands in extra', () => {
      const out = norm({
        price: '3.41',
        PriceBox: 2.5,
        pvp: '6.82',
        confprice: '3.41',
        precio_neto: '1',
        tarifa: '2',
        costunit: '1.1',
        videourl: 'https://example.test/v.mp4',
      });
      expect(out.variant.extra).toEqual({
        videourl: 'https://example.test/v.mp4',
      });
    });
  });

  describe('colour data', () => {
    it('takes one hex code, with or without #', () => {
      expect(
        normalizeColorData(
          { hexcode: '#1D2A44', comphexcode: 'FFFFFF/000000' },
          MEDIA,
        ),
      ).toEqual({
        hex: '#1d2a44',
        hex2: null,
        hexes: ['#1d2a44'],
        swatch_url: null,
      });
    });

    it('splits a composite on "/" into at most four codes', () => {
      expect(
        normalizeColorData(
          { hexcode: null, comphexcode: 'FFFFFF/000000/C8102E/1D2A44/00FF00' },
          MEDIA,
        ),
      ).toEqual({
        hex: '#ffffff',
        hex2: '#000000',
        hexes: ['#ffffff', '#000000', '#c8102e', '#1d2a44'],
        swatch_url: null,
      });
      // Parts that are no hex code are left out.
      expect(
        normalizeColorData({ comphexcode: 'red/000000' }, MEDIA).hexes,
      ).toEqual(['#000000']);
    });

    it("keeps a swatch address only when both codes are empty and the host is the supplier's", () => {
      const url = `${IMG}/swatches/238.jpg`;
      expect(normalizeColorData({ url }, MEDIA)).toEqual({
        hex: null,
        hex2: null,
        hexes: [],
        swatch_url: url,
      });
      expect(
        normalizeColorData({ hexcode: 'FFFFFF', url }, MEDIA).swatch_url,
      ).toBeNull();
      for (const foreign of [
        'https://example.invalid/238.jpg',
        'http://static.gorfactory.es/238.jpg',
      ]) {
        expect(
          normalizeColorData({ url: foreign }, MEDIA).swatch_url,
        ).toBeNull();
      }
      for (const nothing of [null, undefined, 'FFFFFF', [], 5]) {
        expect(normalizeColorData(nothing, MEDIA)).toEqual({
          hex: null,
          hex2: null,
          hexes: [],
          swatch_url: null,
        });
      }
    });
  });

  describe('lists inside one string', () => {
    it.each([
      [',', ','],
      [';', ';'],
      ['|', '|'],
      [' ', 'space'],
      [', ', ','],
    ])('splits image lists on %p and records the separator', (sep, label) => {
      const out = norm({
        detailsimages: [`${IMG}/d1.jpg`, `${IMG}/d2.jpg`].join(sep),
      });
      expect(out.model.details).toEqual([`${IMG}/d1.jpg`, `${IMG}/d2.jpg`]);
      expect(out.separators.detailsimages).toEqual([label]);
    });

    it('records a single entry as no separator and an empty field as nothing', () => {
      const out = norm({ viewsimages: `${IMG}/v1.jpg`, otherimages: '' });
      expect(out.separators.viewsimages).toEqual([]);
      expect('otherimages' in out.separators).toBe(false);
    });

    it('drops and counts addresses that are not https on a supplier media host', () => {
      const out = norm({
        otherimages: `${IMG}/o1.jpg,https://example.invalid/o2.jpg,http://static.gorfactory.es/o3.jpg`,
      });
      expect(out.model.other).toEqual([`${IMG}/o1.jpg`]);
      expect(out.model.images_dropped).toBe(2);
    });

    it('takes category ids from the id list and from every level of the row tree', () => {
      const out = norm({
        categoriesids: '100;110|120 130',
        categorytree: [
          {
            id: '100',
            category: 'A',
            subcategory: [{ id: '140', subcategory: [{ id: '150' }] }],
          },
          { id: 160 },
          'junk',
        ],
      });
      expect(out.model.category_ids).toEqual([
        '100',
        '110',
        '120',
        '130',
        '140',
        '150',
        '160',
      ]);
      expect(out.separators.categoriesids).toEqual([';', '|']);
    });

    it('drops the brand root id of the flat list (any case), not other ids', () => {
      const out = norm({
        brand: 'Roly',
        originalbrand: 'ROLY',
        categoriesids: '100,roly,ROLY,stamina,110',
        categorytree: [{ id: '100', subcategory: [] }],
      });
      // 'stamina' is not this row's brand: kept (and reported unknown if
      // the tree does not hold it).
      expect(out.model.category_ids).toEqual(['100', 'stamina', '110']);
    });

    it('keeps a brand id that the row tree itself lists', () => {
      const out = norm({
        brand: 'Stamina',
        originalbrand: 'stamina',
        categoriesids: 'stamina,100',
        categorytree: [{ id: 'stamina', subcategory: [{ id: '100' }] }],
      });
      expect(out.model.category_ids).toEqual(['stamina', '100']);
    });

    it('stops reading a row tree at the depth cap', () => {
      let deep: Row = { id: 'leaf' };
      for (let i = CATEGORY_DEPTH_MAX + 3; i >= 0; i--) {
        deep = { id: `d${i}`, subcategory: [deep] };
      }
      const ids = norm({ categoriesids: null, categorytree: [deep] }).model
        .category_ids;
      expect(ids).toHaveLength(CATEGORY_DEPTH_MAX);
      expect(ids).not.toContain('leaf');
    });
  });

  describe('rows -> model', () => {
    it('builds the model from its rows: codes, text, images by kind, flat gallery', () => {
      const { model, varies } = group([
        row(),
        row({ itemcode: 'CA64240401', colorcode: '01' }),
      ]);
      expect(varies).toEqual([]);
      expect(model).toMatchObject({
        code: 'CA6424',
        model_id: '6424',
        origin: 'roly',
        brand: 'Roly',
        gender: '01',
        family: 'CA',
        sibling_key: null,
        text: {
          title: 'Dogo Premium',
          title_src: 'DOGO PREMIUM',
          description: 'Short sleeve t-shirt.',
          composition: '100% cotton',
          observations: 'A note.',
          family: 'T-SHIRTS',
          gender: 'Man',
        },
        images_by_kind: {
          model: [`${IMG}/m.jpg`],
          child: [],
          details: [`${IMG}/d1.jpg`, `${IMG}/d2.jpg`],
          views: [`${IMG}/v1.jpg`],
          other: [],
        },
        // model, views, details, other, child.
        images: [
          `${IMG}/m.jpg`,
          `${IMG}/v1.jpg`,
          `${IMG}/d1.jpg`,
          `${IMG}/d2.jpg`,
        ],
        measure_images: [`${IMG}/measures.jpg`],
        measures: null,
        images_dropped: 0,
        category_ids: ['100', '110'],
        collections: 'ROLY 2027',
        is_for_children: false,
        children_mixed: false,
        is_novelty: false,
        outlet: false,
        uncatalog: false,
        taric: '61091000',
        made_in: 'BD',
      });
    });

    it('takes the most frequent value and names the field that varies, never a value', () => {
      const { model, varies } = group([
        row({ itemcode: 'CA64240101', composition: 'ODD-VALUE' }),
        row({ itemcode: 'CA64240201' }),
        row({ itemcode: 'CA64240301' }),
      ]);
      expect(model.text.composition).toBe('100% cotton');
      expect(varies).toEqual(['composition']);
    });

    it('breaks a tie with the value of the smallest item code', () => {
      const tie = group([
        row({ itemcode: 'CA64240301', description: 'from 03' }),
        row({ itemcode: 'CA64240101', description: 'from 01' }),
      ]);
      expect(tie.model.text.description).toBe('from 01');
      expect(tie.varies).toEqual(['description']);
      // An empty value never wins and is no disagreement.
      const empty = group([
        row({ itemcode: 'CA64240101', description: null }),
        row({ itemcode: 'CA64240201', description: 'the text' }),
      ]);
      expect(empty.model.text.description).toBe('the text');
      expect(empty.varies).toEqual([]);
    });

    it('unites the image lists of the rows, first seen first, capped per kind', () => {
      const many = Array.from(
        { length: IMAGES_PER_KIND_MAX + 10 },
        (_x, i) => `${IMG}/d${i}.jpg`,
      );
      const { model } = group([
        row({
          itemcode: 'CA64240101',
          detailsimages: many.slice(0, 40).join(','),
        }),
        row({
          itemcode: 'CA64240201',
          detailsimages: many.slice(30).join(','),
        }),
      ]);
      expect(model.images_by_kind.details).toEqual(
        many.slice(0, IMAGES_PER_KIND_MAX),
      );
    });

    it('marks a model with adult and child rows as mixed', () => {
      const { model, varies } = group([
        row({ itemcode: 'CA64240101', isforchildren: '0' }),
        row({ itemcode: 'CA64244001', isforchildren: '1', sizecode: '40' }),
      ]);
      expect(model.is_for_children).toBeNull();
      expect(model.children_mixed).toBe(true);
      expect(varies).toContain('isforchildren');
      const kids = group([row({ isforchildren: '1' })]);
      expect(kids.model.is_for_children).toBe(true);
      expect(kids.model.children_mixed).toBe(false);
    });

    it('is an outlet / uncatalogued model only when every variant is', () => {
      const all = group([
        row({ itemcode: 'A1', isoutlet: '1', uncatalog: '1' }),
        row({ itemcode: 'A2', isoutlet: '1', uncatalog: '1' }),
      ]);
      expect(all.model).toMatchObject({ outlet: true, uncatalog: true });
      const some = group([
        row({ itemcode: 'A1', isoutlet: '1' }),
        row({ itemcode: 'A2', isoutlet: '0' }),
      ]);
      expect(some.model.outlet).toBe(false);
      // An unreadable flag makes "not all" unknown, not false.
      const unknown = group([
        row({ itemcode: 'A1', isoutlet: '1' }),
        row({ itemcode: 'A2', isoutlet: '??' }),
      ]);
      expect(unknown.model.outlet).toBeNull();
    });

    it('keeps `measures` as bounded text when it holds no media address', () => {
      const { model } = group([
        row({ measures: `60 x 40 cm ${'z'.repeat(900)}` }),
      ]);
      expect(model.measure_images).toEqual([]);
      expect(model.measures).toHaveLength(500);
      // Plain text is not counted as a dropped image.
      expect(model.images_dropped).toBe(0);
    });

    it('takes the origin from the original brand, lower case, or null', () => {
      expect(group([row({ originalbrand: 'Stamina' })]).model.origin).toBe(
        'stamina',
      );
      expect(
        group([row({ originalbrand: 'not a brand!' })]).model.origin,
      ).toBeNull();
      expect(group([row({ originalbrand: null })]).model.origin).toBeNull();
    });
  });

  describe('category tree', () => {
    const pass = (node: unknown) => node as Row;

    it('walks the tree depth first with parents, brand and order', () => {
      const out = normalizeCategoryTree(
        [
          {
            category: 'T-SHIRTS',
            id: '100',
            parentId: null,
            brand: 'Roly',
            branchorder: '2',
            subcategories: [
              // No parent id of its own: the enclosing node is the parent.
              { category: 'Short sleeve', id: '110', branchorder: '1' },
              {
                category: 'Long',
                id: 120,
                parentId: '100',
                subcategories: null,
              },
            ],
          },
          { category: 'Polo', id: '200', brand: null },
        ],
        pass,
        'roly',
      );
      expect(out.truncated).toBe(false);
      expect(out.categories).toEqual([
        {
          id: '100',
          parent_id: null,
          name: 'T-Shirts',
          name_src: 'T-SHIRTS',
          brand: 'roly',
          sort_order: 2,
        },
        {
          id: '110',
          parent_id: '100',
          name: 'Short Sleeve',
          name_src: 'Short sleeve',
          brand: 'roly',
          sort_order: 1,
        },
        {
          id: '120',
          parent_id: '100',
          name: 'Long',
          name_src: 'Long',
          brand: 'roly',
          sort_order: null,
        },
        {
          id: '200',
          parent_id: null,
          name: 'Polo',
          name_src: 'Polo',
          brand: 'roly',
          sort_order: null,
        },
      ]);
    });

    it('leaves out a node the row check refuses, with its branch, and a repeated id', () => {
      const out = normalizeCategoryTree(
        [
          { id: 'bad', subcategories: [{ id: 'child-of-bad' }] },
          { id: '100' },
          { id: '100', category: 'again' },
        ],
        (node) => ((node as Row).id === 'bad' ? null : (node as Row)),
        null,
      );
      expect(out.categories.map((c) => c.id)).toEqual(['100']);
      expect(out.categories[0].brand).toBeNull();
    });

    it('stops at the depth cap and at the node cap, and says so', () => {
      let deep: Row = { id: 'leaf' };
      for (let i = CATEGORY_DEPTH_MAX + 2; i >= 0; i--) {
        deep = { id: `d${i}`, subcategories: [deep] };
      }
      const byDepth = normalizeCategoryTree([deep], pass, 'roly');
      expect(byDepth.truncated).toBe(true);
      expect(byDepth.categories).toHaveLength(CATEGORY_DEPTH_MAX);
      const wide = Array.from({ length: CATEGORY_NODES_MAX + 5 }, (_x, i) => ({
        id: `n${i}`,
      }));
      const byNodes = normalizeCategoryTree(wide, pass, 'roly');
      expect(byNodes.truncated).toBe(true);
      expect(byNodes.categories).toHaveLength(CATEGORY_NODES_MAX);
    });
  });

  describe('price row (private amounts)', () => {
    const fixed = (over: Row = {}): Row => ({
      productcode: 'CA64240402',
      currency: 'eur',
      outlet: '0',
      shop: 'B2B',
      type: 'FIXED',
      packincr: '5',
      unitsincr: 5,
      price_box: 3.06,
      price_pack: 3.213,
      price_unit: '3,213',
      price_box_conf: 3.4,
      price_pack_conf: 3.57,
      price_unit_conf: 3.57,
      price_box_pvp: 6.8,
      price_pack_pvp: 7.14,
      price_unit_pvp: 7.14,
      ...over,
    });

    it('reads a fixed row: decimal strings, never floats', () => {
      expect(normalizePriceRow(fixed())).toEqual({
        sku: 'CA64240402',
        currency: 'EUR',
        currency_assumed: false,
        kind: 'fixed',
        customer: { box: '3.06', pack: '3.213', unit: '3.213', ranges: [] },
        conf: { box: '3.4', pack: '3.57', unit: '3.57', ranges: [] },
        limits: [null, null, null],
        pvp_checked: true,
        unparsed: false,
        outlet: false,
        type: 'FIXED',
        shop: 'B2B',
        pack_incr: '5',
        units_incr: '5',
      });
    });

    it('reads a Stamina range row with its limits', () => {
      const out = normalizePriceRow({
        productcode: 'BO75010001',
        currency: 'EUR',
        price_1: '2.1000',
        price_2: '1.9500',
        price_3: '1.8000',
        price_4: '1.7000',
        price_1_conf: '2.4000',
        price_2_conf: '2.2000',
        price_3_conf: '2.0500',
        price_4_conf: '1.9500',
        price_1_pvp: '4.8000',
        price_2_pvp: '4.4000',
        price_3_pvp: '4.1000',
        price_4_pvp: '3.9000',
        limit_1: '100',
        limit_2: 500,
        limit_3: '1000',
      })!;
      expect(out.kind).toBe('range');
      expect(out.customer).toEqual({
        box: null,
        pack: null,
        unit: null,
        ranges: ['2.1', '1.95', '1.8', '1.7'],
      });
      expect(out.conf.ranges).toEqual(['2.4', '2.2', '2.05', '1.95']);
      expect(out.limits).toEqual([100, 500, 1000]);
      expect(out.pvp_checked).toBe(true);
      // A fixed customer list with a range confidential list is a range row.
      const mixed = normalizePriceRow({
        productcode: 'MD40070001',
        price_box: '1.0',
        price_1_conf: '2.0',
      })!;
      expect(mixed.kind).toBe('range');
      expect(mixed.customer.ranges).toEqual([]);
      expect(mixed.conf.ranges).toEqual(['2', null, null, null]);
    });

    it('checks that the retail price is twice the confidential price, exactly', () => {
      expect(
        normalizePriceRow(fixed({ price_box_pvp: 6.81 }))!.pvp_checked,
      ).toBe(false);
      // 0.1 + 0.2 style float noise does not matter: four-place decimals.
      expect(
        normalizePriceRow(
          fixed({ price_box_conf: 0.1 + 0.2, price_box_pvp: 0.6 }),
        )!.pvp_checked,
      ).toBe(true);
      // Nothing to compare.
      expect(
        normalizePriceRow({ productcode: 'A', price_box: 1 })!.pvp_checked,
      ).toBeNull();
    });

    it('marks a price that is present but no number, and keeps zero as zero', () => {
      const bad = normalizePriceRow(fixed({ price_box_conf: 'n/a' }))!;
      expect(bad.unparsed).toBe(true);
      expect(bad.conf.box).toBeNull();
      const negative = normalizePriceRow(fixed({ price_box: -1 }))!;
      expect(negative.unparsed).toBe(true);
      const zero = normalizePriceRow(
        fixed({ price_box_conf: 0, price_box_pvp: 0 }),
      )!;
      expect(zero.conf.box).toBe('0');
      expect(zero.unparsed).toBe(false);
    });

    it('takes the currency as three capital letters, else none', () => {
      expect(normalizePriceRow(fixed({ currency: 'usd' }))!.currency).toBe(
        'USD',
      );
      for (const odd of ['euro', '€', '', null, 978]) {
        expect(
          normalizePriceRow(fixed({ currency: odd }))!.currency,
        ).toBeNull();
      }
    });

    it('refuses a row without a usable item code', () => {
      expect(normalizePriceRow(fixed({ productcode: '' }))).toBeNull();
      expect(
        normalizePriceRow(fixed({ productcode: 'X'.repeat(65) })),
      ).toBeNull();
      expect(normalizePriceRow(fixed({ productcode: 64240402 }))!.sku).toBe(
        '64240402',
      );
    });

    describe('pick for the ledger', () => {
      const pick = (
        over: Row,
        base: 'confidential' | 'customer',
        tier = 'box',
      ) =>
        pickPrice(normalizePriceRow(fixed(over))!, {
          base,
          tier: tier as 'box' | 'pack' | 'unit',
          expectedCurrency: 'EUR',
        });

      it('default: base = confidential box price, cost = customer box price', () => {
        expect(pick({}, 'confidential')).toEqual({
          cost: '3.06',
          base: '3.4',
          state: 'ok',
        });
        expect(pick({}, 'customer')).toEqual({
          cost: '3.06',
          base: '3.06',
          state: 'ok',
        });
        expect(pick({}, 'confidential', 'pack')).toEqual({
          cost: '3.213',
          base: '3.57',
          state: 'ok',
        });
      });

      it('a range list gives its range 1 at every tier', () => {
        const row = normalizePriceRow({
          productcode: 'BO75010001',
          currency: 'EUR',
          price_1: '2.1',
          price_1_conf: '2.4',
        })!;
        expect(
          pickPrice(row, {
            base: 'confidential',
            tier: 'box',
            expectedCurrency: 'EUR',
          }),
        ).toEqual({ cost: '2.1', base: '2.4', state: 'ok' });
      });

      it('gives no price for another currency, and names zero, empty and unparsed', () => {
        expect(pick({ currency: 'USD' }, 'confidential')).toEqual({
          cost: null,
          base: null,
          state: 'currency',
        });
        expect(pick({ price_box_conf: 0 }, 'confidential').state).toBe('zero');
        expect(pick({ price_box_conf: null }, 'confidential')).toEqual({
          cost: '3.06',
          base: null,
          state: 'empty',
        });
        expect(pick({ price_box_conf: 'n/a' }, 'confidential').state).toBe(
          'unparsed',
        );
        // A row without a currency is taken as the expected one.
        expect(pick({ currency: null }, 'confidential').state).toBe('ok');
      });

      it('stores every tier in the private detail, as decimal strings', () => {
        expect(priceDetail(normalizePriceRow(fixed())!)).toEqual({
          kind: 'fixed',
          type: 'FIXED',
          shop: 'B2B',
          outlet: false,
          pack_incr: '5',
          units_incr: '5',
          customer: { box: '3.06', pack: '3.213', unit: '3.213' },
          conf: { box: '3.4', pack: '3.57', unit: '3.57' },
          pvp_checked: true,
        });
        const range = priceDetail(
          normalizePriceRow({
            productcode: 'BO75010001',
            price_1: '2.1',
            price_2: '1.95',
            price_1_conf: '2.4',
            limit_1: '100',
          })!,
        );
        expect(range).toMatchObject({
          kind: 'range',
          limits: [100, null, null],
          customer: ['2.1', '1.95', null, null],
          conf: ['2.4', null, null, null],
        });
      });
    });
  });

  describe('stock row', () => {
    it('reads quantities, the incoming date and its quantity', () => {
      expect(
        normalizeStockRow({
          sku: 'CA64240402',
          description: 'DOGO PREMIUM',
          onhand: '120',
          incoming: '2027-01-15T00:00:00',
          state: 'A',
          canteco: 60,
          brand: 'Roly',
        }),
      ).toEqual({
        sku: 'CA64240402',
        onhand: 120,
        incoming: '2027-01-15',
        incoming_qty: 60,
        state: 'A',
        brand: 'roly',
      });
    });

    it('keeps what it cannot read as unknown, never as zero', () => {
      expect(
        normalizeStockRow({
          sku: 'A',
          onhand: 'many',
          incoming: '15/01/2027',
          canteco: -3,
        }),
      ).toEqual({
        sku: 'A',
        onhand: null,
        incoming: null,
        incoming_qty: null,
        state: null,
        brand: null,
      });
      expect(normalizeStockRow({ sku: 'A', onhand: 0 })!.onhand).toBe(0);
      expect(normalizeStockRow({ sku: '' })).toBeNull();
      expect(normalizeStockRow({ sku: 'X'.repeat(65) })).toBeNull();
    });
  });
});
