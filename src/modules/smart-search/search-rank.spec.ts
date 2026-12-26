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

  it('namnskyllt: the products of namnskylt in the same order, mode corrected', () => {
    const result = rank('namnskyllt', vocabulary, rows)!;
    expect(result.mode).toBe('corrected');
    expect(result.corrections).toEqual(['namnskylt']);
    // "namn" is not a match as typed any more: it is the head of the
    // correction, as for the correctly typed word below.
    expect(result.products.map((p) => p.id)).toEqual(
      rank('namnskylt', vocabulary, rows)!.products.map((p) => p.id),
    );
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

describe('rankCandidates: the expansions of a correction', () => {
  const vocabulary = [
    term('namnskylt'),
    term('namnskyltar'),
    term('namnskylten'),
    term('dorrnamnskylt', false),
    term('personlig'),
  ];
  const rows = [
    row('exact-title', 'personlig namnskylt', {
      title: ['personlig', 'namnskylt'],
    }),
    row('plural-title', 'namnskyltar i tra', { title: ['namnskyltar'] }),
    row('definite-title', 'namnskylten for dorren', {
      title: ['namnskylten'],
    }),
    row('compound-key', 'dorrdekoration', { key: ['dorrnamnskylt'] }),
    row('exact-body', 'brevlada', { body: ['namnskylt'] }),
    row('plural-body', 'ram', { body: ['namnskyltar'] }),
    row('compound-body', 'kruka', { body: ['dorrnamnskylt'] }),
  ];
  const ids = (query: string) =>
    rank(query, vocabulary, rows)!.products.map((p) => p.id);

  it('namnskyllt returns the products of namnskylt, in the same order', () => {
    const right = rank('namnskylt', vocabulary, rows)!;
    const typo = rank('namnskyllt', vocabulary, rows)!;
    expect(right.mode).toBe('exact');
    expect(ids('namnskylt')).toEqual([
      'exact-title',
      'definite-title',
      'plural-title',
      'compound-key',
      'exact-body',
      'plural-body',
    ]);
    expect(ids('namnskyllt')).toEqual(ids('namnskylt'));
    expect(typo.mode).toBe('corrected');
    expect(typo.products.some((p) => p.near)).toBe(false);
    // Half the score of the correctly typed word, product by product.
    typo.products.forEach((p, i) =>
      expect(p.score).toBeCloseTo(right.products[i].score / 2, 10),
    );
  });

  it('the correction that is reported is the corrected word, not its expansions', () => {
    // Most returned products matched through "namnskyltar" / "namnskylten".
    expect(rank('namnskyllt', vocabulary, rows)!.corrections).toEqual([
      'namnskylt',
    ]);
    const plural = rows.filter((r) => r.ref_id.startsWith('plural'));
    expect(rank('namnskyllt', vocabulary, plural)!.corrections).toEqual([
      'namnskylt',
    ]);
  });

  it('a compound of the correction counts in titles and key words only', () => {
    expect(ids('namnskyllt')).not.toContain('compound-body');
    expect(
      rank(
        'namnskyllt',
        vocabulary,
        rows.filter((r) => r.ref_id === 'compound-body'),
      ),
    ).toBeNull();
  });

  it('with another word every word has to match', () => {
    const result = rank('personlig namnskyllt', vocabulary, rows)!;
    expect(result.mode).toBe('corrected');
    expect(result.products.map((p) => p.id)).toEqual(['exact-title']);
    expect(result.corrections).toEqual([null, 'namnskylt']);
  });

  it('does not join the near tail behind strict matches', () => {
    // "mugg": strict through "kaffemugg"; "mug" is one edit away and joins
    // the tail; "mugholder" is only an expansion of that correction.
    const result = rank(
      'mugg',
      [term('mug'), term('mugholder'), term('kaffemugg')],
      [
        row('strict', 'kaffemugg', { title: ['kaffemugg'] }),
        row('near', 'mug', { title: ['mug'] }),
        row('expanded', 'mugholder', { title: ['mugholder'] }),
      ],
    )!;
    expect(result.mode).toBe('exact');
    expect(result.products.map((p) => p.id)).toEqual(['strict', 'near']);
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

  it('the primary correction is reported, however many products the other words have', () => {
    // "tralle" is the primary correction (alphabet, all else equal).
    const vocabulary = [term('tralle'), term('trolla')];
    const result = rank('tralla', vocabulary, [
      row('a', 'tralle', { title: ['tralle'] }),
      row('b', 'x', { body: ['trolla'] }),
      row('c', 'y', { body: ['trolla'] }),
      row('d', 'trolla', { title: ['trolla'] }),
      row('e', 'trolla 2', { title: ['trolla'] }),
    ])!;
    // The description matches of the other word are not listed at all.
    expect(result.products.map((p) => [p.id, p.near ?? false])).toEqual([
      ['a', false],
      ['d', true],
      ['e', true],
    ]);
    expect(result.corrections).toEqual(['tralle']);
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

describe('rankCandidates: one primary correction per mistyped word', () => {
  // Shaped like the production store: "penna" alone is rarer than "pens".
  const vocabulary = [
    term('penna', true, 19),
    term('pennan', false, 4),
    term('kulspetspenna', true, 97),
    term('pana', true, 1),
    term('pens', true, 24),
    term('svart', true, 50),
    term('mugg', true, 30),
  ];
  const rows = [
    row('title-is', 'penna', { title: ['penna'] }),
    row('a-title', 'penna bla', { title: ['penna'] }),
    row('compound-title', 'kulspetspenna karter', {
      title: ['kulspetspenna'],
    }),
    row('ending-body', 'etui', { body: ['pennan'] }),
    row('exact-body', 'block', { body: ['penna'] }),
    row('compound-body', 'skrivbord', { body: ['kulspetspenna'] }),
    row('a-pana', 'pana mugg', { title: ['pana', 'mugg'] }),
    row('a-pens', 'karter ball pens', { title: ['pens'] }),
    row('b-pens', 'prescot ball pens', { key: ['pens'] }),
    row('body-pens', 'box', { body: ['pens'] }),
  ];

  it('pena: the products of penna in their order, then a tail of the other words', () => {
    const right = rank('penna', vocabulary, rows)!;
    const typo = rank('pena', vocabulary, rows)!;
    expect(right.mode).toBe('exact');
    const rightIds = right.products.map((p) => p.id);
    expect(rightIds).toEqual([
      'title-is',
      'a-title',
      'compound-title',
      'exact-body',
      'ending-body',
    ]);
    expect(typo.mode).toBe('corrected');
    expect(typo.corrections).toEqual(['penna']);
    const main = typo.products.filter((p) => !p.near);
    expect(main.map((p) => p.id)).toEqual(rightIds);
    // Behind them, title and key hits of "pana" / "pens" only.
    expect(typo.products.slice(main.length).map((p) => p.id)).toEqual([
      'a-pana',
      'a-pens',
      'b-pens',
    ]);
    expect(typo.products.slice(main.length).every((p) => p.near)).toBe(true);
  });

  it('the tail never outvotes the primary correction and is bounded', () => {
    const crowd = [
      row('only', 'penna', { title: ['penna'] }),
      ...Array.from({ length: NEAR_TAIL_MAX + 6 }, (_, i) =>
        row(`pens-${String(i).padStart(2, '0')}`, 'ball pens', {
          title: ['pens'],
        }),
      ),
    ];
    const result = rank('pena', vocabulary, crowd)!;
    expect(result.products[0].id).toBe('only');
    expect(result.products).toHaveLength(1 + NEAR_TAIL_MAX);
    expect(result.corrections).toEqual(['penna']);
    expect(result.capped).toBe(false);
    // The cap on ids holds with the tail.
    expect(rank('pena', vocabulary, crowd, 5)!.products).toHaveLength(5);
  });

  it('a product that says both words is a product of the primary correction', () => {
    const result = rank('pena', vocabulary, [
      row('both', 'pens', { title: ['pens'], body: ['penna'] }),
      row('other', 'pens', { title: ['pens'] }),
    ])!;
    expect(result.products.map((p) => [p.id, p.near ?? false])).toEqual([
      ['both', false],
      ['other', true],
    ]);
    // Scored as typing "penna" scores it: the description hit only.
    expect(result.products[0].score).toBeCloseTo(
      rank('penna', vocabulary, [row('both', 'pens', { body: ['penna'] })])!
        .products[0].score / 2,
      10,
    );
  });

  it('two words: the other reading only behind', () => {
    const result = rank('svart pena', vocabulary, [
      row('pana', 'svart pana', { title: ['svart', 'pana'] }),
      row('penna', 'penna', { title: ['penna'], key: ['svart'] }),
      row('phrase', 'svart penna', { title: ['svart', 'penna'] }),
      row('no-colour', 'penna', { title: ['penna'] }),
    ])!;
    expect(result.mode).toBe('corrected');
    expect(result.products.map((p) => [p.id, p.near ?? false])).toEqual([
      // The title says the corrected phrase.
      ['phrase', false],
      ['penna', false],
      ['pana', true],
    ]);
    expect(result.corrections).toEqual([null, 'penna']);
  });

  it('only the other words have products: they answer, and are the correction shown', () => {
    const result = rank('pena', vocabulary, [
      row('a-pens', 'karter ball pens', { title: ['pens'] }),
      row('body-pens', 'box', { body: ['pens'] }),
      row('a-pana', 'pana mugg', { title: ['pana'] }),
    ])!;
    expect(result.mode).toBe('corrected');
    expect(result.products.map((p) => p.id)).toEqual([
      'a-pana',
      'a-pens',
      'body-pens',
    ]);
    expect(result.products.some((p) => p.near)).toBe(false);
    expect(result.corrections).toEqual(['pens']);
    // With another word too.
    const two = rank('svart pena', vocabulary, [
      row('pana', 'svart pana', { title: ['svart', 'pana'] }),
      row('no-colour', 'penna', { title: ['penna'] }),
    ])!;
    expect(two.mode).toBe('corrected');
    expect(two.products.map((p) => p.id)).toEqual(['pana']);
    expect(two.corrections).toEqual([null, 'pana']);
  });

  it('relaxed: the products of the primary correction, not of the other words', () => {
    const result = rank('pena helikopter', vocabulary, [
      row('a-pana', 'pana mugg', { title: ['pana'] }),
      row('a-title', 'penna bla', { title: ['penna'] }),
    ])!;
    expect(result.mode).toBe('relaxed');
    expect(result.products.map((p) => p.id)).toEqual(['a-title']);
    expect(result.tokenMatched).toEqual([true, false]);
    expect(result.corrections).toEqual(['penna', null]);
    // Nothing but the other word: it answers.
    const other = rank('pena helikopter', vocabulary, [
      row('a-pana', 'pana mugg', { title: ['pana'] }),
    ])!;
    expect(other.mode).toBe('relaxed');
    expect(other.products.map((p) => p.id)).toEqual(['a-pana']);
    expect(other.tokenMatched).toEqual([true, false]);
    expect(other.corrections).toEqual(['pana', null]);
  });

  it('in the exact tier the near tail is as before', () => {
    // "mugg" matches strictly through "kaffemugg"; "mug" and "mygg" are
    // one edit away and both join the tail.
    const result = rank(
      'mugg',
      [term('kaffemugg'), term('mug'), term('mygg')],
      [
        row('strict', 'kaffemugg', { title: ['kaffemugg'] }),
        row('mug', 'mug', { title: ['mug'] }),
        row('mygg', 'mygg', { title: ['mygg'] }),
      ],
    )!;
    expect(result.mode).toBe('exact');
    expect(result.products.map((p) => p.id)).toEqual(['strict', 'mug', 'mygg']);
  });
});
