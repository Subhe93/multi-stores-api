import type { Expansion } from './search-fuzzy';
import type { QueryPlan } from './search-text';

/**
 * Ranking of the candidate documents of one store for one query (plans/
 * smart-search/PLAN.md, stage 1). Pure: no Prisma, no Nest. The database
 * hands over, per candidate document, which of the expansion terms each
 * field holds; this file turns that into one ranked list of products.
 *
 * Score of a document = sum over the query words of the best
 * (field weight x expansion weight) hit of that word, plus a phrase bonus
 * when the title holds the words as typed. A product takes its best
 * document over the locales, with a small preference for the request locale.
 *
 * Relaxation tiers, first non-empty one wins:
 *   exact      every word matched without a correction
 *   corrected  every word matched, at least one through a typo correction
 *   relaxed    at least one word matched
 *
 * Near matches: in the exact tier, products that match every word only
 * with a one-letter correction in a title or key word ("mugg" for a product
 * titled "Mug" in a store that also sells a "Kaffemugg") are appended
 * BEHIND every strict match, at most NEAR_TAIL_MAX of them. The mode stays
 * `exact`: nothing is shown as corrected.
 *
 * Compound matches (a query word inside a longer word, or a shorter word
 * inside the query word) count in titles and key words only, never in the
 * description: there they are noise ("ring" in "leverering").
 *
 * A corrected word also stands for the prefix / compound expansions of its
 * correction (Expansion.via): they follow the same field rules, are matches
 * through the correction, and are reported as that correction.
 *
 * One correction per word: a mistyped word is read as its primary
 * correction (search-fuzzy.ts). The corrected tier is the products of that
 * word, in the order typing it gives. The other words within reach
 * (Expansion.alt) never rank among them: their products are appended
 * behind, at most NEAR_TAIL_MAX and only for a hit in a title or key word,
 * so a wrong guess of the primary correction still leaves the other
 * reading reachable. Dropping them instead would make the list equal to
 * the typed-right one, but a short word that was read wrongly would then
 * have no way to its products. Only when the primary reading matches
 * nothing do the alternatives answer by themselves (description included),
 * and the correction that is reported is then theirs.
 */

/** Most ids one query returns (products and custom products together). */
export const SEARCH_MAX_IDS = 1000;

export const FIELD_WEIGHTS = {
  code: 12,
  title: 8,
  key: 4,
  body: 1,
} as const;

/**
 * Most near matches appended behind the strict ones, and most products of
 * alternative corrections appended behind the corrected ones (see above).
 */
export const NEAR_TAIL_MAX = 24;

const PHRASE_IN_TITLE_BONUS = 6;
const TITLE_IS_QUERY_BONUS = 4;
const REQUEST_LOCALE_FACTOR = 1.15;

export type SearchMode = 'exact' | 'corrected' | 'relaxed';

/** One candidate document as the match query returns it. */
export interface CandidateRow {
  kind: string;
  ref_id: string;
  locale: string;
  title_norm: string;
  title_hit: string[] | null;
  key_hit: string[] | null;
  body_hit: string[] | null;
  code_hit: string[] | null;
}

export interface RankedProduct {
  kind: string;
  id: string;
  /**
   * Descending among the strict matches and, separately, among the near
   * matches behind them: the position in the list is the rank.
   */
  score: number;
  /**
   * A match appended behind the list proper: a near match behind the
   * strict ones, or a product of an alternative correction behind the
   * products of the primary one.
   */
  near?: true;
}

export interface RankResult {
  mode: SearchMode;
  /** Best first, at most SEARCH_MAX_IDS. */
  products: RankedProduct[];
  /** More products matched than were returned. */
  capped: boolean;
  /** Per query word: at least one candidate document matched it. */
  tokenMatched: boolean[];
  /**
   * Per query word, for the modes `corrected` and `relaxed`: the vocabulary
   * term (folded) that stood in for it in the RETURNED products, when those
   * matched it through a typo correction; null when they matched it as
   * typed or not at all. Among several, the term of the most returned
   * products (ties: the better ranked product). The appended tail does not
   * count. All null in mode `exact`.
   */
  corrections: (string | null)[];
}

interface TermUse {
  token: number;
  weight: number;
  fuzzy: boolean;
  /** A typo correction of one edit (may join the near tail). */
  near: boolean;
  /** A compound match: not counted in the description. */
  compound: boolean;
  /** A correction other than the primary one of the word. */
  alt: boolean;
  /**
   * The correction named for a fuzzy use: the term itself, or the corrected
   * word it was reached through (Expansion.via).
   */
  shown: string;
}

/**
 * How one document matched each query word: undefined = not at all, null =
 * without a correction, else the vocabulary term of the typo correction.
 */
type TokenTerms = (string | null | undefined)[];

interface ProductBest {
  kind: string;
  id: string;
  /** Best score among documents matching every word strictly. */
  strict: number;
  /**
   * Best score among documents matching every word, alternative
   * corrections left out.
   */
  all: number;
  allTerms: TokenTerms | null;
  /** The same with the alternative corrections, in any field. */
  wideAll: number;
  wideAllTerms: TokenTerms | null;
  /** The same with the alternative corrections of titles and key words. */
  tail: number;
  /**
   * Best score among documents matching every word strictly or through a
   * one-edit correction in the title or the key words.
   */
  near: number;
  /**
   * Most words one document matched, and the best score at that count,
   * alternative corrections left out.
   */
  matched: number;
  any: number;
  anyTerms: TokenTerms | null;
  /** The same with the alternative corrections. */
  wideMatched: number;
  wideAny: number;
  wideAnyTerms: TokenTerms | null;
}

/** term -> the query words it stands for (a term may serve two words). */
function termIndex(expansions: readonly Expansion[][]): Map<string, TermUse[]> {
  const index = new Map<string, TermUse[]>();
  expansions.forEach((list, token) => {
    for (const e of list) {
      const fuzzy = e.kind === 'fuzzy';
      const use: TermUse = {
        token,
        weight: e.weight,
        fuzzy,
        // A term reached through a correction never joins the near tail.
        near: fuzzy && e.edits === 1 && e.via === undefined,
        compound: e.kind === 'compound' || e.viaKind === 'compound',
        alt: e.alt === true,
        shown: e.via ?? e.term,
      };
      const uses = index.get(e.term);
      if (uses) uses.push(use);
      else index.set(e.term, [use]);
    }
  });
  return index;
}

/**
 * The query with every corrected word replaced by its primary correction,
 * or null when no word has one: the phrase a shopper who typed the words
 * right would have typed.
 */
function correctedPhrase(
  plan: QueryPlan,
  expansions: readonly Expansion[][],
): string | null {
  let corrected = false;
  const words = plan.tokens.map((token, i) => {
    const primary = (expansions[i] ?? []).find(
      (e) => e.kind === 'fuzzy' && !e.alt && e.via === undefined,
    );
    if (!primary) return token;
    corrected = true;
    return primary.term;
  });
  return corrected ? words.join(' ') : null;
}

/** Title bonus of a phrase of `n` words. */
function phraseBonus(title: string, phrase: string, n: number): number {
  if (title === phrase) return PHRASE_IN_TITLE_BONUS + TITLE_IS_QUERY_BONUS;
  if (n > 1 && ` ${title} `.includes(` ${phrase} `)) {
    return PHRASE_IN_TITLE_BONUS;
  }
  return 0;
}

/**
 * Ranks the candidates. `expansions[i]` belongs to `plan.tokens[i]`. Null
 * when no candidate matches any word.
 */
export function rankCandidates(
  rows: readonly CandidateRow[],
  plan: QueryPlan,
  expansions: readonly Expansion[][],
  requestLocale: string,
  maxIds: number = SEARCH_MAX_IDS,
): RankResult | null {
  const n = plan.tokens.length;
  if (!n || !rows.length) return null;
  const index = termIndex(expansions);
  const codeTokens = new Map<string, number[]>();
  plan.codes.forEach((codes, token) => {
    for (const code of codes) {
      const list = codeTokens.get(code);
      if (list) list.push(token);
      else codeTokens.set(code, [token]);
    }
  });
  const phrase = plan.tokens.join(' ');
  const fixedPhrase = correctedPhrase(plan, expansions);

  const products = new Map<string, ProductBest>();
  const best = new Float64Array(n);
  const strictBest = new Float64Array(n);
  const nearBest = new Float64Array(n);
  // The term behind best[i] (see TokenTerms).
  const bestTerm: TokenTerms = new Array<string | null | undefined>(n);
  // Best hit through an alternative correction: any field / title and key.
  const altBest = new Float64Array(n);
  const altTerm: TokenTerms = new Array<string | null | undefined>(n);
  const altTitleBest = new Float64Array(n);
  const wideTerm: TokenTerms = new Array<string | null | undefined>(n);
  const tokenMatched = new Array<boolean>(n).fill(false);
  const wideTokenMatched = new Array<boolean>(n).fill(false);

  for (const row of rows) {
    best.fill(0);
    strictBest.fill(0);
    nearBest.fill(0);
    bestTerm.fill(undefined);
    altBest.fill(0);
    altTerm.fill(undefined);
    altTitleBest.fill(0);
    const apply = (
      hits: string[] | null,
      fieldWeight: number,
      body: boolean,
    ) => {
      if (!hits) return;
      for (const term of hits) {
        for (const use of index.get(term) ?? []) {
          if (body && use.compound) continue;
          const t = use.token;
          const score = fieldWeight * use.weight;
          if (use.alt) {
            if (score > altBest[t]) {
              altBest[t] = score;
              altTerm[t] = use.shown;
            }
            if (!body) {
              if (score > altTitleBest[t]) altTitleBest[t] = score;
              if (use.near && score > nearBest[t]) nearBest[t] = score;
            }
            continue;
          }
          // At the same score the match as typed is the one that is named.
          if (
            score > best[t] ||
            (score === best[t] && !use.fuzzy && bestTerm[t] != null)
          ) {
            best[t] = score;
            bestTerm[t] = use.fuzzy ? use.shown : null;
          }
          if (!use.fuzzy) {
            if (score > strictBest[t]) strictBest[t] = score;
            if (score > nearBest[t]) nearBest[t] = score;
          } else if (use.near && !body && score > nearBest[t]) {
            nearBest[t] = score;
          }
        }
      }
    };
    apply(row.title_hit, FIELD_WEIGHTS.title, false);
    apply(row.key_hit, FIELD_WEIGHTS.key, false);
    apply(row.body_hit, FIELD_WEIGHTS.body, true);
    for (const code of row.code_hit ?? []) {
      for (const token of codeTokens.get(code) ?? []) {
        if (FIELD_WEIGHTS.code >= best[token]) {
          best[token] = FIELD_WEIGHTS.code;
          bestTerm[token] = null;
        }
        if (FIELD_WEIGHTS.code > strictBest[token]) {
          strictBest[token] = FIELD_WEIGHTS.code;
        }
        if (FIELD_WEIGHTS.code > nearBest[token]) {
          nearBest[token] = FIELD_WEIGHTS.code;
        }
      }
    }

    let matched = 0;
    let strictMatched = 0;
    let nearMatched = 0;
    let wideMatched = 0;
    let tailMatched = 0;
    let score = 0;
    let strictScore = 0;
    let nearScore = 0;
    let wideScore = 0;
    let tailScore = 0;
    for (let i = 0; i < n; i++) {
      if (best[i] > 0) {
        matched++;
        tokenMatched[i] = true;
      }
      if (strictBest[i] > 0) strictMatched++;
      if (nearBest[i] > 0) nearMatched++;
      score += best[i];
      strictScore += strictBest[i];
      nearScore += nearBest[i];
      // The primary reading names the word unless an alternative is better.
      const wide = Math.max(best[i], altBest[i]);
      wideTerm[i] = altBest[i] > best[i] ? altTerm[i] : bestTerm[i];
      if (wide > 0) {
        wideMatched++;
        wideTokenMatched[i] = true;
      }
      wideScore += wide;
      const tail = Math.max(best[i], altTitleBest[i]);
      if (tail > 0) tailMatched++;
      tailScore += tail;
    }
    if (!wideMatched) continue;

    const bonus = phraseBonus(row.title_norm, phrase, n);
    // A title that says the corrected words counts like one that says the
    // typed ones, so a corrected query keeps the order of the right one.
    const looseBonus = fixedPhrase
      ? Math.max(bonus, phraseBonus(row.title_norm, fixedPhrase, n))
      : bonus;
    const factor = row.locale === requestLocale ? REQUEST_LOCALE_FACTOR : 1;

    const key = `${row.kind}:${row.ref_id}`;
    let p = products.get(key);
    if (!p) {
      p = {
        kind: row.kind,
        id: row.ref_id,
        strict: 0,
        all: 0,
        allTerms: null,
        wideAll: 0,
        wideAllTerms: null,
        tail: 0,
        near: 0,
        matched: 0,
        any: 0,
        anyTerms: null,
        wideMatched: 0,
        wideAny: 0,
        wideAnyTerms: null,
      };
      products.set(key, p);
    }
    if (strictMatched === n) {
      p.strict = Math.max(p.strict, (strictScore + bonus) * factor);
    }
    const anyScore = (score + looseBonus) * factor;
    if (matched === n && anyScore > p.all) {
      p.all = anyScore;
      p.allTerms = [...bestTerm];
    }
    const wideAnyScore = (wideScore + looseBonus) * factor;
    if (wideMatched === n && wideAnyScore > p.wideAll) {
      p.wideAll = wideAnyScore;
      p.wideAllTerms = [...wideTerm];
    }
    if (tailMatched === n) {
      p.tail = Math.max(p.tail, (tailScore + looseBonus) * factor);
    }
    if (nearMatched === n) {
      p.near = Math.max(p.near, (nearScore + bonus) * factor);
    }
    if (
      matched > 0 &&
      (matched > p.matched || (matched === p.matched && anyScore > p.any))
    ) {
      p.matched = matched;
      p.any = anyScore;
      p.anyTerms = [...bestTerm];
    }
    if (
      wideMatched > p.wideMatched ||
      (wideMatched === p.wideMatched && wideAnyScore > p.wideAny)
    ) {
      p.wideMatched = wideMatched;
      p.wideAny = wideAnyScore;
      p.wideAnyTerms = [...wideTerm];
    }
  }
  if (!products.size) return null;

  const list = [...products.values()];
  const byScore = (a: RankedProduct, b: RankedProduct) =>
    b.score !== a.score
      ? b.score - a.score
      : a.id < b.id
        ? -1
        : a.id > b.id
          ? 1
          : 0;
  const termsOf = new Map<ProductBest, TokenTerms | null>();
  let mode: SearchMode;
  let ranked: RankedProduct[];
  let tail: RankedProduct[] = [];
  let matchedWords = tokenMatched;
  const strict = list.filter((p) => p.strict > 0);
  if (strict.length) {
    mode = 'exact';
    ranked = strict.map((p) => ({ kind: p.kind, id: p.id, score: p.strict }));
    tail = list
      .filter((p) => p.strict === 0 && p.near > 0)
      .map((p) => ({ kind: p.kind, id: p.id, score: p.near, near: true }));
    tail.sort(byScore);
    tail = tail.slice(0, NEAR_TAIL_MAX);
  } else {
    const all = list.filter((p) => p.all > 0);
    const wideAll = all.length ? [] : list.filter((p) => p.wideAll > 0);
    const primary = list.filter((p) => p.matched > 0);
    if (all.length) {
      // The products of the primary correction; the alternatives behind.
      mode = 'corrected';
      ranked = all.map((p) => ({ kind: p.kind, id: p.id, score: p.all }));
      for (const p of all) termsOf.set(p, p.allTerms);
      tail = list
        .filter((p) => p.all === 0 && p.tail > 0)
        .map((p) => ({ kind: p.kind, id: p.id, score: p.tail, near: true }));
      tail.sort(byScore);
      tail = tail.slice(0, NEAR_TAIL_MAX);
    } else if (wideAll.length) {
      // Every word matches only with an alternative correction.
      mode = 'corrected';
      matchedWords = wideTokenMatched;
      ranked = wideAll.map((p) => ({
        kind: p.kind,
        id: p.id,
        score: p.wideAll,
      }));
      for (const p of wideAll) termsOf.set(p, p.wideAllTerms);
    } else if (primary.length) {
      mode = 'relaxed';
      // More matched words always rank above fewer, whatever the fields.
      ranked = primary.map((p) => ({
        kind: p.kind,
        id: p.id,
        score: p.matched * 1000 + p.any,
      }));
      for (const p of primary) termsOf.set(p, p.anyTerms);
    } else {
      // Nothing matched but alternative corrections.
      mode = 'relaxed';
      matchedWords = wideTokenMatched;
      ranked = list.map((p) => ({
        kind: p.kind,
        id: p.id,
        score: p.wideMatched * 1000 + p.wideAny,
      }));
      for (const p of list) termsOf.set(p, p.wideAnyTerms);
    }
  }
  ranked.sort(byScore);
  const capped = ranked.length > maxIds;
  const main = ranked.slice(0, maxIds);
  const returned = [...main, ...tail].slice(0, maxIds);

  let corrections: (string | null)[] = new Array<string | null>(n).fill(null);
  if (mode !== 'exact') {
    corrections = correctionsOfReturned(
      n,
      main.map((r) => termsOf.get(products.get(`${r.kind}:${r.id}`)!) ?? null),
    );
  }
  return {
    mode,
    products: returned,
    capped,
    tokenMatched: matchedWords,
    corrections,
  };
}

/**
 * Per query word, how the returned products (best first) matched it: the
 * way of the most products, ties going to the better ranked one. A typo
 * correction is named by its term; "as typed" and "no product matched it"
 * are null.
 */
function correctionsOfReturned(
  n: number,
  returned: readonly (TokenTerms | null)[],
): (string | null)[] {
  const out: (string | null)[] = [];
  for (let i = 0; i < n; i++) {
    const counts = new Map<string | null, number>();
    for (const terms of returned) {
      const term = terms?.[i];
      if (term === undefined) continue;
      counts.set(term, (counts.get(term) ?? 0) + 1);
    }
    // Map order is first-seen order, so `>` keeps the better ranked on a tie.
    let pick: string | null = null;
    let most = 0;
    for (const [term, count] of counts) {
      if (count > most) {
        most = count;
        pick = term;
      }
    }
    out.push(pick);
  }
  return out;
}
