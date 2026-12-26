/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return -- in-memory fake rows and bound fakes are untyped in tests */
import type { PrismaService } from '../../prisma/prisma.service';
import type { StoreAppsService } from '../store-apps/store-apps.service';
import {
  MAX_CONCURRENT_MATCHES,
  SearchMatchService,
} from './search-match.service';
import { memorySearchStore, product } from './testing/search-memory.mockspec';

// matchDetailed (stage 2): the answer of `match`, plus what a null answer
// means. Near results are only ever added after `no-match`, never when the
// index did not answer.

const A = 'store-a';

function build(enabled = true) {
  const db = memorySearchStore();
  db.index(A, [
    product('a-mugg', 'Mugg vit'),
    product('a-troja', 'Tröja'),
    product('a-paraply', 'Paraply'),
  ]);
  const storeApps = {
    isEnabled: jest.fn(() => Promise.resolve(enabled)),
  };
  const service = new SearchMatchService(
    {} as PrismaService,
    storeApps as unknown as StoreAppsService,
  );
  service.useStore(db);
  const detailed = (search: unknown) =>
    service.matchDetailed({ storeId: A, search, locale: 'sv' });
  return { db, service, detailed };
}

describe('SearchMatchService.matchDetailed', () => {
  it('ok: the answer of match, with the doc_version it was computed on', async () => {
    const { db, service, detailed } = build();
    const detail = await detailed('mugg');
    expect(detail.reason).toBe('ok');
    expect(detail.version).toBe(db.indexes.get(A)!.doc_version);
    expect(detail.answer?.ids).toEqual(['a-mugg']);
    // `match` is the same answer.
    const plain = await service.match({
      storeId: A,
      search: 'mugg',
      locale: 'sv',
    });
    expect(plain).toEqual(detail.answer);
  });

  it('no-match: the index answered and nothing matched (also from the cache)', async () => {
    const { db, detailed } = build();
    const first = await detailed('zzzzqqq');
    expect(first).toEqual({
      answer: null,
      reason: 'no-match',
      version: db.indexes.get(A)!.doc_version,
    });
    const reads = db.calls.candidates.length;
    expect((await detailed('zzzzqqq')).reason).toBe('no-match');
    expect(db.calls.candidates).toHaveLength(reads);
  });

  it('unavailable: no usable word, no store id, app off, index not READY', async () => {
    const { detailed, service } = build();
    for (const text of ['', '   ', '!!!', null, 42]) {
      expect(await detailed(text)).toEqual({
        answer: null,
        reason: 'unavailable',
        version: 0,
      });
    }
    expect(
      (await service.matchDetailed({ storeId: '', search: 'mugg' })).reason,
    ).toBe('unavailable');

    expect((await build(false).detailed('mugg')).reason).toBe('unavailable');

    const building = build();
    building.db.indexes.get(A)!.status = 'BUILDING';
    expect((await building.detailed('mugg')).reason).toBe('unavailable');
  });

  it('unavailable: a failing read, then the cool-down', async () => {
    const { db, detailed, service } = build();
    jest
      .spyOn(
        (service as unknown as { logger: { warn(): void } }).logger,
        'warn',
      )
      .mockImplementation(() => undefined);
    const candidates = db.candidates.bind(db);
    db.candidates = () => Promise.reject(new Error('connection lost'));
    service.useStore(db);
    expect((await detailed('mugg')).reason).toBe('unavailable');
    // The query cools down: still "did not answer", not "nothing matched".
    db.candidates = candidates;
    service.useStore(db);
    expect(await detailed('mugg')).toEqual({
      answer: null,
      reason: 'unavailable',
      version: 0,
    });
  });

  it('unavailable: too many searches at once', async () => {
    const { db, detailed, service } = build();
    jest
      .spyOn(
        (service as unknown as { logger: { warn(): void } }).logger,
        'warn',
      )
      .mockImplementation(() => undefined);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const candidates = db.candidates.bind(db);
    service.useStore({
      ...db,
      candidates: async (input) => {
        await gate;
        return candidates(input);
      },
    });
    const running = ['mugg', 'paraply']
      .slice(0, MAX_CONCURRENT_MATCHES)
      .map((text) => detailed(text));
    await new Promise((resolve) => setImmediate(resolve));
    expect((await detailed('tröja')).reason).toBe('unavailable');
    release();
    expect((await Promise.all(running)).map((d) => d.reason)).toEqual([
      'ok',
      'ok',
    ]);
  });
});
