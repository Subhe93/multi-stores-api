import {
  MEDIA_KEY_HASH_LENGTH,
  MEDIA_KEY_ROOT,
  MEDIA_POLICY,
  MEDIA_STORAGE_FOLDER,
  MEDIA_WIDTHS,
  SIZE_CHART_WIDTHS,
  type MediaRole,
} from './media.constants';

// Object keys of the stored media (PHASE5-DESIGN 6.2):
//
//   uploads/presized/<store id>/<h>-p1_w<width>.webp
//
// <h> = the first 40 hex characters of the sha256 of the DOWNLOADED bytes,
// p1 = the encoding policy. Content-addressed: a retry, a resume and a shared
// image land on the same key; a changed image always gets a new address.

/** A store id that can be one key segment (`[A-Za-z0-9._-]`, not only dots). */
const STORE_SEGMENT = /^[A-Za-z0-9._-]{1,128}$/;
const HEX = /^[0-9a-f]{64}$/;

export class MediaKeyError extends Error {
  constructor(reason: string) {
    // A fixed word of this file: never an address or a store id.
    super(`Refused media key (${reason})`);
    this.name = 'MediaKeyError';
  }
}

function assertStoreSegment(storeId: string): void {
  if (!STORE_SEGMENT.test(storeId) || /^\.+$/.test(storeId)) {
    throw new MediaKeyError('store');
  }
}

/** `presized/<store id>`: the folder argument of PublicStorage.put. */
export function mediaFolder(storeId: string): string {
  assertStoreSegment(storeId);
  return `${MEDIA_STORAGE_FOLDER}/${storeId}`;
}

/** `uploads/presized/<store id>/`: every key of the store starts with it. */
export function mediaStorePrefix(storeId: string): string {
  assertStoreSegment(storeId);
  return `${MEDIA_KEY_ROOT}/${storeId}/`;
}

/** `uploads/presized/<store id>/<h>-p1` (SupplierMediaBlob.key_base). */
export function mediaKeyBase(storeId: string, sha256: string): string {
  if (!HEX.test(sha256)) throw new MediaKeyError('hash');
  return `${mediaStorePrefix(storeId)}${sha256.slice(0, MEDIA_KEY_HASH_LENGTH)}-${MEDIA_POLICY}`;
}

/** File name inside the store folder: `<h>-p1_w<width>.webp`. */
export function mediaFileFor(sha256: string, width: number): string {
  if (!HEX.test(sha256)) throw new MediaKeyError('hash');
  if (!Number.isInteger(width) || width <= 0 || width > 10_000) {
    throw new MediaKeyError('width');
  }
  return `${sha256.slice(0, MEDIA_KEY_HASH_LENGTH)}-${MEDIA_POLICY}_w${width}.webp`;
}

export function mediaKeyFor(
  storeId: string,
  sha256: string,
  width: number,
): string {
  return `${mediaStorePrefix(storeId)}${mediaFileFor(sha256, width)}`;
}

/** Key of one width from a blob's key base. */
export function keyOfWidth(keyBase: string, width: number): string {
  return `${keyBase}_w${width}.webp`;
}

/** The public address of a key (`/uploads/presized/...`). */
export function mediaUrlOfKey(key: string): string {
  return `/${key}`;
}

/** The address written to a product: the largest stored width. */
export function blobAddress(blob: {
  key_base: string;
  widths: readonly number[];
}): string | null {
  if (!blob.widths.length) return null;
  return mediaUrlOfKey(keyOfWidth(blob.key_base, Math.max(...blob.widths)));
}

/**
 * Refuses any key outside `uploads/presized/<the run's store id>/` (test
 * T-I1): the only place the media run ever writes or deletes.
 */
export function assertStoreKey(storeId: string, key: string): void {
  const prefix = mediaStorePrefix(storeId);
  if (
    !key.startsWith(prefix) ||
    key.slice(prefix.length).includes('/') ||
    !/^[0-9a-f]+-p\d+_w\d+\.webp$/.test(key.slice(prefix.length))
  ) {
    throw new MediaKeyError('prefix');
  }
}

/**
 * Widths stored for a source of `sourceWidth` pixels (6.1): every ladder
 * width below the source, and the largest file min(ladder max, source
 * width). Never enlarged. Smallest first.
 */
export function ladderWidths(sourceWidth: number, role: MediaRole): number[] {
  const ladder: readonly number[] =
    role === 'size_chart' ? SIZE_CHART_WIDTHS : MEDIA_WIDTHS;
  const top = ladder[ladder.length - 1];
  const w = Math.floor(sourceWidth);
  if (!Number.isFinite(w) || w <= 0) return [];
  const out = ladder.filter((x) => x < w);
  const largest = Math.min(top, w);
  if (!out.includes(largest)) out.push(largest);
  return out.sort((a, b) => a - b);
}

/** `{ base, width }` of a stored address of this pipeline, else null. */
export function parseMediaAddress(
  url: string,
): { key_base: string; width: number } | null {
  const path = url.replace(/^https?:\/\/[^/]+/i, '').replace(/^\/+/, '');
  const m = /^(uploads\/presized\/[A-Za-z0-9._-]+\/[0-9a-f]+-p\d+)_w(\d+)\.webp$/.exec(
    path,
  );
  return m ? { key_base: m[1], width: Number(m[2]) } : null;
}
