/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument -- in-memory Prisma fake rows are untyped in tests */
import { REBUILD_BATCH_SIZE, SearchIndexService } from './search-index.service';
import {
  emptyDb,
  fakePrisma,
  productRow,
  type FakeDb,
} from './testing/search-prisma.mockspec';

/**
 * rebuildStore against an in-memory Prisma (testing/search-prisma.mockspec.ts):
 * which products are read, which rows are written, and that everything is
 * scoped to the one store.
 */

const A = { id: 'store-a', creator_id: 'creator-a', store_type: 'INDEPENDENT' };
const B = { id: 'store-b', creator_id: 'creator-b', store_type: 'MARKETPLACE' };

function seed(): FakeDb {
  const db = emptyDb();
  db.stores.push(A, B);
  db.products.push(
    productRow('a1', 'creator-a', 'Mugg vit', {
      sku: 'MG-100',
      variants: [{ sku: 'MG-100-S', mpn: null, options: { Färg: 'Vit' } }],
      creator_categories: [{ creator_category_id: 'col-kok' }],
    }),
    productRow('a2', 'creator-a', 'Tröja', {
      creator_categories: [{ creator_category_id: 'tag-barn' }],
    }),
    productRow('a3-draft', 'creator-a', 'Hemligt utkast', { status: 'DRAFT' }),
    productRow('a4-archived', 'creator-a', 'Arkiverad', { status: 'ARCHIVED' }),
    productRow('b1', 'creator-b', 'Mugg blå'),
  );
  db.customProducts.push(
    {
      id: 'b-cp1',
      creator_id: 'creator-b',
      status: 'PUBLISHED',
      translations: [
        { locale: 'sv', title: 'Mugg med tryck', description: '' },
      ],
      creator_categories: [],
      selected_variants: [
        { variant: { options: { Färg: 'Röd' }, is_active: true } },
        { variant: { options: { Färg: 'Grön' }, is_active: false } },
      ],
      product: { brand: 'Basmärke', category_id: 'cat-1' },
    },
    {
      id: 'b-cp2-draft',
      creator_id: 'creator-b',
      status: 'DRAFT',
      translations: [{ locale: 'sv', title: 'Utkast', description: '' }],
      creator_categories: [],
      selected_variants: [],
      product: { brand: null, category_id: 'cat-1' },
    },
    {
      id: 'a-cp1',
      creator_id: 'creator-a',
      status: 'PUBLISHED',
      translations: [{ locale: 'sv', title: 'Återsåld', description: '' }],
      creator_categories: [],
      selected_variants: [],
      product: { brand: null, category_id: 'cat-1' },
    },
  );
  db.creatorCategories.push(
    {
      id: 'col-kok',
      creator_id: 'creator-a',
      is_active: true,
      visibility: 'PUBLIC',
      match_rule: 'MANUAL',
      match_tags: [],
      translations: [{ locale: 'sv', name: 'Kök' }],
    },
    {
      id: 'tag-barn',
      creator_id: 'creator-a',
      is_active: true,
      // A tag: an INTERNAL label, never a storefront page.
      visibility: 'INTERNAL',
      match_rule: 'MANUAL',
      match_tags: [],
      translations: [{ locale: 'sv', name: 'Internetikett' }],
    },
    {
      id: 'col-presenter',
      creator_id: 'creator-a',
      is_active: true,
      visibility: 'PUBLIC',
      match_rule: 'TAGS',
      match_tags: ['tag-barn'],
      translations: [{ locale: 'sv', name: 'Presenter' }],
    },
  );
  db.categoryTranslations.push({
    category_id: 'cat-1',
    locale: 'sv',
    name: 'Hem',
  });
  return db;
}

const docIds = (db: FakeDb, storeId: string) =>
  db.docs
    .filter((d) => d.store_id === storeId)
    .map((d) => `${d.kind}:${d.ref_id}`)
    .sort();

describe('SearchIndexService.rebuildStore', () => {
  it('indexes the PUBLISHED products of the one store and marks it READY', async () => {
    const db = seed();
    const service = new SearchIndexService(fakePrisma(db));
    const result = await service.rebuildStore('store-a');
    expect(result).toMatchObject({ outcome: 'built', docs: 2, changed: true });

    // Drafts and archived products never reach the index.
    expect(docIds(db, 'store-a')).toEqual(['p:a1', 'p:a2']);
    // Nothing of the other store was read or written.
    expect(docIds(db, 'store-b')).toEqual([]);
    for (const read of db.productReads) {
      expect(read.where).toEqual({
        creator_id: 'creator-a',
        status: 'PUBLISHED',
      });
    }
    // An INDEPENDENT store lists no custom products: they are not read.
    expect(db.productReads).toHaveLength(1);

    const a1 = db.docs.find((d) => d.ref_id === 'a1')!;
    expect(a1.title_tokens).toEqual(['mugg', 'vit']);
    expect(a1.codes).toEqual(['mg100', 'mg100s']);
    expect(a1.key_tokens).toEqual(
      expect.arrayContaining(['kok', 'farg', 'vit', 'hem']),
    );
    // A tag-rule collection names the products linked to its tag row; the
    // tag row itself is an INTERNAL label and gives no search word.
    const a2 = db.docs.find((d) => d.ref_id === 'a2')!;
    expect(a2.key_tokens).toContain('presenter');
    expect(a2.key_tokens).not.toContain('internetikett');
    expect(db.terms.some((t) => t.term === 'internetikett')).toBe(false);

    expect(db.states).toHaveLength(1);
    expect(db.states[0]).toMatchObject({
      store_id: 'store-a',
      status: 'READY',
      doc_version: 1,
      doc_count: 2,
      build_started_at: null,
      last_error: null,
    });
    expect(db.states[0].built_at).toBeInstanceOf(Date);
    expect(db.states[0].term_count).toBe(db.terms.length);
    expect(db.terms.every((t) => t.store_id === 'store-a')).toBe(true);
    expect(db.terms.find((t) => t.term === 'mugg')).toMatchObject({
      doc_count: 1,
      in_title: true,
    });
    expect(db.terms.find((t) => t.term === 'kok')).toMatchObject({
      in_title: false,
    });
  });

  it('an INTERNAL tag-rule collection names nothing either', async () => {
    const db = seed();
    db.creatorCategories.find((c) => c.id === 'col-presenter')!.visibility =
      'INTERNAL';
    await new SearchIndexService(fakePrisma(db)).rebuildStore('store-a');
    const a2 = db.docs.find((d) => d.ref_id === 'a2')!;
    expect(a2.key_tokens).not.toContain('presenter');
    expect(a2.key_tokens).not.toContain('internetikett');
  });

  it('indexes the supplier article number of a synced variant, never the reference', async () => {
    const db = seed();
    db.products.push(
      productRow('a5', 'creator-a', 'Pikétröja', {
        external_ref: 'sup:roly:model:PO6632',
        variants: [
          {
            sku: null,
            mpn: null,
            external_ref: 'sup:roly:variant:PO6632-01-02',
            options: { Färg: 'Vit' },
          },
          // Not a supplier reference: nothing is read from it.
          {
            sku: 'WV-10',
            mpn: null,
            external_ref: 'woo:example.com:variation:991177',
            options: { Färg: 'Svart' },
          },
        ],
      }),
    );
    await new SearchIndexService(fakePrisma(db)).rebuildStore('store-a');
    const a5 = db.docs.find((d) => d.ref_id === 'a5')!;
    expect(a5.codes).toEqual(['po6632', 'po66320102', 'wv10']);
    const everything = JSON.stringify(a5);
    expect(everything).not.toContain('roly');
    expect(everything).not.toContain('991177');
    expect(db.terms.some((t) => /^(sup|roly|woo)$/.test(t.term))).toBe(false);
  });

  it('a store that is not INDEPENDENT also gets its PUBLISHED custom products', async () => {
    const db = seed();
    const service = new SearchIndexService(fakePrisma(db));
    await service.rebuildStore('store-b');
    expect(docIds(db, 'store-b')).toEqual(['cp:b-cp1', 'p:b1']);
    expect(docIds(db, 'store-a')).toEqual([]);
    const cp = db.docs.find((d) => d.ref_id === 'b-cp1')!;
    // Only the active selected variants; brand of the base product.
    expect(cp.key_tokens).toEqual(expect.arrayContaining(['rod', 'basmarke']));
    expect(cp.key_tokens).not.toContain('gron');
    for (const read of db.productReads) {
      expect(read.where).toEqual({
        creator_id: 'creator-b',
        status: 'PUBLISHED',
      });
    }
  });

  it('every write names the store id', async () => {
    const db = seed();
    const service = new SearchIndexService(fakePrisma(db));
    await service.rebuildStore('store-a');
    await service.rebuildStore('store-b');
    db.products.find((p) => p.id === 'a1')!.status = 'DRAFT';
    await service.rebuildStore('store-a');
    expect(db.writes.length).toBeGreaterThan(5);
    for (const { op, args } of db.writes) {
      expect(op).toMatch(/^storeSearch(Doc|Term|State|Dirty)\./);
      const scoped =
        args.where?.store_id ??
        args.create?.store_id ??
        (args.data as { store_id?: string }[] | undefined)?.[0]?.store_id;
      expect(['store-a', 'store-b']).toContain(scoped);
      if (Array.isArray(args.data)) {
        expect(
          new Set(args.data.map((d: { store_id: string }) => d.store_id)).size,
        ).toBe(1);
      }
    }
  });

  it('a second pass without changes writes no document and keeps the version', async () => {
    const db = seed();
    const service = new SearchIndexService(fakePrisma(db));
    await service.rebuildStore('store-a');
    db.writes.length = 0;
    const again = await service.rebuildStore('store-a');
    expect(again).toMatchObject({ outcome: 'built', docs: 2, changed: false });
    expect(db.writes.filter((w) => w.op.startsWith('storeSearchDoc.'))).toEqual(
      [],
    );
    expect(
      db.writes.filter((w) => w.op.startsWith('storeSearchTerm.')),
    ).toEqual([]);
    expect(db.states[0].doc_version).toBe(1);
  });

  it('stores the store’s own spelling of a term, and a changed spelling is a change', async () => {
    const db = seed();
    const service = new SearchIndexService(fakePrisma(db));
    await service.rebuildStore('store-a');
    // "Tröja" folds to the term "troja"; the shopper is shown "tröja".
    expect(db.terms.find((t) => t.term === 'troja')).toMatchObject({
      display: 'tröja',
    });
    // Written like the term: nothing stored.
    expect(db.terms.find((t) => t.term === 'mugg')).toMatchObject({
      display: '',
    });
    // Same tokens, other spelling: no document changes, the term does.
    db.products.find((p) => p.id === 'a2')!.translations[0].title = 'Troja';
    const again = await service.rebuildStore('store-a');
    expect(again).toMatchObject({ outcome: 'built', changed: true });
    expect(db.terms.find((t) => t.term === 'troja')).toMatchObject({
      display: '',
    });
    expect(db.states[0].doc_version).toBe(2);
  });

  it('rewrites only the changed product and raises the version', async () => {
    const db = seed();
    const service = new SearchIndexService(fakePrisma(db));
    await service.rebuildStore('store-a');
    db.writes.length = 0;
    db.products.find((p) => p.id === 'a2')!.translations[0].title = 'Hoodie';
    const result = await service.rebuildStore('store-a');
    expect(result).toMatchObject({ outcome: 'built', changed: true });
    const docWrites = db.writes.filter((w) =>
      w.op.startsWith('storeSearchDoc.'),
    );
    expect(docWrites).toHaveLength(1);
    expect(docWrites[0]).toMatchObject({
      op: 'storeSearchDoc.updateMany',
      args: {
        where: { store_id: 'store-a', kind: 'p', ref_id: 'a2', locale: 'sv' },
      },
    });
    expect(db.docs.find((d) => d.ref_id === 'a2')!.title_tokens).toEqual([
      'hoodie',
    ]);
    expect(db.terms.some((t) => t.term === 'troja')).toBe(false);
    expect(db.terms.some((t) => t.term === 'hoodie')).toBe(true);
    expect(db.states[0].doc_version).toBe(2);
  });

  it('removes the rows of a product that is no longer PUBLISHED, in this store only', async () => {
    const db = seed();
    const service = new SearchIndexService(fakePrisma(db));
    await service.rebuildStore('store-a');
    await service.rebuildStore('store-b');
    db.products.find((p) => p.id === 'a1')!.status = 'DRAFT';
    await service.rebuildStore('store-a');
    expect(docIds(db, 'store-a')).toEqual(['p:a2']);
    expect(docIds(db, 'store-b')).toEqual(['cp:b-cp1', 'p:b1']);
    // "mugg" is still a word of store B.
    expect(
      db.terms.filter((t) => t.term === 'mugg').map((t) => t.store_id),
    ).toEqual(['store-b']);
  });

  it('reads in batches of REBUILD_BATCH_SIZE', async () => {
    const db = seed();
    for (let i = 0; i < REBUILD_BATCH_SIZE * 2 + 5; i++) {
      db.products.push(
        productRow(
          `bulk-${String(i).padStart(4, '0')}`,
          'creator-a',
          `Sak ${i}`,
        ),
      );
    }
    const service = new SearchIndexService(fakePrisma(db));
    const result = await service.rebuildStore('store-a');
    expect(result).toMatchObject({ docs: REBUILD_BATCH_SIZE * 2 + 7 });
    expect(db.productReads).toHaveLength(3);
    expect(db.productReads.every((r) => r.take === REBUILD_BATCH_SIZE)).toBe(
      true,
    );
    expect(db.productReads[1].cursor).toBeDefined();
  });

  it('a running build is not started twice; a stale lease is taken over', async () => {
    const db = seed();
    const service = new SearchIndexService(fakePrisma(db));
    const now = new Date('2026-12-26T10:00:00Z');
    db.states.push({
      store_id: 'store-a',
      status: 'READY',
      doc_version: 3,
      build_started_at: new Date('2026-12-26T09:58:00Z'),
      last_error: null,
    });
    expect(await service.rebuildStore('store-a', now)).toEqual({
      outcome: 'busy',
    });
    expect(db.docs).toEqual([]);
    db.states[0].build_started_at = new Date('2026-12-26T09:00:00Z');
    expect((await service.rebuildStore('store-a', now)).outcome).toBe('built');
    // A READY index stays READY while it is rebuilt.
    expect(
      db.writes.some(
        (w) =>
          w.op === 'storeSearchState.updateMany' &&
          w.args.data.status === 'BUILDING' &&
          w.args.where.status !== 'EMPTY',
      ),
    ).toBe(false);
  });

  it('a finished build reports its duration and frees the lease at once', async () => {
    const db = seed();
    const service = new SearchIndexService(fakePrisma(db));
    const log = jest
      .spyOn(
        (service as unknown as { logger: { log: (m: string) => void } }).logger,
        'log',
      )
      .mockImplementation(() => undefined);
    const clock = jest.spyOn(Date, 'now');
    clock.mockReturnValueOnce(1_000_000).mockReturnValue(1_004_250);
    let result: Awaited<ReturnType<SearchIndexService['rebuildStore']>>;
    try {
      result = await service.rebuildStore('store-a');
    } finally {
      clock.mockRestore();
    }
    expect(result).toMatchObject({ outcome: 'built', duration_ms: 4250 });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain(
      'Search index of store store-a built in 4250 ms (2 docs',
    );
    // build_started_at is the lease, not a record of the last build: it is
    // written while the build runs and null again once it is over, so the
    // owner card does not say "building" and the next build is not "busy".
    const lease = db.writes.find(
      (w) =>
        w.op === 'storeSearchState.updateMany' &&
        w.args.data.build_started_at instanceof Date,
    );
    expect(lease).toBeDefined();
    expect(db.states[0].build_started_at).toBeNull();
    expect((await service.stateOf('store-a')).building).toBe(false);
    expect((await service.rebuildStore('store-a')).outcome).toBe('built');
  });

  it('a failed build reports no duration', async () => {
    const db = seed();
    const service = new SearchIndexService(fakePrisma(db));
    db.failProductRead = new Error('read failed');
    const result = await service.rebuildStore('store-a');
    expect(result).toEqual({ outcome: 'error', error: 'read failed' });
  });

  it('a failure is reported, kept in last_error, and releases the lease', async () => {
    const db = seed();
    const service = new SearchIndexService(fakePrisma(db));
    db.failProductRead = new Error('read failed');
    const result = await service.rebuildStore('store-a');
    expect(result).toEqual({ outcome: 'error', error: 'read failed' });
    expect(db.states[0]).toMatchObject({
      status: 'BUILDING',
      build_started_at: null,
      last_error: 'read failed',
    });
    expect((await service.stateOf('store-a')).has_error).toBe(true);
    // The next pass succeeds and clears the error.
    expect((await service.rebuildStore('store-a')).outcome).toBe('built');
    expect(db.states[0]).toMatchObject({ status: 'READY', last_error: null });
  });

  it('a store that no longer exists loses its rows', async () => {
    const db = seed();
    const service = new SearchIndexService(fakePrisma(db));
    await service.rebuildStore('store-a');
    await service.rebuildStore('store-b');
    // Stage 2 rows of both stores.
    for (const store_id of ['store-a', 'store-b']) {
      db.vectors.push({ store_id, kind: 'p', ref_id: 'p-1' });
      db.vectorStates.push({ store_id, status: 'READY' });
    }
    db.stores.splice(0, 1);
    expect(await service.rebuildStore('store-a')).toEqual({
      outcome: 'no-store',
    });
    expect(db.vectors.map((v) => v.store_id)).toEqual(['store-b']);
    expect(db.vectorStates.map((s) => s.store_id)).toEqual(['store-b']);
    expect(db.docs.every((d) => d.store_id === 'store-b')).toBe(true);
    expect(db.terms.every((t) => t.store_id === 'store-b')).toBe(true);
    expect(db.states.map((s) => s.store_id)).toEqual(['store-b']);
  });

  it('stateOf answers EMPTY for a store that was never built', async () => {
    const service = new SearchIndexService(fakePrisma(emptyDb()));
    expect(await service.stateOf('nope')).toEqual({
      status: 'EMPTY',
      doc_version: 0,
      doc_count: 0,
      term_count: 0,
      built_at: null,
      building: false,
      has_error: false,
    });
  });
});
