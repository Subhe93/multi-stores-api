import { buildVocabulary, expandQuery, type VocabTerm } from './search-fuzzy';
import {
  NEAR_TAIL_MAX,
  rankCandidates,
  type CandidateRow,
} from './search-rank';
import { planQuery } from './search-text';

/**
 * rankCandidates on hand-written candidate rows: the near tail behind the
 * strict matches, compound matches outside the description only, and the
 * correction that is reported for the returned products.
 */

const term = (t: string, inTitle = true, docCount = 1): VocabTerm => ({
  term: t,
  docCount,
  inTitle,
});

function row(
  id: string,
  title: string,
  hits: { title?: string[]; key?: string[]; body?: string[] },
): CandidateRow {
  return {
    kind: 'p',
    ref_id: id,
    locale: 'sv',
    title_norm: title,
    title_hit: hits.title ?? [],
    key_hit: hits.key ?? [],
    body_hit: hits.body ?? [],
    code_hit: [],
  };
}

function rank(
  query: string,
  vocabulary: VocabTerm[],
  rows: CandidateRow[],
  maxIds?: number,
) {
  const plan = planQuery(query, 'sv')!;
  const { expansions } = expandQuery(plan.tokens, buildVocabulary(vocabulary));
  return rankCandidates(rows, plan, expansions, 'sv', maxIds);
}

describe('rankCandidates: near matches behind the strict ones', () => {
  const vocabulary = [term('mug'), term('kaffemugg'), term('muggar')];

  it('mugg finds "Mug" although "Kaffemugg" matches strictly', () => {
    const result = rank('mugg', vocabulary, [
      row('mug', 'mug', { title: ['mug'] }),
      row('kaffemugg', 'kaffemugg', { title: ['kaffemugg'] }),
      row('muggar', 'muggar 4 pack', { title: ['muggar'] }),
    ])!;
    expect(result.mode).toBe('exact');
    expect(result.products.map((p) => p.id)).toEqual([
      'muggar',
      'kaffemugg',
      // One edit away, in the title: behind every strict match.
      'mug',
    ]);
    expect(result.products.map((p) => p.near ?? false)).toEqual([
      false,
      false,
      true,
    ]);
    // Nothing is announced as corrected.
    expect(result.corrections).toEqual([null]);
    expect(result.capped).toBe(false);
  });

  it('a near match stays behind a strict match with a lower score', () => {
    const result = rank('mugg', vocabulary, [
      row('mug', 'mug', { title: ['mug'] }),
      // Strict, but only a word of the description.
      row('weak', 'tallrik', { body: ['muggar'] }),
    ])!;
    expect(result.products.map((p) => p.id)).toEqual(['weak', 'mug']);
    expect(result.products[1].score).toBeGreaterThan(result.products[0].score);
  });

  it('a correction that is only in the description, or two edits away, does not join', () => {
    const result = rank(
      'nyckelring',
      [term('nyckelringar'), term('nyckelrnig'), term('nyckelrimm')],
      [
        row('strict', 'nyckelringar', { title: ['nyckelringar'] }),
        row('body-typo', 'sak', { body: ['nyckelrnig'] }),
        row('two-edits', 'nyckelrimm', { title: ['nyckelrimm'] }),
        row('key-typo', 'annat', { key: ['nyckelrnig'] }),
      ],
    )!;
    expect(result.mode).toBe('exact');
    expect(result.products.map((p) => p.id)).toEqual(['strict', 'key-typo']);
  });

  it('two words: every word must match, strictly or nearly', () => {
    const result = rank(
      'svart mugg',
      [term('svart'), term('mug'), term('kaffemugg')],
      [
        row('strict', 'svart kaffemugg', { title: ['svart', 'kaffemugg'] }),
        row('near', 'svart mug', { title: ['svart', 'mug'] }),
        row('half', 'mug', { title: ['mug'] }),
      ],
    )!;
    expect(result.mode).toBe('exact');
    expect(result.products.map((p) => p.id)).toEqual(['strict', 'near']);
  });

  it('the tail is bounded and never pushes the list past the cap', () => {
    const rows = [row('strict', 'kaffemugg', { title: ['kaffemugg'] })];
    for (let i = 0; i < NEAR_TAIL_MAX + 10; i++) {
      rows.push(
        row(`mug-${String(i).padStart(3, '0')}`, 'mug', { title: ['mug'] }),
      );
    }
    const result = rank('mugg', vocabulary, rows)!;
    expect(result.products).toHaveLength(1 + NEAR_TAIL_MAX);
    expect(result.products[0].id).toBe('strict');
    // The tail being cut is not "more than the cap matched".
    expect(result.capped).toBe(false);

    const capped = rank('mugg', vocabulary, rows, 3)!;
    expect(capped.products.map((p) => p.id)).toEqual([
      'strict',
      'mug-000',
      'mug-001',
    ]);
    expect(capped.capped).toBe(false);
  });

  it('without a strict match the tiers are as before: corrected', () => {
    const result = rank(
      'mugg',
      [term('mug')],
      [row('mug', 'mug', { title: ['mug'] })],
    )!;
    expect(result.mode).toBe('corrected');
    expect(result.products).toEqual([expect.objectContaining({ id: 'mug' })]);
    expect(result.products[0].near).toBeUndefined();
  });
});

describe('rankCandidates: a typo of a store word that starts with another store word', () => {
  const vocabulary = [term('namnskylt'), term('namn'), term('halsband')];
  const rows = [
    row('skylt-title', 'namnskylt i tra', { title: ['namnskylt'] }),
    row('skylt-key', 'dorrskylt', { key: ['namnskylt'] }),
    row('skylt-body', 'skylt', { body: ['namnskylt'] }),
    row('namn-title', 'halsband med namn', { title: ['namn'] }),
    row('namn-key', 'mugg', { key: ['namn'] }),
  ];

  it('namnskyllt: the products of namnskylt, mode corrected', () => {
    const result = rank('namnskyllt', vocabulary, rows)!;
    expect(result.mode).toBe('corrected');
    expect(result.corrections).toEqual(['namnskylt']);
    expect(result.products.map((p) => p.id)).toEqual([
      'skylt-title',
      'skylt-key',
      'skylt-body',
    ]);
    expect(result.products.some((p) => p.near)).toBe(false);
  });

  it('namnskylt (a store word) keeps its part "namn", mode exact', () => {
    const result = rank('namnskylt', vocabulary, rows)!;
    expect(result.mode).toBe('exact');
    expect(result.products.map((p) => p.id)).toEqual([
      'skylt-title',
      'skylt-key',
      'namn-title',
      'namn-key',
      'skylt-body',
    ]);
  });
});

describe('rankCandidates: compound matches', () => {
  // "ring" is inside half the words of a Swedish description.
  const vocabulary = [
    term('ring'),
    term('nyckelring'),
    term('leverering', false, 40),
    term('hantering', false, 30),
    term('springa', false, 5),
  ];

  it('count in the title and the key words, not in the description', () => {
    const result = rank('ring', vocabulary, [
      row('ring', 'ring i silver', { title: ['ring'] }),
      row('nyckelring', 'nyckelring', { title: ['nyckelring'] }),
      row('tagged', 'present', { key: ['nyckelring'] }),
      // Noise: the word only occurs inside description words.
      row('noise-1', 'tallrik', { body: ['leverering', 'hantering'] }),
      row('noise-2', 'skor', { body: ['springa'] }),
      // The whole word in a description still counts.
      row('mention', 'ask', { body: ['ring'] }),
    ])!;
    expect(result.mode).toBe('exact');
    expect(result.products.map((p) => p.id)).toEqual([
      'ring',
      'nyckelring',
      'tagged',
      'mention',
    ]);
  });

  it('a query that only has description compounds matches nothing', () => {
    expect(
      rank('ring', vocabulary.slice(2), [
        row('noise-1', 'tallrik', { body: ['leverering', 'hantering'] }),
        row('noise-2', 'skor', { body: ['springa'] }),
      ]),
    ).toBeNull();
  });

  it('the parts of a typed compound follow the same rule', () => {
    const result = rank(
      'kaffemugg',
      [term('mugg'), term('kaffe', false)],
      [
        row('title', 'mugg', { title: ['mugg'] }),
        row('body', 'tallrik', { body: ['mugg', 'kaffe'] }),
      ],
    )!;
    expect(result.products.map((p) => p.id)).toEqual(['title']);
  });
});

describe('rankCandidates: the correction that is reported', () => {
  it('is the term the returned products matched, not the heaviest expansion', () => {
    // "tralla" is one edit from "tralle" (a title word, sorted first among
    // the expansions) and from "trolla", the only one with a product among
    // the candidates.
    const vocabulary = [term('tralle', true, 9), term('trolla', false, 1)];
    const plan = planQuery('tralla', 'sv')!;
    const { expansions } = expandQuery(
      plan.tokens,
      buildVocabulary(vocabulary),
    );
    expect(expansions[0].map((e) => e.term)).toEqual(['tralle', 'trolla']);
    const result = rankCandidates(
      [row('p1', 'lek', { key: ['trolla'] })],
      plan,
      expansions,
      'sv',
    )!;
    expect(result.mode).toBe('corrected');
    expect(result.corrections).toEqual(['trolla']);
  });

  it('among several, the term of the most returned products', () => {
    const vocabulary = [term('tralle'), term('trolla')];
    const result = rank('tralla', vocabulary, [
      row('a', 'tralle', { title: ['tralle'] }),
      row('b', 'x', { body: ['trolla'] }),
      row('c', 'y', { body: ['trolla'] }),
    ])!;
    expect(result.products[0].id).toBe('a');
    expect(result.corrections).toEqual(['trolla']);
  });

  it('a tie goes to the better ranked product', () => {
    const result = rank(
      'tralla',
      [term('tralle'), term('trolla')],
      [
        row('a', 'tralle', { title: ['tralle'] }),
        row('b', 'x', { body: ['trolla'] }),
      ],
    )!;
    expect(result.corrections).toEqual(['tralle']);
  });

  it('a word the returned products matched as typed is not corrected', () => {
    const result = rank(
      'svart tralla',
      [term('svart'), term('tralle')],
      [row('a', 'svart tralle', { title: ['svart', 'tralle'] })],
    )!;
    expect(result.mode).toBe('corrected');
    expect(result.corrections).toEqual([null, 'tralle']);
  });

  it('relaxed: a word no product matched has no correction', () => {
    const result = rank(
      'svart tralla',
      [term('svart'), term('tralle')],
      [row('a', 'svart', { title: ['svart'] })],
    )!;
    expect(result.mode).toBe('relaxed');
    expect(result.tokenMatched).toEqual([true, false]);
    expect(result.corrections).toEqual([null, null]);
  });
});
