import { MODEL_KEY, VECTOR_DIM } from '../embed-model';
import type {
  SearchVectorService,
  VectorReadState,
} from '../search-vector.service';
import { buildStoreVectors, type StoreVectors } from '../semantic-rules';
import { fakeVector } from './fake-embedder.mockspec';

/**
 * In-memory stand-in of the vector reads of SearchVectorService for the
 * query-path specs. Rows are kept per store id and every read takes a store
 * id, like the real queries; `calls` records which store each read was for.
 */
export interface MemoryVectorSource {
  states: Map<string, VectorReadState>;
  rows: Map<string, { kind: string; ref_id: string; embedding: Uint8Array }[]>;
  calls: { readState: string[]; loadVectors: string[] };
  /** Makes the next loads take this long. */
  loadDelayMs: number;
  /**
   * Stores READY vectors for the store: `texts` maps a product id to the
   * text it was embedded from (ids starting with `c-` are custom products).
   */
  seed(storeId: string, texts: Record<string, string>): void;
  readState(storeId: string): Promise<VectorReadState | null>;
  loadVectors(storeId: string): Promise<StoreVectors | null>;
  asService(): SearchVectorService;
}

export function memoryVectorSource(): MemoryVectorSource {
  const source: MemoryVectorSource = {
    states: new Map(),
    rows: new Map(),
    calls: { readState: [], loadVectors: [] },
    loadDelayMs: 0,
    seed(storeId, texts) {
      const previous = source.states.get(storeId);
      source.rows.set(
        storeId,
        Object.entries(texts).map(([id, text]) => ({
          kind: id.startsWith('c-') ? 'cp' : 'p',
          ref_id: id,
          embedding: new Uint8Array(fakeVector(text).buffer),
        })),
      );
      source.states.set(storeId, {
        status: 'READY',
        model_key: MODEL_KEY,
        vec_version: (previous?.vec_version ?? 0) + 1,
        vec_count: Object.keys(texts).length,
      });
    },
    readState(storeId) {
      source.calls.readState.push(storeId);
      return Promise.resolve(source.states.get(storeId) ?? null);
    },
    async loadVectors(storeId) {
      source.calls.loadVectors.push(storeId);
      if (source.loadDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, source.loadDelayMs));
      }
      return buildStoreVectors(source.rows.get(storeId) ?? [], VECTOR_DIM);
    },
    asService() {
      return source as unknown as SearchVectorService;
    },
  };
  return source;
}
