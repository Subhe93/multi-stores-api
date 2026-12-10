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
  weightOf,
} from './supplier-storefront.views';
import {
  DRAFT_PRODUCT_ID,
  HANDMADE_PRODUCT_ID,
  memoryStorefront,
  CONNECTION_ID,
  OTHER_STORE_ID,
  OTHER_STORE_PRODUCT_ID,
  PRODUCT_ID,
  SECRET_MARKERS,
  SIBLING_PRODUCT_ID,
  STORE_ID,
  syntheticCatalogue,
  VARIANT_ID,
  withSiblingKeys,
} from './testing/storefront-memory.mockspec';

/*
 * Supplier facts of a product page (PHASE7-DESIGN.md, sections 5.5 and 5.6;
 * WSCLIENTS-CONNECTOR-DESIGN.md, section 3.6) against synthetic ledger rows
 * that carry the documented fields: weight with its unit, pieces per pack
 * and per box, the smallest quantity and its step. Every field is simply
 * absent when its data is.
 */

function setup(siblings = false) {
  const tables = syntheticCatalogue();
  const memory = memoryStorefront(siblings ? withSiblingKeys(tables) : tables);
  return { ...memory, service: new SupplierFactsService(memory.prisma) };
}

describe('SupplierFactsService.facts', () => {
  it('maps the ledger rows of a product to the public facts', async () => {
    const { service } = setup();
    await expect(service.facts(STORE_ID, PRODUCT_ID)).resolves.toEqual({
      model_code: 'CA6502',
      // The supplier's own id of the model (the code without its family).
      model_id: '6502',
      brand: 'roly',
      composition: '100 % bomull',
      // Weight of one piece, with the unit every variant names.
      weight: { min: 0.16, max: 0.18 },
      weight_unit: 'kg',
      pack_units: { min: 5, max: 10 },
      // The earlier name of pack_units.
      pack_size: { min: 5, max: 10 },
      box_units: { min: 25, max: 50 },
      min_qty: { min: 1, max: 1 },
      step_qty: { min: 1, max: 1 },
      // Only the address inside our own storage; the supplier's is dropped.
      size_chart: ['/uploads/sizecharts/ca6502.png'],
      // Active variants only.
      variants: [{ variant_id: VARIANT_ID, article: 'CA6502-01-3' }],
      // No documented field links the versions of a design.
      versions: [],
    });
  });

  it('the model id is left out when it says the same as the model code', async () => {
    const { service, tables } = setup();
    for (const id of ['CA6502', ' CA6502 ', '', '  ', null]) {
      tables.supplierModel[0].model_id = id;
      const answer = await service.facts(STORE_ID, PRODUCT_ID);
      expect(answer).not.toHaveProperty('model_id');
    }
  });

  it('a weight is published only with one unit on every variant that has one', async () => {
    const { service, tables } = setup();
    tables.supplierVariant[1].raw = { weight: '180', weight_unit: 'g' };
    const mixed = await service.facts(STORE_ID, PRODUCT_ID);
    expect(mixed).not.toHaveProperty('weight');
    expect(mixed).not.toHaveProperty('weight_unit');
    tables.supplierVariant[1].raw = { weight: '0.2' };
    expect(await service.facts(STORE_ID, PRODUCT_ID)).not.toHaveProperty(
      'weight',
    );
    // A variant without a weight does not hide the weight of the others.
    tables.supplierVariant[1].raw = { weight_unit: 'g' };
    expect(await service.facts(STORE_ID, PRODUCT_ID)).toMatchObject({
      weight: { min: 0.16, max: 0.16 },
      weight_unit: 'kg',
    });
  });

  it('texts and sibling titles follow the request locale, then the primary locale', async () => {
    const { service } = setup(true);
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
    expect(text).not.toMatch(
      /cost|price|stock|credential|supplier\.example|"raw"/i,
    );
    expect(Object.keys(answer!).sort()).toEqual([
      'box_units',
      'brand',
      'composition',
      'min_qty',
      'model_code',
      'model_id',
      'pack_size',
      'pack_units',
      'size_chart',
      'step_qty',
      'variants',
      'versions',
      'weight',
      'weight_unit',
    ]);
    // With "other versions" the same holds.
    const linked = await setup(true).service.facts(STORE_ID, PRODUCT_ID);
    const linkedText = JSON.stringify(linked);
    for (const marker of SECRET_MARKERS) {
      expect(linkedText).not.toContain(marker);
    }
    expect(linkedText).not.toMatch(/cost|price|stock|credential|"raw"/i);
  });

  it('the supplier note ("comments on the product") is not published as care text', async () => {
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
    model.model_id = null;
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
    it('none while the ledger has no sibling key (every model today), and no read for them', async () => {
      const { service, calls } = setup();
      const answer = await service.facts(STORE_ID, PRODUCT_ID);
      expect(answer?.versions).toEqual([]);
      expect(calls).not.toContain('supplierModel.findMany');
      expect(calls).not.toContain('product.findMany');
    });

    it('none with a blank key, and the product family is not a link', async () => {
      const { service, tables, calls } = setup();
      // Every model of the catalogue has the same family.
      expect(new Set(tables.supplierModel.map((m) => m.family)).size).toBe(1);
      tables.supplierModel[0].sibling_key = '  ';
      const answer = await service.facts(STORE_ID, PRODUCT_ID);
      expect(answer?.versions).toEqual([]);
      expect(calls).not.toContain('supplierModel.findMany');
    });

    it('with a key: another gender, in the catalogue and published here', async () => {
      const { service } = setup(true);
      const answer = await service.facts(STORE_ID, PRODUCT_ID);
      expect(answer?.versions).toEqual([
        {
          slug: 'jamaica-sv',
          title: 'Jamaica (sv)',
          gender: 'women',
          image_url: '/uploads/p/jamaica.jpg',
        },
      ]);
    });

    it('the name of the gender is the supplier text when the ledger has one', async () => {
      const { service, tables } = setup(true);
      tables.supplierModel[1].gender = '2';
      tables.supplierModel[1].raw = {
        text: { sv: { gender: 'Dam' }, en: { gender: 'Woman' } },
      };
      const sv = await service.facts(STORE_ID, PRODUCT_ID);
      expect(sv?.versions[0].gender).toBe('Dam');
      const en = await service.facts(STORE_ID, PRODUCT_ID, 'en');
      expect(en?.versions[0].gender).toBe('Woman');
    });

    it('the sibling page lists this model back', async () => {
      const { service } = setup(true);
      const answer = await service.facts(STORE_ID, SIBLING_PRODUCT_ID);
      expect(answer?.model_code).toBe('CA6627');
      // CA6502 and CA6503 are both "men"; only CA6502 has a published product.
      expect(answer?.versions.map((v) => [v.slug, v.gender])).toEqual([
        ['beagle-sv', 'men'],
      ]);
    });

    it('never a draft, a model gone from the catalogue, the same gender or another store', async () => {
      const { service } = setup(true);
      const answer = await service.facts(STORE_ID, PRODUCT_ID);
      const slugs = answer!.versions.map((v) => v.slug);
      expect(slugs).toEqual(['jamaica-sv']);
      expect(JSON.stringify(answer)).not.toMatch(/draft|other-store/);
    });

    it('a model with another key is not a version', async () => {
      const { service, tables } = setup(true);
      tables.supplierModel[1].sibling_key = 'ANOTHER-DESIGN';
      const answer = await service.facts(STORE_ID, PRODUCT_ID);
      expect(answer?.versions).toEqual([]);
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

  it('makes six client calls today, eight at most, and never writes', async () => {
    const today = setup();
    await today.service.facts(STORE_ID, PRODUCT_ID);
    expect(today.calls).toEqual([
      'store.findUnique',
      'product.findFirst',
      'supplierConnection.findFirst',
      'supplierModel.findFirst',
      'supplierVariant.findMany',
      // Phase 4: the stock stamp, for a product with synced variants.
      'supplierSyncSchedule.findFirst',
    ]);
    const { service, calls } = setup(true);
    await service.facts(STORE_ID, PRODUCT_ID);
    expect(calls).toEqual([
      'store.findUnique',
      'product.findFirst',
      'supplierConnection.findFirst',
      'supplierModel.findFirst',
      'supplierVariant.findMany',
      'supplierModel.findMany',
      'product.findMany',
      'supplierSyncSchedule.findFirst',
    ]);
  });

  it('a product without a synced variant does not read the stock stamp', async () => {
    const { service, tables, calls } = setup();
    tables.productVariant[0].external_ref = 'sup:other:variant:X-1';
    const answer = await service.facts(STORE_ID, PRODUCT_ID);
    expect(answer).not.toHaveProperty('stock');
    expect(calls).not.toContain('supplierSyncSchedule.findFirst');
  });

  describe('the stock block (PHASE4-DESIGN 3.7, T-U15)', () => {
    const H = 3_600_000;
    function withStock(settings: Record<string, unknown> = {}, hoursAgo = 10) {
      const memory = setup();
      memory.tables.supplierSyncSchedule = [
        {
          id: 'sched-1',
          connection_id: CONNECTION_ID,
          store_id: STORE_ID,
          kind: 'STOCK',
          last_ok_at: new Date(Date.now() - hoursAgo * H),
          settings,
        },
        // Another connection's row is never read.
        {
          id: 'sched-2',
          connection_id: 'conn-2',
          store_id: OTHER_STORE_ID,
          kind: 'STOCK',
          last_ok_at: new Date(),
          settings: {},
        },
      ];
      const v1 = memory.tables.supplierVariant[0];
      v1.variant_id = VARIANT_ID;
      v1.stock_qty = 7654321;
      v1.stock_detail = { MU: { onhand: 7654321, state: 'SECRET-STATE' } };
      v1.stock_absent_since = null;
      v1.stock_incoming_on = '2099-01-15';
      v1.stock_incoming_qty = 1200;
      return memory;
    }

    it('known flags, incoming and the stamp; never a quantity on hand', async () => {
      const { service } = withStock();
      const answer = await service.facts(STORE_ID, PRODUCT_ID);
      expect(answer?.stock).toEqual({
        checked_at: expect.any(String),
        stale: false,
        variants: {
          [VARIANT_ID]: {
            known: true,
            incoming: { date: '2099-01-15', qty: 1200 },
          },
        },
      });
      const text = JSON.stringify(answer);
      for (const marker of SECRET_MARKERS) expect(text).not.toContain(marker);
      expect(text).not.toMatch(
        /7654321|SECRET-STATE|onhand|stock_qty|stock_detail|cost|price|"MU"/,
      );
    });

    it('stale at read time after stale_after_h', async () => {
      const { service } = withStock({ stale_after_h: 24 }, 25);
      expect((await service.facts(STORE_ID, PRODUCT_ID))?.stock?.stale).toBe(
        true,
      );
    });

    it('absent when publish is off or no stock run succeeded', async () => {
      const off = withStock({ publish: false });
      expect(await off.service.facts(STORE_ID, PRODUCT_ID)).not.toHaveProperty(
        'stock',
      );
      const never = withStock();
      never.tables.supplierSyncSchedule![0].last_ok_at = null;
      expect(
        await never.service.facts(STORE_ID, PRODUCT_ID),
      ).not.toHaveProperty('stock');
    });

    it('a variant the ledger does not know is unknown', async () => {
      const { service, tables } = withStock();
      tables.supplierVariant[0].variant_id = null;
      const answer = await service.facts(STORE_ID, PRODUCT_ID);
      expect(answer?.stock?.variants[VARIANT_ID]).toEqual({ known: false });
    });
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

  it('care: no documented field holds it, so none is read; the seam takes a name', () => {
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

  it('weightOf: a range with its unit, or nothing', () => {
    expect(
      weightOf([
        { weight: '0.15', weight_unit: 'kg' },
        { weight: 0.2, weight_unit: 'KG' },
        { weight_unit: 'g' },
        { weight: 0, weight_unit: 'g' },
        null,
      ]),
    ).toEqual({ range: { min: 0.15, max: 0.2 }, unit: 'kg' });
    // Two units, no unit or a unit that is not a short word: nothing.
    expect(
      weightOf([
        { weight: 1, weight_unit: 'kg' },
        { weight: 1, weight_unit: 'g' },
      ]),
    ).toBeNull();
    expect(weightOf([{ weight: 1 }])).toBeNull();
    expect(weightOf([{ weight: 1, weight_unit: '<b>kg</b>' }])).toBeNull();
    expect(weightOf([{ weight: 1, weight_unit: 'kilograms' }])).toBeNull();
    expect(weightOf([{ weight: 1, weight_unit: 7 }])).toBeNull();
    expect(weightOf([])).toBeNull();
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

  it('standards: no documented field holds them, so none is read', () => {
    expect(STANDARDS_EXTRA_FIELDS).toEqual([]);
    expect(standardsOf({ extra: { standards: ['OEKO-TEX'] } })).toEqual([]);
  });
});
