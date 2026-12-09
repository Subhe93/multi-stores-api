import { createHash } from 'crypto';
import { canonicalJson } from '../connectors/normalize.util';
import type { AppliedState } from './apply.types';

// Hashes of the import writer (PHASE2-DESIGN 3.6, 4, 5.3). Pure.
//
// A hash is how the import tells its own last write from an owner's edit: a
// stored value that no longer hashes to what was recorded was changed by
// somebody else. Hashes are of values as written, never of a price.

const sha256 = (text: string): string =>
  createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * Hash of one managed field (title, description, brand, mpn) as written.
 * Null and the empty string are the same "no value".
 */
export function fieldHash(value: string | null | undefined): string {
  return sha256(`f:${value ?? ''}`);
}

/** True when `stored` is the value the import recorded under `hash`. */
export function isOwnWrite(
  stored: string | null | undefined,
  hash: string | null | undefined,
): boolean {
  return typeof hash === 'string' && hash !== '' && fieldHash(stored) === hash;
}

/** SupplierModel.applied_hash: hash of the whole applied state (key order free). */
export function appliedHash(applied: AppliedState): string {
  return sha256(canonicalJson(applied));
}

/**
 * Hash of a collection's name and parent as the import wrote them
 * (SupplierCategoryMap.applied_hash, SupplierAutoCollection.applied_hash).
 * The parent is named by its reference, not by an id; null = root.
 */
export function collectionHash(name: string, parentRef: string | null): string {
  return sha256(canonicalJson({ name, parent: parentRef }));
}
