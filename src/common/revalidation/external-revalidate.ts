import { promises as dnsPromises } from 'dns';
import * as https from 'https';
import { isIP } from 'net';
import { isDisallowedAddress } from '../../modules/importer/media/ip-policy';

// ── External site revalidation (a store's own website) ──────────────────────
// A store whose data is read and cached by the client's own website may name
// an https endpoint of that site (`checkout_settings.external_revalidate_url`).
// The platform POSTs `{"store":"<slug>"}` to it whenever it drops the store's
// own storefront cache, so the site drops its cache at once.
//
// The URL is owner-supplied, so this is an SSRF surface. Rules of one send:
//   1. https only, default port, no userinfo, a DNS host name (no IP literal);
//   2. every DNS answer is vetted with the shared address policy
//      (private, loopback, link-local, CGNAT, multicast, metadata, IPv4-mapped
//      and transition IPv6 are refused);
//   3. the connection is pinned to the vetted address (custom `lookup`,
//      SNI = host, normal TLS verification): no DNS rebinding gap;
//   4. a redirect is never followed (a 3xx answer is a final failure);
//   5. the answer body is never read; no cookies, no secrets, no auth.
// Pure of Nest and of every feature module except the address policy, so the
// supplier runner process (which loads RevalidationService) stays small.

/** The `Store.checkout_settings` key that holds the endpoint. */
export const EXTERNAL_REVALIDATE_KEY = 'external_revalidate_url';

/** Injection token of the test seam (never provided in production). */
export const EXTERNAL_REVALIDATE_DEPS = 'EXTERNAL_REVALIDATE_DEPS';

export const EXTERNAL_REVALIDATE_USER_AGENT = 'ShopsDoor-Revalidate/1.0';

const MAX_URL_LENGTH = 500;
const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export interface ExternalResolvedAddress {
  address: string;
  family: number;
}

export type ExternalDnsLookup = (
  host: string,
  /** The budget of the lookup; the default resolver cancels itself then. */
  timeoutMs?: number,
) => Promise<ExternalResolvedAddress[]>;

export interface ExternalPostRequest {
  url: URL;
  /** The vetted address the connection must be made to. */
  address: string;
  family: number;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
}

/** Sends the POST and answers the status code; the body is discarded. */
export type ExternalPostTransport = (
  req: ExternalPostRequest,
) => Promise<{ status: number }>;

export interface ExternalRevalidateDeps {
  lookup?: ExternalDnsLookup;
  transport?: ExternalPostTransport;
}

/** A failed send. `retryable` = worth another attempt (network, 5xx). */
export class ExternalRevalidateError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'ExternalRevalidateError';
  }
}

/**
 * The endpoint as a URL when the stored value is still acceptable at send
 * time (rule 1), else null. The save-time validator of the store settings is
 * stricter (it also binds the host to the store's external site); this is
 * the second, independent check right before the request.
 */
export function parseExternalRevalidateTarget(raw: unknown): URL | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value || value.length > MAX_URL_LENGTH) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f\\]/.test(value)) return null;
  if (!/^https:\/\//i.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  // The parser drops an explicit :443, so any remaining port is not 443.
  if (url.port) return null;
  const host = url.hostname;
  if (!host || host.length > 253 || host.startsWith('[') || isIP(host))
    return null;
  const labels = host.split('.');
  if (labels.length < 2) return null;
  // The top-level label is never all digits (odd IPv4 spellings).
  if (/^\d+$/.test(labels[labels.length - 1])) return null;
  if (!labels.every((l) => HOST_LABEL_RE.test(l))) return null;
  return url;
}

/** The part of `dns.promises.Resolver` the lookup uses (test seam). */
export interface ExternalDnsResolver {
  resolve4(host: string): Promise<string[]>;
  resolve6(host: string): Promise<string[]>;
  cancel(): void;
}

const DNS_TRIES = 2;
const DEFAULT_DNS_BUDGET_MS = 8000;

/**
 * The DNS lookup of one send. It asks the name servers itself (c-ares, A and
 * AAAA) instead of `dns.lookup`: `dns.lookup` runs getaddrinfo on a thread of
 * the libuv pool (four by default, shared with fs and crypto) and cannot be
 * cancelled, so a domain whose name servers never answer would hold a pool
 * thread long after this send gave up. Here the query is cancelled when the
 * budget ends and no pool thread is ever used. Side effect, wanted: the
 * hosts file and local-only names are not consulted. IPv4 answers come
 * first, so the pinned connection prefers IPv4.
 */
export function createResolverLookup(
  makeResolver: (options: {
    timeout: number;
    tries: number;
  }) => ExternalDnsResolver = (options) => new dnsPromises.Resolver(options),
): ExternalDnsLookup {
  return async (host, timeoutMs = DEFAULT_DNS_BUDGET_MS) => {
    const resolver = makeResolver({
      timeout: Math.max(500, Math.floor(timeoutMs / (DNS_TRIES + 1))),
      tries: DNS_TRIES,
    });
    // Hard stop: whatever the per-try arithmetic of the resolver gives.
    const timer = setTimeout(() => resolver.cancel(), timeoutMs);
    timer.unref?.();
    try {
      const [v4, v6] = await Promise.allSettled([
        resolver.resolve4(host),
        resolver.resolve6(host),
      ]);
      const out: ExternalResolvedAddress[] = [];
      if (v4.status === 'fulfilled')
        for (const address of v4.value) out.push({ address, family: 4 });
      if (v6.status === 'fulfilled')
        for (const address of v6.value) out.push({ address, family: 6 });
      if (out.length) return out;
      // No address at all: report the failure of the A query (or AAAA).
      const failed = [v4, v6].find((r) => r.status === 'rejected');
      if (failed && failed.status === 'rejected') {
        const err = failed.reason as { code?: unknown; message?: unknown };
        throw new Error(
          typeof err?.code === 'string'
            ? err.code
            : typeof err?.message === 'string'
              ? err.message
              : 'lookup failed',
        );
      }
      return out;
    } finally {
      clearTimeout(timer);
    }
  };
}

const defaultLookup: ExternalDnsLookup = createResolverLookup();

/** `https.request` pinned to the vetted address; one POST, no agent reuse. */
export const pinnedHttpsPost: ExternalPostTransport = (req) =>
  new Promise<{ status: number }>((resolve, reject) => {
    const { url, address, family, headers, body, timeoutMs } = req;
    let settled = false;
    const r = https.request({
      protocol: 'https:',
      host: url.hostname,
      servername: url.hostname,
      port: 443,
      method: 'POST',
      path: `${url.pathname}${url.search}`,
      headers,
      agent: false,
      lookup: ((
        _host: string,
        opts: { all?: boolean },
        cb: (...args: unknown[]) => void,
      ) => {
        if (opts?.all) cb(null, [{ address, family }]);
        else cb(null, address, family);
      }) as never,
    });
    // One budget for connect, TLS, request and answer headers.
    const timer = setTimeout(() => r.destroy(new Error('timeout')), timeoutMs);
    timer.unref?.();
    r.on('error', (err) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(err);
    });
    r.on('response', (res) => {
      clearTimeout(timer);
      const status = res.statusCode ?? 0;
      // The body is never read: drop the connection.
      res.destroy();
      if (settled) return;
      settled = true;
      resolve({ status });
    });
    r.end(body);
  });

/** Rejects after `ms`, whatever the lookup or the transport does. */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    timer.unref?.();
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/**
 * One POST of `{"store":"<slug>"}` to the store's endpoint (rules 1 to 5).
 * Resolves on a 2xx answer; throws `ExternalRevalidateError` otherwise.
 */
export async function postExternalRevalidate(
  rawUrl: unknown,
  slug: string,
  timeoutMs: number,
  deps: ExternalRevalidateDeps = {},
): Promise<void> {
  const url = parseExternalRevalidateTarget(rawUrl);
  if (!url) throw new ExternalRevalidateError('URL not allowed', false);

  const started = Date.now();
  let addrs: ExternalResolvedAddress[];
  try {
    addrs = await withTimeout(
      (deps.lookup ?? defaultLookup)(url.hostname, timeoutMs),
      timeoutMs,
    );
  } catch (err) {
    throw new ExternalRevalidateError(
      `DNS lookup failed: ${(err as Error).message}`,
      true,
    );
  }
  if (!addrs.length) throw new ExternalRevalidateError('no DNS answer', true);
  // Any disallowed answer refuses the host: a name that mixes a public and
  // a private address is not trusted at all.
  if (addrs.some((a) => isDisallowedAddress(a.address)))
    throw new ExternalRevalidateError(
      'host resolves to a disallowed address',
      false,
    );

  const body = JSON.stringify({ store: slug });
  const remaining = Math.max(1, timeoutMs - (Date.now() - started));
  let status: number;
  try {
    ({ status } = await withTimeout(
      (deps.transport ?? pinnedHttpsPost)({
        url,
        address: addrs[0].address,
        family: addrs[0].family,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(body)),
          'User-Agent': EXTERNAL_REVALIDATE_USER_AGENT,
          Accept: '*/*',
        },
        body,
        timeoutMs: remaining,
      }),
      remaining,
    ));
  } catch (err) {
    throw new ExternalRevalidateError(
      `request failed: ${(err as Error).message}`,
      true,
    );
  }
  if (status >= 200 && status < 300) return;
  if (status >= 300 && status < 400)
    throw new ExternalRevalidateError(
      `answered ${status} (redirects are not followed)`,
      false,
    );
  throw new ExternalRevalidateError(
    `answered ${status}`,
    isRetryableStatus(status),
  );
}
