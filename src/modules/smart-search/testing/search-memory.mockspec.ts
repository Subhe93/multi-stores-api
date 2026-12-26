import {
  buildSearchDocs,
  displayOf,
  type SearchDocDraft,
  type SearchSource,
  type SpellingCounts,
} from '../search-doc-builder';
import type { CandidateRow } from '../search-rank';
import type { CandidateQuery, SearchMatchStore } from '../search-match.service';

/**
 * In-memory stand-in of the StoreSearch* tables for the match specs. Rows
 * are kept per store id and every read takes a store id, like the real
 * queries. `candidates` mirrors candidateSql (search-match.service.ts): the
 * same filter (kind, any field holds any term / code), the same per-field
 * intersections, the same order and limit.
 */

export interface MemoryIndex {
  status: string;
  doc_version: number;
  docs: SearchDocDraft[];
  /** Written forms of the indexed texts (StoreSearchTerm.display). */
  spellings: SpellingCounts;
}

export interface MemorySearchStore extends SearchMatchStore {
  indexes: Map<string, MemoryIndex>;
  /** Calls per method, for the cache assertions. */
  calls: { state: string[]; terms: string[]; candidates: CandidateQuery[] };
  /** Builds and stores the documents of `sources` for the store (READY). */
  index(storeId: string, sources: SearchSource[]): void;
}

const hits = (tokens: string[], wanted: Set<string>) =>
  tokens.filter((t) => wanted.has(t));

export function memorySearchStore(): MemorySearchStore {
  const indexes = new Map<string, MemoryIndex>();
  const calls: MemorySearchStore['calls'] = {
    state: [],
    terms: [],
    candidates: [],
  };
  return {
    indexes,
    calls,
    index(storeId, sources) {
      const previous = indexes.get(storeId);
      const spellings: SpellingCounts = new Map();
      indexes.set(storeId, {
        status: 'READY',
        doc_version: (previous?.doc_version ?? 0) + 1,
        docs: sources.flatMap((s) => buildSearchDocs(s, spellings)),
        spellings,
      });
    },
    state(storeId) {
      calls.state.push(storeId);
      const index = indexes.get(storeId);
      return Promise.resolve(
        index ? { status: index.status, doc_version: index.doc_version } : null,
      );
    },
    terms(storeId) {
      calls.terms.push(storeId);
      const stats = new Map<string, { doc_count: number; in_title: boolean }>();
      for (const doc of indexes.get(storeId)?.docs ?? []) {
        const title = new Set(doc.title_tokens);
        for (const term of new Set([
          ...doc.title_tokens,
          ...doc.key_tokens,
          ...doc.body_tokens,
        ])) {
          const stat = stats.get(term) ?? { doc_count: 0, in_title: false };
          stat.doc_count++;
          if (title.has(term)) stat.in_title = true;
          stats.set(term, stat);
        }
      }
      const spellings: SpellingCounts =
        indexes.get(storeId)?.spellings ?? new Map();
      return Promise.resolve(
        [...stats.entries()].map(([term, stat]) => ({
          term,
          ...stat,
          display: displayOf(term, spellings),
        })),
      );
    },
    candidates(input) {
      calls.candidates.push(input);
      const terms = new Set(input.terms);
      const codes = new Set(input.codes);
      const rows: (CandidateRow & { order: [number, number, string] })[] = [];
      for (const doc of indexes.get(input.storeId)?.docs ?? []) {
        if (!input.kinds.includes(doc.kind)) continue;
        const row = {
          kind: doc.kind,
          ref_id: doc.ref_id,
          locale: doc.locale,
          title_norm: doc.title_norm,
          title_hit: hits(doc.title_tokens, terms),
          key_hit: hits(doc.key_tokens, terms),
          body_hit: hits(doc.body_tokens, terms),
          code_hit: hits(doc.codes, codes),
        };
        if (
          !row.title_hit.length &&
          !row.key_hit.length &&
          !row.body_hit.length &&
          !row.code_hit.length
        ) {
          continue;
        }
        rows.push({
          ...row,
          order: [
            row.title_hit.length || row.code_hit.length ? 0 : 1,
            row.key_hit.length ? 0 : 1,
            row.ref_id,
          ],
        });
      }
      rows.sort(
        (a, b) =>
          a.order[0] - b.order[0] ||
          a.order[1] - b.order[1] ||
          (a.order[2] < b.order[2] ? -1 : a.order[2] > b.order[2] ? 1 : 0),
      );
      return Promise.resolve(
        rows.slice(0, input.limit).map(({ order: _order, ...row }) => row),
      );
    },
  };
}

/** A product source with defaults; `title` is the Swedish title. */
export function product(
  id: string,
  title: string,
  extra: Partial<SearchSource> & {
    description?: string;
    translations?: SearchSource['translations'];
  } = {},
): SearchSource {
  const { description, ...rest } = extra;
  return {
    kind: 'p',
    id,
    translations: [{ locale: 'sv', title, description: description ?? '' }],
    brand: null,
    codes: [],
    tags: [],
    collections: [],
    category: null,
    variantOptions: [],
    ...rest,
  };
}
