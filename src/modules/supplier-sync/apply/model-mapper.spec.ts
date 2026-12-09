import {
  BRAND_MAX,
  DESCRIPTION_SOURCE_MAX,
  MAX_GALLERY_IMAGES,
  MPN_MAX,
  TITLE_MAX,
} from './apply.constants';
import { NO_MODEL_PRICE, type ModelPrice } from './apply.types';
import { CollectionRules } from './collection-rules';
import {
  brandOf,
  galleryUrls,
  isPresent,
  mapProductCreate,
  mapTextCreate,
  mapVariantCreate,
  mpnOf,
  optionNamesOf,
  wantsActive,
} from './model-mapper';
import { ModelPlanner } from './model-planner';
import { buildOptionValues } from './option-builder';
import {
  deepKeys,
  fourVariants,
  LANG,
  makeIndex,
  makeModel,
  makeSettings,
  makeVariant,
  planInput,
  READ_ID,
} from './planner-fixtures.mockspec';
import {
  buildDescription,
  buildSlugBase,
  buildTitle,
  escapeHtml,
  safeLine,
  safeLines,
} from './text';

// T-U1: the mapping tables of PHASE2-DESIGN section 3.

const NUL = String.fromCharCode(0);
const BELL = String.fromCharCode(7);
const RLO = String.fromCharCode(0x202e);
const ZWSP = String.fromCharCode(0x200b);
const LONE_SURROGATE = String.fromCharCode(0xd800);

const textOf = (over: Record<string, unknown>) =>
  makeModel({ raw: { text: { [LANG]: over } } });

describe('model mapper: product (3.1)', () => {
  const settings = makeSettings();
  const model = makeModel();

  it('maps every column of a first import', () => {
    const out = mapProductCreate({
      model,
      settings,
      price: NO_MODEL_PRICE,
      option_config: [],
      primary_creator_category_id: 'col-1',
    });
    expect(out).toEqual({
      external_ref: 'sup:roly:model:CA6554',
      category_id: 'platform-cat-1',
      product_type: 'TRADITIONAL',
      base_price: '0',
      track_inventory: true,
      brand: 'Roly',
      mpn: 'CA6554',
      variant_option_config: [],
      status: 'DRAFT',
      primary_creator_category_id: 'col-1',
    });
  });

  it('takes the base price of the resolver only when the model is priced', () => {
    const priced: ModelPrice = {
      priced: true,
      base_price: '129.00',
      variants: new Map(),
    };
    const args = {
      model,
      settings,
      option_config: [],
      primary_creator_category_id: null,
    };
    expect(mapProductCreate({ ...args, price: priced }).base_price).toBe(
      '129.00',
    );
    expect(
      mapProductCreate({ ...args, price: { ...priced, priced: false } })
        .base_price,
    ).toBe('0');
  });

  it('names the brand of a known origin only, and bounds brand and mpn', () => {
    expect(brandOf(makeModel({ origin: 'stamina' }))).toBe('Stamina');
    expect(brandOf(makeModel({ origin: ' ROLY ' }))).toBe('Roly');
    expect(brandOf(makeModel({ origin: 'other' }))).toBeNull();
    expect(brandOf(makeModel({ origin: 'constructor' }))).toBeNull();
    expect(brandOf(makeModel({ origin: null }))).toBeNull();
    expect(mpnOf(makeModel({ supplier_code: 'X'.repeat(90) }))!.length).toBe(
      MPN_MAX,
    );
    expect(brandOf(model)!.length).toBeLessThanOrEqual(BRAND_MAX);
  });
});

describe('model mapper: text (3.2, R5)', () => {
  const settings = makeSettings();

  it('builds the title from the model name and the family name', () => {
    expect(buildTitle(makeModel(), LANG)).toBe('Beagle T-Shirt');
    // The family is not repeated when the name holds it already.
    expect(
      buildTitle(
        textOf({ title_src: 'BEAGLE T-SHIRT', family: 'T-shirt' }),
        LANG,
      ),
    ).toBe('Beagle T-Shirt');
    expect(buildTitle(textOf({ title_src: 'BEAGLE' }), LANG)).toBe('Beagle');
    // A family that already has small letters is kept as sent.
    expect(
      buildTitle(textOf({ title_src: 'ROCK', family: 'Polo shirts' }), LANG),
    ).toBe('Rock Polo shirts');
  });

  it('has no title without a model name in the language', () => {
    expect(buildTitle(makeModel(), 'sv-SE')).toBeNull();
    expect(buildTitle(textOf({ title_src: 'NULL' }), LANG)).toBeNull();
    expect(buildTitle(textOf({ title_src: '   ' }), LANG)).toBeNull();
    expect(buildTitle(textOf({ title_src: 42 }), LANG)).toBe('42');
    expect(
      mapTextCreate(makeModel(), makeSettings({ text_lang: 'sv-SE' })),
    ).toBeNull();
  });

  it('caps the title at the column length', () => {
    const title = buildTitle(
      textOf({ title_src: 'A'.repeat(400), family: 'B'.repeat(400) }),
      LANG,
    )!;
    expect(title.length).toBeLessThanOrEqual(TITLE_MAX);
  });

  it('removes control, bidi and zero-width characters and lone surrogates', () => {
    const dirty = `BEA${NUL}G${BELL}LE${RLO}${ZWSP}${LONE_SURROGATE}`;
    expect(buildTitle(textOf({ title_src: dirty }), LANG)).toBe('Beagle');
    expect(safeLine(`a${NUL}b`)).toBe('ab');
    const html = buildDescription(
      textOf({
        description: `one${NUL}\ntwo${LONE_SURROGATE}`,
        composition: `x${NUL}y`,
      }),
      LANG,
      'sv',
    );
    expect(html).toBe(
      '<p>one</p><p>two</p><p><strong>Material:</strong> xy</p>',
    );
    for (const ch of [NUL, BELL, RLO, ZWSP, LONE_SURROGATE]) {
      expect(html.includes(ch)).toBe(false);
    }
  });

  it('escapes every markup character of the description', () => {
    const html = buildDescription(
      textOf({
        description:
          '<script>alert("x")</script>\r\n<img src=x onerror=alert(1)> &amp; \'q\'',
        composition: '<b>50% cotton</b> & 50% "poly"',
      }),
      LANG,
      'en',
    );
    expect(html).toBe(
      '<p>&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;</p>' +
        '<p>&lt;img src=x onerror=alert(1)&gt; &amp;amp; &#39;q&#39;</p>' +
        '<p><strong>Composition:</strong> &lt;b&gt;50% cotton&lt;/b&gt; &amp; 50% &quot;poly&quot;</p>',
    );
    // The only tags in the result are the ones this code writes.
    expect(html.replace(/<\/?(p|strong)>/g, '')).not.toMatch(/[<>]/);
    expect(escapeHtml(`<&>"'`)).toBe('&lt;&amp;&gt;&quot;&#39;');
  });

  it('reads at most the capped length of the source and drops empty text', () => {
    const lines = safeLines(
      'x'.repeat(DESCRIPTION_SOURCE_MAX + 500),
      DESCRIPTION_SOURCE_MAX,
    );
    expect(lines.join('').length).toBe(DESCRIPTION_SOURCE_MAX);
    expect(
      buildDescription(
        textOf({ description: 'NULL', composition: null }),
        LANG,
        'sv',
      ),
    ).toBe('');
    expect(buildDescription(textOf({}), LANG, 'sv')).toBe('');
  });

  it('builds the slug base from the name and the model code, in lower case', () => {
    expect(buildSlugBase(makeModel(), LANG, 'sv')).toBe('beagle-ca6554');
    expect(
      buildSlugBase(textOf({ title_src: 'ÄLG <b>Å</b>' }), LANG, 'sv'),
    ).toMatch(/^[a-z0-9-]+-ca6554$/);
    // Without a name the code alone is the base.
    expect(buildSlugBase(textOf({}), LANG, 'sv')).toBe('ca6554');
  });

  it('writes one translation in the primary locale', () => {
    expect(mapTextCreate(makeModel(), settings)).toEqual({
      locale: 'sv',
      title: 'Beagle T-Shirt',
      description:
        '<p>Short sleeve t-shirt.</p><p><strong>Material:</strong> 100% cotton</p>',
      slug_base: 'beagle-ca6554',
    });
  });
});

describe('model mapper: variants (3.3, 3.5)', () => {
  const settings = makeSettings();
  const variants = fourVariants();
  const names = optionNamesOf(variants, 'sv');
  const values = buildOptionValues({ variants, lang: LANG }).values;

  it('maps a variant with its reference and options', () => {
    const out = mapVariantCreate({
      variant: variants[0],
      settings,
      price: NO_MODEL_PRICE,
      names,
      values,
    });
    expect(out).toEqual({
      supplier_sku: 'CA6554101',
      external_ref: 'sup:roly:variant:CA6554101',
      options: { Färg: 'White', Storlek: 'S' },
      price_adjustment: '0',
      is_active: true,
      sync_deactivated: false,
      recreated: false,
    });
  });

  it('uses English option names for a locale without a table entry', () => {
    expect(optionNamesOf(variants, 'de-DE')).toEqual({
      color: 'Colour',
      size: 'Size',
    });
    expect(optionNamesOf(variants, 'sv-SE')).toEqual({
      color: 'Färg',
      size: 'Storlek',
    });
    expect(optionNamesOf([makeVariant(null, '1')], 'sv')).toEqual({
      color: null,
      size: 'Storlek',
    });
  });

  it('is active only at the supplier, not a left-out outlet item, not hidden', () => {
    const active = makeVariant('01', '1');
    expect(wantsActive(active, settings, NO_MODEL_PRICE)).toBe(true);
    expect(
      wantsActive(
        makeVariant('01', '1', { state: 'MISSING' }),
        settings,
        NO_MODEL_PRICE,
      ),
    ).toBe(false);
    const outlet = makeVariant('01', '1', { raw: { outlet: true } });
    expect(wantsActive(outlet, settings, NO_MODEL_PRICE)).toBe(false);
    expect(
      wantsActive(
        outlet,
        makeSettings({ exclude_outlet: false }),
        NO_MODEL_PRICE,
      ),
    ).toBe(true);
    // `uncatalog` is recorded and does not change the flag.
    expect(
      wantsActive(
        makeVariant('01', '1', { raw: { uncatalog: true } }),
        settings,
        NO_MODEL_PRICE,
      ),
    ).toBe(true);
    const hidden: ModelPrice = {
      priced: true,
      base_price: '10',
      variants: new Map([
        [active.supplier_sku, { price_adjustment: '0', hide: true }],
      ]),
    };
    expect(wantsActive(active, settings, hidden)).toBe(false);
  });

  it('counts a row another read saw last as missing (R2)', () => {
    expect(
      isPresent({ state: 'ACTIVE', last_seen_run_id: READ_ID }, settings),
    ).toBe(true);
    expect(
      isPresent({ state: 'ACTIVE', last_seen_run_id: 'older' }, settings),
    ).toBe(false);
    expect(
      isPresent({ state: 'ACTIVE', last_seen_run_id: null }, settings),
    ).toBe(false);
    expect(
      isPresent({ state: 'MISSING', last_seen_run_id: READ_ID }, settings),
    ).toBe(false);
  });

  it('creates an inactive variant with the import mark, and takes the adjustment at create', () => {
    const variant = makeVariant('01', '1', {
      state: 'MISSING',
      variant_id: 'gone',
    });
    const price: ModelPrice = {
      priced: true,
      base_price: '100',
      variants: new Map([
        [variant.supplier_sku, { price_adjustment: '12.50', hide: false }],
      ]),
    };
    const out = mapVariantCreate({ variant, settings, price, names, values });
    expect(out.is_active).toBe(false);
    expect(out.sync_deactivated).toBe(true);
    expect(out.recreated).toBe(true);
    expect(out.price_adjustment).toBe('12.50');
  });
});

describe('model mapper: images (7)', () => {
  it('keeps https addresses on a supplier media host, at most twelve', () => {
    const good = Array.from(
      { length: MAX_GALLERY_IMAGES + 3 },
      (_, i) => `https://static.gorfactory.es/img/${i}.jpg`,
    );
    const model = makeModel({
      raw: {
        images: [
          'http://static.gorfactory.es/a.jpg',
          'https://evil.example.com/a.jpg',
          'https://user:pw@static.gorfactory.es/a.jpg',
          good[0],
          ...good,
        ],
      },
    });
    const out = galleryUrls(model, makeSettings());
    expect(out.urls).toEqual(good.slice(0, MAX_GALLERY_IMAGES));
    expect(out.refused).toBe(3);
  });
});

describe('model mapper: a whole first import', () => {
  const planner = new ModelPlanner(new CollectionRules());
  const plan = planner.plan(
    planInput(
      { model: makeModel(), variants: fourVariants(), shop: null },
      makeSettings(),
      makeIndex({}, { 'brand:roly': 'col-roly' }),
    ),
  );

  it('never has a stock code or a cost key in any object it hands to the writer', () => {
    const keys = deepKeys(plan);
    for (const banned of [
      'sku',
      'cost_price',
      'cost_amount',
      'price_base_amount',
      'price_detail',
      'ean',
      'gtin',
      'stock_quantity',
      'compare_at_price',
      'weight',
    ]) {
      expect(keys.has(banned)).toBe(false);
    }
  });

  it('names no price in an issue or a snapshot', () => {
    const text = JSON.stringify([plan.issues, plan.preview]);
    expect(text).not.toMatch(/price|amount/i);
  });
});
