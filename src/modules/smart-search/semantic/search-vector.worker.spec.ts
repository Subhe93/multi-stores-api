import {
  emptyDb,
  fakePrisma,
  type FakeDb,
} from '../testing/search-prisma.mockspec';
import { DEFAULT_VECTOR_WINDOW, MODEL_KEY } from './embed-model';
import type { EmbedderClientService } from './embedder/embedder-client.service';
import {
  VECTOR_LEASE_MS,
  VECTOR_SMALL_DELTA,
  type SearchVectorService,
} from './search-vector.service';
import {
  SearchVectorWorker,
  VECTOR_ERROR_BACKOFF_MS,
  VECTOR_OFF_KEEP_MS,
  VECTOR_OVERSIZE_BACKOFF_MS,
  VECTOR_UNAVAILABLE_BACKOFF_MS,
  VECTOR_WAITING_RESCAN_MS,
  needsVectorPass,
  type VectorStateRow,
} from './search-vector.worker';

const NIGHT = new Date('2026-12-27T02:30:00Z');
const NOON = new Date('2026-12-27T12:00:00Z');
const ago = (from: Date, ms: number) => new Date(from.getTime() - ms);

const synced = (overrides: Partial<VectorStateRow> = {}): VectorStateRow => ({
  store_id: 's',
  status: 'READY',
  model_key: MODEL_KEY,
  pending_count: 0,
  synced_doc_version: 4,
  built_at: ago(NIGHT, 60_000),
  build_started_at: null,
  last_error: null,
  updated_at: ago(NIGHT, 60_000),
  ...overrides,
});
const lexical = { status: 'READY', doc_version: 4 };

describe('needsVectorPass', () => {
  const needs = (
    state: VectorStateRow | undefined,
    now = NIGHT,
    lex: typeof lexical | undefined = lexical,
  ) => needsVectorPass(lex, state, now, DEFAULT_VECTOR_WINDOW);

  it('waits for a READY lexical index', () => {
    expect(needsVectorPass(undefined, undefined, NIGHT, null)).toBe(false);
    expect(
      needs(undefined, NIGHT, { status: 'BUILDING', doc_version: 0 }),
    ).toBe(false);
    expect(needs(undefined)).toBe(true);
  });

  it('a store in sync is left alone until the next nightly slot', () => {
    expect(needs(synced())).toBe(false);
    // Built yesterday afternoon: reconciled once after 01:00 UTC.
    expect(needs(synced({ built_at: ago(NIGHT, 12 * 3600_000) }))).toBe(true);
    expect(needs(synced({ built_at: null }))).toBe(true);
  });

  it('picks vectors that are behind the documents, of another model, or unfinished', () => {
    expect(needs(synced({ synced_doc_version: 3 }))).toBe(true);
    expect(needs(synced({ model_key: 'old-model' }))).toBe(true);
    expect(needs(synced({ status: 'BUILDING' }))).toBe(true);
  });

  it('not while a pass holds the lease', () => {
    const state = synced({
      synced_doc_version: 3,
      build_started_at: ago(NIGHT, 30_000),
    });
    expect(needs(state)).toBe(false);
    expect(
      needs({ ...state, build_started_at: ago(NIGHT, VECTOR_LEASE_MS + 1) }),
    ).toBe(true);
  });

  it('backs off after a failure, longer when the embedder cannot run', () => {
    const failed = (error: string, age: number) =>
      synced({
        synced_doc_version: 3,
        last_error: error,
        updated_at: ago(NIGHT, age),
      });
    expect(needs(failed('EMBEDDER_DOWN', VECTOR_ERROR_BACKOFF_MS - 1000))).toBe(
      false,
    );
    expect(needs(failed('EMBEDDER_DOWN', VECTOR_ERROR_BACKOFF_MS + 1000))).toBe(
      true,
    );
    expect(
      needs(failed('EMBEDDER_UNAVAILABLE', VECTOR_ERROR_BACKOFF_MS + 1000)),
    ).toBe(false);
    expect(
      needs(
        failed('EMBEDDER_UNAVAILABLE', VECTOR_UNAVAILABLE_BACKOFF_MS + 1000),
      ),
    ).toBe(true);
  });

  it('a store over the product cap is looked at once a day', () => {
    const failed = (ms: number) =>
      synced({
        status: 'BUILDING',
        last_error: 'TOO_MANY_PRODUCTS',
        updated_at: ago(NIGHT, ms),
      });
    expect(
      needsVectorPass(
        lexical,
        failed(VECTOR_UNAVAILABLE_BACKOFF_MS + 1),
        NIGHT,
        DEFAULT_VECTOR_WINDOW,
      ),
    ).toBe(false);
    expect(
      needsVectorPass(
        lexical,
        failed(VECTOR_OVERSIZE_BACKOFF_MS + 1),
        NIGHT,
        DEFAULT_VECTOR_WINDOW,
      ),
    ).toBe(true);
  });

  it('a store that waits for the window is not scanned every minute', () => {
    const waiting = (age: number) =>
      synced({
        status: 'BUILDING',
        pending_count: VECTOR_SMALL_DELTA + 1,
        updated_at: ago(NOON, age),
      });
    expect(needs(waiting(60_000), NOON)).toBe(false);
    expect(needs(waiting(VECTOR_WAITING_RESCAN_MS + 1000), NOON)).toBe(true);
    // The window opened: at once.
    expect(
      needs({ ...waiting(0), updated_at: ago(NIGHT, 60_000) }, NIGHT),
    ).toBe(true);
    // A small remainder never waits.
    expect(
      needs({ ...waiting(60_000), pending_count: VECTOR_SMALL_DELTA }, NOON),
    ).toBe(true);
  });
});

describe('SearchVectorWorker', () => {
  function build() {
    const db = emptyDb();
    const sync = jest.fn((_storeId: string, _now: Date) =>
      Promise.resolve({
        outcome: 'synced',
        embedded: 0,
        removed: 0,
        vectors: 0,
      }),
    );
    const availability: { available: boolean; reason?: string } = {
      available: true,
    };
    const drop = jest.fn((_storeId: string) => Promise.resolve(0));
    const worker = new SearchVectorWorker(
      fakePrisma(db),
      { syncStore: sync, dropStore: drop } as unknown as SearchVectorService,
      { availability: () => availability } as unknown as EmbedderClientService,
    );
    return { db, worker, sync, drop, availability };
  }
  const app = (db: FakeDb, storeId: string, settings: unknown, on = true) =>
    db.storeApps.push({
      store_id: storeId,
      app_key: 'smart_search',
      available: true,
      enabled: on,
      settings,
    });
  const ready = (db: FakeDb, storeId: string, version = 1) =>
    db.states.push({
      store_id: storeId,
      status: 'READY',
      doc_version: version,
    });

  it('syncs a store that switched semantic on, one store per pass', async () => {
    const { db, worker, sync } = build();
    app(db, 's-on', { semantic: true });
    app(db, 's-on-2', { semantic: true });
    app(db, 's-off', { semantic: false });
    app(db, 's-default', {});
    app(db, 's-disabled', { semantic: true }, false);
    for (const id of ['s-on', 's-on-2', 's-off', 's-default', 's-disabled']) {
      ready(db, id);
    }
    await worker.tick(NIGHT);
    expect(sync.mock.calls.map((c) => c[0])).toEqual(['s-on']);
  });

  it('takes the store that waited longest first', async () => {
    const { db, worker, sync } = build();
    app(db, 's-1', { semantic: true });
    app(db, 's-2', { semantic: true });
    ready(db, 's-1', 5);
    ready(db, 's-2', 5);
    db.vectorStates.push(
      synced({
        store_id: 's-1',
        synced_doc_version: 4,
        updated_at: ago(NIGHT, 60_000),
      }),
      synced({
        store_id: 's-2',
        synced_doc_version: 4,
        updated_at: ago(NIGHT, 3600_000),
      }),
    );
    await worker.tick(NIGHT);
    expect(sync.mock.calls.map((c) => c[0])).toEqual(['s-2']);
  });

  it('is idle when every store is in sync or its lexical index is not READY', async () => {
    const { db, worker, sync } = build();
    app(db, 's-1', { semantic: true });
    app(db, 's-2', { semantic: true });
    ready(db, 's-1', 4);
    db.states.push({ store_id: 's-2', status: 'BUILDING', doc_version: 0 });
    db.vectorStates.push(synced({ store_id: 's-1' }));
    await worker.tick(NIGHT);
    expect(sync).not.toHaveBeenCalled();
  });

  it('skips a freshly failed store', async () => {
    const { db, worker, sync } = build();
    app(db, 's-1', { semantic: true });
    ready(db, 's-1', 5);
    db.vectorStates.push(
      synced({
        store_id: 's-1',
        synced_doc_version: 4,
        last_error: 'EMBEDDER_DOWN',
        updated_at: ago(NIGHT, 60_000),
      }),
    );
    await worker.tick(NIGHT);
    expect(sync).not.toHaveBeenCalled();
  });

  it('removes the vectors of a store that switched the setting off, days later and one per pass', async () => {
    const { db, worker, sync, drop } = build();
    app(db, 's-on', { semantic: true });
    app(db, 's-off', { semantic: false });
    app(db, 's-fresh-off', { semantic: false });
    app(db, 's-app-off', { semantic: true }, false);
    for (const id of ['s-on', 's-off', 's-fresh-off', 's-app-off']) {
      ready(db, id, 4);
    }
    const old = ago(NIGHT, VECTOR_OFF_KEEP_MS + 60_000);
    db.vectorStates.push(
      // In use: kept however old its row is.
      synced({ store_id: 's-on', updated_at: old, built_at: NIGHT }),
      synced({ store_id: 's-off', updated_at: old }),
      // Switched off a moment ago: the owner may change their mind.
      synced({ store_id: 's-fresh-off', updated_at: ago(NIGHT, 3600_000) }),
      synced({
        store_id: 's-app-off',
        updated_at: ago(NIGHT, VECTOR_OFF_KEEP_MS + 30_000),
      }),
      // A store that has no app row at all any more.
      synced({
        store_id: 's-gone',
        updated_at: ago(NIGHT, VECTOR_OFF_KEEP_MS + 1),
      }),
    );
    await worker.tick(NIGHT);
    await worker.tick(NIGHT);
    await worker.tick(NIGHT);
    await worker.tick(NIGHT);
    expect(drop.mock.calls.map((c) => c[0])).toEqual([
      's-off',
      's-off',
      's-off',
      's-off',
    ]);
    expect(sync).not.toHaveBeenCalled();
  });

  it('a store that needs a pass goes before any clean-up', async () => {
    const { db, worker, sync, drop } = build();
    app(db, 's-on', { semantic: true });
    ready(db, 's-on', 5);
    db.vectorStates.push(
      synced({
        store_id: 's-off',
        updated_at: ago(NIGHT, VECTOR_OFF_KEEP_MS + 1),
      }),
    );
    await worker.tick(NIGHT);
    expect(sync.mock.calls.map((c) => c[0])).toEqual(['s-on']);
    expect(drop).not.toHaveBeenCalled();
  });

  it('does nothing when another instance holds the lock', async () => {
    const { db, worker, sync } = build();
    app(db, 's-1', { semantic: true });
    ready(db, 's-1');
    db.lockHeld = true;
    await worker.tick(NIGHT);
    expect(sync).not.toHaveBeenCalled();
  });

  it('does not touch the database when the server cannot run the model', async () => {
    const { db, worker, sync, availability } = build();
    app(db, 's-1', { semantic: true });
    ready(db, 's-1');
    availability.available = false;
    availability.reason = 'model_missing';
    db.lockHeld = false;
    const locked: boolean[] = [];
    Object.defineProperty(db, 'lockHeld', {
      get: () => false,
      set: (value: boolean) => locked.push(value),
    });
    await worker.tick(NIGHT);
    expect(sync).not.toHaveBeenCalled();
    // The selection transaction (which takes the lock) never ran.
    expect(locked).toEqual([]);
  });

  it('survives a failing pass', async () => {
    const { db, worker, sync } = build();
    app(db, 's-1', { semantic: true });
    ready(db, 's-1');
    sync.mockRejectedValueOnce(new Error('boom'));
    await expect(worker.tick(NIGHT)).resolves.toBeUndefined();
    await worker.tick(NIGHT);
    expect(sync).toHaveBeenCalledTimes(2);
  });

  describe('arming', () => {
    const saved = { ...process.env };
    afterEach(() => {
      process.env = { ...saved };
    });
    const timerOf = (worker: SearchVectorWorker) =>
      (worker as unknown as { timer: NodeJS.Timeout | null }).timer;

    it('follows the lexical worker flag and the semantic switch', () => {
      const { worker } = build();
      process.env.SEARCH_INDEX_WORKER = 'off';
      worker.onModuleInit();
      expect(timerOf(worker)).toBeNull();

      delete process.env.SEARCH_INDEX_WORKER;
      process.env.SEARCH_SEMANTIC = 'off';
      worker.onModuleInit();
      expect(timerOf(worker)).toBeNull();

      delete process.env.SEARCH_SEMANTIC;
      worker.onModuleInit();
      expect(timerOf(worker)).not.toBeNull();
      worker.onModuleDestroy();
      expect(timerOf(worker)).toBeNull();
    });

    it('arming runs no pass: nothing is built at boot', () => {
      const { worker, sync } = build();
      delete process.env.SEARCH_INDEX_WORKER;
      delete process.env.SEARCH_SEMANTIC;
      worker.onModuleInit();
      expect(sync).not.toHaveBeenCalled();
      worker.onModuleDestroy();
    });
  });
});
