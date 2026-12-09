import { createHash } from 'crypto';

// Normalization helpers shared by every connector (design 2.4). Pure.

/** null, '', whitespace only and the literal "NULL" (any case) are empty. */
export function isEmptyValue(v: unknown): boolean {
  if (v === null || v === undefined) return true;
  if (typeof v !== 'string') return false;
  const t = v.trim();
  return t === '' || t.toUpperCase() === 'NULL';
}

/**
 * Text as sent, cleaned: control characters removed, runs of whitespace
 * collapsed, trimmed. Numbers and booleans become their text. Empty: null.
 */
export function cleanText(v: unknown, maxLength?: number): string | null {
  if (typeof v === 'number' || typeof v === 'boolean') v = String(v);
  if (typeof v !== 'string' || isEmptyValue(v)) return null;
  const out = v
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (out === '') return null;
  return maxLength !== undefined ? out.slice(0, maxLength) : out;
}

/**
 * A code (model code, sku, category id, colour / size code): a number
 * becomes its string, text is trimmed, case is kept. Keys are codes, never
 * names.
 */
export function cleanCode(v: unknown): string | null {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v !== 'string' || isEmptyValue(v)) return null;
  return v.trim();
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

/** True when `raw` is an https URL on a host of the suffix list. */
export function isAllowedMediaUrl(
  raw: string,
  hostSuffixes: readonly string[],
): boolean {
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

export interface SplitImagesResult {
  urls: string[];
  /** Entries dropped: not https or not on a supplier media host. */
  dropped: number;
}

/**
 * Comma-separated image list: split, trimmed, de-duplicated in order; every
 * entry must be an https URL on a media host. The URL is kept as sent.
 */
export function splitImages(
  v: unknown,
  hostSuffixes: readonly string[],
): SplitImagesResult {
  const urls: string[] = [];
  let dropped = 0;
  const parts: unknown[] = Array.isArray(v)
    ? v
    : typeof v === 'string' && !isEmptyValue(v)
      ? v.split(',')
      : [];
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
    urls.push(url);
  }
  return { urls, dropped };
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
