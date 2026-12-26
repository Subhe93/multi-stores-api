import type {
  ProductSearchAnswer,
  ProductSearchMeta,
} from '../../../common/ports/product-search.port';

// Rules of the "near / related" results (smart search stage 2). Pure.
//
// The numbers come from the benchmark on a 1863-product store (plans/
// smart-search, stage 2 experiment): no score threshold, gap or z rule
// separates good near results from junk, so the block is a fixed, small
// top-K that is only added when the words did not find enough.

/** Near results are added only below this many lexical ids (exact mode). */
export const SEMANTIC_MIN_LEXICAL = 8;
/** Most near ids appended to one answer. */
export const SEMANTIC_MAX_NEAR = 8;
/** A store with more vectors than this is not loaded (no near results). */
export const SEMANTIC_MAX_VECTORS = 20_000;
/** Whole semantic step of one request; past it the lexical answer goes out. */
export const SEMANTIC_QUERY_BUDGET_MS = 150;

export type LexicalReason = 'ok' | 'no-match' | 'unavailable';

/**
 * Whether near results are wanted for this lexical outcome:
 *   - the text holds a run of three letters (a code or an article number is
 *     never answered by meaning);
 *   - and the words found nothing, or only a relaxed match, or an exact
 *     match with fewer than SEMANTIC_MIN_LEXICAL products.
 * Not for a corrected match (the typo was the problem, and the model falls
 * for the same lookalike), not for a cut answer, and never when the lexical
 * index did not answer at all (`unavailable`: the title search runs).
 */
export function shouldAddNear(
  lexical: { reason: LexicalReason; answer: ProductSearchAnswer | null },
  text: string,
): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 3 || !/\p{L}{3,}/u.test(trimmed)) return false;
  if (lexical.reason === 'no-match') return true;
  const answer = lexical.answer;
  if (lexical.reason !== 'ok' || !answer || answer.capped) return false;
  if (answer.meta.mode === 'relaxed') return true;
  if (answer.meta.mode !== 'exact') return false;
  return answer.ids.length + answer.customIds.length < SEMANTIC_MIN_LEXICAL;
}

/** The vectors of ONE store, as they are held in memory. */
export interface StoreVectors {
  dims: number;
  /** Product / custom product ids, row by row. */
  ids: string[];
  /** 1 = custom product ('cp'), 0 = own product ('p'). */
  custom: Uint8Array;
  /** ids.length * dims signed bytes. */
  data: Int8Array;
  /** 1 / length of each row (0 for a zero row). */
  invNorm: Float32Array;
}

export interface VectorRow {
  kind: string;
  ref_id: string;
  embedding: Uint8Array;
}

/** Builds the matrix of a store; rows of another size are left out. */
export function buildStoreVectors(
  rows: readonly VectorRow[],
  dims: number,
): StoreVectors {
  const usable = rows.filter((r) => r.embedding.length === dims);
  const data = new Int8Array(usable.length * dims);
  const invNorm = new Float32Array(usable.length);
  const custom = new Uint8Array(usable.length);
  const ids: string[] = [];
  usable.forEach((row, i) => {
    const bytes = new Int8Array(
      row.embedding.buffer,
      row.embedding.byteOffset,
      dims,
    );
    data.set(bytes, i * dims);
    let sum = 0;
    for (let k = 0; k < dims; k++) sum += bytes[k] * bytes[k];
    invNorm[i] = sum > 0 ? 1 / Math.sqrt(sum) : 0;
    custom[i] = row.kind === 'cp' ? 1 : 0;
    ids.push(row.ref_id);
  });
  return { dims, ids, custom, data, invNorm };
}

export interface NearHit {
  id: string;
  custom: boolean;
  /** Cosine of the query and the product text. */
  score: number;
}

/**
 * The `max` products of the store closest to the query, best first, without
 * the ids in `exclude` (the lexical answer) and without custom products
 * unless `includeCustom`. A product whose cosine is not positive is never
 * returned. Ties are broken by id, so the same input always
 * gives the same list. One pass over the matrix, synchronous.
 */
export function selectNear(
  vectors: StoreVectors,
  query: Int8Array,
  options: {
    exclude: ReadonlySet<string>;
    includeCustom: boolean;
    max?: number;
  },
): NearHit[] {
  const { dims, ids, custom, data, invNorm } = vectors;
  const max = options.max ?? SEMANTIC_MAX_NEAR;
  if (query.length !== dims || max <= 0) return [];
  let qSum = 0;
  for (let k = 0; k < dims; k++) qSum += query[k] * query[k];
  if (qSum === 0) return [];
  const qInv = 1 / Math.sqrt(qSum);

  const better = (a: NearHit, b: NearHit) =>
    a.score > b.score || (a.score === b.score && a.id < b.id);
  // Kept sorted, best first; `max` is small.
  const top: NearHit[] = [];
  for (let i = 0; i < ids.length; i++) {
    if (custom[i] === 1 && !options.includeCustom) continue;
    if (invNorm[i] === 0 || options.exclude.has(ids[i])) continue;
    let dot = 0;
    const base = i * dims;
    for (let k = 0; k < dims; k++) dot += data[base + k] * query[k];
    // Nothing in common with the query is not "near".
    if (dot <= 0) continue;
    const hit: NearHit = {
      id: ids[i],
      custom: custom[i] === 1,
      score: dot * invNorm[i] * qInv,
    };
    if (top.length === max && !better(hit, top[max - 1])) continue;
    let at = top.length;
    while (at > 0 && better(hit, top[at - 1])) at--;
    top.splice(at, 0, hit);
    if (top.length > max) top.pop();
  }
  return top;
}

/**
 * The lexical answer with the near ids appended: a new object, the lexical
 * ids and their positions untouched, the near ids after them with
 * positions that continue. Without a lexical answer every id is a near one.
 */
export function mergeNear(
  lexical: ProductSearchAnswer | null,
  near: readonly { id: string; custom: boolean }[],
): ProductSearchAnswer {
  const ids = lexical ? [...lexical.ids] : [];
  const customIds = lexical ? [...lexical.customIds] : [];
  const rank = new Map<string, number>(lexical?.rank ?? []);
  let position = 0;
  for (const value of rank.values()) {
    if (value >= position) position = value + 1;
  }
  const nearIds = new Set<string>();
  for (const hit of near) {
    if (rank.has(hit.id)) continue;
    (hit.custom ? customIds : ids).push(hit.id);
    rank.set(hit.id, position++);
    nearIds.add(hit.id);
  }
  const meta: ProductSearchMeta = lexical
    ? { ...lexical.meta, semantic: true }
    : { mode: 'relaxed', semantic: true, near_only: true };
  return {
    ids,
    customIds,
    rank,
    meta,
    capped: lexical ? lexical.capped : false,
    nearIds,
  };
}
