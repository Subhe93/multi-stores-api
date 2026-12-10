import { promises as dns } from 'dns';
import * as https from 'https';
import { isIP } from 'net';
import { isDisallowedAddress } from '../../importer/media/ip-policy';
import { sniffImage } from '../../importer/media/sniff';
import {
  MEDIA_ACCEPT,
  MEDIA_CONNECT_TIMEOUT_MS,
  MEDIA_HEADERS_TIMEOUT_MS,
  MEDIA_IDLE_TIMEOUT_MS,
  MEDIA_MAX_BYTES,
  MEDIA_MAX_RETRY_AFTER_MS,
  MEDIA_MIN_BYTES,
  MEDIA_RETRY_WAITS_MS,
  MEDIA_TOTAL_TIMEOUT_MS,
  MEDIA_USER_AGENT,
} from './media.constants';
import { checkMediaUrl } from './media-url';
import {
  MediaFetcher,
  type MediaFetchResult,
  type MediaValidators,
} from './media.types';

/*
 * The media client of the MEDIA run (plans/namez-business/PHASE5-DESIGN.md,
 * section 5). Written for this one job; it is neither the importer's
 * SafeFetcher (redirects, http upgrade, env switch) nor SupplierHttp (exact
 * API paths, carries the token).
 *
 *  1. Address: checkMediaUrl (https, port 443, exact host list, path and
 *     extension rules), before every request.
 *  2. DNS is asked for every request, all answers; ANY disallowed answer
 *     rejects the request (MEDIA_PRIVATE_ADDRESS). No answer is reused.
 *  3. The socket is opened to the vetted address (custom `lookup`); SNI and
 *     the certificate check use the host name; Node's default TLS
 *     verification. The client refuses to work when
 *     NODE_TLS_REJECT_UNAUTHORIZED=0.
 *  4. When the answer arrives, the socket's remote address must equal the
 *     pinned address and pass the address policy again; otherwise the answer
 *     is destroyed unread.
 *  5. Redirects are never followed: any 3xx is MEDIA_REDIRECT.
 *  6. No credential, no cookie, no Referer: there is no parameter through
 *     which one could be passed (buildMediaHeaders is the only header source).
 *  7. Declared length above 15 MB: aborted before the body; streamed body
 *     capped at 15 MB; under 512 bytes MEDIA_TOO_SMALL. The first bytes must
 *     sniff as JPEG, PNG or WebP (the Content-Type header is recorded, never
 *     trusted).
 *  8. Timeouts: connect 10 s, headers 15 s, idle 15 s, total 45 s.
 *  9. Private addresses only with `allowPrivate: true`, which only test code
 *     passes. There is no environment switch.
 *
 * One request per call; the caller paces and retries (fetchWithRetry).
 */

export interface MediaResolvedAddress {
  address: string;
  family: number;
}
export type MediaDnsLookup = (host: string) => Promise<MediaResolvedAddress[]>;

export interface MediaTransportRequest {
  url: URL;
  /** The vetted address the socket must be opened to. */
  address: string;
  family: number;
  headers: Readonly<Record<string, string>>;
  signal: AbortSignal;
  timeouts: { connectMs: number; headersMs: number; idleMs: number };
}

export interface MediaTransportResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  /** The socket's remote address (null when unknown: refused). */
  remoteAddress: string | null;
  body: AsyncIterable<Buffer | string>;
  destroy(): void;
}

export type MediaTransport = (
  req: MediaTransportRequest,
) => Promise<MediaTransportResponse>;

export interface MediaHttpDeps {
  lookup?: MediaDnsLookup;
  transport?: MediaTransport;
  /** Test code only. There is no env switch for this. */
  allowPrivate?: boolean;
  timeouts?: Partial<{
    connectMs: number;
    headersMs: number;
    idleMs: number;
    totalMs: number;
  }>;
  now?: () => number;
}

/** The process has TLS verification switched off: the client refuses to work. */
export class MediaTlsDisabledError extends Error {
  constructor() {
    super(
      'TLS checks are switched off in this process (NODE_TLS_REJECT_UNAUTHORIZED=0); the media client refuses to work',
    );
    this.name = 'MediaTlsDisabledError';
  }
}

/** The run's own signal aborted (cancel / shutdown): not a fetch failure. */
export class MediaFetchAbortedError extends Error {
  constructor() {
    super('The media request was stopped by the run');
    this.name = 'MediaFetchAbortedError';
  }
}

const defaultLookup: MediaDnsLookup = async (host) =>
  (await dns.lookup(host, { all: true, verbatim: true })).map((a) => ({
    address: a.address,
    family: a.family,
  }));

/**
 * The only headers a media request ever carries. No Authorization, no
 * Cookie, no Referer: the function has no input through which one could be
 * passed.
 */
export function buildMediaHeaders(
  validators: MediaValidators | null | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: MEDIA_ACCEPT,
    'Accept-Encoding': 'identity',
    'User-Agent': MEDIA_USER_AGENT,
  };
  if (validators?.etag) headers['If-None-Match'] = validators.etag;
  if (validators?.last_modified) {
    headers['If-Modified-Since'] = validators.last_modified;
  }
  return headers;
}

/**
 * Options of the pinned `https.request`. Exported so a spec can assert them
 * without connecting. No `rejectUnauthorized` key: Node's default
 * certificate verification applies. No agent: no socket and no cookie reuse.
 */
export function buildMediaRequestOptions(
  req: MediaTransportRequest,
): https.RequestOptions {
  const { address, family } = req;
  return {
    protocol: 'https:',
    host: req.url.hostname,
    servername: req.url.hostname,
    port: 443,
    method: 'GET',
    path: req.url.pathname,
    headers: { ...req.headers },
    agent: false,
    signal: req.signal,
    lookup: ((
      _host: string,
      opts: { all?: boolean },
      cb: (...args: unknown[]) => void,
    ) => {
      if (opts?.all) cb(null, [{ address, family }]);
      else cb(null, address, family);
    }) as never,
  };
}

/** `https.request` pinned to the vetted address. */
export const mediaHttpsTransport: MediaTransport = (req) =>
  new Promise<MediaTransportResponse>((resolve, reject) => {
    const { timeouts } = req;
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      clearTimeout(headersTimer);
      reject(err);
    };
    const r = https.request(buildMediaRequestOptions(req));
    const connectTimer = setTimeout(
      () => r.destroy(new Error('connect timeout')),
      timeouts.connectMs,
    );
    const headersTimer = setTimeout(
      () => r.destroy(new Error('headers timeout')),
      timeouts.headersMs,
    );
    r.on('socket', (socket) => {
      socket.once('secureConnect', () => clearTimeout(connectTimer));
    });
    r.setTimeout(timeouts.idleMs, () => r.destroy(new Error('idle timeout')));
    r.on('error', fail);
    r.on('response', (res) => {
      clearTimeout(connectTimer);
      clearTimeout(headersTimer);
      if (settled) {
        res.destroy();
        return;
      }
      settled = true;
      res.setTimeout(timeouts.idleMs, () =>
        res.destroy(new Error('idle timeout')),
      );
      resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        remoteAddress: res.socket?.remoteAddress ?? null,
        body: res,
        destroy: () => res.destroy(),
      });
    });
    r.end();
  });

const header = (
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | null => {
  const v = headers[name] ?? headers[name.toLowerCase()];
  const s = Array.isArray(v) ? v[0] : v;
  return typeof s === 'string' ? s : null;
};

/** `::ffff:1.2.3.4` and `1.2.3.4` are the same address. */
function sameAddress(a: string, b: string): boolean {
  const norm = (x: string) =>
    x.toLowerCase().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, '');
  return norm(a) === norm(b);
}

/** Seconds or an HTTP date -> milliseconds, capped at 120 s; null when absent. */
export function parseRetryAfter(
  value: string | null,
  now: number,
): number | null {
  if (!value) return null;
  const v = value.trim();
  let ms: number | null = null;
  if (/^\d+$/.test(v)) ms = Number(v) * 1000;
  else {
    const at = Date.parse(v);
    if (!Number.isNaN(at)) ms = Math.max(0, at - now);
  }
  if (ms === null || !Number.isFinite(ms)) return null;
  return Math.min(MEDIA_MAX_RETRY_AFTER_MS, Math.max(0, ms));
}

type Prepared =
  | { ok: true; url: URL; address: string; family: number }
  | { ok: false; result: MediaFetchResult };

export class MediaHttp extends MediaFetcher {
  private readonly lookup: MediaDnsLookup;
  private readonly transport: MediaTransport;
  private readonly allowPrivate: boolean;
  private readonly timeouts: {
    connectMs: number;
    headersMs: number;
    idleMs: number;
    totalMs: number;
  };
  private readonly now: () => number;

  constructor(deps: MediaHttpDeps = {}) {
    super();
    this.lookup = deps.lookup ?? defaultLookup;
    this.transport = deps.transport ?? mediaHttpsTransport;
    this.allowPrivate = deps.allowPrivate === true;
    this.timeouts = {
      connectMs: deps.timeouts?.connectMs ?? MEDIA_CONNECT_TIMEOUT_MS,
      headersMs: deps.timeouts?.headersMs ?? MEDIA_HEADERS_TIMEOUT_MS,
      idleMs: deps.timeouts?.idleMs ?? MEDIA_IDLE_TIMEOUT_MS,
      totalMs: deps.timeouts?.totalMs ?? MEDIA_TOTAL_TIMEOUT_MS,
    };
    this.now = deps.now ?? Date.now;
  }

  async fetch(
    url: string,
    opts: {
      hosts: readonly string[];
      validators?: MediaValidators | null;
      signal: AbortSignal;
    },
  ): Promise<MediaFetchResult> {
    const started = this.now();
    const ms = () => Math.max(0, this.now() - started);
    const prepared = await this.prepare(url, opts.hosts, opts.signal, ms);
    if (!prepared.ok) return prepared.result;

    const total = new AbortController();
    const timer = setTimeout(
      () => total.abort(new Error('total timeout')),
      this.timeouts.totalMs,
    );
    const onRunAbort = () => total.abort(opts.signal.reason);
    opts.signal.addEventListener('abort', onRunAbort, { once: true });
    let res: MediaTransportResponse | null = null;
    try {
      res = await this.transport({
        url: prepared.url,
        address: prepared.address,
        family: prepared.family,
        headers: buildMediaHeaders(opts.validators),
        signal: total.signal,
        timeouts: {
          connectMs: this.timeouts.connectMs,
          headersMs: this.timeouts.headersMs,
          idleMs: this.timeouts.idleMs,
        },
      });
      const refused = this.checkRemote(res, prepared.address);
      if (refused) {
        res.destroy();
        return { ...refused, ms: ms() };
      }
      const status = res.status;
      if (status === 304 && opts.validators) {
        res.destroy();
        return { kind: 'not_modified', ms: ms() };
      }
      if (status >= 300 && status < 400) {
        // Never followed; the Location header is not even read.
        res.destroy();
        return this.failed('MEDIA_REDIRECT', status, false, null, ms());
      }
      if (status === 404 || status === 410) {
        res.destroy();
        return { kind: 'gone', status, ms: ms() };
      }
      if (status === 429) {
        const after = parseRetryAfter(
          header(res.headers, 'retry-after'),
          this.now(),
        );
        res.destroy();
        return this.failed('MEDIA_RATE_LIMITED', status, true, after, ms());
      }
      if (status >= 500) {
        const after = parseRetryAfter(
          header(res.headers, 'retry-after'),
          this.now(),
        );
        res.destroy();
        return this.failed('MEDIA_FETCH_FAILED', status, true, after, ms());
      }
      if (status !== 200) {
        res.destroy();
        return this.failed('MEDIA_FETCH_FAILED', status, false, null, ms());
      }
      const declared = Number(header(res.headers, 'content-length'));
      if (Number.isFinite(declared) && declared > MEDIA_MAX_BYTES) {
        res.destroy();
        return this.failed('MEDIA_TOO_LARGE', status, false, null, ms());
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of res.body) {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        size += buf.length;
        if (size > MEDIA_MAX_BYTES) {
          res.destroy();
          return this.failed('MEDIA_TOO_LARGE', status, false, null, ms());
        }
        chunks.push(buf);
      }
      const bytes = Buffer.concat(chunks, size);
      if (bytes.length < MEDIA_MIN_BYTES) {
        return this.failed('MEDIA_TOO_SMALL', status, false, null, ms());
      }
      const kind = sniffImage(bytes);
      if (kind !== 'jpeg' && kind !== 'png' && kind !== 'webp') {
        return this.failed('MEDIA_TYPE', status, false, null, ms());
      }
      const etag = header(res.headers, 'etag');
      const lastModified = header(res.headers, 'last-modified');
      return {
        kind: 'ok',
        bytes,
        content_type: (header(res.headers, 'content-type') ?? '').slice(0, 100) || null,
        validators: {
          etag: etag && etag.length <= 200 ? etag : null,
          last_modified:
            lastModified && lastModified.length <= 40 ? lastModified : null,
        },
        ms: ms(),
      };
    } catch (e) {
      res?.destroy();
      if (opts.signal.aborted) throw new MediaFetchAbortedError();
      // Network error or one of the timeouts: the run may try again.
      return this.failed('MEDIA_FETCH_FAILED', null, true, null, ms());
    } finally {
      clearTimeout(timer);
      opts.signal.removeEventListener('abort', onRunAbort);
    }
  }

  async sample(
    url: string,
    opts: { hosts: readonly string[]; maxBytes: number; signal: AbortSignal },
  ): Promise<{ content_length: number | null; bytes_seen: number } | null> {
    const started = this.now();
    const prepared = await this.prepare(url, opts.hosts, opts.signal, () =>
      Math.max(0, this.now() - started),
    );
    if (!prepared.ok) return null;
    const total = new AbortController();
    const timer = setTimeout(
      () => total.abort(new Error('total timeout')),
      this.timeouts.totalMs,
    );
    const onRunAbort = () => total.abort(opts.signal.reason);
    opts.signal.addEventListener('abort', onRunAbort, { once: true });
    let res: MediaTransportResponse | null = null;
    try {
      res = await this.transport({
        url: prepared.url,
        address: prepared.address,
        family: prepared.family,
        headers: buildMediaHeaders(null),
        signal: total.signal,
        timeouts: {
          connectMs: this.timeouts.connectMs,
          headersMs: this.timeouts.headersMs,
          idleMs: this.timeouts.idleMs,
        },
      });
      if (this.checkRemote(res, prepared.address) || res.status !== 200) {
        res.destroy();
        return null;
      }
      const declared = Number(header(res.headers, 'content-length'));
      let seen = 0;
      const cap = Math.max(1, Math.min(opts.maxBytes, MEDIA_MAX_BYTES));
      for await (const chunk of res.body) {
        seen += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
        if (seen >= cap) break;
      }
      res.destroy();
      return {
        content_length: Number.isFinite(declared) && declared >= 0 ? declared : null,
        bytes_seen: Math.min(seen, cap),
      };
    } catch {
      res?.destroy();
      if (opts.signal.aborted) throw new MediaFetchAbortedError();
      return null;
    } finally {
      clearTimeout(timer);
      opts.signal.removeEventListener('abort', onRunAbort);
    }
  }

  /** Address rules, TLS rule and the DNS vetting of one request. */
  private async prepare(
    raw: string,
    hosts: readonly string[],
    signal: AbortSignal,
    ms: () => number,
  ): Promise<Prepared> {
    if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
      throw new MediaTlsDisabledError();
    }
    if (signal.aborted) throw new MediaFetchAbortedError();
    const checked = checkMediaUrl(raw, { hosts });
    if (!checked.ok) {
      return {
        ok: false,
        result: this.failed('MEDIA_URL_REFUSED', null, false, null, ms()),
      };
    }
    let addrs: MediaResolvedAddress[];
    try {
      addrs = await this.lookup(checked.host);
    } catch {
      return {
        ok: false,
        result: this.failed('MEDIA_FETCH_FAILED', null, true, null, ms()),
      };
    }
    if (!addrs.length || addrs.some((a) => isIP(a.address) === 0)) {
      return {
        ok: false,
        result: this.failed('MEDIA_FETCH_FAILED', null, true, null, ms()),
      };
    }
    if (!this.allowPrivate && addrs.some((a) => isDisallowedAddress(a.address))) {
      return {
        ok: false,
        result: this.failed('MEDIA_PRIVATE_ADDRESS', null, false, null, ms()),
      };
    }
    const first = addrs[0];
    return {
      ok: true,
      url: checked.url,
      address: first.address,
      family: first.family === 6 ? 6 : 4,
    };
  }

  /** The socket went to the pinned, vetted address; else a refusal. */
  private checkRemote(
    res: MediaTransportResponse,
    pinned: string,
  ): Extract<MediaFetchResult, { kind: 'failed' }> | null {
    const remote = res.remoteAddress;
    if (
      remote === null ||
      !sameAddress(remote, pinned) ||
      (!this.allowPrivate && isDisallowedAddress(remote))
    ) {
      return this.failed('MEDIA_PRIVATE_ADDRESS', null, false, null, 0);
    }
    return null;
  }

  private failed(
    code: Extract<MediaFetchResult, { kind: 'failed' }>['code'],
    status: number | null,
    retryable: boolean,
    retryAfter: number | null,
    ms: number,
  ): Extract<MediaFetchResult, { kind: 'failed' }> {
    return {
      kind: 'failed',
      code,
      status,
      retryable,
      retry_after_ms: retryAfter,
      ms,
    };
  }
}

/**
 * One file with the retry rule of 5.2: network error, 5xx and 429 are tried
 * again at most twice (2 s, 8 s; a Retry-After is obeyed up to 120 s). 404,
 * 410, 403 and every refusal are final at once.
 */
export async function fetchWithRetry(
  fetcher: MediaFetcher,
  url: string,
  opts: {
    hosts: readonly string[];
    validators?: MediaValidators | null;
    signal: AbortSignal;
  },
  deps: { sleep: (ms: number) => Promise<void> },
): Promise<{ result: MediaFetchResult; tries: number; rate_limited: number }> {
  let tries = 0;
  let rateLimited = 0;
  for (;;) {
    tries += 1;
    const result = await fetcher.fetch(url, opts);
    if (result.kind === 'failed' && result.status === 429) rateLimited += 1;
    if (
      result.kind !== 'failed' ||
      !result.retryable ||
      tries > MEDIA_RETRY_WAITS_MS.length
    ) {
      return { result, tries, rate_limited: rateLimited };
    }
    const wait = Math.max(
      MEDIA_RETRY_WAITS_MS[tries - 1],
      result.retry_after_ms ?? 0,
    );
    if (opts.signal.aborted) throw new MediaFetchAbortedError();
    await deps.sleep(Math.min(wait, MEDIA_MAX_RETRY_AFTER_MS));
  }
}
