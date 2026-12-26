/* eslint-disable @typescript-eslint/no-unsafe-return -- in-memory Prisma fake rows are untyped in tests */
import {
  MARK_ALL_MAX_STORES,
  SearchDirtyService,
} from './search-dirty.service';
import { BUILD_LEASE_MS, SearchIndexService } from './search-index.service';
import {
  DIRTY_DEBOUNCE_MS,
  ERROR_BACKOFF_MS,
  lastNightlySlot,
  MAX_STORES_PER_TICK,
  needsBuild,
  nightlyHourUtc,
  SearchIndexWorker,
} from './search-index.worker';
import {
  emptyDb,
  fakePrisma,
  productRow,
  type FakeDb,
} from './testing/search-prisma.mockspec';

const NOW = new Date('2026-12-26T10:00:00Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms);

function app(storeId: string, over: Record<string, unknown> = {}) {
  return {
    store_id: storeId,
    app_key: 'smart_search',
    available: true,
    enabled: true,
    enabled_at: new Date(Date.now() - 60_000),
    ...over,
  };
}

function build(db: FakeDb) {
  const prisma = fakePrisma(db);
  const index = new SearchIndexService(prisma);
  const dirty = new SearchDirtyService(prisma);
  const rebuild = jest.spyOn(index, 'rebuildStore');
  const worker = new SearchIndexWorker(prisma, index, dirty);
  return { worker, index, dirty, rebuild };
}

function storeWithProducts(db: FakeDb, n: number) {
  const id = `store-${n}`;
  db.stores.push({ id, creator_id: `creator-${n}`, store_type: 'INDEPENDENT' });
  db.products.push(productRow(`p-${n}`, `creator-${n}`, `Mugg ${n}`));
  return id;
}

describe('lastNightlySlot / nightlyHourUtc', () => {
  it('is the latest slot that has passed', () => {
    expect(lastNightlySlot(new Date('2026-12-26T10:00:00Z'), 2)).toEqual(
      new Date('2026-12-26T02:00:00Z'),
    );
    expect(lastNightlySlot(new Date('2026-12-26T01:59:00Z'), 2)).toEqual(
      new Date('2026-12-25T02:00:00Z'),
    );
    expect(lastNightlySlot(new Date('2027-01-01T00:30:00Z'), 2)).toEqual(
      new Date('2026-12-31T02:00:00Z'),
    );
  });

  it('reads SEARCH_INDEX_NIGHTLY_HOUR, falling back to 02 UTC', () => {
    expect(nightlyHourUtc({})).toBe(2);
    expect(nightlyHourUtc({ SEARCH_INDEX_NIGHTLY_HOUR: '4' })).toBe(4);
    expect(nightlyHourUtc({ SEARCH_INDEX_NIGHTLY_HOUR: '24' })).toBe(2);
    expect(nightlyHourUtc({ SEARCH_INDEX_NIGHTLY_HOUR: 'x' })).toBe(2);
  });
});

describe('needsBuild', () => {
  const slot = lastNightlySlot(NOW, 2);
  const state = (over: Record<string, unknown> = {}) => ({
    store_id: 's',
    status: 'READY',
    built_at: ago(60 * 60 * 1000),
    build_started_at: null,
    last_error: null,
    updated_at: ago(60 * 60 * 1000),
    ...over,
  });
  const enabledLongAgo = { enabled_at: ago(30 * 24 * 60 * 60 * 1000) };

  it('first build: no state row, EMPTY, or never finished', () => {
    expect(needsBuild(enabledLongAgo, undefined, NOW, slot)).toBe(true);
    expect(
      needsBuild(
        enabledLongAgo,
        state({ status: 'EMPTY', built_at: null }),
        NOW,
        slot,
      ),
    ).toBe(true);
    expect(
      needsBuild(
        enabledLongAgo,
        state({ status: 'BUILDING', built_at: null }),
        NOW,
        slot,
      ),
    ).toBe(true);
  });

  it('nothing to do for an index built after the last nightly slot', () => {
    expect(needsBuild(enabledLongAgo, state(), NOW, slot)).toBe(false);
  });

  it('nightly: built before the last slot', () => {
    expect(
      needsBuild(
        enabledLongAgo,
        state({ built_at: ago(9 * 60 * 60 * 1000) }),
        NOW,
        slot,
      ),
    ).toBe(true);
  });

  it('enabled again after its last build', () => {
    expect(needsBuild({ enabled_at: ago(60_000) }, state(), NOW, slot)).toBe(
      true,
    );
  });

  it('not while a build runs, and not right after a failure', () => {
    expect(
      needsBuild(
        enabledLongAgo,
        state({
          status: 'EMPTY',
          built_at: null,
          build_started_at: ago(60_000),
        }),
        NOW,
        slot,
      ),
    ).toBe(false);
    expect(
      needsBuild(
        enabledLongAgo,
        state({
          status: 'EMPTY',
          built_at: null,
          build_started_at: ago(BUILD_LEASE_MS + 1000),
        }),
        NOW,
        slot,
      ),
    ).toBe(true);
    const failed = { status: 'BUILDING', built_at: null, last_error: 'boom' };
    expect(
      needsBuild(
        enabledLongAgo,
        state({ ...failed, updated_at: ago(60_000) }),
        NOW,
        slot,
      ),
    ).toBe(false);
    expect(
      needsBuild(
        enabledLongAgo,
        state({ ...failed, updated_at: ago(ERROR_BACKOFF_MS + 1000) }),
        NOW,
        slot,
      ),
    ).toBe(true);
  });
});

describe('SearchIndexWorker.tick', () => {
  // The index service stamps built_at with the real clock, so the passes
  // here run on it too (the pure rules above use a fixed date).
  const NOW = new Date();
  const ago = (ms: number) => new Date(NOW.getTime() - ms);

  it('builds the index of a store that has just enabled the app (nobody queued it)', async () => {
    const db = emptyDb();
    const id = storeWithProducts(db, 1);
    db.storeApps.push(app(id));
    const { worker, rebuild } = build(db);
    await worker.tick(NOW);
    expect(rebuild).toHaveBeenCalledTimes(1);
    expect(rebuild).toHaveBeenCalledWith(id);
    expect(db.states[0]).toMatchObject({ store_id: id, status: 'READY' });
    expect(db.docs.map((d) => d.ref_id)).toEqual(['p-1']);
    // Claimed rows leave the queue before the build starts.
    expect(db.dirty).toEqual([]);
  });

  it('does nothing for a store without the app, and drops its queue row', async () => {
    const db = emptyDb();
    const off = storeWithProducts(db, 1);
    const unavailable = storeWithProducts(db, 2);
    db.storeApps.push(
      app(off, { enabled: false }),
      app(unavailable, { available: false }),
    );
    db.dirty.push(
      { store_id: off, queued_at: ago(DIRTY_DEBOUNCE_MS * 2) },
      { store_id: 'no-app-row', queued_at: ago(DIRTY_DEBOUNCE_MS * 2) },
    );
    const { worker, rebuild } = build(db);
    await worker.tick(NOW);
    expect(rebuild).not.toHaveBeenCalled();
    expect(db.docs).toEqual([]);
    expect(db.dirty).toEqual([]);
  });

  it('waits out the debounce of a queued store', async () => {
    const db = emptyDb();
    const id = storeWithProducts(db, 1);
    db.storeApps.push(app(id, { enabled_at: ago(30 * 24 * 60 * 60 * 1000) }));
    db.states.push({
      store_id: id,
      status: 'READY',
      doc_version: 1,
      built_at: NOW,
      build_started_at: null,
      last_error: null,
      updated_at: NOW,
    });
    db.dirty.push({ store_id: id, queued_at: ago(30_000) });
    const { worker, rebuild } = build(db);
    await worker.tick(NOW);
    expect(rebuild).not.toHaveBeenCalled();
    expect(db.dirty).toHaveLength(1);
    await worker.tick(new Date(NOW.getTime() + DIRTY_DEBOUNCE_MS));
    expect(rebuild).toHaveBeenCalledTimes(1);
    expect(db.dirty).toEqual([]);
  });

  it('takes at most MAX_STORES_PER_TICK stores per pass, oldest first', async () => {
    const db = emptyDb();
    const ids = [1, 2, 3, 4].map((n) => storeWithProducts(db, n));
    for (const id of ids) db.storeApps.push(app(id));
    const { worker, rebuild } = build(db);
    await worker.tick(NOW);
    expect(rebuild).toHaveBeenCalledTimes(MAX_STORES_PER_TICK);
    expect(db.dirty).toHaveLength(ids.length - MAX_STORES_PER_TICK);
    await worker.tick(NOW);
    expect(rebuild).toHaveBeenCalledTimes(ids.length);
    expect(db.states.every((s) => s.status === 'READY')).toBe(true);
    // Everything is built: the next pass is idle.
    await worker.tick(NOW);
    expect(rebuild).toHaveBeenCalledTimes(ids.length);
  });

  it('skips the pass when another instance holds the advisory lock', async () => {
    const db = emptyDb();
    const id = storeWithProducts(db, 1);
    db.storeApps.push(app(id));
    db.lockHeld = true;
    const { worker, rebuild } = build(db);
    await worker.tick(NOW);
    expect(rebuild).not.toHaveBeenCalled();
    expect(db.dirty).toEqual([]);
    expect(db.states).toEqual([]);
  });

  it('two instances on one database build a store once', async () => {
    const db = emptyDb();
    const id = storeWithProducts(db, 1);
    db.storeApps.push(app(id));
    const one = build(db);
    const two = build(db);
    await Promise.all([one.worker.tick(NOW), two.worker.tick(NOW)]);
    const calls = one.rebuild.mock.calls.length + two.rebuild.mock.calls.length;
    expect(calls).toBe(1);
    expect(db.states[0].doc_version).toBe(1);
  });

  it('a failed build goes back on the queue and is not retried at once', async () => {
    const db = emptyDb();
    const id = storeWithProducts(db, 1);
    db.storeApps.push(app(id));
    db.failProductRead = new Error('read failed');
    const { worker, rebuild } = build(db);
    await worker.tick(NOW);
    expect(rebuild).toHaveBeenCalledTimes(1);
    expect(db.states[0]).toMatchObject({ last_error: 'read failed' });
    expect(db.dirty.map((d) => d.store_id)).toEqual([id]);
    // The state row was just written: inside the back-off.
    await worker.tick(new Date(Date.now() + DIRTY_DEBOUNCE_MS + 1000));
    expect(rebuild).toHaveBeenCalledTimes(1);
    await worker.tick(new Date(Date.now() + ERROR_BACKOFF_MS + 1000));
    expect(rebuild).toHaveBeenCalledTimes(2);
    expect(db.states[0]).toMatchObject({ status: 'READY', last_error: null });
  });

  it('never throws out of a tick', async () => {
    const db = emptyDb();
    const { worker } = build(db);
    const prisma = (worker as unknown as { prisma: { $transaction: unknown } })
      .prisma;
    prisma.$transaction = () => Promise.reject(new Error('db down'));
    await expect(worker.tick(NOW)).resolves.toBeUndefined();
  });

  it('SEARCH_INDEX_WORKER=off arms no timer', () => {
    const previous = process.env.SEARCH_INDEX_WORKER;
    try {
      process.env.SEARCH_INDEX_WORKER = 'off';
      const { worker } = build(emptyDb());
      worker.onModuleInit();
      expect((worker as unknown as { timer: unknown }).timer).toBeNull();
      process.env.SEARCH_INDEX_WORKER = 'on';
      worker.onModuleInit();
      expect((worker as unknown as { timer: unknown }).timer).not.toBeNull();
      worker.onModuleDestroy();
      expect((worker as unknown as { timer: unknown }).timer).toBeNull();
    } finally {
      if (previous === undefined) delete process.env.SEARCH_INDEX_WORKER;
      else process.env.SEARCH_INDEX_WORKER = previous;
    }
  });
});

describe('SearchDirtyService', () => {
  function seeded() {
    const db = emptyDb();
    db.stores.push(
      { id: 'on', slug: 'on-slug', creator_id: 'creator-on' },
      { id: 'off', slug: 'off-slug', creator_id: 'creator-off' },
    );
    db.storeApps.push(app('on'), app('off', { enabled: false }));
    const prisma = fakePrisma(db);
    return { db, prisma, dirty: new SearchDirtyService(prisma) };
  }

  it('queues a store with the app, by id, slug or creator', async () => {
    for (const mark of [
      (d: SearchDirtyService) => d.markStoreDirty('on'),
      (d: SearchDirtyService) => d.markStoreSlugDirty('on-slug'),
      (d: SearchDirtyService) => d.markCreatorDirty('creator-on'),
    ]) {
      const { db, dirty } = seeded();
      await mark(dirty);
      expect(db.dirty.map((r) => r.store_id)).toEqual(['on']);
    }
  });

  it('is a no-op for a store without the app or an unknown store', async () => {
    const { db, dirty } = seeded();
    await dirty.markStoreDirty('off');
    await dirty.markStoreSlugDirty('off-slug');
    await dirty.markCreatorDirty('creator-off');
    await dirty.markStoreDirty('unknown');
    await dirty.markStoreSlugDirty('unknown');
    expect(db.dirty).toEqual([]);
    expect(db.writes).toEqual([]);
  });

  it('a queued store keeps its place; immediate moves it to the front', async () => {
    const { db, dirty } = seeded();
    await dirty.markStoreDirty('on');
    const first = db.dirty[0].queued_at as Date;
    await dirty.markStoreDirty('on');
    expect(db.dirty).toHaveLength(1);
    expect(db.dirty[0].queued_at).toBe(first);
    await dirty.markStoreDirty('on', { immediate: true });
    expect((db.dirty[0].queued_at as Date).getTime()).toBe(0);
    expect(await dirty.isQueued('on')).toBe(true);
    expect(await dirty.isQueued('off')).toBe(false);
  });

  it('markAllStoresDirty queues every store with the app, bounded, keeping queued ones in place', async () => {
    const { db, dirty } = seeded();
    db.stores.push({ id: 'on-2', slug: 'on-2-slug', creator_id: 'creator-2' });
    db.storeApps.push(app('on-2'), app('unavailable', { available: false }));
    await dirty.markStoreDirty('on');
    const first = db.dirty[0].queued_at as Date;
    await dirty.markAllStoresDirty();
    expect(db.dirty.map((r) => r.store_id).sort()).toEqual(['on', 'on-2']);
    expect(db.dirty.find((r) => r.store_id === 'on')!.queued_at).toBe(first);

    // Bounded: one read of at most MARK_ALL_MAX_STORES app rows.
    type FindMany = (args: Record<string, unknown>) => Promise<unknown[]>;
    const client = (
      dirty as unknown as { prisma: { storeApp: { findMany: FindMany } } }
    ).prisma;
    const findMany = jest.fn<ReturnType<FindMany>, Parameters<FindMany>>(
      client.storeApp.findMany,
    );
    client.storeApp.findMany = findMany;
    await dirty.markAllStoresDirty();
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0][0]).toMatchObject({
      where: { app_key: 'smart_search', available: true, enabled: true },
      take: MARK_ALL_MAX_STORES,
    });
    expect(db.dirty).toHaveLength(2);
  });

  it('markAllStoresDirty writes nothing without such a store and never rejects', async () => {
    const db = emptyDb();
    db.storeApps.push(app('off', { enabled: false }));
    const prisma = fakePrisma(db);
    const dirty = new SearchDirtyService(prisma);
    await dirty.markAllStoresDirty();
    expect(db.dirty).toEqual([]);
    expect(db.writes).toEqual([]);
    (
      prisma as unknown as { storeApp: { findMany: unknown } }
    ).storeApp.findMany = () => Promise.reject(new Error('down'));
    await expect(dirty.markAllStoresDirty()).resolves.toBeUndefined();
  });

  it('never rejects, whatever the database does', async () => {
    const { prisma, dirty } = seeded();
    const client = prisma as unknown as {
      storeApp: { findFirst: unknown };
      storeSearchDirty: { upsert: unknown };
    };
    client.storeSearchDirty.upsert = () => Promise.reject(new Error('down'));
    await expect(dirty.markStoreDirty('on')).resolves.toBeUndefined();
    client.storeApp.findFirst = () => Promise.reject(new Error('down'));
    await expect(dirty.markStoreSlugDirty('other')).resolves.toBeUndefined();
    await expect(dirty.markCreatorDirty('other')).resolves.toBeUndefined();
  });

  it('remembers whether a store has the app for a short while', async () => {
    const { prisma, dirty } = seeded();
    const client = prisma as unknown as {
      storeApp: { findFirst: jest.Mock };
    };
    const original = client.storeApp.findFirst;
    client.storeApp.findFirst = jest.fn(original);
    await dirty.markStoreDirty('on');
    await dirty.markStoreDirty('on');
    await dirty.markStoreDirty('off');
    await dirty.markStoreDirty('off');
    expect(client.storeApp.findFirst).toHaveBeenCalledTimes(2);
  });
});
