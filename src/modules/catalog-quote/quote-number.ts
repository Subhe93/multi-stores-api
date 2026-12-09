// Request number and the two hashes of a quote request. Pure.
import { createHash, createHmac } from 'node:crypto';
import { isIPv6 } from 'node:net';

/** `<prefix>-<year>-<no padded to 4>`, e.g. `OF-2026-0001` (five digits after 9999). */
export function formatQuoteNumber(
  prefix: string,
  year: number,
  no: number,
): string {
  return `${prefix}-${year}-${String(no).padStart(4, '0')}`;
}

/** UTC calendar year of a moment (the sequence restarts with it). */
export function quoteYear(now: Date): number {
  return now.getUTCFullYear();
}

/** `YYYY-MM-DD` of a moment in UTC. */
export function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/** 00:00 UTC of the day of `now`. */
export function utcDayStart(now: Date): Date {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  );
}

/**
 * The address a daily cap counts on. An IPv4 address (also in its IPv4-mapped
 * IPv6 form) is itself; an IPv6 address is its /64 network, because one
 * subscriber owns the whole /64 and could otherwise use a new address for
 * every request. Anything that is not an address is returned as typed.
 */
export function capAddressOf(ip: string): string {
  const a = ip.trim().toLowerCase().replace(/%.*$/, '');
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(a);
  if (mapped) return mapped[1];
  if (!isIPv6(a)) return a;
  const [head, tail] = a.split('::') as [string, string | undefined];
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  // A dotted IPv4 tail stands for two groups.
  const dotted = [...h, ...t].some((g) => g.includes('.')) ? 1 : 0;
  const groups =
    tail === undefined
      ? h
      : [
          ...h,
          ...Array<string>(Math.max(0, 8 - h.length - t.length - dotted)).fill(
            '0',
          ),
          ...t,
        ];
  const first = groups.slice(0, 6).map((g) => parseInt(g, 16) || 0);
  // IPv4-mapped in hex form (::ffff:102:304): one host, keep it whole.
  if (first.slice(0, 5).every((n) => n === 0) && first[5] === 0xffff) return a;
  return `${first
    .slice(0, 4)
    .map((n) => n.toString(16))
    .join(':')}::/64`;
}

/**
 * HMAC-SHA256 of day + client address with the store's salt (hex). The
 * address itself is never stored, and the hash of one address changes every
 * day and differs per store. IPv6 addresses are hashed by /64 network
 * (`capAddressOf`). Null without an address.
 */
export function ipHashOf(
  salt: string,
  now: Date,
  ip: string | null | undefined,
): string | null {
  const address = (ip ?? '').trim();
  if (!address) return null;
  return createHmac('sha256', salt)
    .update(`${utcDay(now)}|${capAddressOf(address)}`)
    .digest('hex');
}

/** Stable JSON: object keys sorted, arrays in order. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/** sha256 of the canonical request body: tells a replay from a key reuse. */
export function payloadHashOf(body: unknown): string {
  return createHash('sha256').update(canonical(body)).digest('hex');
}
