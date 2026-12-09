import { createHash } from 'crypto';

// Normalization helpers shared by every connector (design 2.4). Pure.

/** null, '', whitespace only and the literal "NULL" (any case) are empty. */
export function isEmptyValue(v: unknown): boolean {
  if (v === null || v === undefined) return true;
  if (typeof v !== 'string') return false;
  const t = v.trim();
  return t === '' || t.toUpperCase() === 'NULL';
}

// Characters no stored or displayed supplier text may carry:
//   - C0 / C1 control characters and DEL (PostgreSQL refuses U+0000 in text
//     and jsonb, so one such row would fail every run);
//   - bidi embedding / override / isolate marks and zero-width characters
//     (they reorder or hide text on a page);
//   - a surrogate without its pair (jsonb refuses it).
// Tab, line feed and carriage return are whitespace and are kept here.
const UNSAFE_CHARS =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const UNSAFE_CHAR = new RegExp(UNSAFE_CHARS.source);
// What PostgreSQL itself refuses: U+0000 and a lone surrogate.
const PG_REFUSED =
  // eslint-disable-next-line no-control-regex
  /\u0000|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** `text` without the characters of UNSAFE_CHARS. */
export function stripUnsafeChars(text: string): string {
  return text.replace(UNSAFE_CHARS, '');
}

/** The first `max` UTF-16 units of `text`, never ending inside a pair. */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/**
 * Text PostgreSQL accepts in a text column: no U+0000, no lone surrogate.
 * The last line of defence at a database write; cleaning proper is done by
 * cleanText / cleanCode.
 */
export function pgSafeText(text: string): string {
  return text.replace(PG_REFUSED, '');
}

/**
 * A JSON value PostgreSQL accepts as jsonb: every string and every key
 * through pgSafeText. Returns a copy; own enumerable keys only.
 */
export function pgSafeJson<T>(value: T, depth = 0): T {
  if (typeof value === 'string') return pgSafeText(value) as unknown as T;
  if (value === null || typeof value !== 'object' || depth > 32) return value;
  if (Array.isArray(value)) {
    return value.map((v) => pgSafeJson(v, depth + 1) as unknown) as T;
  }
  if (value instanceof Date) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    setOwn(out, pgSafeText(k), pgSafeJson(v, depth + 1));
  }
  return out as T;
}

/**
 * Text as sent, cleaned: control, bidi and zero-width characters removed,
 * runs of whitespace collapsed, trimmed. Numbers and booleans become their
 * text. Empty: null. A cut never splits a surrogate pair.
 */
export function cleanText(v: unknown, maxLength?: number): string | null {
  if (typeof v === 'number' || typeof v === 'boolean') v = String(v);
  if (typeof v !== 'string' || isEmptyValue(v)) return null;
  const out = stripUnsafeChars(v).replace(/\s+/g, ' ').trim();
  if (out === '') return null;
  return maxLength !== undefined ? cutText(out, maxLength) : out;
}

/**
 * A code (model code, sku, category id, colour / size code): a number
 * becomes its string, text is trimmed, case is kept. Keys are codes, never
 * names. A code holding a control, bidi or zero-width character, or a line
 * break, is not a code: null (the caller skips or reports the row), never a
 * silently repaired key.
 */
export function cleanCode(v: unknown): string | null {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v !== 'string' || isEmptyValue(v)) return null;
  const code = v.trim();
  return UNSAFE_CHAR.test(code) || /[\t\n\r]/.test(code) ? null : code;
}

/** Display form of a name sent in capitals: "ROCK WOMAN" -> "Rock Woman". */
export function titleCase(v: string | null): string | null {
  if (v === null) return null;
  return v
    .toLocaleLowerCase('en')
    .replace(/(^|[\s\-/(])(\p{L})/gu, (_m, sep: string, ch: string) => {
      return sep + ch.toLocaleUpperCase('en');
    });
}

export type PriceResult =
  | { ok: true; amount: string; zero: boolean }
  | { ok: false; empty: boolean };

/**
 * A price as a decimal string with at most four places, without float
 * arithmetic. Accepts a number or numeric text with '.' or ',' as the
 * decimal mark. Negative or unparsable: not ok.
 */
export function normalizePrice(v: unknown): PriceResult {
  if (isEmptyValue(v)) return { ok: false, empty: true };
  let text: string;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return { ok: false, empty: false };
    // A JSON number is already a float: the nearest four-place decimal.
    text = Math.abs(v) < 1e9 ? v.toFixed(4) : String(v);
  } else if (typeof v === 'string') {
    text = v.trim().replace(',', '.');
  } else {
    return { ok: false, empty: false };
  }
  const m = /^(\d{1,8})(?:\.(\d{1,12}))?$/.exec(text);
  if (!m) return { ok: false, empty: false };
  const int = m[1].replace(/^0+(?=\d)/, '');
  // Text digits beyond the fourth place are dropped (never rounded up).
  const frac = (m[2] ?? '').slice(0, 4).replace(/0+$/, '');
  const amount = frac ? `${int}.${frac}` : int;
  return { ok: true, amount, zero: /^0(\.0+)?$/.test(amount) };
}

/** Digits only, 8 to 14 long, else null. */
export function normalizeEan(v: unknown): string | null {
  const s = cleanCode(v);
  return s !== null && /^\d{8,14}$/.test(s) ? s : null;
}

/** `#rrggbb` in lower case, else null. */
export function normalizeHex(v: unknown): string | null {
  const s = cleanCode(v);
  if (s === null) return null;
  const m = /^#?([0-9a-fA-F]{6})$/.exec(s);
  return m ? `#${m[1].toLowerCase()}` : null;
}

/** Integer at or above 0, else null. */
export function normalizeStock(v: unknown): number | null {
  const n =
    typeof v === 'number'
      ? v
      : typeof v === 'string' && /^\d+$/.test(v.trim())
        ? Number(v.trim())
        : NaN;
  return Number.isInteger(n) && n >= 0 ? n : null;
}

/** Longest media address kept (a longer one is dropped, never cut). */
export const MEDIA_URL_MAX = 2_000;

/**
 * True when `raw` is an https URL on a host of the suffix list, at most
 * MEDIA_URL_MAX long and free of control / bidi characters.
 */
export function isAllowedMediaUrl(
  raw: string,
  hostSuffixes: readonly string[],
): boolean {
  if (raw.length > MEDIA_URL_MAX || UNSAFE_CHAR.test(raw)) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return false;
  // Default port only: a media address never needs another one.
  if (url.port !== '') return false;
  const host = url.hostname.toLowerCase();
  return hostSuffixes.some((s) => host.endsWith(s.toLowerCase()));
}

export type ListSeparator = ',' | ';' | '|' | 'space';

export interface SplitListResult {
  parts: string[];
  /** Separators that occurred between entries (none for a single entry). */
  separators: ListSeparator[];
}

/**
 * A list sent as one string. The separator is not documented, so ',', ';',
 * '|' and whitespace are all accepted between entries; which ones occurred
 * is returned for the report.
 */
export function splitList(v: unknown): SplitListResult {
  if (typeof v !== 'string' || isEmptyValue(v)) {
    return { parts: [], separators: [] };
  }
  const separators = new Set<ListSeparator>();
  const parts: string[] = [];
  let current = '';
  const push = () => {
    const entry = current.trim();
    if (entry !== '') parts.push(entry);
    current = '';
  };
  for (const ch of v) {
    if (ch === ',' || ch === ';' || ch === '|') {
      separators.add(ch);
      push();
    } else if (/\s/.test(ch)) {
      if (current.trim() !== '') separators.add('space');
      push();
    } else current += ch;
  }
  push();
  // A trailing separator, or whitespace next to another separator, did not
  // separate two entries.
  if (parts.length < 2) separators.clear();
  else if (separators.size > 1) separators.delete('space');
  return { parts, separators: [...separators].sort() };
}

export interface SplitImagesResult {
  urls: string[];
  /** Entries dropped: not https or not on a supplier media host. */
  dropped: number;
  separators: ListSeparator[];
}

/**
 * Image list in one string (or an array): split, trimmed, de-duplicated in
 * order; every entry must be an https URL on a media host. The URL is kept
 * as sent.
 */
export function splitImages(
  v: unknown,
  hostSuffixes: readonly string[],
  max = Infinity,
): SplitImagesResult {
  const urls: string[] = [];
  let dropped = 0;
  const split = Array.isArray(v) ? null : splitList(v);
  const parts: unknown[] = Array.isArray(v) ? v : split!.parts;
  const seen = new Set<string>();
  for (const part of parts) {
    if (typeof part !== 'string') {
      dropped += 1;
      continue;
    }
    const url = part.trim();
    if (url === '' || seen.has(url)) continue;
    if (!isAllowedMediaUrl(url, hostSuffixes)) {
      dropped += 1;
      continue;
    }
    seen.add(url);
    if (urls.length < max) urls.push(url);
  }
  return { urls, dropped, separators: split?.separators ?? [] };
}

export type FlagResult =
  | { ok: true; value: boolean }
  | { ok: false; value: null };

const FLAG_TRUE = new Set(['true', '1', 'y', 'yes', 's', 'si', 'sí']);
const FLAG_FALSE = new Set(['false', '0', 'n', 'no']);

/**
 * A yes / no field sent as text (its vocabulary is not documented). Empty is
 * false; an unknown word is `ok: false` and null, never a guess.
 */
export function normalizeFlag(v: unknown): FlagResult {
  if (typeof v === 'boolean') return { ok: true, value: v };
  if (typeof v === 'number') {
    return v === 1 || v === 0
      ? { ok: true, value: v === 1 }
      : { ok: false, value: null };
  }
  if (isEmptyValue(v)) return { ok: true, value: false };
  if (typeof v !== 'string') return { ok: false, value: null };
  const word = v.trim().toLocaleLowerCase('es');
  if (FLAG_TRUE.has(word)) return { ok: true, value: true };
  if (FLAG_FALSE.has(word)) return { ok: true, value: false };
  return { ok: false, value: null };
}

/**
 * The word of a flag field for the report's vocabulary list: short letters
 * and digits only, lower case; anything else is '(other)' so no free text
 * of the payload is copied.
 */
export function flagWord(v: unknown): string {
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  if (isEmptyValue(v)) return '(empty)';
  if (typeof v !== 'string') return '(other)';
  const word = v.trim().toLocaleLowerCase('es');
  return /^[\p{L}\d]{1,12}$/u.test(word) ? word : '(other)';
}

/**
 * A whole quantity sent as text: "12", "12.0" and "12,0" are 12. Anything
 * else (a fraction, a negative, a word) is null.
 */
export function normalizeQty(v: unknown): number | null {
  if (typeof v === 'number') {
    return Number.isInteger(v) && v >= 0 && v <= 1e9 ? v : null;
  }
  if (typeof v !== 'string' || isEmptyValue(v)) return null;
  const m = /^(\d{1,9})(?:[.,]0+)?$/.exec(v.trim());
  return m ? Number(m[1]) : null;
}

/** A four-place decimal string as an integer number of 1/10000. */
function scaled(amount: string): bigint {
  const [int, frac = ''] = amount.split('.');
  return BigInt(int) * 10_000n + BigInt(frac.padEnd(4, '0').slice(0, 4));
}

/** Whether `twice` equals two times `amount` (both decimal strings). */
export function isDouble(amount: string, twice: string): boolean {
  return scaled(twice) === scaled(amount) * 2n;
}

/** Whether two decimal strings name the same amount. */
export function sameAmount(a: string, b: string): boolean {
  return scaled(a) === scaled(b);
}

/** JSON with sorted keys and no whitespace (stable under key order). */
export function canonicalJson(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

/** sha256 (hex) of the canonical JSON of a normalized value. */
export function sourceHash(v: unknown): string {
  return createHash('sha256').update(canonicalJson(v)).digest('hex');
}

/**
 * Own-property test. Supplier rows are indexed by supplier-chosen key names,
 * so a plain `obj[key]` / `key in obj` would also find inherited members
 * (`constructor`, `toString`, ...).
 */
export function hasOwn(o: object, key: string): boolean {
  return Object.hasOwn(o, key);
}

/** Sets an own property; safe for the key `__proto__`. */
export function setOwn(
  o: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  Object.defineProperty(o, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/** JSON type name of a value, as used in shape messages. */
export function jsonTypeOf(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}
