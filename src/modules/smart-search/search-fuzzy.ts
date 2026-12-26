/**
 * Matching one query word against the vocabulary of ONE store (plans/
 * smart-search/PLAN.md, stage 1). Pure: no Prisma, no Nest. The vocabulary
 * is the set of folded tokens of that store's documents, so a correction can
 * only ever name a word the store really uses, and never a word of another
 * store.
 *
 * Kinds of expansion, strongest first:
 *   exact    the word itself is in the vocabulary
 *   prefix   a vocabulary word starts with it          (mugg -> muggar)
 *   compound it is part of a vocabulary word           (mugg -> kaffemugg)
 *            or a vocabulary word is its head or tail  (kaffemugg -> mugg)
 *            Counted in titles and key words only (search-rank.ts): in a
 *            description "ring" inside "leverering" says nothing about
 *            the product.
 *   fuzzy    edit distance 1 (words of 4-7 letters) or 2 (8+), transposition
 *            counted as one edit                       (mgug -> mugg)
 * Fuzzy runs only for a word that is NOT in the vocabulary: a typo that
 * equals another real word of the store is not corrected. Words of 3 letters
 * or fewer and words with a digit are never corrected.
 *
 * A one-edit correction wins over the parts of the typed word: for
 * "namnskyllt" the store word "namnskylt" is one edit away, so its head
 * "namn" is not kept as a match (it would be a match as typed and hide the
 * correction). Without such a correction the parts stay ("kaffemugg" finds
 * "mugg").
 *
 * A mistyped word gets ONE primary correction (correctionOrder): a short
 * word has several store words one edit away ("pena": penna, pana, pens),
 * and only one of them is what the shopper meant. The primary correction is
 * then expanded like a typed store word (correctionFamily): "namnskyllt"
 * stands for "namnskylt" and so also for "namnskyltar", "dorrnamnskylt" and
 * the parts "namn" / "skylt", exactly the list the correctly typed
 * "namnskylt" gets, cap included. Those stay matches through a correction
 * (kind `fuzzy`, `via` the corrected word), so the mode is `corrected` and
 * the word shown is "namnskylt".
 *
 * The other words within reach are kept as alternatives (`alt`), at most
 * MAX_ALTERNATIVE_CORRECTIONS, and are not expanded: search-rank.ts lists
 * their products only behind the products of the primary correction, or
 * when the primary correction has no product to show.
 */

export type ExpansionKind = 'exact' | 'prefix' | 'compound' | 'fuzzy';

export interface VocabTerm {
  term: string;
  /** Documents of the store that hold the term. */
  docCount: number;
  /** The term occurs in at least one title. */
  inTitle: boolean;
  /**
   * The term as the store writes it ("tröja" for "troja"); absent when the
   * store writes it like the term or no spelling is known.
   */
  display?: string;
}

export interface Vocabulary {
  /** Every term, any order. */
  terms: readonly VocabTerm[];
  byTerm: ReadonlyMap<string, VocabTerm>;
  /** Terms grouped by length (fuzzy only looks at nearby lengths). */
  byLength: ReadonlyMap<number, readonly VocabTerm[]>;
}

export interface Expansion {
  term: string;
  kind: ExpansionKind;
  /** 0..1, how much a hit through this expansion counts. */
  weight: number;
  /**
   * Kind `fuzzy` only: the edit distance to the query word (1 or 2). Absent
   * on a term reached through a correction (`via`).
   */
  edits?: number;
  /**
   * Kind `fuzzy` only: the term is not a correction itself but a prefix /
   * compound expansion of this correction ("namnskyltar" via "namnskylt").
   * `via` is the word shown to the shopper as the correction.
   */
  via?: string;
  /** With `via`: how the term relates to the correction. */
  viaKind?: 'prefix' | 'compound';
  /**
   * Kind `fuzzy` only: a word within reach that is NOT the primary
   * correction of the query word ("pana" for "pena", read as "penna").
   */
  alt?: true;
}

export const FUZZY_MIN_LENGTH = 4;
export const FUZZY_TWO_EDITS_LENGTH = 8;
export const PREFIX_MIN_LENGTH = 3;
export const COMPOUND_MIN_LENGTH = 4;
/**
 * Letters the other part of a compound must have: "kaffe" + "mugg" is a
 * compound, "k" + "läder" (kläder) is not.
 */
export const COMPOUND_MIN_REST = 3;
/**
 * Most expansions kept per list (bounds the SQL parameter arrays). A query
 * word has one list as typed and, when it is corrected, the list of its
 * primary correction, which is the list typing that word gives.
 */
export const MAX_EXPANSIONS_PER_TOKEN = 30;
/** Most corrections kept beside the primary one of a query word. */
export const MAX_ALTERNATIVE_CORRECTIONS = 8;

/**
 * Work one query may spend on its words, in units: SCAN_COST per vocabulary
 * term the prefix / compound pass looks at, FUZZY_COST per edit distance
 * (about four times as slow). The expansion runs synchronously on the event
 * loop, so its cost must not grow with (vocabulary size x query words)
 * without a bound. Counted in units and not in milliseconds so the same
 * query always gets the same answer.
 *
 * Measured on a developer machine: a query that uses the whole budget takes
 * 10-13 ms. An 8-word query of unknown long words fits in a store of about
 * 20,000 terms, a 3-word one in a store of 50,000. Past the budget the
 * remaining words lose the expansion of their correction first, then the
 * typo correction, then their prefix / compound matches, and keep the exact
 * match.
 */
export const SCAN_COST = 1;
export const FUZZY_COST = 4;
export const QUERY_WORK_BUDGET = 450_000;

/** Units left to spend; shared by the words of one query. */
export interface WorkBudget {
  left: number;
}

export const EXPANSION_WEIGHTS = {
  exact: 1,
  /** A short ending (muggar, muggen). */
  prefixNear: 0.85,
  prefixFar: 0.7,
  /** The query word ends a vocabulary word (kaffemugg for "mugg"). */
  compoundTail: 0.65,
  compoundInside: 0.5,
  /** A vocabulary word ends the query word ("mugg" for kaffemugg). */
  partTail: 0.6,
  /** A vocabulary word starts the query word ("kaffe" for kaffemugg). */
  partHead: 0.3,
  fuzzyOne: 0.5,
  fuzzyTwo: 0.35,
} as const;

export function buildVocabulary(terms: readonly VocabTerm[]): Vocabulary {
  const byTerm = new Map<string, VocabTerm>();
  const byLength = new Map<number, VocabTerm[]>();
  for (const t of terms) {
    if (byTerm.has(t.term)) continue;
    byTerm.set(t.term, t);
    const bucket = byLength.get(t.term.length);
    if (bucket) bucket.push(t);
    else byLength.set(t.term.length, [t]);
  }
  return { terms: [...byTerm.values()], byTerm, byLength };
}

// Row buffers of editDistance, shared by every call (the function is
// synchronous and never re-entered). Tokens are at most 40 letters long;
// a longer input gets buffers of its own.
const ROW_CAPACITY = 64;
const ROW_A = new Int32Array(ROW_CAPACITY);
const ROW_B = new Int32Array(ROW_CAPACITY);
const ROW_C = new Int32Array(ROW_CAPACITY);

/**
 * Damerau-Levenshtein distance (optimal string alignment: insert, delete,
 * substitute, swap of two neighbours), cut off at `max`: any result above
 * `max` is returned as `max + 1`. Only the cells within `max` of the
 * diagonal are computed (a cell further out is above `max` anyway), and no
 * memory is allocated per call.
 */
export function editDistance(a: string, b: string, max: number): number {
  if (a === b) return 0;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > max) return max + 1;
  if (la === 0) return lb <= max ? lb : max + 1;
  if (lb === 0) return la <= max ? la : max + 1;

  const shared = lb + 2 <= ROW_CAPACITY;
  let prevPrev = shared ? ROW_A : new Int32Array(lb + 2);
  let prev = shared ? ROW_B : new Int32Array(lb + 2);
  let curr = shared ? ROW_C : new Int32Array(lb + 2);
  const far = max + 1;
  // Row 0: the distance from the empty prefix, inside the band only.
  const firstEnd = Math.min(lb, max);
  for (let j = 0; j <= firstEnd; j++) prev[j] = j;
  if (firstEnd < lb) prev[firstEnd + 1] = far;

  for (let i = 1; i <= la; i++) {
    const from = Math.max(1, i - max);
    const to = Math.min(lb, i + max);
    // The cell left of the band: column 0 while it is in reach.
    curr[from - 1] = from === 1 ? Math.min(i, far) : far;
    let rowMin = curr[from - 1];
    const ca = a.charCodeAt(i - 1);
    for (let j = from; j <= to; j++) {
      const cb = b.charCodeAt(j - 1);
      let v = prev[j - 1] + (ca === cb ? 0 : 1);
      const del = prev[j] + 1;
      if (del < v) v = del;
      const ins = curr[j - 1] + 1;
      if (ins < v) v = ins;
      if (
        i > 1 &&
        j > 1 &&
        ca === b.charCodeAt(j - 2) &&
        a.charCodeAt(i - 2) === cb
      ) {
        const swap = prevPrev[j - 2] + 1;
        if (swap < v) v = swap;
      }
      if (v > far) v = far;
      curr[j] = v;
      if (v < rowMin) rowMin = v;
    }
    // The cell right of the band, read by the next row.
    if (to < lb) curr[to + 1] = far;
    if (rowMin > max) return far;
    const spare = prevPrev;
    prevPrev = prev;
    prev = curr;
    curr = spare;
  }
  return prev[lb] <= max ? prev[lb] : far;
}

/** Edits a word of this length may be off by (0 = never corrected). */
export function maxEditsFor(token: string): number {
  if (token.length < FUZZY_MIN_LENGTH || /\d/.test(token)) return 0;
  return token.length >= FUZZY_TWO_EDITS_LENGTH ? 2 : 1;
}

function better(a: Expansion, b: Expansion | undefined): boolean {
  return !b || a.weight > b.weight;
}

type Found = Map<string, Expansion>;

function put(found: Found, e: Expansion): void {
  if (better(e, found.get(e.term))) found.set(e.term, e);
}

const isNumber = (token: string) => /^\d+$/.test(token);

/** True when the prefix / compound pass has anything to look for. */
function scans(token: string): boolean {
  // A number is a size or part of a code: exact only ("42" is not "420").
  return token.length >= PREFIX_MIN_LENGTH && !isNumber(token);
}

/** Prefix and compound matches of a word: one pass over the vocabulary. */
function scanInto(token: string, vocab: Vocabulary, found: Found): void {
  const W = EXPANSION_WEIGHTS;
  const len = token.length;
  const compound = len >= COMPOUND_MIN_LENGTH;
  for (const { term } of vocab.terms) {
    const tl = term.length;
    if (tl > len) {
      if (term.startsWith(token)) {
        put(found, {
          term,
          kind: 'prefix',
          weight: tl - len <= 3 ? W.prefixNear : W.prefixFar,
        });
      } else if (compound && tl - len >= COMPOUND_MIN_REST) {
        if (term.endsWith(token)) {
          put(found, { term, kind: 'compound', weight: W.compoundTail });
        } else if (term.includes(token)) {
          put(found, { term, kind: 'compound', weight: W.compoundInside });
        }
      }
    } else if (
      tl >= COMPOUND_MIN_LENGTH &&
      len - tl >= COMPOUND_MIN_REST &&
      !isNumber(term)
    ) {
      if (token.endsWith(term)) {
        put(found, { term, kind: 'compound', weight: W.partTail });
      } else if (token.startsWith(term)) {
        put(found, { term, kind: 'compound', weight: W.partHead });
      }
    }
  }
}

/** Lowest term length the typo pass of a word looks at. */
const fuzzyFrom = (len: number, maxEdits: number) =>
  Math.max(3, len - maxEdits);

/** Vocabulary terms the typo pass of a word would compare with. */
function fuzzyPopulation(
  len: number,
  maxEdits: number,
  vocab: Vocabulary,
): number {
  let n = 0;
  for (let l = fuzzyFrom(len, maxEdits); l <= len + maxEdits; l++) {
    n += vocab.byLength.get(l)?.length ?? 0;
  }
  return n;
}

/**
 * Store words within reach of a word that is not in the vocabulary, any
 * order. A term the word already matched as typed is left out.
 */
function typosOf(
  token: string,
  maxEdits: number,
  vocab: Vocabulary,
  found: Found,
): Expansion[] {
  const W = EXPANSION_WEIGHTS;
  const len = token.length;
  const out: Expansion[] = [];
  for (let l = fuzzyFrom(len, maxEdits); l <= len + maxEdits; l++) {
    for (const { term } of vocab.byLength.get(l) ?? []) {
      if (found.has(term) || /\d/.test(term)) continue;
      // editDistance answers maxEdits + 1 for "further away".
      const d = editDistance(token, term, maxEdits);
      if (d > maxEdits) continue;
      out.push({
        term,
        kind: 'fuzzy',
        weight: d === 1 ? W.fuzzyOne : W.fuzzyTwo,
        edits: d,
      });
    }
  }
  return out;
}

/**
 * A word with a one-edit correction is read as that typo, not as a compound
 * of shorter store words: its head / tail parts are dropped. Otherwise the
 * part is a match "as typed" (search-rank.ts), the answer is the products
 * of the part in mode `exact`, and the correction is at best appended
 * behind them. Vocabulary words that CONTAIN the typed word (prefix,
 * compound) are kept: there the word was typed in full.
 */
function dropPartsBehindCorrection(
  token: string,
  found: Found,
  typos: readonly Expansion[],
): void {
  if (!typos.some((e) => e.edits === 1)) return;
  for (const [term, e] of found) {
    if (e.kind === 'compound' && term.length < token.length) {
      found.delete(term);
    }
  }
}

/** Strongest first (ties: title words, then the more common word). */
function byStrength(vocab: Vocabulary) {
  const rank = (e: Expansion) => vocab.byTerm.get(e.term);
  return (a: Expansion, b: Expansion): number => {
    if (b.weight !== a.weight) return b.weight - a.weight;
    const ta = rank(a);
    const tb = rank(b);
    const title = Number(tb?.inTitle ?? false) - Number(ta?.inTitle ?? false);
    if (title !== 0) return title;
    const count = (tb?.docCount ?? 0) - (ta?.docCount ?? 0);
    if (count !== 0) return count;
    return a.term < b.term ? -1 : a.term > b.term ? 1 : 0;
  };
}

/** Strongest first, capped. */
function strongest(found: Found, vocab: Vocabulary): Expansion[] {
  return [...found.values()]
    .sort(byStrength(vocab))
    .slice(0, MAX_EXPANSIONS_PER_TOKEN);
}

/**
 * True when a one-edit correction replaces a letter of the typed word by
 * another one ("pena" -> "pana"), false when it only adds, drops or swaps
 * letters ("pena" -> "penna", "mgug" -> "mugg").
 */
function replacesLetter(token: string, term: string): boolean {
  if (token.length !== term.length) return false;
  let differing = 0;
  for (let i = 0; i < token.length; i++) {
    if (token.charCodeAt(i) !== term.charCodeAt(i)) differing++;
  }
  // One edit at the same length: one differing place is a replaced letter,
  // two are a swap of neighbours.
  return differing === 1;
}

/**
 * True when the two words differ by one letter of a pair only: one has a
 * doubled letter where the other has it once ("pena" / "penna").
 */
function doublesLetter(token: string, term: string): boolean {
  if (Math.abs(token.length - term.length) !== 1) return false;
  const long = token.length > term.length ? token : term;
  const short = token.length > term.length ? term : token;
  let i = 0;
  while (i < short.length && short.charCodeAt(i) === long.charCodeAt(i)) i++;
  if (long.slice(0, i) + long.slice(i + 1) !== short) return false;
  return i > 0 && long.charCodeAt(i) === long.charCodeAt(i - 1);
}

/** Shortest word that is looked for inside other words of the store. */
const MIN_REACH_PART = 4;

/**
 * Documents a correction reaches: its own and those of the store words that
 * contain it (shorter words: that start with it). A document with two such
 * words counts twice; the number only orders corrections.
 */
function correctionReach(term: string, vocab: Vocabulary): number {
  const inside = term.length >= MIN_REACH_PART;
  let total = 0;
  for (const t of vocab.terms) {
    if (inside ? t.term.includes(term) : t.term.startsWith(term)) {
      total += t.docCount;
    }
  }
  return total;
}

/**
 * Order of the corrections of one mistyped word, the most likely meant word
 * first. The first of them is the primary correction. Each rule decides
 * only between words the rules above it leave equal:
 *
 *   1. fewer edits;
 *   2. the first letter is the typed one: the start of a word is rarely
 *      mistyped ("jaka" is "jacka", not "maka");
 *   3. one edit that adds, drops or swaps letters before one that replaces
 *      a letter. A dropped letter (above all one of a double consonant:
 *      "pena" for "penna") and swapped neighbours are the common slips,
 *      while two real words of the same length that differ in one letter
 *      ("pena" / "pana" / "pens") are the common coincidence. Not applied
 *      to two-edit corrections: all of them count as replacing;
 *   4. one edit that doubles a letter or drops one of a pair ("pena" is
 *      "penna" before it is "penta"): the most common slip of all;
 *   5. a word of a title before a word that only descriptions hold;
 *   6. one edit only: the word that reaches more of the store, counted with
 *      the words that contain it (correctionReach). The document count of a
 *      term alone does not see its compounds: "jacka" itself may be in
 *      fewer documents than a rare look-alike although "vinterjacka" is in
 *      a hundred;
 *   7. the word of more documents;
 *   8. the length nearer to the typed one;
 *   9. alphabetical, so the order never depends on the vocabulary order.
 *
 * Rule 3 comes before the frequency rules on purpose, for the same reason
 * as rule 6 ("penna" alone may be in fewer documents than "pens").
 */
function correctionOrder(token: string, vocab: Vocabulary) {
  const first = token.charCodeAt(0);
  const replaces = (e: Expansion) =>
    e.edits === 1 ? Number(replacesLetter(token, e.term)) : 1;
  const doubles = (e: Expansion) =>
    e.edits === 1 && doublesLetter(token, e.term) ? 0 : 1;
  const reached = new Map<string, number>();
  const reach = (e: Expansion): number => {
    if (e.edits !== 1) return 0;
    let n = reached.get(e.term);
    if (n === undefined) {
      n = correctionReach(e.term, vocab);
      reached.set(e.term, n);
    }
    return n;
  };
  return (a: Expansion, b: Expansion): number => {
    const edits = (a.edits ?? 0) - (b.edits ?? 0);
    if (edits !== 0) return edits;
    const start =
      Number(b.term.charCodeAt(0) === first) -
      Number(a.term.charCodeAt(0) === first);
    if (start !== 0) return start;
    const kind = replaces(a) - replaces(b);
    if (kind !== 0) return kind;
    const pair = doubles(a) - doubles(b);
    if (pair !== 0) return pair;
    const ta = vocab.byTerm.get(a.term);
    const tb = vocab.byTerm.get(b.term);
    const title = Number(tb?.inTitle ?? false) - Number(ta?.inTitle ?? false);
    if (title !== 0) return title;
    // A word inside the other one reaches everything the longer one does:
    // the comparison would always favour the shorter word.
    const nested = a.term.includes(b.term) || b.term.includes(a.term);
    const wide = nested ? 0 : reach(b) - reach(a);
    if (wide !== 0) return wide;
    const count = (tb?.docCount ?? 0) - (ta?.docCount ?? 0);
    if (count !== 0) return count;
    const length =
      Math.abs(a.term.length - token.length) -
      Math.abs(b.term.length - token.length);
    if (length !== 0) return length;
    return a.term < b.term ? -1 : a.term > b.term ? 1 : 0;
  };
}

/**
 * The primary correction with everything it stands for: the very list a
 * shopper gets who types the corrected word (the word, then the vocabulary
 * words that start with it, contain it or are its head / tail, strongest
 * first, capped alike). Each counts as (weight of the correction x weight
 * in that list), so the products come in the order the correctly typed
 * word gives them. They are matches through the correction: kind `fuzzy`
 * with `via`, never "as typed". A term the typed word already matched as
 * typed keeps that match.
 */
function correctionFamily(
  base: Expansion,
  vocab: Vocabulary,
  found: Found,
): Expansion[] {
  const typed: Found = new Map();
  typed.set(base.term, {
    term: base.term,
    kind: 'exact',
    weight: EXPANSION_WEIGHTS.exact,
  });
  scanInto(base.term, vocab, typed);
  const family: Expansion[] = [];
  for (const e of strongest(typed, vocab)) {
    if (e.term === base.term) {
      family.push(base);
    } else if (!found.has(e.term)) {
      family.push({
        term: e.term,
        kind: 'fuzzy',
        weight: base.weight * e.weight,
        via: base.term,
        viaKind: e.kind === 'prefix' ? 'prefix' : 'compound',
      });
    }
  }
  return family;
}

export interface QueryExpansion {
  /** `expansions[i]` belongs to `tokens[i]`. */
  expansions: Expansion[][];
  /** Units spent (never above the budget handed in). */
  spent: number;
  /** A pass of at least one word was left out because the budget ran out. */
  truncated: boolean;
}

/**
 * Expands the words of one query within a work budget. A pass (prefix /
 * compound, or typo correction) of a word runs in full or not at all, so
 * the answer does not depend on the order of the vocabulary. The exact
 * lookup is always done. The prefix / compound pass of every word comes
 * before any typo correction: under a short budget the query loses the
 * weaker matches first. A word whose typo pass found a one-edit correction
 * loses its head / tail parts (dropPartsBehindCorrection). Last, and only
 * while the budget lasts, the primary correction of every corrected word is
 * expanded in turn (correctionFamily): one more pass over the vocabulary
 * per corrected word. Without it the word keeps its corrections alone.
 *
 * The list of a word: its matches as typed (at most
 * MAX_EXPANSIONS_PER_TOKEN) and the primary correction with its family (at
 * most MAX_EXPANSIONS_PER_TOKEN, the list of the corrected word), strongest
 * first, then the alternative corrections (at most
 * MAX_ALTERNATIVE_CORRECTIONS), most likely first.
 */
export function expandQuery(
  tokens: readonly string[],
  vocab: Vocabulary,
  budget: WorkBudget = { left: Number.POSITIVE_INFINITY },
): QueryExpansion {
  let spent = 0;
  let truncated = false;
  const afford = (cost: number) => {
    if (cost > budget.left) {
      truncated = true;
      return false;
    }
    budget.left -= cost;
    spent += cost;
    return true;
  };

  const found = tokens.map((token) => {
    const map: Found = new Map();
    if (vocab.byTerm.has(token)) {
      map.set(token, {
        term: token,
        kind: 'exact',
        weight: EXPANSION_WEIGHTS.exact,
      });
    }
    return map;
  });
  tokens.forEach((token, i) => {
    if (scans(token) && afford(vocab.terms.length * SCAN_COST)) {
      scanInto(token, vocab, found[i]);
    }
  });
  const typos: Expansion[][] = tokens.map(() => []);
  tokens.forEach((token, i) => {
    // A typo that equals another real word of the store is not corrected.
    const maxEdits = vocab.byTerm.has(token) ? 0 : maxEditsFor(token);
    if (maxEdits === 0) return;
    const cost = fuzzyPopulation(token.length, maxEdits, vocab) * FUZZY_COST;
    if (afford(cost)) {
      typos[i] = typosOf(token, maxEdits, vocab, found[i]).sort(
        correctionOrder(token, vocab),
      );
      dropPartsBehindCorrection(token, found[i], typos[i]);
    }
  });
  const order = byStrength(vocab);
  const expansions = found.map((map, i) => {
    const asTyped = strongest(map, vocab);
    const [base, ...others] = typos[i];
    if (!base) return asTyped;
    const family =
      scans(base.term) && afford(vocab.terms.length * SCAN_COST)
        ? correctionFamily(base, vocab, map)
        : [base];
    const inFamily = new Set(family.map((e) => e.term));
    const alternatives = others
      .filter((e) => !inFamily.has(e.term))
      .slice(0, MAX_ALTERNATIVE_CORRECTIONS)
      .map((e): Expansion => ({ ...e, alt: true }));
    return [...[...asTyped, ...family].sort(order), ...alternatives];
  });

  return { expansions, spent, truncated };
}

/**
 * Vocabulary words a query word stands for (see expandQuery for the order
 * and the caps). Empty when the store has nothing like it. No work budget: the request
 * path uses expandQuery.
 */
export function expandToken(token: string, vocab: Vocabulary): Expansion[] {
  return expandQuery([token], vocab).expansions[0];
}

/** The primary correction of a word that is not in the vocabulary, or null. */
export function bestCorrection(
  expansions: readonly Expansion[],
): string | null {
  const first = expansions.find((e) => e.kind === 'fuzzy' && !e.alt);
  return first ? (first.via ?? first.term) : null;
}

/** True when the word matched without a correction. */
export function hasStrictExpansion(expansions: readonly Expansion[]): boolean {
  return expansions.some((e) => e.kind !== 'fuzzy');
}
