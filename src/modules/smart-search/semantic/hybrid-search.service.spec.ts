/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument -- in-memory fake rows and bound fakes are untyped in tests */
import type {
  ProductSearchAnswer,
  ProductSearchRequest,
} from '../../../common/ports/product-search.port';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { StoreAppsService } from '../../store-apps/store-apps.service';
import { SearchMatchService } from '../search-match.service';
import { memorySearchStore, product } from '../testing/search-memory.mockspec';
import { HybridSearchService } from './hybrid-search.service';
import {
  SEMANTIC_MAX_NEAR,
  SEMANTIC_MAX_VECTORS,
  SEMANTIC_MIN_LEXICAL,
  SEMANTIC_QUERY_BUDGET_MS,
} from './semantic-rules';
import { FakeEmbedder } from './testing/fake-embedder.mockspec';
import { memoryVectorSource } from './testing/vector-memory.mockspec';

/**
 * The port of stage 2 over the real lexical match (in-memory search tables),
 * an in-memory vector source and a fake embedder: what it must never change
 * (stage 1), when it adds near results, how it falls back, and that nothing
 * crosses from one store to another.
 */

const A = 'store-a';
const B = 'store-b';

/** Lexical documents of store A (Swedish) and store B. */
const A_PRODUCTS = [
  product('a-mugg', 'Mugg vit'),
  product('a-kopp', 'Kaffekopp'),
  product('a-paraply', 'Paraply svart'),
  product('a-troja', 'Tröja'),
  product('a-vaska', 'Datorväska', { codes: ['DV-100'] }),
  product('a-termos', 'Termos'),
  product('c-a-egen', 'Egen mugg', { kind: 'cp' }),
];
const B_PRODUCTS = [
  product('b-mugg', 'Mugg blå'),
  product('b-paraply', 'Paraply stort'),
  product('b-penna', 'Penna'),
];
/** The texts the products were "embedded" from (shared words = close). */
const A_VECTORS = {
  'a-mugg': 'mugg vit cup',
  'a-kopp': 'kaffekopp coffee cup',
  'a-paraply': 'paraply svart umbrella rain',
  'a-troja': 'troja sweater',
  'a-vaska': 'datorvaska laptop bag',
  // Close to "kaffekopp" by meaning; its title does not hold the word.
  'a-termos': 'termos kaffekopp resa',
  'c-a-egen': 'egen mugg coffee cup design',
};
const B_VECTORS = {
  'b-mugg': 'mugg bla coffee cup',
  'b-paraply': 'paraply stort umbrella rain',
  'b-penna': 'penna pen',
};

function build(options: { env?: NodeJS.ProcessEnv } = {}) {
  const db = memorySearchStore();
  db.index(A, A_PRODUCTS);
  db.index(B, B_PRODUCTS);
  const settings = new Map<string, Record<string, unknown>>([
    [A, { semantic: true }],
    [B, { semantic: true }],
  ]);
  const enabled = new Set([A, B]);
  const storeApps = {
    isEnabled: jest.fn((storeId: string) =>
      Promise.resolve(enabled.has(storeId)),
    ),
    getSettings: jest.fn((storeId: string) =>
      Promise.resolve(
        enabled.has(storeId) ? (settings.get(storeId) ?? {}) : null,
      ),
    ),
  } as unknown as StoreAppsService;
  const lexical = new SearchMatchService({} as PrismaService, storeApps);
  lexical.useStore(db);
  // A second, untouched stage 1 service over the same tables.
  const stage1 = new SearchMatchService({} as PrismaService, storeApps);
  stage1.useStore(db);
  const vectors = memoryVectorSource();
  vectors.seed(A, A_VECTORS);
  vectors.seed(B, B_VECTORS);
  const embedder = new FakeEmbedder();
  const hybrid = new HybridSearchService(
    lexical,
    storeApps,
    vectors.asService(),
    embedder.asService(),
  );
  if (options.env) hybrid.useEnv(options.env);
  const request = (
    storeId: string,
    search: unknown,
    extra: Partial<ProductSearchRequest> = {},
  ): ProductSearchRequest => ({
    storeId,
    search,
    locale: 'sv',
    includeCustom: true,
    near: true,
    ...extra,
  });
  return {
    db,
    lexical,
    stage1,
    vectors,
    embedder,
    hybrid,
    settings,
    enabled,
    request,
  };
}

/** Everything of an answer that reaches the listing, as one string. */
const bytes = (answer: ProductSearchAnswer | null) =>
  answer === null
    ? 'null'
    : JSON.stringify([
        answer.ids,
        answer.customIds,
        [...answer.rank],
        answer.meta,
        answer.capped,
        answer.nearIds ? [...answer.nearIds] : null,
      ]);

/** Queries of every lexical outcome: exact, endings, typo, relaxed, code, nothing, junk. */
const SCENARIOS: unknown[] = [
  'mugg',
  'Mugg vit',
  'muggar',
  'kaffekopp',
  'kaffe',
  'paraply',
  'paraplyy',
  'tröja',
  'troja',
  'svart tröja',
  'vit paraply mugg',
  'DV-100',
  'dv100',
  'umbrella rain',
  'coffee cup',
  'laptop bag',
  'zzzzqqq',
  'xy',
  '',
  '   ',
  null,
  42,
];

/** Spies on the lexical service and returns the objects it handed out. */
function watchLexical(lexical: SearchMatchService) {
  const answers: (ProductSearchAnswer | null)[] = [];
  const real = lexical.matchDetailed.bind(lexical);
  jest.spyOn(lexical, 'matchDetailed').mockImplementation(async (req) => {
    const detail = await real(req);
    answers.push(detail.answer);
    return detail;
  });
  return answers;
}

describe('HybridSearchService: stage 1 is untouched when semantic is off', () => {
  const cases: [string, (b: ReturnType<typeof build>) => void, boolean][] = [
    ['the caller does not ask for near results', () => undefined, false],
    [
      'the store setting is false',
      (b) => b.settings.set(A, { semantic: false }),
      true,
    ],
    [
      'the store has no setting at all (default)',
      (b) => b.settings.set(A, {}),
      true,
    ],
  ];
  it.each(cases)(
    '%s: the very object of the lexical match, nothing else touched',
    async (_name, arrange, near) => {
      const b = build();
      arrange(b);
      const handed = watchLexical(b.lexical);
      for (const search of SCENARIOS) {
        const req = b.request(A, search, near ? {} : { near: undefined });
        if (!near) delete req.near;
        const got = await b.hybrid.match(req);
        // Same reference as the lexical service returned.
        expect(got).toBe(handed[handed.length - 1]);
        // And byte for byte what an untouched stage 1 service answers.
        const { near: _near, ...stage1Request } = req;
        expect(bytes(got)).toBe(bytes(await b.stage1.match(stage1Request)));
        expect(got?.nearIds).toBeUndefined();
        if (got) expect(got.meta).not.toHaveProperty('semantic');
      }
      expect(handed).toHaveLength(SCENARIOS.length);
      expect(b.embedder.queryCalls).toEqual([]);
      expect(b.vectors.calls).toEqual({ readState: [], loadVectors: [] });
    },
  );

  it('the kill switch (SEARCH_SEMANTIC=off): the same, with the setting on', async () => {
    const b = build({ env: { SEARCH_SEMANTIC: 'off' } });
    const handed = watchLexical(b.lexical);
    for (const search of SCENARIOS) {
      const got = await b.hybrid.match(b.request(A, search));
      expect(got).toBe(handed[handed.length - 1]);
      expect(bytes(got)).toBe(
        bytes(
          await b.stage1.match({
            storeId: A,
            search,
            locale: 'sv',
            includeCustom: true,
          }),
        ),
      );
    }
    expect(b.embedder.queryCalls).toEqual([]);
    expect(b.vectors.calls).toEqual({ readState: [], loadVectors: [] });
    expect(b.settings.get(A)).toEqual({ semantic: true });
  });

  it('a store without the app: null, as before', async () => {
    const b = build();
    b.enabled.delete(A);
    expect(await b.hybrid.match(b.request(A, 'umbrella rain'))).toBeNull();
    expect(b.embedder.queryCalls).toEqual([]);
    expect(b.vectors.calls.readState).toEqual([]);
  });

  it('an index that is not READY: null, the title search runs, no near results', async () => {
    const b = build();
    b.db.indexes.get(A)!.status = 'BUILDING';
    expect(await b.hybrid.match(b.request(A, 'umbrella rain'))).toBeNull();
    expect(b.embedder.queryCalls).toEqual([]);
  });
});

describe('HybridSearchService: near results', () => {
  it('the words found nothing: every id is a near one, best first', async () => {
    const b = build();
    expect(
      (await b.lexical.matchDetailed(b.request(A, 'umbrella rain'))).reason,
    ).toBe('no-match');
    const got = await b.hybrid.match(b.request(A, 'umbrella rain'));
    expect(got).toEqual({
      ids: ['a-paraply'],
      customIds: [],
      rank: new Map([['a-paraply', 0]]),
      meta: { mode: 'relaxed', semantic: true, near_only: true },
      capped: false,
      nearIds: new Set(['a-paraply']),
    });
  });

  it('an exact match with few results: the lexical ids first, the near ones after', async () => {
    const b = build();
    const lexical = (await b.stage1.match(b.request(A, 'kaffekopp')))!;
    expect(lexical.meta).toEqual({ mode: 'exact' });
    expect(lexical.ids).toEqual(['a-kopp']);
    const got = (await b.hybrid.match(b.request(A, 'kaffekopp')))!;
    expect(got.ids).toEqual(['a-kopp', 'a-termos']);
    expect([...got.rank]).toEqual([
      ['a-kopp', 0],
      ['a-termos', 1],
    ]);
    expect([...got.nearIds!]).toEqual(['a-termos']);
    expect(got.meta).toEqual({ mode: 'exact', semantic: true });
  });

  it('never puts a near id before a lexical one, and never repeats one', async () => {
    const b = build();
    let merged = 0;
    for (const search of SCENARIOS) {
      const lexical = await b.stage1.match(b.request(A, search));
      const got = await b.hybrid.match(b.request(A, search));
      if (!got?.nearIds) {
        expect(bytes(got)).toBe(bytes(lexical));
        continue;
      }
      merged++;
      const near = got.nearIds;
      const lexIds = lexical?.ids ?? [];
      const lexCustom = lexical?.customIds ?? [];
      // The lexical ids are a prefix, in their order.
      expect(got.ids.slice(0, lexIds.length)).toEqual(lexIds);
      expect(got.customIds.slice(0, lexCustom.length)).toEqual(lexCustom);
      // The rest is exactly the near ids.
      const tail = [
        ...got.ids.slice(lexIds.length),
        ...got.customIds.slice(lexCustom.length),
      ];
      expect(new Set(tail)).toEqual(new Set(near));
      expect(tail).toHaveLength(near.size);
      expect(tail.length).toBeLessThanOrEqual(SEMANTIC_MAX_NEAR);
      // Lexical positions are unchanged and every near position is behind.
      let lastLexical = -1;
      for (const [id, position] of lexical?.rank ?? []) {
        expect(got.rank.get(id)).toBe(position);
        lastLexical = Math.max(lastLexical, position);
        expect(near.has(id)).toBe(false);
      }
      for (const id of near) {
        expect(got.rank.get(id)!).toBeGreaterThan(lastLexical);
      }
      expect(new Set([...got.ids, ...got.customIds]).size).toBe(
        got.ids.length + got.customIds.length,
      );
    }
    expect(merged).toBeGreaterThanOrEqual(4);
  });

  it('adds nothing when the words found enough, corrected a typo, or the text is a code', async () => {
    const b = build();
    const many = Array.from({ length: SEMANTIC_MIN_LEXICAL }, (_, i) =>
      product(`a-m${i}`, `Mugg nummer ${i}`),
    );
    b.db.index(A, [...A_PRODUCTS, ...many]);
    for (const search of ['mugg', 'paraplyy', 'DV-100', 'dv100', 'xy']) {
      const lexical = await b.stage1.match(b.request(A, search));
      const got = await b.hybrid.match(b.request(A, search));
      expect(bytes(got)).toBe(bytes(lexical));
      expect(got?.nearIds).toBeUndefined();
    }
    expect((await b.stage1.match(b.request(A, 'paraplyy')))?.meta.mode).toBe(
      'corrected',
    );
    expect(b.embedder.queryCalls).toEqual([]);
  });

  it('custom products are near results only when the caller lists them', async () => {
    const b = build();
    const withCustom = (await b.hybrid.match(b.request(A, 'coffee cup')))!;
    expect(withCustom.customIds).toContain('c-a-egen');
    expect(withCustom.nearIds!.has('c-a-egen')).toBe(true);
    const without = (await b.hybrid.match(
      b.request(A, 'coffee cup', { includeCustom: false }),
    ))!;
    expect(without.customIds).toEqual([]);
    expect([...without.nearIds!].some((id) => id.startsWith('c-'))).toBe(false);
    expect(without.ids).toContain('a-kopp');
  });

  it('nothing near: the lexical answer (or null) as it is', async () => {
    const b = build();
    const handed = watchLexical(b.lexical);
    const got = await b.hybrid.match(b.request(A, 'zzzzqqq'));
    expect(got).toBe(handed[0]);
    expect(got).toBeNull();
    expect(b.embedder.queryCalls).toEqual(['zzzzqqq']);
  });
});

describe('HybridSearchService: the embedder is slow, absent or failing', () => {
  const timed = async <T>(work: Promise<T>) => {
    const started = Date.now();
    const value = await work;
    return { value, ms: Date.now() - started };
  };

  it('absent (down / starting): the lexical object at once; the next request has the tail', async () => {
    const b = build();
    b.embedder.mode = 'absent';
    const handed = watchLexical(b.lexical);
    const cold = await timed(b.hybrid.match(b.request(A, 'kaffekopp')));
    expect(cold.value).toBe(handed[0]);
    expect(cold.value?.ids).toEqual(['a-kopp']);
    expect(cold.ms).toBeLessThan(60);

    // The background warm-up delivered the vector meanwhile.
    b.embedder.deliverLate();
    const warm = (await b.hybrid.match(b.request(A, 'kaffekopp')))!;
    expect(warm.ids[0]).toBe('a-kopp');
    expect(warm.nearIds!.size).toBeGreaterThan(0);
    // The embedder was not asked again: the vector came from the cache.
    expect(b.embedder.queryCalls).toEqual(['kaffekopp']);
  });

  it('slow: the lexical object within the budget, never the slow answer', async () => {
    const b = build();
    b.embedder.mode = 'slow';
    b.embedder.delayMs = 600;
    const handed = watchLexical(b.lexical);
    const got = await timed(b.hybrid.match(b.request(A, 'umbrella rain')));
    expect(got.value).toBe(handed[0]);
    expect(got.value).toBeNull();
    expect(got.ms).toBeGreaterThanOrEqual(SEMANTIC_QUERY_BUDGET_MS - 10);
    expect(got.ms).toBeLessThan(SEMANTIC_QUERY_BUDGET_MS + 150);
    await new Promise((resolve) => setTimeout(resolve, 520));
  });

  it('throwing: the lexical object', async () => {
    const b = build();
    b.embedder.mode = 'throw';
    const handed = watchLexical(b.lexical);
    const got = await b.hybrid.match(b.request(A, 'kaffekopp'));
    expect(got).toBe(handed[0]);
    expect(got?.ids).toEqual(['a-kopp']);
  });

  it('a slow vector load: the lexical object within the budget', async () => {
    const b = build();
    b.vectors.loadDelayMs = 600;
    const handed = watchLexical(b.lexical);
    const got = await timed(b.hybrid.match(b.request(A, 'kaffekopp')));
    expect(got.value).toBe(handed[0]);
    expect(got.ms).toBeLessThan(SEMANTIC_QUERY_BUDGET_MS + 150);
    await new Promise((resolve) => setTimeout(resolve, 520));
  });

  it.each([
    [
      'no vector state',
      (b: ReturnType<typeof build>) => b.vectors.states.delete(A),
    ],
    [
      'vectors still building',
      (b: ReturnType<typeof build>) =>
        (b.vectors.states.get(A)!.status = 'BUILDING'),
    ],
    [
      'vectors of another model',
      (b: ReturnType<typeof build>) =>
        (b.vectors.states.get(A)!.model_key = 'old-model'),
    ],
    [
      'too many vectors to hold',
      (b: ReturnType<typeof build>) =>
        (b.vectors.states.get(A)!.vec_count = SEMANTIC_MAX_VECTORS + 1),
    ],
    [
      'no vectors',
      (b: ReturnType<typeof build>) => (b.vectors.states.get(A)!.vec_count = 0),
    ],
  ])(
    '%s: the lexical object, the embedder is not asked',
    async (_name, arrange) => {
      const b = build();
      arrange(b);
      const handed = watchLexical(b.lexical);
      const got = await b.hybrid.match(b.request(A, 'kaffekopp'));
      expect(got).toBe(handed[0]);
      expect(b.embedder.queryCalls).toEqual([]);
      expect(b.vectors.calls.loadVectors).toEqual([]);
    },
  );

  it('a failing vector read: the lexical object, and the failure is not kept', async () => {
    const b = build();
    const real = b.vectors.loadVectors.bind(b.vectors);
    b.vectors.loadVectors = () => Promise.reject(new Error('connection lost'));
    const handed = watchLexical(b.lexical);
    expect(await b.hybrid.match(b.request(A, 'kaffekopp'))).toBe(handed[0]);
    b.vectors.loadVectors = real;
    const again = await b.hybrid.match(b.request(A, 'kaffekopp'));
    expect(again?.nearIds?.size).toBeGreaterThan(0);
  });
});

describe('HybridSearchService: tenant isolation', () => {
  it('near ids of a store come from that store only, for the same query', async () => {
    const b = build();
    const aIds = new Set(Object.keys(A_VECTORS));
    const bIds = new Set(Object.keys(B_VECTORS));
    for (const search of ['umbrella rain', 'coffee cup', 'paraply', 'mugg']) {
      const a = await b.hybrid.match(b.request(A, search));
      const bb = await b.hybrid.match(b.request(B, search));
      // Asked again in the other order, from the caches.
      const b2 = await b.hybrid.match(b.request(B, search));
      const a2 = await b.hybrid.match(b.request(A, search));
      for (const answer of [a, a2]) {
        for (const id of [
          ...(answer?.ids ?? []),
          ...(answer?.customIds ?? []),
        ]) {
          expect(aIds.has(id)).toBe(true);
        }
      }
      for (const answer of [bb, b2]) {
        for (const id of [
          ...(answer?.ids ?? []),
          ...(answer?.customIds ?? []),
        ]) {
          expect(bIds.has(id)).toBe(true);
        }
      }
      expect(bytes(a2)).toBe(bytes(a));
      expect(bytes(b2)).toBe(bytes(bb));
    }
    const umbrellaA = await b.hybrid.match(b.request(A, 'umbrella rain'));
    const umbrellaB = await b.hybrid.match(b.request(B, 'umbrella rain'));
    expect(umbrellaA?.ids).toEqual(['a-paraply']);
    expect(umbrellaB?.ids).toEqual(['b-paraply']);
  });

  it('the vectors are loaded per store and no cache entry is shared', async () => {
    const b = build();
    await b.hybrid.match(b.request(A, 'umbrella rain'));
    await b.hybrid.match(b.request(B, 'umbrella rain'));
    await b.hybrid.match(b.request(A, 'umbrella rain'));
    await b.hybrid.match(b.request(B, 'umbrella rain'));
    // One matrix load per store, each for its own id.
    expect(b.vectors.calls.loadVectors).toEqual([A, B]);
    // The query vector cache is per store: B did not reuse A's entry.
    expect(b.embedder.queryCalls).toEqual(['umbrella rain', 'umbrella rain']);
    expect(new Set(b.vectors.calls.readState)).toEqual(new Set([A, B]));
  });

  it('a store with the setting off gets nothing of a store with it on', async () => {
    const b = build();
    b.settings.set(B, { semantic: false });
    const a = await b.hybrid.match(b.request(A, 'umbrella rain'));
    expect(a?.nearIds?.size).toBe(1);
    const handed = watchLexical(b.lexical);
    const got = await b.hybrid.match(b.request(B, 'umbrella rain'));
    expect(got).toBe(handed[0]);
    expect(got).toBeNull();
    expect(b.vectors.calls.loadVectors).toEqual([A]);
  });

  it('an empty store never borrows vectors', async () => {
    const b = build();
    b.vectors.rows.delete(B);
    await b.hybrid.match(b.request(A, 'umbrella rain'));
    expect(await b.hybrid.match(b.request(B, 'umbrella rain'))).toBeNull();
  });
});

describe('HybridSearchService: paging stability', () => {
  it('the same request answers the same list, from memory', async () => {
    const b = build();
    const page1 = await b.hybrid.match(b.request(A, 'coffee cup'));
    const calls = [
      b.embedder.queryCalls.length,
      b.vectors.calls.loadVectors.length,
    ];
    const page2 = await b.hybrid.match(b.request(A, 'coffee cup'));
    const page3 = await b.hybrid.match(b.request(A, '  Coffee   CUP '));
    expect(page1?.nearIds?.size).toBeGreaterThan(1);
    expect(bytes(page2)).toBe(bytes(page1));
    expect(bytes(page3)).toBe(bytes(page1));
    expect([
      b.embedder.queryCalls.length,
      b.vectors.calls.loadVectors.length,
    ]).toEqual(calls);
    // A new object per request: a caller may not change another's answer.
    expect(page2).not.toBe(page1);
  });

  it('a cold embedder only leaves the tail out: lexical positions are the same on both pages', async () => {
    const b = build();
    b.embedder.mode = 'absent';
    const page1 = (await b.hybrid.match(b.request(A, 'kaffekopp')))!;
    b.embedder.deliverLate();
    const page2 = (await b.hybrid.match(b.request(A, 'kaffekopp')))!;
    expect(page1.nearIds).toBeUndefined();
    expect(page2.ids.slice(0, page1.ids.length)).toEqual(page1.ids);
    for (const [id, position] of page1.rank) {
      expect(page2.rank.get(id)).toBe(position);
    }
    expect(page2.ids.length).toBeGreaterThan(page1.ids.length);
  });

  it('a later page (nearKnown) repeats the tail of its first page and never works one out', async () => {
    const b = build();
    const later = (text: string) => ({
      ...b.request(A, text),
      nearKnown: true,
    });
    // Page 1 was answered cold (no tail): page 2 must not gain one, even
    // with the embedder warm by then.
    const handed = watchLexical(b.lexical);
    const page2 = await b.hybrid.match(later('kaffekopp'));
    expect(page2).toBe(handed[0]);
    expect(page2?.nearIds).toBeUndefined();
    expect(b.embedder.queryCalls).toEqual([]);
    expect(b.vectors.calls.loadVectors).toEqual([]);

    // Page 1 had the tail: page 2 has the same one, from memory.
    const page1 = await b.hybrid.match(b.request(A, 'kaffekopp'));
    expect(page1?.nearIds?.size).toBeGreaterThan(0);
    const calls = b.embedder.queryCalls.length;
    expect(bytes(await b.hybrid.match(later('kaffekopp')))).toBe(bytes(page1));
    expect(b.embedder.queryCalls.length).toBe(calls);
    // Another store's first page is no first page of this one.
    expect(
      (await b.hybrid.match({ ...b.request(B, 'kaffekopp'), nearKnown: true }))
        ?.nearIds,
    ).toBeUndefined();
  });

  it('new vectors (vec_version) replace the list; a different custom flag has its own', async () => {
    const b = build();
    const now = jest.spyOn(Date, 'now');
    const start = Date.now();
    now.mockReturnValue(start);
    const before = await b.hybrid.match(b.request(A, 'umbrella rain'));
    expect(before?.ids).toEqual(['a-paraply']);
    b.vectors.seed(A, {
      ...A_VECTORS,
      'a-regn': 'regnjacka umbrella rain coat',
    });
    // Inside the state TTL the old list is still served.
    expect(bytes(await b.hybrid.match(b.request(A, 'umbrella rain')))).toBe(
      bytes(before),
    );
    now.mockReturnValue(start + 6000);
    const after = await b.hybrid.match(b.request(A, 'umbrella rain'));
    expect(after?.ids).toEqual(['a-paraply', 'a-regn']);
    expect(b.vectors.calls.loadVectors).toEqual([A, A]);
    now.mockRestore();
  });
});
