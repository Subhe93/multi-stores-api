import { createHash } from 'crypto';
import { canonicalJson } from '../connectors/normalize.util';
import type { MediaMode } from './media.constants';

// SupplierModel.media_hash (PHASE5-DESIGN 9): the hash of what the run would
// make the model point at (the wanted set resolved to addresses) together
// with the mode. Equal to the stored hash means "nothing to do": the shop
// rows are not even read. The owner actions "use the supplier's images
// again" and "fetch again" clear the stored hash so the next run looks.

export interface MediaTarget {
  mode: MediaMode;
  /** Gallery in order: [source id, address]. */
  gallery: Array<[string, string]>;
  /** By colour code: [source id, address]. */
  colors: Record<string, [string, string]>;
  size_chart: string[];
  /** Removals were allowed when the target was computed. */
  removals: boolean;
}

/** Version of the hash input: a change of the rules plans every model again. */
export const MEDIA_HASH_REV = 1;

export function mediaTargetHash(target: MediaTarget): string {
  return createHash('sha256')
    .update(canonicalJson({ rev: MEDIA_HASH_REV, ...target }))
    .digest('hex');
}
