import {
  bestCorrection,
  buildVocabulary,
  editDistance,
  expandQuery,
  expandToken,
  FUZZY_COST,
  hasStrictExpansion,
  QUERY_WORK_BUDGET,
  SCAN_COST,
  MAX_ALTERNATIVE_CORRECTIONS,
  MAX_EXPANSIONS_PER_TOKEN,
  maxEditsFor,
  type VocabTerm,
} from './search-fuzzy';

const vocab = (...terms: (string | VocabTerm)[]) =>
  buildVocabulary(
    terms.map((t) =>
      typeof t === 'string' ? { term: t, docCount: 1, inTitle: true } : t,
    ),
  );

const kinds = (token: string, v: ReturnType<typeof vocab>) =>
  Object.fromEntries(expandToken(token, v).map((e) => [e.term, e.kind]));

describe('editDistance (Damerau-Levenshtein, cut off)', () => {
  it('counts insert, delete, substitute and a swap of neighbours as one edit', () => {
    expect(editDistance('mugg', 'mugg', 2)).toBe(0);
    expect(editDistance('mugg', 'mug', 2)).toBe(1);
    expect(editDistance('mug', 'mugg', 2)).toBe(1);
    expect(editDistance('mugg', 'mygg', 2)).toBe(1);
    expect(editDistance('mgug', 'mugg', 2)).toBe(1);
    expect(editDistance('nyckelrnig', 'nyckelring', 2)).toBe(1);
    expect(editDistance('kaffemug', 'kaffemugg', 2)).toBe(1);
    expect(editDistance('tshirt', 'tshrit', 1)).toBe(1);
    expect(editDistance('abcd', 'badc', 2)).toBe(2);
  });

  it('returns max + 1 for anything further away', () => {
    expect(editDistance('mugg', 'tallrik', 2)).toBe(3);
    expect(editDistance('mugg', 'hund', 1)).toBe(2);
    expect(editDistance('', 'abc', 2)).toBe(3);
    expect(editDistance('ab', '', 2)).toBe(2);
  });
});

describe('maxEditsFor', () => {
  it('no correction for short words and words with a digit', () => {
    expect(maxEditsFor('mug')).toBe(0);
    expect(maxEditsFor('mugg')).toBe(1);
    expect(maxEditsFor('tallrik')).toBe(1);
    expect(maxEditsFor('kaffemug')).toBe(2);
    expect(maxEditsFor('a4papper')).toBe(0);
  });
});

describe('expandToken (plan examples)', () => {
  it('mugg finds a store whose title says "Mug" (one edit)', () => {
    const v = vocab('mug', 'vit', 'tallrik');
    expect(kinds('mugg', v)).toEqual({ mug: 'fuzzy' });
    expect(bestCorrection(expandToken('mugg', v))).toBe('mug');
    expect(hasStrictExpansion(expandToken('mugg', v))).toBe(false);
  });

  it('mug finds "Mugg" (the reverse) as a prefix, without a correction', () => {
    const v = vocab('mugg', 'vit');
    expect(kinds('mug', v)).toEqual({ mugg: 'prefix' });
    expect(hasStrictExpansion(expandToken('mug', v))).toBe(true);
  });

  it('mgug and nyckelrnig are corrected (swapped letters)', () => {
    const v = vocab('mugg', 'nyckelring', 'svart');
    expect(kinds('mgug', v)).toEqual({ mugg: 'fuzzy' });
    expect(kinds('nyckelrnig', v)).toEqual({ nyckelring: 'fuzzy' });
  });

  it('mugg finds Muggar and Muggen (prefix) and Kaffemugg (compound)', () => {
    const v = vocab('muggar', 'muggen', 'kaffemugg', 'tekanna');
    expect(kinds('mugg', v)).toEqual({
      muggar: 'prefix',
      muggen: 'prefix',
      kaffemugg: 'compound',
    });
  });

  it('kaffemugg finds a store that only says "mugg" (compound part)', () => {
    const v = vocab('mugg', 'kaffe', 'svart');
    const out = expandToken('kaffemugg', v);
    expect(out.map((e) => e.term)).toEqual(['mugg', 'kaffe']);
    // The tail of a compound says what the thing is.
    expect(out[0].weight).toBeGreaterThan(out[1].weight);
    expect(out.every((e) => e.kind === 'compound')).toBe(true);
  });

  it('the exact word ranks first and switches corrections off', () => {
    // "mygg" is a real word of the store: it is not corrected to "mugg".
    const v = vocab('mygg', 'mugg', 'myggnat');
    const out = expandToken('mygg', v);
    expect(out[0]).toEqual({ term: 'mygg', kind: 'exact', weight: 1 });
    expect(out.map((e) => e.term)).toEqual(['mygg', 'myggnat']);
  });

  it('no correction for words of three letters or fewer', () => {
    const v = vocab('mat', 'hatt', 'katt');
    expect(expandToken('kat', v).map((e) => e.term)).toEqual(['katt']);
    expect(expandToken('hat', v).map((e) => e.term)).toEqual(['hatt']);
    expect(expandToken('xyz', v)).toEqual([]);
    // Two letters: exact only.
    expect(expandToken('ma', v)).toEqual([]);
  });

  it('numbers match exactly only', () => {
    const v = vocab('42', '420', '142', '33cl');
    expect(expandToken('42', v).map((e) => e.term)).toEqual(['42']);
    expect(expandToken('43', v)).toEqual([]);
  });

  it('nothing for a word the store has nothing like', () => {
    expect(expandToken('helikopter', vocab('mugg', 'tallrik'))).toEqual([]);
  });

  it('caps the expansions, title words and common words first', () => {
    const many: VocabTerm[] = Array.from({ length: 60 }, (_, i) => ({
      term: `mugg${String(i).padStart(2, '0')}x`,
      docCount: i,
      inTitle: i % 2 === 0,
    }));
    const out = expandToken('mugg', vocab(...many));
    expect(out).toHaveLength(MAX_EXPANSIONS_PER_TOKEN);
    // Same weight for all: title words first, then by document count.
    expect(out[0].term).toBe('mugg58x');
    expect(out[1].term).toBe('mugg56x');
  });

  it('a second edit is allowed from eight letters on', () => {
    const v = vocab('nyckelring');
    expect(kinds('nyckelrin', v)).toEqual({ nyckelring: 'prefix' });
    expect(kinds('nykelrnig', v)).toEqual({ nyckelring: 'fuzzy' });
    expect(expandToken('nykelrnig', v)[0].weight).toBeLessThan(
      expandToken('nyckelrnig', v)[0].weight,
    );
  });
});

describe('expandToken (regressions)', () => {
  it('a word further away than the allowed edits is not a correction', () => {
    // One edit allowed for a 4-letter word; "barn" and "hund" are 3-4 away.
    expect(expandToken('mugg', vocab('barn', 'hund', 'troja'))).toEqual([]);
    expect(expandToken('prickig', vocab('randig'))).toEqual([]);
  });

  it('a compound needs a real other part', () => {
    // "kläder" is not "k" + "läder".
    expect(expandToken('klader', vocab('lader')).map((e) => e.kind)).toEqual([
      'fuzzy',
    ]);
    expect(expandToken('klader', vocab('klader', 'lader'))).toEqual([
      { term: 'klader', kind: 'exact', weight: 1 },
    ]);
    // "läder" is not found inside "kläder" either.
    expect(expandToken('lader', vocab('lader', 'klader'))).toEqual([
      { term: 'lader', kind: 'exact', weight: 1 },
    ]);
  });
});

/** Plain full-matrix optimal string alignment distance, no cut-off. */
function referenceDistance(a: string, b: string): number {
  const d: number[][] = [];
  for (let i = 0; i <= a.length; i++) d.push([i]);
  for (let j = 0; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(
        d[i - 1][j] + 1,
        d[i][j - 1] + 1,
        d[i - 1][j - 1] + cost,
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[a.length][b.length];
}

/** Deterministic pseudo-random words. */
function wordSource(seed: number) {
  let state = seed >>> 0;
  // mulberry32
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return (min: number, max: number, letters = 26) => {
    const n = min + Math.floor(next() * (max - min + 1));
    let out = '';
    for (let i = 0; i < n; i++) {
      out += String.fromCharCode(97 + Math.floor(next() * letters));
    }
    return out;
  };
}

describe('expandToken (a one-edit correction against the parts of the word)', () => {
  // Production, locale sv: "namnskyllt" answered the products of "namn" in
  // mode exact, because the head of the typed word counted as a match.
  const v = vocab('namn', 'namnskylt', 'skylt', 'personlig', 'tra');

  it('namnskyllt is read as the typo of namnskylt, not as "namn" + rest', () => {
    const out = expandToken('namnskyllt', v);
    // "namn" and "skylt" are no longer matches as typed; they come back as
    // the parts of the correction, marked as reached through it.
    expect(out).toEqual([
      { term: 'namnskylt', kind: 'fuzzy', weight: 0.5, edits: 1 },
      {
        term: 'skylt',
        kind: 'fuzzy',
        weight: 0.3,
        via: 'namnskylt',
        viaKind: 'compound',
      },
      {
        term: 'namn',
        kind: 'fuzzy',
        weight: 0.15,
        via: 'namnskylt',
        viaKind: 'compound',
      },
    ]);
    expect(hasStrictExpansion(out)).toBe(false);
    expect(bestCorrection(out)).toBe('namnskylt');
  });

  it('the tail part is dropped as well (kafemugg -> kaffemugg, not mugg)', () => {
    const out = expandToken('kafemugg', vocab('kaffemugg', 'mugg', 'kaffe'));
    // No part is a match as typed; "mugg" and "kaffe" are the parts of the
    // correction.
    expect(hasStrictExpansion(out)).toBe(false);
    expect(out.map((e) => [e.term, e.via])).toEqual([
      ['kaffemugg', undefined],
      ['mugg', 'kaffemugg'],
      ['kaffe', 'kaffemugg'],
    ]);
  });

  it('without a correction the parts stay (kaffemugg -> mugg, kaffe)', () => {
    expect(kinds('kaffemugg', vocab('mugg', 'kaffe', 'namnskylt'))).toEqual({
      mugg: 'compound',
      kaffe: 'compound',
    });
  });

  it('a correction of two edits does not drop the parts', () => {
    expect(kinds('namnskyyllt', v)).toEqual({
      namnskylt: 'fuzzy',
      // The head of the typed word, as typed.
      namn: 'compound',
      // The tail of the correction.
      skylt: 'fuzzy',
    });
  });

  it('store words that contain the typed word are kept beside the correction', () => {
    // "skyltt": one edit from "skylt", and typed in full inside "skylttavla".
    expect(kinds('skyltt', vocab('skylt', 'skylttavla', 'namn'))).toEqual({
      skylttavla: 'prefix',
      skylt: 'fuzzy',
    });
  });

  it('a word of the store keeps its parts (no typo pass runs)', () => {
    expect(kinds('namnskylt', v)).toEqual({
      namnskylt: 'exact',
      namn: 'compound',
      skylt: 'compound',
    });
  });

  it('the parts stay when the budget has no room for the typo pass', () => {
    const out = expandQuery(['namnskyllt'], v, {
      left: v.terms.length * SCAN_COST,
    });
    expect(out.truncated).toBe(true);
    expect(out.expansions[0].map((e) => e.term)).toEqual(['namn']);
  });
});

describe('expandQuery (the expansion of a correction)', () => {
  // Production, locale sv: "namnskylt" answered 6 products, "namnskyllt"
  // only the 2 that hold the very term "namnskylt": the correction was not
  // expanded to "namnskyltar", "namnskylten", "dorrnamnskylt" ...
  const v = vocab(
    'personlig',
    'namnskylt',
    'namnskyltar',
    'namnskylten',
    'namnskyltshallare',
    'dorrnamnskylt',
    'namnskyltsdorr',
    'namn',
    'skylt',
    'tra',
    'dorren',
  );
  const scan = v.terms.length * SCAN_COST;

  it('namnskyllt stands for every word namnskylt stands for, at half the weight', () => {
    const typo = expandToken('namnskyllt', v);
    const right = expandToken('namnskylt', v);
    expect(typo.map((e) => e.term)).toEqual(right.map((e) => e.term));
    expect(typo.map((e) => e.term)).toEqual([
      'namnskylt',
      'namnskyltar',
      'namnskylten',
      'namnskyltsdorr',
      'namnskyltshallare',
      'dorrnamnskylt',
      'skylt',
      'namn',
    ]);
    typo.forEach((e, i) => {
      expect(e.kind).toBe('fuzzy');
      expect(e.weight).toBeCloseTo(right[i].weight * 0.5, 10);
    });
    expect(hasStrictExpansion(typo)).toBe(false);
    expect(bestCorrection(typo)).toBe('namnskylt');
  });

  it('marks what was reached through the correction, and how', () => {
    const [base, ...rest] = expandToken('namnskyllt', v);
    expect(base).toEqual({
      term: 'namnskylt',
      kind: 'fuzzy',
      weight: 0.5,
      edits: 1,
    });
    expect(rest.every((e) => e.via === 'namnskylt')).toBe(true);
    // Only the correction itself carries an edit distance.
    expect(rest.every((e) => e.edits === undefined)).toBe(true);
    expect(Object.fromEntries(rest.map((e) => [e.term, e.viaKind]))).toEqual({
      namnskyltar: 'prefix',
      namnskylten: 'prefix',
      namnskyltsdorr: 'prefix',
      namnskyltshallare: 'prefix',
      dorrnamnskylt: 'compound',
      skylt: 'compound',
      namn: 'compound',
    });
  });

  it('costs one more pass over the vocabulary; without room the correction stays alone', () => {
    // Typo pass of a 10-letter word: the terms of 8 to 12 letters.
    const typoPass =
      v.terms.filter((t) => t.term.length >= 8 && t.term.length <= 12).length *
      FUZZY_COST;
    const whole = expandQuery(['namnskyllt'], v);
    expect(whole.spent).toBe(scan + typoPass + scan);
    expect(whole.truncated).toBe(false);

    const short = expandQuery(['namnskyllt'], v, {
      left: scan + typoPass + scan - 1,
    });
    expect(short.truncated).toBe(true);
    expect(short.spent).toBe(scan + typoPass);
    expect(short.expansions[0]).toEqual([
      { term: 'namnskylt', kind: 'fuzzy', weight: 0.5, edits: 1 },
    ]);

    const enough = expandQuery(['namnskyllt'], v, {
      left: scan + typoPass + scan,
    });
    expect(enough.truncated).toBe(false);
    expect(enough.expansions).toEqual(whole.expansions);
  });

  it('a store word costs nothing more (no correction, no second pass)', () => {
    expect(expandQuery(['namnskylt'], v).spent).toBe(scan);
  });

  it('the typo pass of every word comes before the expansion of any correction', () => {
    const small = vocab('mugg', 'muggar', 'tallrik', 'tallrikar');
    const pass = small.terms.length * SCAN_COST;
    // "mgug": 1 term of 3-5 letters; "talrik": 2 terms of 5-7 letters.
    const typoPasses = (1 + 2) * FUZZY_COST;
    const out = expandQuery(['mgug', 'talrik'], small, {
      left: 2 * pass + typoPasses + pass,
    });
    expect(out.truncated).toBe(true);
    // Both words are corrected; only the first correction is expanded.
    expect(out.expansions[0].map((e) => e.term)).toEqual(['mugg', 'muggar']);
    expect(out.expansions[1].map((e) => e.term)).toEqual(['tallrik']);
  });

  it('only the best correction is expanded', () => {
    const two = vocab(
      { term: 'mugg', docCount: 5, inTitle: true },
      'hugg',
      'muggar',
      'huggare',
    );
    expect(
      expandToken('nugg', two).map((e) => [e.term, e.via ?? null]),
    ).toEqual([
      ['mugg', null],
      ['muggar', 'mugg'],
      // The other word within reach: kept behind, not expanded.
      ['hugg', null],
    ]);
  });

  it('a word matched as typed keeps that match', () => {
    // "skylttavla" starts with the typed "skyltt" and with the correction.
    const out = expandToken('skyltt', vocab('skylt', 'skylttavla', 'skyltar'));
    expect(out.map((e) => [e.term, e.kind, e.via ?? null])).toEqual([
      ['skylttavla', 'prefix', null],
      ['skylt', 'fuzzy', null],
      ['skyltar', 'fuzzy', 'skylt'],
    ]);
  });

  it('stays within the cap per word, the correction first', () => {
    const many = vocab(
      'namnskylt',
      ...Array.from(
        { length: 60 },
        (_, i) =>
          `namnskylt${'abcdefghij'[i % 10]}${'klmnop'[Math.floor(i / 10)]}`,
      ),
    );
    const out = expandToken('namnskyllt', many);
    expect(out).toHaveLength(MAX_EXPANSIONS_PER_TOKEN);
    expect(out[0].term).toBe('namnskylt');
    expect(out.slice(1).every((e) => e.via === 'namnskylt')).toBe(true);
  });
});

describe('editDistance (banded, shared row buffers)', () => {
  it('equals the full-matrix distance cut off at max, call after call', () => {
    // A 3-letter alphabet makes near words and swaps common.
    const word = wordSource(7);
    for (let k = 0; k < 20000; k++) {
      const a = word(0, 9, 3);
      const b = word(0, 9, 3);
      const expected = referenceDistance(a, b);
      for (const max of [1, 2, 3]) {
        const got = editDistance(a, b, max);
        if (got !== Math.min(expected, max + 1)) {
          throw new Error(`${a} / ${b} max ${max}: ${got}, not ${expected}`);
        }
      }
    }
  });

  it('handles words longer than the shared buffers', () => {
    const long = 'a'.repeat(120);
    expect(editDistance(long, long.slice(0, 119) + 'b', 2)).toBe(1);
    expect(editDistance(long, 'b'.repeat(120), 2)).toBe(3);
  });
});

describe('expandQuery (work budget)', () => {
  const v = vocab('mugg', 'muggar', 'kaffemugg', 'nyckelring', 'tallrik');
  const scan = v.terms.length * SCAN_COST;

  it('without a budget equals expandToken per word', () => {
    const tokens = ['mugg', 'nyckelrnig', 'xyzzy'];
    const out = expandQuery(tokens, v);
    expect(out.truncated).toBe(false);
    expect(out.expansions).toEqual(tokens.map((t) => expandToken(t, v)));
  });

  it('keeps the exact match when nothing else is affordable', () => {
    const out = expandQuery(['mugg', 'nyckelrnig'], v, { left: scan - 1 });
    expect(out.truncated).toBe(true);
    expect(out.spent).toBe(0);
    expect(out.expansions[0]).toEqual([
      { term: 'mugg', kind: 'exact', weight: 1 },
    ]);
    expect(out.expansions[1]).toEqual([]);
  });

  it('gives up typo corrections before prefix and compound matches', () => {
    // Enough for the pass over the vocabulary of both words, nothing more.
    const budget = { left: 2 * scan };
    const out = expandQuery(['mugg', 'nyckelrnig'], v, budget);
    expect(out.truncated).toBe(true);
    expect(out.spent).toBe(2 * scan);
    expect(budget.left).toBe(0);
    expect(out.expansions[0].map((e) => e.term)).toEqual(
      expect.arrayContaining(['mugg', 'muggar', 'kaffemugg']),
    );
    expect(out.expansions[1]).toEqual([]);
    // One typo pass more is affordable: the word is corrected.
    const more = expandQuery(['mugg', 'nyckelrnig'], v, {
      left: 2 * scan + v.terms.length * FUZZY_COST,
    });
    expect(more.truncated).toBe(false);
    expect(bestCorrection(more.expansions[1])).toBe('nyckelring');
  });

  it('a truncated answer does not depend on the order of the vocabulary', () => {
    const word = wordSource(11);
    const terms = [...new Set(Array.from({ length: 400 }, () => word(3, 9)))];
    const forward = vocab(...terms);
    const backward = vocab(...[...terms].reverse());
    const tokens = Array.from({ length: 6 }, () => word(5, 9));
    const left = terms.length * 7;
    const a = expandQuery(tokens, forward, { left });
    const b = expandQuery(tokens, backward, { left });
    expect(a.truncated).toBe(true);
    expect(b).toEqual(a);
  });

  it('never spends more than QUERY_WORK_BUDGET, whatever the vocabulary size', () => {
    const word = wordSource(3);
    const terms = new Set<string>();
    while (terms.size < 50_000) terms.add(word(3, 14));
    const big = vocab(...terms);
    // The worst query: 8 long words the store does not know.
    const tokens = Array.from({ length: 8 }, () => word(11, 11));
    const budget = { left: QUERY_WORK_BUDGET };
    const out = expandQuery(tokens, big, budget);
    expect(out.truncated).toBe(true);
    expect(out.spent).toBeLessThanOrEqual(QUERY_WORK_BUDGET);
    expect(budget.left).toBe(QUERY_WORK_BUDGET - out.spent);
    // Unbounded, the same query costs several times the budget.
    const whole =
      8 * big.terms.length * SCAN_COST +
      tokens.reduce(
        (sum, t) =>
          sum +
          [9, 10, 11, 12, 13].reduce(
            (n, l) => n + (big.byLength.get(l)?.length ?? 0),
            0,
          ) *
            FUZZY_COST *
            (big.byTerm.has(t) ? 0 : 1),
        0,
      );
    expect(whole).toBeGreaterThan(2 * QUERY_WORK_BUDGET);
  });

  it('an 8-word query in a store of 20,000 terms is not truncated', () => {
    const word = wordSource(5);
    const terms = new Set<string>();
    while (terms.size < 20_000) terms.add(word(3, 14));
    const tokens = Array.from({ length: 8 }, () => word(11, 11));
    const out = expandQuery(tokens, vocab(...terms), {
      left: QUERY_WORK_BUDGET,
    });
    expect(out.truncated).toBe(false);
  });
});

describe('expandQuery (one primary correction per mistyped word)', () => {
  // Production, locale sv, 6495 terms: "penna" answered 116 products and
  // "pena" 57, shown as corrected to "penna" but led by "Pana Mugg" and
  // "... Ball Pens"; "jaka" answered the jackets mixed with "Maka Ljus".
  const t = (term: string, docCount: number, inTitle = true): VocabTerm => ({
    term,
    docCount,
    inTitle,
  });
  const v = vocab(
    // "penna" alone is in fewer documents than "pens".
    t('penna', 19),
    t('pennan', 4, false),
    t('pennor', 6, false),
    t('kulspetspenna', 97),
    t('pana', 1),
    t('pens', 24),
    t('jacka', 27),
    t('maka', 1),
    t('polyester', 429),
    t('skrivdon', 281),
    t('vaska', 163),
    t('ryggsack', 113),
    t('shirt', 92),
  );
  const primary = (token: string, vocabulary = v) =>
    bestCorrection(expandToken(token, vocabulary));

  it('pena is read as penna: the list of penna, then pens and pana as alternatives', () => {
    const typo = expandToken('pena', v);
    const right = expandToken('penna', v);
    expect(right.map((e) => e.term)).toEqual([
      'penna',
      'pennan',
      'kulspetspenna',
    ]);
    expect(typo.map((e) => [e.term, e.via ?? null, e.alt ?? false])).toEqual([
      ['penna', null, false],
      ['pennan', 'penna', false],
      ['kulspetspenna', 'penna', false],
      ['pens', null, true],
      ['pana', null, true],
    ]);
    typo.slice(0, right.length).forEach((e, i) => {
      expect(e.weight).toBeCloseTo(right[i].weight * 0.5, 10);
    });
    expect(bestCorrection(typo)).toBe('penna');
    expect(hasStrictExpansion(typo)).toBe(false);
  });

  it('jaka is read as jacka, not as maka', () => {
    expect(expandToken('jaka', v).map((e) => [e.term, e.alt ?? false])).toEqual(
      [
        ['jacka', false],
        ['maka', true],
      ],
    );
  });

  it('rule 1: one edit before two', () => {
    // "kafemugg": one letter from "kaffemugg", two from "kaffemugga".
    const two = vocab(t('kaffemugg', 1, false), t('kaffemugga', 500));
    expect(primary('kafemugg', two)).toBe('kaffemugg');
    expect(primary('kafemugg', vocab(t('kaffemugga', 500)))).toBe('kaffemugga');
  });

  it('rule 2: the typed first letter before a frequent word that changes it', () => {
    expect(primary('jaka', vocab(t('jacka', 1, false), t('maka', 300)))).toBe(
      'jacka',
    );
    expect(primary('nugg', vocab(t('nagg', 1, false), t('mugg', 300)))).toBe(
      'nagg',
    );
  });

  it('rule 4: a doubled letter before any other added letter, whatever the counts', () => {
    // Production after the first tuning: "pena" was read as "penta" (a title
    // word of one product) instead of "penna".
    expect(primary('pena', vocab(t('penna', 1, false), t('penta', 300)))).toBe(
      'penna',
    );
    expect(primary('penna', vocab(t('pena', 300), t('pennan', 1)))).toBe(
      'pena',
    );
  });

  it('rule 6: among equal one-edit corrections the word that reaches more of the store', () => {
    // "jacka" alone is rare, its compounds are not.
    expect(
      primary(
        'jcka',
        vocab(t('jacka', 1), t('jocka', 30), t('vinterjacka', 80)),
      ),
    ).toBe('jacka');
  });

  it('rule 3: a dropped, extra or swapped letter before a replaced one, whatever the counts', () => {
    // Dropped letter against replaced letters.
    expect(primary('pena', vocab(t('penna', 1, false), t('pens', 300)))).toBe(
      'penna',
    );
    // Extra letter.
    expect(primary('muggg', vocab(t('mugg', 1, false), t('mugga', 300)))).toBe(
      'mugg',
    );
    // Swapped neighbours.
    expect(primary('mgug', vocab(t('mugg', 1, false), t('mgum', 300)))).toBe(
      'mugg',
    );
  });

  it('rules 5-9: title word, document count, nearer length, alphabet', () => {
    // Both replace a letter and keep the first one.
    expect(
      primary('tralla', vocab(t('tralle', 1), t('trolla', 9, false))),
    ).toBe('tralle');
    expect(primary('tralla', vocab(t('tralle', 2), t('trolla', 9)))).toBe(
      'trolla',
    );
    // Swap (same length) against an extra letter, equal otherwise.
    expect(primary('mgug', vocab(t('mugg', 3), t('mug', 3)))).toBe('mugg');
    expect(primary('tralla', vocab(t('trolla', 2), t('tralle', 2)))).toBe(
      'tralle',
    );
  });

  it('does not depend on the order of the vocabulary', () => {
    const reversed = buildVocabulary([...v.terms].reverse());
    for (const token of ['pena', 'jaka', 'pnna', 'jcka']) {
      expect(expandToken(token, reversed)).toEqual(expandToken(token, v));
    }
  });

  it('typed right and corrected share one list, cap included', () => {
    const many = vocab(
      t('penna', 19),
      t('kulspetspenna', 97),
      // More endings than the cap leaves room for.
      ...Array.from({ length: 40 }, (_, i) =>
        t(`penna${'abcdefghij'[i % 10]}${'klmn'[Math.floor(i / 10)]}`, i),
      ),
      // And a crowd of other words one letter from "pena".
      ...['pana', 'pens', 'peva', 'pema', 'pina', 'puna'].map((w) => t(w, 50)),
    );
    const right = expandToken('penna', many);
    const typo = expandToken('pena', many);
    expect(right).toHaveLength(MAX_EXPANSIONS_PER_TOKEN);
    const family = typo.filter((e) => !e.alt);
    expect(family.map((e) => e.term)).toEqual(right.map((e) => e.term));
    // The neighbours take no place of the family.
    expect(typo.filter((e) => e.alt).map((e) => e.term)).toEqual([
      'pana',
      'pema',
      'pens',
      'peva',
      'pina',
      'puna',
    ]);
  });

  it('keeps at most MAX_ALTERNATIVE_CORRECTIONS other corrections', () => {
    const crowd = vocab(
      t('penna', 19),
      ...'abcdefghijklmop'.split('').map((c, i) => t(`pe${c}a`, i + 1)),
    );
    const out = expandToken('pena', crowd);
    expect(out[0]).toEqual({
      term: 'penna',
      kind: 'fuzzy',
      weight: 0.5,
      edits: 1,
    });
    const alternatives = out.filter((e) => e.alt);
    expect(alternatives).toHaveLength(MAX_ALTERNATIVE_CORRECTIONS);
    // The most common ones.
    expect(alternatives[0].term).toBe('pepa');
    expect(out).toHaveLength(1 + MAX_ALTERNATIVE_CORRECTIONS);
  });

  it('a word that is both in the family and within reach belongs to the family', () => {
    // "termosflaskan": two edits from the typed word, and an ending of the
    // primary correction.
    const out = expandToken(
      'termosflska',
      vocab('termosflaska', 'termosflaskan'),
    );
    expect(out.map((e) => [e.term, e.via ?? null, e.alt ?? false])).toEqual([
      ['termosflaska', null, false],
      ['termosflaskan', 'termosflaska', false],
    ]);
  });

  it('costs what it cost before: one typo pass and one pass for the primary correction', () => {
    const scan = v.terms.length * SCAN_COST;
    // Typo pass of a 4-letter word: the terms of 3 to 5 letters.
    const typoPass =
      v.terms.filter((x) => x.term.length >= 3 && x.term.length <= 5).length *
      FUZZY_COST;
    const whole = expandQuery(['pena'], v);
    expect(whole.spent).toBe(scan + typoPass + scan);
    // Without room for the last pass: the corrections alone, primary first.
    const short = expandQuery(['pena'], v, { left: scan + typoPass });
    expect(short.truncated).toBe(true);
    expect(short.expansions[0].map((e) => [e.term, e.alt ?? false])).toEqual([
      ['penna', false],
      ['pens', true],
      ['pana', true],
    ]);
  });
});
