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
 */

/** Most ids one query returns (products and custom products together). */
export const SEARCH_MAX_IDS = 1000;

export const FIELD_WEIGHTS = {
  code: 12,
  title: 8,
  key: 4,
  body: 1,
} as const;

/** Most near matches appended behind the strict ones (see above). */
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
  /** A near match appended behind the strict ones. */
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
   * products (ties: the better ranked product). All null in mode `exact`.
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
  /** Best score among documents matching every word. */
  all: number;
  allTerms: TokenTerms | null;
  /**
   * Best score among documents matching every word strictly or through a
   * one-edit correction in the title or the key words.
   */
  near: number;
  /** Most words one document matched, and the best score at that count. */
  matched: number;
  any: number;
  anyTerms: TokenTerms | null;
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

  const products = new Map<string, ProductBest>();
  const best = new Float64Array(n);
  const strictBest = new Float64Array(n);
  const nearBest = new Float64Array(n);
  // The term behind best[i] (see TokenTerms).
  const bestTerm: TokenTerms = new Array<string | null | undefined>(n);
  const tokenMatched = new Array<boolean>(n).fill(false);

  for (const row of rows) {
    best.fill(0);
    strictBest.fill(0);
    nearBest.fill(0);
    bestTerm.fill(undefined);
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
    let score = 0;
    let strictScore = 0;
    let nearScore = 0;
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
    }
    if (!matched) continue;

    let bonus = 0;
    if (row.title_norm === phrase) {
      bonus = PHRASE_IN_TITLE_BONUS + TITLE_IS_QUERY_BONUS;
    } else if (n > 1 && ` ${row.title_norm} `.includes(` ${phrase} `)) {
      bonus = PHRASE_IN_TITLE_BONUS;
    }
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
        near: 0,
        matched: 0,
        any: 0,
        anyTerms: null,
      };
      products.set(key, p);
    }
    if (strictMatched === n) {
      p.strict = Math.max(p.strict, (strictScore + bonus) * factor);
    }
    const anyScore = (score + bonus) * factor;
    if (matched === n && anyScore > p.all) {
      p.all = anyScore;
      p.allTerms = [...bestTerm];
    }
    if (nearMatched === n) {
      p.near = Math.max(p.near, (nearScore + bonus) * factor);
    }
    if (matched > p.matched || (matched === p.matched && anyScore > p.any)) {
      p.matched = matched;
      p.any = anyScore;
      p.anyTerms = [...bestTerm];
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
    if (all.length) {
      mode = 'corrected';
      ranked = all.map((p) => ({ kind: p.kind, id: p.id, score: p.all }));
      for (const p of all) termsOf.set(p, p.allTerms);
    } else {
      mode = 'relaxed';
      // More matched words always rank above fewer, whatever the fields.
      ranked = list.map((p) => ({
        kind: p.kind,
        id: p.id,
        score: p.matched * 1000 + p.any,
      }));
      for (const p of list) termsOf.set(p, p.anyTerms);
    }
  }
  ranked.sort(byScore);
  const capped = ranked.length > maxIds;
  const returned = [...ranked.slice(0, maxIds), ...tail].slice(0, maxIds);

  let corrections: (string | null)[] = new Array<string | null>(n).fill(null);
  if (mode !== 'exact') {
    corrections = correctionsOfReturned(
      n,
      returned.map(
        (r) => termsOf.get(products.get(`${r.kind}:${r.id}`)!) ?? null,
      ),
    );
  }
  return {
    mode,
    products: returned,
    capped,
    tokenMatched,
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
