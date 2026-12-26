// Pure helpers of the suggest route (GET /storefront/:slug/search/suggest,
// plans/smart-search/PLAN.md stage 1c): word completions from the store
// vocabulary and collection hits by name. No Prisma, no Nest. Every loop is
// bounded by its input (one pass over the vocabulary, one pass over the
// store's public collections).

import type { Vocabulary, VocabTerm } from './search-fuzzy';
import { fold, languageOf, lowerSurface, tokenise } from './search-text';

/** Shortest query the route works for; shorter answers empty lists. */
export const SUGGEST_MIN_CHARS = 2;
/** Most products, collections and completions of one answer. */
export const SUGGEST_MAX_PRODUCTS = 6;
export const SUGGEST_MAX_COLLECTIONS = 5;
export const SUGGEST_MAX_COMPLETIONS = 6;
/** Longest completion handed out (a typed head plus one store word). */
export const SUGGEST_COMPLETION_MAX_CHARS = 120;

const HAS_DIGIT_RE = /\d/;

/** Folded text with single spaces: two spellings of one query compare equal. */
function comparable(text: string): string {
  return tokenise(text).join(' ');
}

export interface CompletionInput {
  /** The query, trimmed. */
  query: string;
  /** Vocabulary of the store, or null when the index does not answer. */
  vocab: Vocabulary | null;
  /** search_meta.corrected of the product match, when it was corrected. */
  corrected?: string;
  /** search_meta.suggestions of the product match (relaxed mode). */
  suggestions?: readonly string[];
  /** Titles of the returned products: their words complete first. */
  titles?: readonly string[];
  max?: number;
}

/**
 * Texts that complete or correct the query, best first, never the query
 * itself (case, accents and spacing aside):
 *   1. the correction the product match was answered for;
 *   2. the query reduced to its matching words (relaxed match);
 *   3. the typed head followed by a store word that starts with the last
 *      typed word, in the store's spelling. Words of the returned product
 *      titles first, then title words, then the most used.
 */
export function buildCompletions(input: CompletionInput): string[] {
  const max = input.max ?? SUGGEST_MAX_COMPLETIONS;
  const out: string[] = [];
  const seen = new Set<string>([comparable(input.query)]);
  const push = (text: string | undefined | null) => {
    if (out.length >= max || typeof text !== 'string') return;
    const shown = lowerSurface(text.trim().replace(/\s+/g, ' '));
    if (!shown || shown.length > SUGGEST_COMPLETION_MAX_CHARS) return;
    const key = comparable(shown);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(shown);
  };

  push(input.corrected);
  for (const s of (input.suggestions ?? []).slice(0, 3)) push(s);
  if (!input.vocab || out.length >= max) return out;

  const pieces = input.query.split(/\s+/).filter(Boolean);
  const last = pieces[pieces.length - 1] ?? '';
  const lastTokens = tokenise(last);
  // A last word that is not exactly one token (a code with dashes, a single
  // letter) is not completed.
  if (lastTokens.length !== 1) return out;
  const prefix = lastTokens[0];
  const wantsDigits = HAS_DIGIT_RE.test(prefix);
  const head = pieces.slice(0, -1).join(' ');
  const inTitles = new Set<string>();
  for (const title of input.titles ?? []) {
    for (const t of tokenise(title)) inTitles.add(t);
  }

  const hits: VocabTerm[] = [];
  for (const t of input.vocab.terms) {
    if (t.term.length <= prefix.length || !t.term.startsWith(prefix)) continue;
    // Sizes and codes ("500ml") only complete a text that has a digit.
    if (!wantsDigits && HAS_DIGIT_RE.test(t.term)) continue;
    hits.push(t);
  }
  hits.sort(
    (a, b) =>
      Number(inTitles.has(b.term)) - Number(inTitles.has(a.term)) ||
      Number(b.inTitle) - Number(a.inTitle) ||
      b.docCount - a.docCount ||
      a.term.length - b.term.length ||
      (a.term < b.term ? -1 : a.term > b.term ? 1 : 0),
  );
  for (const t of hits) {
    if (out.length >= max) break;
    const word = t.display || t.term;
    push(head ? `${head} ${word}` : word);
  }
  return out;
}

/** One public collection of a store, ready to be matched by name. */
export interface SuggestCollection {
  /** Slugs root -> self. */
  path: string[];
  /** Published products, when the listing counted them. */
  count?: number;
  names: { locale: string; name: string; tokens: string[] }[];
}

export interface CollectionHit {
  title: string;
  path: string;
  count?: number;
}

/** The name of a collection in `locale`: exact, same language, first. */
function nameFor(
  c: SuggestCollection,
  locale: string,
): SuggestCollection['names'][number] | undefined {
  const lang = languageOf(locale);
  return (
    c.names.find((n) => n.locale === locale) ??
    c.names.find((n) => languageOf(n.locale) === lang) ??
    c.names[0]
  );
}

/**
 * How well one query word matches one word of a name: 3 the same word, 2
 * the name word starts with it, 1 the name word holds it (4 letters and
 * more) or both share a stem and differ in a short ending ("penna" /
 * "pennor"), 0 no match.
 */
export function wordScore(queryToken: string, nameToken: string): number {
  if (queryToken === nameToken) return 3;
  if (nameToken.startsWith(queryToken)) return 2;
  if (queryToken.length >= 4 && nameToken.includes(queryToken)) return 1;
  let common = 0;
  const shortest = Math.min(queryToken.length, nameToken.length);
  while (common < shortest && queryToken[common] === nameToken[common]) {
    common++;
  }
  return common >= 4 &&
    queryToken.length - common <= 2 &&
    nameToken.length - common <= 2
    ? 1
    : 0;
}

/**
 * Collections whose name (in the request locale) matches EVERY word of one
 * of the token lists, best first: the lists are tried in order (typed
 * words, then the corrected ones) and an earlier list ranks first.
 */
export function matchCollections(
  collections: readonly SuggestCollection[],
  tokenLists: readonly (readonly string[])[],
  locale: string,
  max: number = SUGGEST_MAX_COLLECTIONS,
): CollectionHit[] {
  const out: CollectionHit[] = [];
  const taken = new Set<SuggestCollection>();
  for (const tokens of tokenLists) {
    if (out.length >= max) break;
    if (!tokens.length) continue;
    const scored: { c: SuggestCollection; title: string; score: number }[] = [];
    for (const c of collections) {
      if (taken.has(c) || !c.path.length) continue;
      const name = nameFor(c, locale);
      if (!name || !name.tokens.length) continue;
      let total = 0;
      for (const q of tokens) {
        let best = 0;
        for (const n of name.tokens) {
          const s = wordScore(q, n);
          if (s > best) best = s;
          if (best === 3) break;
        }
        if (!best) {
          total = 0;
          break;
        }
        total += best;
      }
      if (total) scored.push({ c, title: name.name, score: total });
    }
    scored.sort(
      (a, b) =>
        b.score - a.score ||
        a.c.path.length - b.c.path.length ||
        a.title.length - b.title.length ||
        fold(a.title).localeCompare(fold(b.title)),
    );
    for (const hit of scored) {
      if (out.length >= max) break;
      taken.add(hit.c);
      out.push({
        title: hit.title,
        path: `/collections/${hit.c.path.join('/')}`,
        ...(typeof hit.c.count === 'number' ? { count: hit.c.count } : {}),
      });
    }
  }
  return out;
}
