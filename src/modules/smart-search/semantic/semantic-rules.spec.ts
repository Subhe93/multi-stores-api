import type {
  ProductSearchAnswer,
  ProductSearchMeta,
} from '../../../common/ports/product-search.port';
import { VECTOR_DIM } from './embed-model';
import {
  SEMANTIC_MAX_NEAR,
  SEMANTIC_MIN_LEXICAL,
  buildStoreVectors,
  mergeNear,
  selectNear,
  shouldAddNear,
} from './semantic-rules';
import { fakeVector } from './testing/fake-embedder.mockspec';

function answer(
  count: number,
  meta: ProductSearchMeta = { mode: 'exact' },
  capped = false,
): ProductSearchAnswer {
  const ids = Array.from({ length: count }, (_, i) => `p-${i}`);
  return {
    ids,
    customIds: [],
    rank: new Map(ids.map((id, i) => [id, i])),
    meta,
    capped,
  };
}

const rowsOf = (texts: Record<string, string>) =>
  Object.entries(texts).map(([id, text]) => ({
    kind: id.startsWith('c-') ? 'cp' : 'p',
    ref_id: id,
    embedding: new Uint8Array(fakeVector(text).buffer),
  }));

describe('shouldAddNear', () => {
  const ok = (a: ProductSearchAnswer) => ({ reason: 'ok' as const, answer: a });

  it.each([
    ['no-match', { reason: 'no-match' as const, answer: null }, 'kaffe', true],
    ['relaxed', ok(answer(40, { mode: 'relaxed' })), 'kaffe kopp', true],
    ['exact, few results', ok(answer(SEMANTIC_MIN_LEXICAL - 1)), 'kaffe', true],
    ['exact, enough results', ok(answer(SEMANTIC_MIN_LEXICAL)), 'kaffe', false],
    [
      'corrected (the typo was the problem)',
      ok(answer(2, { mode: 'corrected', corrected: 'kaffe' })),
      'kafe',
      false,
    ],
    [
      'index did not answer',
      { reason: 'unavailable' as const, answer: null },
      'kaffe',
      false,
    ],
    ['cut answer', ok(answer(3, { mode: 'relaxed' }, true)), 'kaffe', false],
    [
      'article number',
      { reason: 'no-match' as const, answer: null },
      '12-4500',
      false,
    ],
    [
      'code with two letters',
      { reason: 'no-match' as const, answer: null },
      'MG-100',
      false,
    ],
    [
      'two characters',
      { reason: 'no-match' as const, answer: null },
      'ab',
      false,
    ],
    ['blank', { reason: 'no-match' as const, answer: null }, '   ', false],
    [
      'arabic word',
      { reason: 'no-match' as const, answer: null },
      'قهوة',
      true,
    ],
  ])('%s', (_name, lexical, text, expected) => {
    expect(shouldAddNear(lexical, text)).toBe(expected);
  });

  it('counts custom products with the lexical results', () => {
    const a = answer(5);
    a.customIds = ['c-1', 'c-2', 'c-3'];
    expect(shouldAddNear(ok(a), 'kaffe')).toBe(false);
  });
});

describe('selectNear', () => {
  const vectors = buildStoreVectors(
    rowsOf({
      'p-mug': 'kaffe kopp mugg',
      'p-cup': 'kaffe kopp',
      'p-tea': 'te kopp',
      'p-shirt': 'svart troja',
      'c-mug': 'kaffe kopp',
      'p-twin-b': 'paraply regn',
      'p-twin-a': 'paraply regn',
    }),
    VECTOR_DIM,
  );
  const none = new Set<string>();

  it('ranks by cosine, best first', () => {
    const hits = selectNear(vectors, fakeVector('kaffe kopp'), {
      exclude: none,
      includeCustom: false,
      max: 3,
    });
    expect(hits.map((h) => h.id)).toEqual(['p-cup', 'p-mug', 'p-tea']);
    expect(hits[0].score).toBeCloseTo(1, 3);
    expect(hits[0].score).toBeGreaterThan(hits[1].score);
  });

  it('never returns an excluded (lexical) id', () => {
    const hits = selectNear(vectors, fakeVector('kaffe kopp'), {
      exclude: new Set(['p-cup']),
      includeCustom: false,
    });
    expect(hits.map((h) => h.id)).not.toContain('p-cup');
    expect(hits[0].id).toBe('p-mug');
  });

  it('returns custom products only when asked', () => {
    const without = selectNear(vectors, fakeVector('kaffe kopp'), {
      exclude: none,
      includeCustom: false,
    });
    expect(without.some((h) => h.custom)).toBe(false);
    const withCustom = selectNear(vectors, fakeVector('kaffe kopp'), {
      exclude: none,
      includeCustom: true,
      max: 2,
    });
    // Equal score: the id decides.
    expect(withCustom.map((h) => [h.id, h.custom])).toEqual([
      ['c-mug', true],
      ['p-cup', false],
    ]);
  });

  it('breaks ties by id, whatever the row order', () => {
    const hits = selectNear(vectors, fakeVector('paraply regn'), {
      exclude: none,
      includeCustom: false,
      max: 2,
    });
    expect(hits.map((h) => h.id)).toEqual(['p-twin-a', 'p-twin-b']);
  });

  it('caps the list', () => {
    const many: Record<string, string> = {};
    for (let i = 0; i < 40; i++)
      many[`p-${String(i).padStart(2, '0')}`] = `kaffe kopp nr${i}`;
    const hits = selectNear(
      buildStoreVectors(rowsOf(many), VECTOR_DIM),
      fakeVector('kaffe kopp'),
      { exclude: none, includeCustom: false },
    );
    expect(hits).toHaveLength(SEMANTIC_MAX_NEAR);
  });

  it('answers nothing for a zero or wrong-sized query', () => {
    const options = { exclude: none, includeCustom: true };
    expect(selectNear(vectors, new Int8Array(VECTOR_DIM), options)).toEqual([]);
    expect(selectNear(vectors, new Int8Array(10), options)).toEqual([]);
  });

  it('leaves out rows of another size', () => {
    const built = buildStoreVectors(
      [
        ...rowsOf({ 'p-ok': 'kaffe' }),
        { kind: 'p', ref_id: 'p-short', embedding: new Uint8Array(12) },
      ],
      VECTOR_DIM,
    );
    expect(built.ids).toEqual(['p-ok']);
  });
});

describe('mergeNear', () => {
  it('appends near ids after the lexical ones and continues the positions', () => {
    const lexical = answer(3);
    lexical.customIds = ['c-9'];
    (lexical.rank as Map<string, number>).set('c-9', 3);
    const before = JSON.stringify([
      lexical.ids,
      lexical.customIds,
      [...lexical.rank],
    ]);
    const merged = mergeNear(lexical, [
      { id: 'n-1', custom: false },
      { id: 'c-n', custom: true },
      // Already a lexical hit: never a near one.
      { id: 'p-1', custom: false },
    ]);
    expect(merged).not.toBe(lexical);
    expect(merged.ids).toEqual(['p-0', 'p-1', 'p-2', 'n-1']);
    expect(merged.customIds).toEqual(['c-9', 'c-n']);
    expect([...merged.rank]).toEqual([
      ['p-0', 0],
      ['p-1', 1],
      ['p-2', 2],
      ['c-9', 3],
      ['n-1', 4],
      ['c-n', 5],
    ]);
    expect([...merged.nearIds!]).toEqual(['n-1', 'c-n']);
    expect(merged.meta).toEqual({ mode: 'exact', semantic: true });
    // The lexical answer itself is untouched.
    expect(
      JSON.stringify([lexical.ids, lexical.customIds, [...lexical.rank]]),
    ).toBe(before);
    expect(lexical.meta).toEqual({ mode: 'exact' });
  });

  it('keeps the words of a relaxed answer', () => {
    const merged = mergeNear(
      answer(2, { mode: 'relaxed', suggestions: ['kaffe'] }),
      [{ id: 'n-1', custom: false }],
    );
    expect(merged.meta).toEqual({
      mode: 'relaxed',
      suggestions: ['kaffe'],
      semantic: true,
    });
  });

  it('without a lexical answer every id is a near one', () => {
    const merged = mergeNear(null, [
      { id: 'n-1', custom: false },
      { id: 'c-2', custom: true },
    ]);
    expect(merged).toEqual({
      ids: ['n-1'],
      customIds: ['c-2'],
      rank: new Map([
        ['n-1', 0],
        ['c-2', 1],
      ]),
      meta: { mode: 'relaxed', semantic: true, near_only: true },
      capped: false,
      nearIds: new Set(['n-1', 'c-2']),
    });
  });
});
