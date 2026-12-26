import { buildVocabulary, type VocabTerm } from './search-fuzzy';
import {
  buildCompletions,
  matchCollections,
  SUGGEST_MAX_COLLECTIONS,
  SUGGEST_MAX_COMPLETIONS,
  wordScore,
  type SuggestCollection,
} from './search-suggest';
import { tokenise } from './search-text';

const term = (
  t: string,
  docCount: number,
  inTitle = true,
  display?: string,
): VocabTerm => ({
  term: t,
  docCount,
  inTitle,
  ...(display ? { display } : {}),
});

const VOCAB = buildVocabulary([
  term('penna', 40),
  term('pennor', 12),
  term('pennset', 3, false),
  term('pennvaska', 5, true, 'pennväska'),
  term('pen500', 9),
  term('mugg', 30),
  term('muggar', 8),
  term('svart', 90, false),
  term('troja', 11, true, 'tröja'),
  term('trojor', 4, true, 'tröjor'),
]);

describe('buildCompletions', () => {
  it('completes the last word from the store vocabulary, in the store spelling, title words and frequent words first', () => {
    expect(buildCompletions({ query: 'pen', vocab: VOCAB })).toEqual([
      'penna',
      'pennor',
      'pennväska',
      'pennset',
    ]);
  });

  it('never returns the typed text itself, whatever its case, accents or spacing', () => {
    for (const query of ['penna', 'PENNA', ' Penna ', 'tröja', 'troja']) {
      const out = buildCompletions({ query: query.trim(), vocab: VOCAB });
      expect(out.map((c) => tokenise(c).join(' '))).not.toContain(
        tokenise(query).join(' '),
      );
    }
    expect(buildCompletions({ query: 'troja', vocab: VOCAB })).toEqual([]);
    expect(buildCompletions({ query: 'troj', vocab: VOCAB })).toEqual([
      'tröja',
      'tröjor',
    ]);
  });

  it('keeps the typed head and completes only the last word', () => {
    expect(buildCompletions({ query: 'Svart pen', vocab: VOCAB })).toEqual([
      'svart penna',
      'svart pennor',
      'svart pennväska',
      'svart pennset',
    ]);
  });

  it('puts the words of the returned product titles first', () => {
    expect(
      buildCompletions({
        query: 'svart pen',
        vocab: VOCAB,
        titles: ['Pennset Lyx', 'Svart Pennset'],
      })[0],
    ).toBe('svart pennset');
  });

  it('starts with the correction of the match, then the reduced query of a relaxed match', () => {
    expect(
      buildCompletions({ query: 'pena', vocab: VOCAB, corrected: 'Penna' }),
    ).toEqual(['penna']);
    expect(
      buildCompletions({
        query: 'mug zzzz',
        vocab: VOCAB,
        suggestions: ['mug'],
      }),
    ).toEqual(['mug']);
  });

  it('completes with a size or code word only when the typed word has a digit', () => {
    expect(buildCompletions({ query: 'pe', vocab: VOCAB })).not.toContain(
      'pen500',
    );
    expect(buildCompletions({ query: 'pen5', vocab: VOCAB })).toEqual([
      'pen500',
    ]);
  });

  it('is bounded and answers the corrections alone without a vocabulary', () => {
    const many = buildVocabulary(
      Array.from({ length: 50 }, (_, i) =>
        term(`kabel${'a'.repeat(i + 1)}`, i),
      ),
    );
    expect(buildCompletions({ query: 'kab', vocab: many })).toHaveLength(
      SUGGEST_MAX_COMPLETIONS,
    );
    expect(
      buildCompletions({ query: 'kab', vocab: many, max: 2 }),
    ).toHaveLength(2);
    expect(buildCompletions({ query: 'pen', vocab: null })).toEqual([]);
    expect(
      buildCompletions({ query: 'pena', vocab: null, corrected: 'penna' }),
    ).toEqual(['penna']);
  });

  it('does not complete a last word that is not one plain word', () => {
    expect(buildCompletions({ query: 'mugg a', vocab: VOCAB })).toEqual([]);
    expect(buildCompletions({ query: 'ab-12', vocab: VOCAB })).toEqual([]);
  });
});

const collection = (
  path: string[],
  names: Record<string, string>,
  count?: number,
): SuggestCollection => ({
  path,
  ...(count === undefined ? {} : { count }),
  names: Object.entries(names).map(([locale, name]) => ({
    locale,
    name,
    tokens: tokenise(name),
  })),
});

const COLLECTIONS: SuggestCollection[] = [
  collection(['skrivdon'], { sv: 'Skrivdon', en: 'Writing' }),
  collection(['skrivdon', 'pennor'], { sv: 'Pennor', en: 'Pens' }, 97),
  collection(['skrivdon', 'pennor', 'metallpennor'], { sv: 'Metallpennor' }),
  collection(['vaskor'], { sv: 'Väskor' }),
  collection(['vaskor', 'kylvaskor'], { sv: 'Kylväskor' }),
  collection(['klader', 'svarta-trojor'], { sv: 'Svarta tröjor' }),
];

describe('matchCollections', () => {
  it('matches folded words against the names of the request locale and builds the storefront path', () => {
    expect(matchCollections(COLLECTIONS, [['pennor']], 'sv')).toEqual([
      { title: 'Pennor', path: '/collections/skrivdon/pennor', count: 97 },
      {
        title: 'Metallpennor',
        path: '/collections/skrivdon/pennor/metallpennor',
      },
    ]);
    // English names for an English request.
    expect(matchCollections(COLLECTIONS, [['pens']], 'en')).toEqual([
      { title: 'Pens', path: '/collections/skrivdon/pennor', count: 97 },
    ]);
    expect(matchCollections(COLLECTIONS, [['pens']], 'sv')).toEqual([]);
  });

  it('matches a prefix, a short ending and an accent-free spelling', () => {
    const titles = (tokens: string[]) =>
      matchCollections(COLLECTIONS, [tokens], 'sv').map((c) => c.title);
    expect(titles(['pen'])).toEqual(['Pennor']);
    expect(titles(['penna'])).toEqual(['Pennor']);
    expect(titles(tokenise('vaska'))).toEqual(['Väskor']);
    expect(titles(tokenise('väskor'))).toEqual(['Väskor', 'Kylväskor']);
  });

  it('needs every word of the query in the name', () => {
    const titles = (tokens: string[]) =>
      matchCollections(COLLECTIONS, [tokens], 'sv').map((c) => c.title);
    expect(titles(tokenise('svart tröja'))).toEqual(['Svarta tröjor']);
    expect(titles(tokenise('röd tröja'))).toEqual([]);
  });

  it('uses the corrected words after the typed ones, without repeating a collection', () => {
    expect(
      matchCollections(COLLECTIONS, [['pena'], ['penna']], 'sv').map(
        (c) => c.title,
      ),
    ).toEqual(['Pennor']);
    expect(
      matchCollections(COLLECTIONS, [['pennor'], ['pennor']], 'sv'),
    ).toHaveLength(2);
  });

  it('is bounded and answers nothing for no words', () => {
    const many = Array.from({ length: 30 }, (_, i) =>
      collection([`mugg-${i}`], { sv: `Mugg ${i}` }),
    );
    expect(matchCollections(many, [['mugg']], 'sv')).toHaveLength(
      SUGGEST_MAX_COLLECTIONS,
    );
    expect(matchCollections(many, [[]], 'sv')).toEqual([]);
    expect(matchCollections(many, [], 'sv')).toEqual([]);
  });

  it('falls back to the same language, then to the first name', () => {
    const only = [collection(['mugg'], { 'sv-SE': 'Muggar' })];
    expect(matchCollections(only, [['mugg']], 'sv')).toHaveLength(1);
    expect(matchCollections(only, [['mugg']], 'de')).toHaveLength(1);
  });
});

describe('wordScore', () => {
  it('ranks same word, prefix, inside / short ending, and no match', () => {
    expect(wordScore('penna', 'penna')).toBe(3);
    expect(wordScore('pen', 'penna')).toBe(2);
    expect(wordScore('vaska', 'kylvaska')).toBe(1);
    expect(wordScore('penna', 'pennor')).toBe(1);
    expect(wordScore('bord', 'borr')).toBe(0);
    expect(wordScore('ask', 'vaska')).toBe(0);
  });
});
