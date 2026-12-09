// What the apply executor calls outside the import's own writers: the
// listing index and the storefront cache (PHASE2-DESIGN 10). Abstract
// classes, so the runner module binds them and a spec replaces them.

/**
 * The listing index of the store (own tables of the app). Bound in the
 * runner to ListingIndexRebuildService, built WITHOUT the platform's cache
 * listeners (runner/listing-index.runner.ts, design section 21, R9).
 */
export abstract class ApplyListingIndex {
  /** Re-indexes products that are, or were before the batch, published. */
  abstract rebuildProducts(
    storeId: string,
    productIds: string[],
  ): Promise<void>;
  /** Name ranks, once at the end of a run that wrote a listed product. */
  abstract refreshRanks(storeId: string): Promise<void>;
  /** The whole index (a store whose index was never built, or a failed batch). */
  abstract rebuildStore(storeId: string): Promise<void>;
}

/** The storefront cache of the store. One call per run (R6). */
export abstract class ApplyRevalidation {
  /** Tells the storefront to drop its cached data and waits for the delivery. */
  abstract storeChanged(storeId: string): Promise<void>;
}

/** Test hooks of the apply executor (no real waiting, crash simulation). */
export interface ApplyTuning {
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Called after the transaction of a model (before the pause). */
  afterModel?: (supplierCode: string) => void | Promise<void>;
  /** Called after a product batch is committed. */
  afterBatch?: (batchIndex: number) => void | Promise<void>;
}
export const SUPPLIER_APPLY_TUNING = Symbol('SUPPLIER_APPLY_TUNING');
