import { SupplierGoService } from './supplier-go.service';
import {
  memoryStorefront,
  OTHER_STORE_ID,
  STORE_ID,
  syntheticCatalogue,
  VARIANT_ID,
} from './testing/storefront-memory.mockspec';

/*
 * Article-number lookup (PHASE7-DESIGN.md, section 7) against synthetic
 * shop and ledger rows: a model code, a supplier article number, the
 * supplier's model id, the mpn or sku of a hand-made product, and everything
 * that must look like an unknown code.
 */

function setup() {
  const memory = memoryStorefront(syntheticCatalogue());
  return { ...memory, service: new SupplierGoService(memory.prisma) };
}

describe('SupplierGoService.find', () => {
  it('a model code answers the product slug in the store locale', async () => {
    const { service } = setup();
    await expect(service.find(STORE_ID, 'CA6502')).resolves.toEqual({
      slug: 'beagle-sv',
    });
  });

  it('the slug follows the request locale, then the primary locale', async () => {
    const { service } = setup();
    await expect(service.find(STORE_ID, 'CA6502', 'en')).resolves.toEqual({
      slug: 'beagle-en',
    });
    await expect(service.find(STORE_ID, 'CA6502', 'de')).resolves.toEqual({
      slug: 'beagle-sv',
    });
    // A locale of a broken shape is ignored, not an error.
    await expect(
      service.find(STORE_ID, 'CA6502', '../../etc'),
    ).resolves.toEqual({ slug: 'beagle-sv' });
  });

  it('a code typed in lower case or with spaces around it is found', async () => {
    const { service } = setup();
    await expect(service.find(STORE_ID, '  ca6502 ')).resolves.toEqual({
      slug: 'beagle-sv',
    });
  });

  it('an article number answers the product and its variant', async () => {
    const { service } = setup();
    await expect(service.find(STORE_ID, 'CA6502-01-3')).resolves.toEqual({
      slug: 'beagle-sv',
      variant_id: VARIANT_ID,
    });
  });

  it('a model id (the model code without its family letters) answers the product', async () => {
    const { service, calls } = setup();
    await expect(service.find(STORE_ID, '6502')).resolves.toEqual({
      slug: 'beagle-sv',
    });
    expect(calls).toEqual([
      'store.findUnique',
      'supplierConnection.findMany',
      'product.findFirst',
      'supplierVariant.findFirst',
      'supplierModel.findFirst',
      'product.findFirst',
    ]);
    await expect(service.find(STORE_ID, ' 6627 ', 'en')).resolves.toEqual({
      slug: 'jamaica-en',
    });
  });

  it('a model id stored with letters is found in either case', async () => {
    const { service, tables } = setup();
    tables.supplierModel[0].model_id = 'X6502';
    await expect(service.find(STORE_ID, 'x6502')).resolves.toEqual({
      slug: 'beagle-sv',
    });
    await expect(service.find(STORE_ID, '6502')).resolves.toBeNull();
  });

  it('a model id is looked up only when the code is no article number', async () => {
    const { service, calls } = setup();
    await service.find(STORE_ID, 'CA6502-01-3');
    expect(calls).not.toContain('supplierModel.findFirst');
  });

  it('an article number of an inactive variant answers the product only', async () => {
    const { service } = setup();
    await expect(service.find(STORE_ID, 'CA6502-02-3')).resolves.toEqual({
      slug: 'beagle-sv',
    });
  });

  it('lower, upper or mixed typing finds a code stored in either case', async () => {
    const { service, tables } = setup();
    // Stored upper case, typed lower case.
    await expect(service.find(STORE_ID, 'ca6502-01-3')).resolves.toEqual({
      slug: 'beagle-sv',
      variant_id: VARIANT_ID,
    });
    await expect(service.find(STORE_ID, 'hm-1001')).resolves.toEqual({
      slug: 'handmade-sv',
    });
    // Stored lower case, typed upper or mixed case.
    const handmade = tables.product.find((p) => p.mpn === 'HM-1001')!;
    handmade.sku = 'own-sku-7';
    await expect(service.find(STORE_ID, 'OWN-SKU-7')).resolves.toEqual({
      slug: 'handmade-sv',
    });
    await expect(service.find(STORE_ID, 'Own-Sku-7')).resolves.toEqual({
      slug: 'handmade-sv',
    });
    tables.product[0].external_ref = 'sup:roly:model:ca6502';
    await expect(service.find(STORE_ID, 'CA6502')).resolves.toEqual({
      slug: 'beagle-sv',
    });
    // The other store's codes stay its own in every spelling.
    await expect(service.find(STORE_ID, 'ca7000')).resolves.toBeNull();
    await expect(service.find(STORE_ID, 'other-mpn-1')).resolves.toBeNull();
  });

  it('the spellings are one IN list per lookup, not one read per spelling', async () => {
    const { service, calls } = setup();
    await service.find(STORE_ID, 'Zz0000');
    expect(calls).toEqual([
      'store.findUnique',
      'supplierConnection.findMany',
      'product.findFirst',
      'supplierVariant.findFirst',
      'supplierModel.findFirst',
      'product.findFirst',
    ]);
  });

  it('a hand-made product is found by its mpn or its sku', async () => {
    const { service } = setup();
    await expect(service.find(STORE_ID, 'HM-1001')).resolves.toEqual({
      slug: 'handmade-sv',
    });
    await expect(service.find(STORE_ID, 'own-sku-7')).resolves.toEqual({
      slug: 'handmade-sv',
    });
  });

  it('a store without a connection still finds hand-made products, in three reads', async () => {
    const { service, calls, tables } = setup();
    tables.supplierConnection.length = 0;
    await expect(service.find(STORE_ID, 'HM-1001')).resolves.toEqual({
      slug: 'handmade-sv',
    });
    expect(calls).toEqual([
      'store.findUnique',
      'supplierConnection.findMany',
      'product.findFirst',
    ]);
  });

  describe('everything that is not a public product of this store answers null', () => {
    it.each([
      ['a draft, by its model code', 'CA9999'],
      ['a draft, by its mpn', 'DRAFT-MPN-1'],
      ["another store's model code", 'CA7000'],
      ["another store's article number", 'CA7000-01-1'],
      ["another store's mpn", 'OTHER-MPN-1'],
      ['an article the ledger knows and the shop does not', 'CA8888-01-1'],
      ['a draft, by its model id', '9999'],
      ['a model id the ledger knows and the shop does not', '6503'],
      ['a model gone from the catalogue without a product', '6700'],
      ["another store's model id", '7000'],
      ['an unknown code', 'ZZ0000'],
    ])('%s', async (_name, code) => {
      const { service } = setup();
      await expect(service.find(STORE_ID, code)).resolves.toBeNull();
    });

    it('the other store finds its own code, not this store’s', async () => {
      const { service } = setup();
      await expect(service.find(OTHER_STORE_ID, 'CA7000')).resolves.toEqual({
        slug: 'other-store-sv',
      });
      await expect(service.find(OTHER_STORE_ID, 'CA6502')).resolves.toBeNull();
      await expect(
        service.find(OTHER_STORE_ID, 'CA6502-01-3'),
      ).resolves.toBeNull();
      await expect(service.find(OTHER_STORE_ID, 'HM-1001')).resolves.toBeNull();
      await expect(service.find(OTHER_STORE_ID, '7000')).resolves.toEqual({
        slug: 'other-store-sv',
      });
      await expect(service.find(OTHER_STORE_ID, '6502')).resolves.toBeNull();
    });

    it('a store that is not active, has no creator or does not exist', async () => {
      const { service, tables } = setup();
      await expect(service.find('no-such-store', 'CA6502')).resolves.toBeNull();
      tables.store[0].is_active = false;
      await expect(service.find(STORE_ID, 'CA6502')).resolves.toBeNull();
      tables.store[0].is_active = true;
      tables.store[0].creator_id = null;
      await expect(service.find(STORE_ID, 'CA6502')).resolves.toBeNull();
    });

    it('a product without a slug, by model code or article number, without a further lookup', async () => {
      const { service, tables, calls } = setup();
      tables.product[0].translations = [];
      await expect(service.find(STORE_ID, 'CA6502')).resolves.toBeNull();
      calls.length = 0;
      await expect(service.find(STORE_ID, 'CA6502-01-3')).resolves.toBeNull();
      expect(calls).toEqual([
        'store.findUnique',
        'supplierConnection.findMany',
        'product.findFirst',
        'supplierVariant.findFirst',
        'product.findFirst',
      ]);
    });
  });

  it('a code of the wrong shape is refused before any read', async () => {
    const { service, calls } = setup();
    for (const bad of [
      '',
      ' ',
      'A',
      'x'.repeat(65),
      'CA 6502',
      'CA6502%',
      "CA6502'--",
      '../CA6502',
      'sup:roly:model:CA6502',
      'ÅÄÖ123',
      undefined,
      null,
      42,
      ['CA6502'],
      { code: 'CA6502' },
    ]) {
      await expect(service.find(STORE_ID, bad)).resolves.toBeNull();
    }
    expect(calls).toEqual([]);
  });

  it('never needs more than seven client calls and never writes', async () => {
    for (const code of [
      'CA6502',
      'ca6502',
      'CA6502-01-3',
      'CA6502-02-3',
      'CA8888-01-1',
      'HM-1001',
      'ZZ0000',
      'CA9999',
      '6502',
      '6503',
      '9999',
    ]) {
      const { service, calls } = setup();
      await service.find(STORE_ID, code);
      expect([code, calls.length <= 7]).toEqual([code, true]);
      // The memory double throws on anything that is not a find.
      expect(calls.every((c) => /\.find(Unique|First|Many)$/.test(c))).toBe(
        true,
      );
    }
    // An article number: store, connections, model miss, ledger hit, product
    // miss, then the plain lookup.
    const article = setup();
    await article.service.find(STORE_ID, 'CA8888-01-1');
    expect(article.calls).toEqual([
      'store.findUnique',
      'supplierConnection.findMany',
      'product.findFirst',
      'supplierVariant.findFirst',
      'product.findFirst',
      'product.findFirst',
    ]);
    // The longest path, a model id the ledger knows and the shop does not:
    // one more read for the model, then its product, then the plain lookup.
    const { service, calls } = setup();
    await service.find(STORE_ID, '6503');
    expect(calls).toEqual([
      'store.findUnique',
      'supplierConnection.findMany',
      'product.findFirst',
      'supplierVariant.findFirst',
      'supplierModel.findFirst',
      'product.findFirst',
      'product.findFirst',
    ]);
  });

  it('the answer holds the slug and the variant id only', async () => {
    const { service } = setup();
    const answer = await service.find(STORE_ID, 'CA6502-01-3');
    expect(Object.keys(answer!).sort()).toEqual(['slug', 'variant_id']);
  });
});
