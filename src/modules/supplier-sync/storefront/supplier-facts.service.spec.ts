import { SupplierFactsService } from './supplier-facts.service';
import {
  careOf,
  CARE_TEXT_FIELD,
  cleanArticleCode,
  cleanLocale,
  codeSpellings,
  isOwnStoragePath,
  isUuid,
  modelText,
  parseSupplierRef,
  rangeOf,
  sizeChartOf,
  standardsOf,
  STANDARDS_EXTRA_FIELDS,
} from './supplier-storefront.views';
import {
  DRAFT_PRODUCT_ID,
  HANDMADE_PRODUCT_ID,
  memoryStorefront,
  OTHER_STORE_ID,
  OTHER_STORE_PRODUCT_ID,
  PRODUCT_ID,
  SECRET_MARKERS,
  SIBLING_PRODUCT_ID,
  STORE_ID,
  syntheticCatalogue,
  VARIANT_ID,
} from './testing/storefront-memory.mockspec';

/*
 * Supplier facts of a product page (PHASE7-DESIGN.md, sections 5.5 and 5.6)
 * against synthetic ledger rows. The real supplier has not been probed: the
 * field names of weight, pack size, care and standards are assumptions the
 * probe settles, and every field is simply absent when its data is.
 */

function setup() {
  const memory = memoryStorefront(syntheticCatalogue());
  return { ...memory, service: new SupplierFactsService(memory.prisma) };
}

describe('SupplierFactsService.facts', () => {
  it('maps the ledger rows of a product to the public facts', async () => {
    const { service } = setup();
    await expect(service.facts(STORE_ID, PRODUCT_ID)).resolves.toEqual({
      model_code: 'CA6502',
      brand: 'roly',
      composition: '100 % bomull',
      weight: { min: 160, max: 180.5 },
      pack_size: { min: 25, max: 50 },
      // Only the address inside our own storage; the supplier's is dropped.
      size_chart: ['/uploads/sizecharts/ca6502.png'],
      // Active variants only.
      variants: [{ variant_id: VARIANT_ID, article: 'CA6502-01-3' }],
      // Same family, another gender, in the catalogue and published here.
      versions: [
        {
          slug: 'jamaica-sv',
          title: 'Jamaica (sv)',
          gender: 'women',
          image_url: '/uploads/p/jamaica.jpg',
        },
      ],
    });
  });

  it('texts and sibling titles follow the request locale, then the primary locale', async () => {
    const { service } = setup();
    const en = await service.facts(STORE_ID, PRODUCT_ID, 'en');
    expect(en?.composition).toBe('100 % cotton');
    expect(en?.versions[0]).toMatchObject({
      slug: 'jamaica-en',
      title: 'Jamaica (en)',
    });
    // German has no supplier text: English is the fallback for texts, the
    // store's primary locale for the shop's own titles.
    const de = await service.facts(STORE_ID, PRODUCT_ID, 'de');
    expect(de?.composition).toBe('100 % cotton');
    expect(de?.versions[0].slug).toBe('jamaica-sv');
  });

  it('holds no cost, no stock, no login and no raw payload', async () => {
    const { service } = setup();
    const answer = await service.facts(STORE_ID, PRODUCT_ID);
    const text = JSON.stringify(answer);
    for (const marker of SECRET_MARKERS) expect(text).not.toContain(marker);
    expect(text).not.toMatch(/cost|stock|credential|supplier\.example|"raw"/i);
    expect(Object.keys(answer!).sort()).toEqual([
      'brand',
      'composition',
      'model_code',
      'pack_size',
      'size_chart',
      'variants',
      'versions',
      'weight',
    ]);
  });

  it('the supplier note is not published as care text before the probe', async () => {
    const { service, tables } = setup();
    // The ledger row does carry `observations` in both languages.
    expect(JSON.stringify(tables.supplierModel[0].raw)).toContain('Tvätt 40');
    for (const locale of [undefined, 'sv', 'en', 'de']) {
      const answer = await service.facts(STORE_ID, PRODUCT_ID, locale);
      expect(answer).not.toBeNull();
      expect(answer).not.toHaveProperty('care');
      expect(JSON.stringify(answer)).not.toMatch(/Tvätt 40|Wash 40/);
    }
  });

  it('a field without data is absent, not empty', async () => {
    const { service, tables } = setup();
    const model = tables.supplierModel[0];
    model.origin = null;
    model.family = null;
    model.raw = {};
    for (const v of tables.supplierVariant) v.raw = {};
    await expect(service.facts(STORE_ID, PRODUCT_ID)).resolves.toEqual({
      model_code: 'CA6502',
      variants: [{ variant_id: VARIANT_ID, article: 'CA6502-01-3' }],
      versions: [],
    });
  });

  it('a shop product whose ledger row is missing still names its code and articles', async () => {
    const { service, tables, calls } = setup();
    tables.supplierModel = tables.supplierModel.filter(
      (m) => m.supplier_code !== 'CA6502',
    );
    await expect(service.facts(STORE_ID, PRODUCT_ID)).resolves.toEqual({
      model_code: 'CA6502',
      variants: [{ variant_id: VARIANT_ID, article: 'CA6502-01-3' }],
      versions: [],
    });
    expect(calls).toEqual([
      'store.findUnique',
      'product.findFirst',
      'supplierConnection.findFirst',
      'supplierModel.findFirst',
    ]);
  });

  describe('other versions', () => {
    it('none without a family', async () => {
      const { service, tables } = setup();
      tables.supplierModel[0].family = '  ';
      const answer = await service.facts(STORE_ID, PRODUCT_ID);
      expect(answer?.versions).toEqual([]);
    });

    it('the sibling page lists this model back', async () => {
      const { service } = setup();
      const answer = await service.facts(STORE_ID, SIBLING_PRODUCT_ID);
      expect(answer?.model_code).toBe('CA6627');
      // CA6502 and CA6503 are both "men"; only CA6502 has a published product.
      expect(answer?.versions.map((v) => [v.slug, v.gender])).toEqual([
        ['beagle-sv', 'men'],
      ]);
    });

    it('never a draft, a model gone from the catalogue, the same gender or another store', async () => {
      const { service } = setup();
      const answer = await service.facts(STORE_ID, PRODUCT_ID);
      const slugs = answer!.versions.map((v) => v.slug);
      expect(slugs).toEqual(['jamaica-sv']);
      expect(JSON.stringify(answer)).not.toMatch(/draft|other-store/);
    });
  });

  describe('everything that is not a supplier product of this store answers null', () => {
    it.each([
      ['a draft', DRAFT_PRODUCT_ID],
      ['a hand-made product (no supplier reference)', HANDMADE_PRODUCT_ID],
      ["another store's product", OTHER_STORE_PRODUCT_ID],
      ['an unknown id', '99999999-9999-4999-8999-999999999999'],
    ])('%s', async (_name, id) => {
      const { service } = setup();
      await expect(service.facts(STORE_ID, id)).resolves.toBeNull();
    });

    it('this store’s product asked through the other store', async () => {
      const { service } = setup();
      await expect(
        service.facts(OTHER_STORE_ID, PRODUCT_ID),
      ).resolves.toBeNull();
    });

    it('a product of a connector the store has no connection for', async () => {
      const { service, tables } = setup();
      tables.product[0].external_ref = 'sup:other:model:CA6502';
      await expect(service.facts(STORE_ID, PRODUCT_ID)).resolves.toBeNull();
    });

    it('a store that is not active or does not exist', async () => {
      const { service, tables } = setup();
      await expect(service.facts('nope', PRODUCT_ID)).resolves.toBeNull();
      tables.store[0].is_active = false;
      await expect(service.facts(STORE_ID, PRODUCT_ID)).resolves.toBeNull();
    });

    it('an id that is not a uuid, before any read', async () => {
      const { service, calls } = setup();
      for (const bad of ['', 'abc', "1' OR '1'='1", 42, null, undefined, {}]) {
        await expect(service.facts(STORE_ID, bad)).resolves.toBeNull();
      }
      expect(calls).toEqual([]);
    });
  });

  it('makes seven client calls at most and never writes', async () => {
    const { service, calls } = setup();
    await service.facts(STORE_ID, PRODUCT_ID);
    expect(calls).toEqual([
      'store.findUnique',
      'product.findFirst',
      'supplierConnection.findFirst',
      'supplierModel.findFirst',
      'supplierVariant.findMany',
      'supplierModel.findMany',
      'product.findMany',
    ]);
  });

  it('article numbers of another connector are left out', async () => {
    const { service, tables } = setup();
    tables.productVariant[0].external_ref = 'sup:other:variant:X-1';
    const answer = await service.facts(STORE_ID, PRODUCT_ID);
    expect(answer?.variants).toEqual([]);
  });
});

describe('pure helpers of the public answers', () => {
  it('cleanArticleCode: 2 to 64 of letters, digits, dot, dash, underscore', () => {
    expect(cleanArticleCode(' CA6502-01.3_x ')).toBe('CA6502-01.3_x');
    expect(cleanArticleCode('A')).toBeNull();
    expect(cleanArticleCode('a b')).toBeNull();
    expect(cleanArticleCode('a/b')).toBeNull();
    expect(cleanArticleCode('x'.repeat(64))).toBe('x'.repeat(64));
    expect(cleanArticleCode('x'.repeat(65))).toBeNull();
    expect(cleanArticleCode(12)).toBeNull();
  });

  it('codeSpellings: as typed, upper case, lower case, without repeats', () => {
    expect(codeSpellings('CA6502')).toEqual(['CA6502', 'ca6502']);
    expect(codeSpellings('ca6502')).toEqual(['ca6502', 'CA6502']);
    expect(codeSpellings('Ca6502-x')).toEqual([
      'Ca6502-x',
      'CA6502-X',
      'ca6502-x',
    ]);
    // Nothing to fold: one spelling, so one value in the IN list.
    expect(codeSpellings('1234-01')).toEqual(['1234-01']);
  });

  it('care: no field is read until the probe names one; the seam takes a name', () => {
    const raw = {
      text: {
        sv: { observations: 'Tvätt 40' },
        en: { observations: 'Wash 40' },
      },
    };
    expect(CARE_TEXT_FIELD).toBeNull();
    expect(careOf(raw, 'sv')).toBeNull();
    expect(careOf(raw, 'sv', 'observations')).toBe('Tvätt 40');
    expect(careOf(raw, 'de', 'observations')).toBe('Wash 40');
    expect(careOf({}, 'sv', 'observations')).toBeNull();
  });

  it('cleanLocale and isUuid', () => {
    expect(cleanLocale('SV')).toBe('sv');
    expect(cleanLocale('en-gb')).toBe('en-gb');
    expect(cleanLocale('english')).toBeNull();
    expect(cleanLocale(undefined)).toBeNull();
    expect(isUuid('11111111-1111-4111-8111-111111111111')).toBe(true);
    expect(isUuid('11111111')).toBe(false);
  });

  it('parseSupplierRef reads the two reference kinds and nothing else', () => {
    expect(parseSupplierRef('sup:roly:model:CA6502', 'model')).toEqual({
      connector: 'roly',
      code: 'CA6502',
    });
    expect(parseSupplierRef('sup:roly:variant:CA6502-01-3', 'variant')).toEqual(
      { connector: 'roly', code: 'CA6502-01-3' },
    );
    expect(parseSupplierRef('sup:roly:variant:X', 'model')).toBeNull();
    expect(parseSupplierRef('wc:123', 'model')).toBeNull();
    expect(parseSupplierRef(null, 'model')).toBeNull();
  });

  it('modelText: request locale, its base language, English, then any language', () => {
    const raw = {
      text: {
        es: { composition: 'algodón' },
        en: { composition: 'cotton', observations: '' },
        sv: { composition: ' bomull ' },
      },
    };
    expect(modelText(raw, 'composition', 'sv')).toBe('bomull');
    expect(modelText(raw, 'composition', 'sv-fi')).toBe('bomull');
    expect(modelText(raw, 'composition', 'de')).toBe('cotton');
    expect(
      modelText({ text: { es: { composition: 'x' } } }, 'composition', 'de'),
    ).toBe('x');
    expect(modelText(raw, 'observations', 'en')).toBeNull();
    expect(modelText(raw, 'composition', '__proto__')).toBe('cotton');
    expect(modelText(null, 'composition', 'sv')).toBeNull();
    expect(modelText({ text: 'x' }, 'composition', 'sv')).toBeNull();
  });

  it('rangeOf: positive numbers only, a decimal comma is read', () => {
    expect(rangeOf([{ weight: 160 }, { weight: '180,5' }], 'weight')).toEqual({
      min: 160,
      max: 180.5,
    });
    expect(
      rangeOf([{ weight: 0 }, { weight: 'n/a' }, {}, null], 'weight'),
    ).toBe(null);
    expect(rangeOf([], 'weight')).toBeNull();
  });

  it('size chart: only paths of our own storage', () => {
    expect(isOwnStoragePath('/uploads/a/b.png')).toBe(true);
    expect(isOwnStoragePath('/uploads/../etc/passwd')).toBe(false);
    expect(isOwnStoragePath('https://supplier.example/a.png')).toBe(false);
    expect(isOwnStoragePath('//supplier.example/uploads/a.png')).toBe(false);
    expect(
      sizeChartOf({
        measure_images: ['/uploads/a.png', 'http://x/y.png', 7, null],
      }),
    ).toEqual(['/uploads/a.png']);
    expect(sizeChartOf({})).toEqual([]);
  });

  it('standards: no field is read until the probe names one', () => {
    expect(STANDARDS_EXTRA_FIELDS).toEqual([]);
    expect(standardsOf({ extra: { standards: ['OEKO-TEX'] } })).toEqual([]);
  });
});
