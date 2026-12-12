import { normalizeReviewText, textLength } from '../reviews/review-text';
import { blogErrors } from './blog.types';

// M184 (§3.3): plain-text fields of the blog (title, excerpt, meta, alt,
// author, term names and descriptions) are normalised like review text: NFC,
// control / bidi-override / zero-width characters removed, trimmed. Single
// line except excerpts and descriptions, which keep line breaks. Never HTML:
// every reader renders them as text.

/** Required single-line text (title, names): '' when blank. */
export function blogLine(value: unknown): string {
  return normalizeReviewText(value, { multiline: false });
}

/** Optional text: null when blank. */
export function blogOptional(
  value: unknown,
  opts: { multiline?: boolean } = {},
): string | null {
  const s = normalizeReviewText(value, { multiline: opts.multiline === true });
  return s === '' ? null : s;
}

/** Throws BLOG_TEXT_TOO_LONG (`params.field`) when `value` exceeds `max`. */
export function assertMax(
  value: string | null,
  max: number,
  field: string,
  locale?: string,
): void {
  if (value !== null && textLength(value) > max)
    throw blogErrors.textTooLong(field, locale);
}

export { textLength };

/** Escapes the LIKE metacharacters so `contains` matches literally (§3.3). */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** Positive integer of a query value, else the fallback. */
export function intParam(
  raw: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof raw !== 'string' || !/^\d{1,6}$/.test(raw.trim())) return fallback;
  const n = Number(raw.trim());
  return Math.min(max, Math.max(min, n));
}

/** `1` / `true` style flag of a query value. */
export function flagParam(raw: unknown): boolean {
  return typeof raw === 'string' && /^(1|true|yes)$/i.test(raw.trim());
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True for a uuid (ids of the owner API; anything else can never match). */
export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}
