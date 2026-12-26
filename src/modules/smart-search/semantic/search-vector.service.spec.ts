/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call -- in-memory Prisma fake rows are untyped in tests */
import type { StoreAppsService } from '../../store-apps/store-apps.service';
import {
  emptyDb,
  fakePrisma,
  productRow,
  type FakeDb,
} from '../testing/search-prisma.mockspec';
import { MODEL_KEY, VECTOR_DIM } from './embed-model';
import {
  SearchVectorService,
  VECTOR_EMBED_BATCH,
  VECTOR_LEASE_MS,
  VECTOR_PASS_MAX_MS,
  VECTOR_SMALL_DELTA,
  VECTOR_TOO_MANY,
} from './search-vector.service';
import { SEMANTIC_MAX_VECTORS } from './semantic-rules';
import { FakeEmbedder, fakeVector } from './testing/fake-embedder.mockspec';

// One pass of the vector build over an in-memory database and a fake
// embedder that returns a deterministic vector per text.

const A = 'store-a';
const B = 'store-b';
/** 02:30 UTC: inside the default nightly window (01-05). */
const NIGHT = new Date('2026-12-27T02:30:00Z');
/** 12:00 UTC: outside it. */
const NOON = new Date('2026-12-27T12:00:00Z');

function build(env: NodeJS.ProcessEnv = {}) {
  const db = emptyDb();
  db.stores.push(
    { id: A, creator_id: 'creator-a', store_type: 'INDEPENDENT' },
    { id: B, creator_id: 'creator-b', store_type: 'MARKETPLACE' },
  );
  db.states.push(
    { store_id: A, status: 'READY', doc_version: 7 },
    { store_id: B, status: 'READY', doc_version: 3 },
  );
  db.languageConfigs.push({ store_id: A, primary_locale: 'sv' });
  const embedder = new FakeEmbedder();
  const settings = new Map<string, Record<string, unknown> | null>([
    [A, { semantic: true }],
    [B, { semantic: true }],
  ]);
  const storeApps = {
    getSettings: jest.fn((storeId: string) =>
      Promise.resolve(settings.get(storeId) ?? null),
    ),
  };
  const clock = { now: NIGHT.getTime() };
  const service = new SearchVectorService(
    fakePrisma(db),
    embedder.asService(),
    storeApps as unknown as StoreAppsService,
  );
  const sleeps: number[] = [];
  service.useRuntime({
    clock: () => clock.now,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    env,
  });
  return { db, service, embedder, settings, clock, sleeps };
}

const stateOf = (db: FakeDb, storeId: string) =>
  db.vectorStates.find((s) => s.store_id === storeId)!;
const vectorsOf = (db: FakeDb, storeId: string) =>
  db.vectors.filter((v) => v.store_id === storeId);
const embeddedTexts = (embedder: FakeEmbedder) => embedder.passageCalls.flat();

function seed(db: FakeDb, creatorId: string, prefix: string, count: number) {
  for (let i = 0; i < count; i++) {
    db.products.push(
      productRow(
        `${prefix}-${String(i).padStart(3, '0')}`,
        creatorId,
        `Produkt ${prefix} ${i}`,
      ),
    );
  }
}

describe('SearchVectorService.syncStore: first build', () => {
  it('embeds every published product of the store and marks it READY', async () => {
    const { db, service, embedder } = build();
    db.products.push(
      productRow('p-1', 'creator-a', 'Kaffemugg', {
        translations: [
          {
            locale: 'sv',
            title: 'Kaffemugg',
            description: '<p>Vit mugg i <b>porslin</b> med lock.</p>',
            short_description: null,
          },
          { locale: 'en', title: 'Coffee mug', description: 'White mug.' },
        ],
      }),
      productRow('p-2', 'creator-a', 'Paraply'),
      productRow('p-3', 'creator-a', 'Utkast', { status: 'DRAFT' }),
      productRow('p-other', 'creator-b', 'Annan butik'),
    );
    const result = await service.syncStore(A, NIGHT);
    expect(result).toEqual({
      outcome: 'synced',
      embedded: 2,
      removed: 0,
      vectors: 2,
    });
    // The primary locale's text, HTML stripped.
    expect(embeddedTexts(embedder)).toEqual([
      'Kaffemugg. Vit mugg i porslin med lock.',
      'Paraply',
    ]);
    const rows = vectorsOf(db, A);
    expect(
      rows.map((r) => [r.kind, r.ref_id, r.locale, r.model_key, r.dims]),
    ).toEqual([
      ['p', 'p-1', 'sv', MODEL_KEY, VECTOR_DIM],
      ['p', 'p-2', 'sv', MODEL_KEY, VECTOR_DIM],
    ]);
    expect([...new Int8Array(rows[1].embedding.buffer)]).toEqual([
      ...fakeVector('Paraply'),
    ]);
    expect(rows[0].text_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(stateOf(db, A)).toMatchObject({
      status: 'READY',
      model_key: MODEL_KEY,
      vec_version: 1,
      vec_count: 2,
      pending_count: 0,
      // The lexical doc_version the vectors match.
      synced_doc_version: 7,
      build_started_at: null,
      last_error: null,
    });
    expect(stateOf(db, A).built_at).toBeInstanceOf(Date);
    // Nothing of the other store was written.
    expect(db.vectors.every((v) => v.store_id === A)).toBe(true);
    expect(db.vectorStates.map((s) => s.store_id)).toEqual([A]);
  });

  it('is BUILDING while the first pass runs', async () => {
    const { db, service, embedder } = build();
    seed(db, 'creator-a', 'p', 3);
    const seen: string[] = [];
    const real = embedder.embedPassages.bind(embedder);
    embedder.embedPassages = (texts) => {
      seen.push(stateOf(db, A).status);
      return real(texts);
    };
    await service.syncStore(A, NIGHT);
    expect(seen).toEqual(['BUILDING']);
    expect(stateOf(db, A).status).toBe('READY');
  });

  it('embeds custom products too, but never for an INDEPENDENT store', async () => {
    const { db, service, embedder } = build();
    const custom = (id: string, creatorId: string) => ({
      id,
      creator_id: creatorId,
      status: 'PUBLISHED',
      primary_creator_category_id: null,
      translations: [{ locale: 'sv', title: `Egen ${id}`, description: '' }],
      creator_categories: [],
    });
    db.customProducts.push(
      custom('c-a', 'creator-a'),
      custom('c-b', 'creator-b'),
    );
    db.products.push(productRow('pb-1', 'creator-b', 'Mugg'));
    await service.syncStore(A, NIGHT);
    expect(vectorsOf(db, A)).toEqual([]);
    await service.syncStore(B, NIGHT);
    expect(vectorsOf(db, B).map((r) => [r.kind, r.ref_id])).toEqual([
      ['p', 'pb-1'],
      ['cp', 'c-b'],
    ]);
    expect(embeddedTexts(embedder)).toEqual(['Mugg', 'Egen c-b']);
  });

  it('puts the public collection path in the text, never an INTERNAL name', async () => {
    const { db, service, embedder } = build();
    const collection = (
      id: string,
      parent: string | null,
      name: string,
      visibility = 'PUBLIC',
      active = true,
    ) => ({
      id,
      creator_id: 'creator-a',
      parent_id: parent,
      is_active: active,
      visibility,
      translations: [{ locale: 'sv', name }],
    });
    db.creatorCategories.push(
      collection('col-root', null, 'Hem'),
      collection('col-mugs', 'col-root', 'Muggar'),
      collection('col-tag', 'col-mugs', 'INKOP-Q3', 'INTERNAL'),
      collection('col-old', null, 'Utgatt', 'PUBLIC', false),
      { ...collection('col-b', null, 'Butik B'), creator_id: 'creator-b' },
    );
    db.products.push(
      productRow('p-1', 'creator-a', 'Mugg', {
        primary_creator_category_id: 'col-mugs',
        creator_categories: [{ creator_category_id: 'col-tag' }],
      }),
      productRow('p-2', 'creator-a', 'Kopp', {
        primary_creator_category_id: 'col-tag',
        creator_categories: [
          { creator_category_id: 'col-tag' },
          { creator_category_id: 'col-old' },
        ],
      }),
    );
    await service.syncStore(A, NIGHT);
    expect(embeddedTexts(embedder)).toEqual(['Mugg. Hem > Muggar', 'Kopp']);
    expect(embeddedTexts(embedder).join(' ')).not.toMatch(
      /INKOP|Utgatt|Butik B/,
    );
  });
});

describe('SearchVectorService.syncStore: incremental', () => {
  it('embeds only changed texts, removes gone products, and keeps the version when nothing changed', async () => {
    const { db, service, embedder } = build();
    seed(db, 'creator-a', 'p', 5);
    await service.syncStore(A, NIGHT);
    expect(embedder.passageCalls).toHaveLength(1);
    expect(stateOf(db, A).vec_version).toBe(1);

    // Unchanged: database reads only, the daemon is not asked.
    expect(await service.syncStore(A, NIGHT)).toEqual({
      outcome: 'synced',
      embedded: 0,
      removed: 0,
      vectors: 5,
    });
    expect(embedder.passageCalls).toHaveLength(1);
    expect(stateOf(db, A).vec_version).toBe(1);

    // One title changes, one product is unpublished, one is new.
    db.products[1].translations[0].title = 'Ny titel';
    db.products[2].status = 'DRAFT';
    db.products.push(productRow('p-new', 'creator-a', 'Nyhet'));
    db.states[0].doc_version = 8;
    expect(await service.syncStore(A, NIGHT)).toEqual({
      outcome: 'synced',
      embedded: 2,
      removed: 1,
      vectors: 5,
    });
    expect(embedder.passageCalls[1]).toEqual(['Ny titel', 'Nyhet']);
    expect(
      vectorsOf(db, A)
        .map((r) => r.ref_id)
        .sort(),
    ).toEqual(['p-000', 'p-001', 'p-003', 'p-004', 'p-new']);
    expect(stateOf(db, A)).toMatchObject({
      vec_version: 2,
      vec_count: 5,
      synced_doc_version: 8,
    });
  });

  it('a model change embeds everything again and stops serving meanwhile', async () => {
    const { db, service, embedder } = build();
    seed(db, 'creator-a', 'p', 3);
    await service.syncStore(A, NIGHT);
    // The rows and the state are those of an older model.
    for (const row of vectorsOf(db, A)) row.model_key = 'old-model';
    stateOf(db, A).model_key = 'old-model';
    const during: string[] = [];
    const real = embedder.embedPassages.bind(embedder);
    embedder.embedPassages = (texts) => {
      during.push(stateOf(db, A).status);
      return real(texts);
    };
    const result = await service.syncStore(A, NIGHT);
    expect(result).toMatchObject({ outcome: 'synced', embedded: 3 });
    expect(during).toEqual(['BUILDING']);
    expect(vectorsOf(db, A).every((r) => r.model_key === MODEL_KEY)).toBe(true);
    expect(stateOf(db, A)).toMatchObject({
      status: 'READY',
      model_key: MODEL_KEY,
      vec_version: 2,
    });
  });
});

describe('SearchVectorService.syncStore: off-peak rule', () => {
  it('a bulk build outside the window waits: nothing is embedded', async () => {
    const { db, service, embedder } = build();
    seed(db, 'creator-a', 'p', VECTOR_SMALL_DELTA + 1);
    expect(await service.syncStore(A, NOON)).toEqual({
      outcome: 'waiting',
      pending: VECTOR_SMALL_DELTA + 1,
    });
    expect(embedder.passageCalls).toEqual([]);
    expect(vectorsOf(db, A)).toEqual([]);
    expect(stateOf(db, A)).toMatchObject({
      pending_count: VECTOR_SMALL_DELTA + 1,
      build_started_at: null,
      last_error: null,
    });
    // The same store inside the window is built.
    expect((await service.syncStore(A, NIGHT)).outcome).toBe('synced');
    expect(vectorsOf(db, A)).toHaveLength(VECTOR_SMALL_DELTA + 1);
  });

  it('a small change is embedded at any hour', async () => {
    const { db, service } = build();
    seed(db, 'creator-a', 'p', VECTOR_SMALL_DELTA);
    expect(await service.syncStore(A, NOON)).toMatchObject({
      outcome: 'synced',
      embedded: VECTOR_SMALL_DELTA,
    });
  });

  it('SEARCH_VECTOR_WINDOW_UTC=always switches the rule off', async () => {
    const { db, service } = build({ SEARCH_VECTOR_WINDOW_UTC: 'always' });
    seed(db, 'creator-a', 'p', VECTOR_SMALL_DELTA + 20);
    expect((await service.syncStore(A, NOON)).outcome).toBe('synced');
  });
});

describe('SearchVectorService.syncStore: small batches, time box, resume', () => {
  it('embeds eight at a time with a pause between the batches', async () => {
    const { db, service, embedder, sleeps } = build();
    seed(db, 'creator-a', 'p', 20);
    await service.syncStore(A, NIGHT);
    expect(embedder.passageCalls.map((c) => c.length)).toEqual([
      VECTOR_EMBED_BATCH,
      VECTOR_EMBED_BATCH,
      4,
    ]);
    expect(sleeps).toEqual([200, 200]);
  });

  it('stops at the time box, keeps what it wrote, and the next pass continues', async () => {
    const { db, service, embedder, clock } = build();
    seed(db, 'creator-a', 'p', 30);
    const real = embedder.embedPassages.bind(embedder);
    embedder.embedPassages = (texts) => {
      // Every batch takes half the time box.
      clock.now += VECTOR_PASS_MAX_MS / 2;
      return real(texts);
    };
    expect(await service.syncStore(A, NIGHT)).toEqual({
      outcome: 'partial',
      embedded: 16,
      pending: 14,
    });
    expect(vectorsOf(db, A)).toHaveLength(16);
    expect(stateOf(db, A)).toMatchObject({
      status: 'BUILDING',
      pending_count: 14,
      build_started_at: null,
      synced_doc_version: -1,
    });
    const before = embedder.passageCalls.flat();

    clock.now = NIGHT.getTime();
    // The remaining fourteen fit in the box (two batches): done.
    expect(await service.syncStore(A, NIGHT)).toEqual({
      outcome: 'synced',
      embedded: 14,
      removed: 0,
      vectors: 30,
    });
    // Only the remaining texts were embedded.
    const second = embedder.passageCalls.flat().slice(before.length);
    expect(second).toHaveLength(14);
    expect(second.some((t) => before.includes(t))).toBe(false);

    clock.now = NIGHT.getTime();
    expect(await service.syncStore(A, NIGHT)).toMatchObject({
      outcome: 'synced',
      embedded: 0,
      vectors: 30,
    });
    expect(stateOf(db, A).status).toBe('READY');
  });

  it('holds a lease with a heartbeat; a second pass is busy, a dead one is taken over', async () => {
    const { db, service, embedder, clock } = build();
    seed(db, 'creator-a', 'p', 12);
    const beats: (Date | null)[] = [];
    const outcomes: string[] = [];
    const real = embedder.embedPassages.bind(embedder);
    embedder.embedPassages = async (texts) => {
      beats.push(stateOf(db, A).build_started_at);
      // Another instance tries while this pass runs.
      outcomes.push((await service.syncStore(A, new Date(clock.now))).outcome);
      clock.now += 60_000;
      return real(texts);
    };
    await service.syncStore(A, NIGHT);
    expect(outcomes).toEqual(['busy', 'busy']);
    expect(beats[0]!.getTime()).toBe(NIGHT.getTime());
    // The second batch saw the heartbeat of the first.
    expect(beats[1]!.getTime()).toBe(NIGHT.getTime() + 60_000);

    // A lease of a dead process is taken over after VECTOR_LEASE_MS.
    db.products.push(productRow('p-late', 'creator-a', 'Sen produkt'));
    stateOf(db, A).build_started_at = new Date(
      NIGHT.getTime() - VECTOR_LEASE_MS - 1,
    );
    embedder.embedPassages = real;
    expect(await service.syncStore(A, NIGHT)).toMatchObject({
      outcome: 'synced',
      embedded: 1,
    });
  });
});

describe('SearchVectorService.syncStore: failures', () => {
  it('an embedder that goes away keeps the written rows and records a short code', async () => {
    const { db, service, embedder } = build();
    seed(db, 'creator-a', 'p', 20);
    embedder.mode = 'crash';
    embedder.crashAfter = 1;
    expect(await service.syncStore(A, NIGHT)).toEqual({
      outcome: 'error',
      error: 'EMBEDDER_DOWN',
      embedded: 8,
    });
    expect(vectorsOf(db, A)).toHaveLength(8);
    expect(stateOf(db, A)).toMatchObject({
      status: 'BUILDING',
      last_error: 'EMBEDDER_DOWN',
      build_started_at: null,
    });
    // Later the pass continues from the remaining twelve.
    embedder.mode = 'ok';
    expect(await service.syncStore(A, NIGHT)).toMatchObject({
      outcome: 'synced',
      embedded: 12,
    });
    expect(stateOf(db, A).last_error).toBeNull();
  });

  it('never throws: a failing product read is an error outcome', async () => {
    const { db, service } = build();
    seed(db, 'creator-a', 'p', 2);
    db.failProductRead = new Error('connection lost');
    expect(await service.syncStore(A, NIGHT)).toEqual({
      outcome: 'error',
      error: 'connection lost',
      embedded: 0,
    });
    expect(stateOf(db, A).build_started_at).toBeNull();
  });

  it('waits for the lexical index, and forgets a store that is gone', async () => {
    const { db, service, embedder } = build();
    seed(db, 'creator-a', 'p', 2);
    db.states[0].status = 'BUILDING';
    expect(await service.syncStore(A, NIGHT)).toEqual({ outcome: 'not-ready' });
    expect(embedder.passageCalls).toEqual([]);

    db.vectors.push(
      { store_id: 'gone', kind: 'p', ref_id: 'x', model_key: MODEL_KEY },
      { store_id: B, kind: 'p', ref_id: 'keep', model_key: MODEL_KEY },
    );
    db.vectorStates.push({ store_id: 'gone', status: 'READY' });
    expect(await service.syncStore('gone', NIGHT)).toEqual({
      outcome: 'no-store',
    });
    expect(db.vectors.map((v) => v.store_id)).toEqual([B]);
    expect(db.vectorStates).toEqual([]);
  });
});

describe('SearchVectorService: housekeeping', () => {
  it('a store with more products than the cap is not embedded at all', async () => {
    const { db, service, embedder } = build();
    // An endless catalogue, read page by page (no 20,000 rows in the fake).
    let served = 0;
    const prisma = (
      service as unknown as {
        prisma: { product: { findMany: (args: { take: number }) => unknown } };
      }
    ).prisma;
    prisma.product.findMany = ({ take }) =>
      Promise.resolve(
        Array.from({ length: take }, () => {
          const id = `big-${String(served++).padStart(6, '0')}`;
          return productRow(id, 'creator-a', `Produkt ${id}`);
        }),
      );
    const result = await service.syncStore(A, NIGHT);
    // The walk stops right after the cap, not at the end of the catalogue.
    expect(served).toBeGreaterThan(SEMANTIC_MAX_VECTORS);
    expect(served).toBeLessThanOrEqual(SEMANTIC_MAX_VECTORS + 100);
    expect(result).toEqual({
      outcome: 'error',
      error: VECTOR_TOO_MANY,
      embedded: 0,
    });
    expect(embedder.passageCalls).toEqual([]);
    expect(vectorsOf(db, A)).toEqual([]);
    expect(stateOf(db, A)).toMatchObject({
      last_error: VECTOR_TOO_MANY,
      build_started_at: null,
    });
    expect(stateOf(db, A).status).not.toBe('READY');
  });

  it('dropStore removes the vectors and the state of that store only', async () => {
    const { db, service } = build();
    seed(db, 'creator-a', 'a', 3);
    seed(db, 'creator-b', 'b', 2);
    await service.syncStore(A, NIGHT);
    await service.syncStore(B, NIGHT);
    expect(await service.dropStore(A)).toBe(3);
    expect(vectorsOf(db, A)).toEqual([]);
    expect(db.vectorStates.map((s) => s.store_id)).toEqual([B]);
    expect(vectorsOf(db, B)).toHaveLength(2);
  });
});

describe('SearchVectorService: tenant isolation', () => {
  it('every statement on the vector tables is filtered by the store id', async () => {
    const { db, service } = build();
    seed(db, 'creator-a', 'pa', 10);
    seed(db, 'creator-b', 'pb', 4);
    await service.syncStore(B, NIGHT);
    const bRows = JSON.stringify(vectorsOf(db, B));
    db.writes.length = 0;

    await service.syncStore(A, NIGHT);
    db.products[0].status = 'DRAFT';
    await service.syncStore(A, NIGHT);
    await service.clearError(A);

    const writes = db.writes.filter((w) =>
      w.op.startsWith('storeSearchVector'),
    );
    expect(writes.length).toBeGreaterThan(10);
    expect(new Set(writes.map((w) => w.op.split('.')[1]))).toEqual(
      new Set(['upsert', 'updateMany', 'deleteMany']),
    );
    for (const write of writes) {
      const where = write.args.where;
      expect(where.store_id ?? where.store_id_kind_ref_id?.store_id).toBe(A);
      if (write.args.create) expect(write.args.create.store_id).toBe(A);
    }
    // Store B's rows are exactly what they were.
    expect(JSON.stringify(vectorsOf(db, B))).toBe(bRows);
  });

  it('reads the state and the vectors of ONE store, of the current model only', async () => {
    const { db, service } = build();
    seed(db, 'creator-a', 'pa', 3);
    seed(db, 'creator-b', 'pb', 2);
    await service.syncStore(A, NIGHT);
    await service.syncStore(B, NIGHT);
    db.vectors.push({
      store_id: A,
      kind: 'p',
      ref_id: 'pa-old',
      model_key: 'old-model',
      embedding: new Uint8Array(VECTOR_DIM),
    });
    const a = await service.loadVectors(A);
    expect(a!.ids).toEqual(['pa-000', 'pa-001', 'pa-002']);
    const b = await service.loadVectors(B);
    expect(b!.ids).toEqual(['pb-000', 'pb-001']);
    expect((await service.loadVectors('nobody'))!.ids).toEqual([]);
    expect(await service.readState(A)).toEqual({
      status: 'READY',
      model_key: MODEL_KEY,
      vec_version: 1,
      vec_count: 3,
    });
    expect(await service.readState('nobody')).toBeNull();
  });
});

describe('SearchVectorService.statusOf', () => {
  it('OFF for a store without the setting, with the server state beside it', async () => {
    const { service, settings, embedder } = build();
    settings.set(A, { semantic: false });
    expect(await service.statusOf(A, NOON)).toEqual({
      enabled: false,
      available: true,
      status: 'OFF',
      building: false,
      waiting_window: false,
      window_utc: { start_hour: 1, end_hour: 5 },
      vector_count: 0,
      pending_count: 0,
      built_at: null,
      has_error: false,
      model: MODEL_KEY,
    });
    embedder.availabilityValue = { available: false, reason: 'model_missing' };
    expect(await service.statusOf(A, NOON)).toMatchObject({
      available: false,
      unavailable_reason: 'model_missing',
    });
  });

  it('EMPTY, waiting for the window, building, READY', async () => {
    const { db, service, clock } = build();
    seed(db, 'creator-a', 'p', VECTOR_SMALL_DELTA + 5);
    expect(await service.statusOf(A, NOON)).toMatchObject({
      enabled: true,
      status: 'EMPTY',
      waiting_window: false,
    });
    await service.syncStore(A, NOON);
    expect(await service.statusOf(A, NOON)).toMatchObject({
      status: 'BUILDING',
      building: false,
      waiting_window: true,
      pending_count: VECTOR_SMALL_DELTA + 5,
      vector_count: 0,
    });
    // Inside the window nothing waits.
    expect((await service.statusOf(A, NIGHT)).waiting_window).toBe(false);

    stateOf(db, A).build_started_at = NIGHT;
    expect(await service.statusOf(A, NIGHT)).toMatchObject({
      building: true,
      waiting_window: false,
    });
    stateOf(db, A).build_started_at = null;

    clock.now = NIGHT.getTime();
    await service.syncStore(A, NIGHT);
    const ready = await service.statusOf(A, NIGHT);
    expect(ready).toMatchObject({
      status: 'READY',
      building: false,
      waiting_window: false,
      vector_count: VECTOR_SMALL_DELTA + 5,
      pending_count: 0,
      has_error: false,
      model: MODEL_KEY,
    });
    expect(ready.built_at).toBe(NIGHT.toISOString());
  });

  it('shows a failure, and vectors of another model as a build to come', async () => {
    const { db, service, embedder } = build({
      SEARCH_VECTOR_WINDOW_UTC: 'always',
    });
    seed(db, 'creator-a', 'p', 3);
    embedder.mode = 'crash';
    await service.syncStore(A, NOON);
    expect(await service.statusOf(A, NOON)).toMatchObject({
      status: 'BUILDING',
      has_error: true,
      window_utc: null,
    });
    await service.clearError(A);
    expect((await service.statusOf(A, NOON)).has_error).toBe(false);

    embedder.mode = 'ok';
    await service.syncStore(A, NOON);
    stateOf(db, A).model_key = 'old-model';
    expect(await service.statusOf(A, NOON)).toMatchObject({
      status: 'BUILDING',
      vector_count: 0,
      model: 'old-model',
    });
  });
});
