import { promises as dns } from 'dns';
import * as https from 'https';
import { isIP } from 'net';
import { pipeline, Readable } from 'stream';
import { createBrotliDecompress, createGunzip } from 'zlib';
// The address policy of the importer's SSRF-safe fetcher: a pure function,
// imported and not edited.
import { isDisallowedAddress } from '../../importer/media/ip-policy';
import { SupplierError } from './supplier-errors';

/**
 * SSRF-safe HTTP client of the supplier connectors (design 2.2). Rules,
 * checked before a request is built and again per call:
 *  1. https only, no user info, no fragment;
 *  2. host AND port must equal an entry of the client's host list. An entry
 *     is `host` (port 443) or `host:port`; there is no alias and no suffix
 *     match, and a URL without a port never matches a `host:2096` entry;
 *  3. method + path must be in the connector's call list. A query string is
 *     allowed only on a call that lists parameter names: an unlisted or
 *     repeated name, or a value longer than 1024 characters, is refused, and
 *     the query sent is rebuilt from the parsed parameters;
 *  4. every DNS answer is vetted (any private / reserved address rejects);
 *     the connection is pinned to the vetted address (custom `lookup`, SNI =
 *     host); IPv4 answers are tried first;
 *  5. TLS verification is Node's default and cannot be switched off here;
 *     the client refuses to work when NODE_TLS_REJECT_UNAUTHORIZED=0;
 *  6. redirects are never followed (a token must never travel elsewhere);
 *  7. the Authorization header is attached only by the client, only on a
 *     call that is not the login call; no cookies;
 *  8. timeouts: connect, headers, idle and a total per call;
 *  9. the decoded body is capped per call; gzip is decoded as a stream;
 * 10. `transport` and `lookup` are constructor dependencies. Private
 *     addresses are allowed only with `allowPrivate: true`, which only test
 *     code passes. There is NO environment switch.
 */

export const SUPPLIER_USER_AGENT = 'ShopsDoorSupplierSync/1.0';
const CONNECT_TIMEOUT_MS = 10_000;
const IDLE_TIMEOUT_MS = 30_000;
/** Upper bound kept of a non-2xx body (it is never stored). */
const ERROR_BODY_MAX = 64 * 1024;
/** Longest value of one query parameter. */
// Room for one catalogue batch: 25 model ids of 32 characters and their
// separators.
export const QUERY_VALUE_MAX = 1024;

export interface CallSpec {
  /** Report key, e.g. 'POST login'. */
  key: string;
  method: 'GET' | 'POST';
  /** Exact path, e.g. '/api/v1/login'. */
  path: string;
  /** Names of the query parameters the call may carry (none when absent). */
  query?: readonly string[];
  /** Cap of the decoded body. */
  maxBytes: number;
  totalTimeoutMs: number;
  headersTimeoutMs: number;
  /** The login call: an Authorization header is never attached to it. */
  isToken?: boolean;
}

export interface SupplierHttpPolicy {
  /**
   * API hosts (the only hosts that may receive the token), each `host` or
   * `host:port`. A connection has one environment, so one entry.
   */
  allowedHosts: string[];
  calls: CallSpec[];
}

export interface ResolvedAddress {
  address: string;
  family: number;
}
export type SupplierDnsLookup = (host: string) => Promise<ResolvedAddress[]>;

export interface SupplierTransportRequest {
  method: 'GET' | 'POST';
  url: URL;
  address: string;
  family: number;
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
  timeouts: { connectMs: number; headersMs: number; idleMs: number };
}

export interface SupplierTransportResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: AsyncIterable<Buffer | string>;
  destroy(): void;
}

export type SupplierTransport = (
  req: SupplierTransportRequest,
) => Promise<SupplierTransportResponse>;

export interface SupplierHttpDeps {
  lookup?: SupplierDnsLookup;
  transport?: SupplierTransport;
  /** Test code only. There is no env switch for this. */
  allowPrivate?: boolean;
  timeouts?: { connectMs?: number; idleMs?: number };
}

export interface SupplierRequest {
  method: 'GET' | 'POST';
  url: string;
  /** Extra headers (Content-Type). Never auth or cookies. */
  headers?: Record<string, string>;
  body?: string;
  /** Sent as `Authorization: Bearer ...` (refused on the login call). */
  bearer?: string;
  /** Cancel / shutdown of the run. */
  signal?: AbortSignal;
  /**
   * Tighter limits for this request. They can only LOWER the limits of the
   * call (a catalogue batch is held to less than the whole-brand stream).
   */
  maxBytes?: number;
  totalTimeoutMs?: number;
  /**
   * When set, the decoded chunks of a 2xx answer go here instead of being
   * buffered (a large answer is parsed as a stream). A returned promise is
   * awaited before the next chunk is read.
   */
  sink?: (chunk: Buffer) => void | Promise<void>;
}

export interface SupplierResponse {
  /** CallSpec.key of the call made. */
  call: string;
  status: number;
  headers: Record<string, string>;
  /** Decoded body; empty when a sink consumed it. Truncated for non-2xx. */
  body: Buffer;
  /** Decoded bytes read. */
  bytes: number;
  ms: number;
}

const defaultLookup: SupplierDnsLookup = async (host) =>
  (await dns.lookup(host, { all: true, verbatim: true })).map((a) => ({
    address: a.address,
    family: a.family,
  }));

/**
 * Options of the pinned `https.request`. Exported so a spec can assert them
 * without connecting. There is deliberately no `rejectUnauthorized` key:
 * Node's default certificate verification applies.
 */
export function buildHttpsRequestOptions(
  req: SupplierTransportRequest,
): https.RequestOptions {
  const { address, family } = req;
  return {
    protocol: 'https:',
    host: req.url.hostname,
    servername: req.url.hostname,
    // The port of the vetted URL (an allow-list entry names it).
    port: Number(req.url.port || 443),
    method: req.method,
    path: req.url.pathname + req.url.search,
    headers: req.headers,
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

/** `https.request` pinned to the vetted address (no agent reuse, no cookies). */
export const supplierHttpsTransport: SupplierTransport = (req) =>
  new Promise<SupplierTransportResponse>((resolve, reject) => {
    const { timeouts } = req;
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      clearTimeout(headersTimer);
      reject(err);
    };
    const r = https.request(buildHttpsRequestOptions(req));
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
        body: res,
        destroy: () => res.destroy(),
      });
    });
    r.end(req.body);
  });

/** The call's limit, or the request's own when that is lower. */
function limit(ofCall: number, ofRequest: number | undefined): number {
  return typeof ofRequest === 'number' && ofRequest > 0
    ? Math.min(ofCall, ofRequest)
    : ofCall;
}

function headerValue(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

const TLS_CODE =
  /^(CERT_|ERR_TLS|ERR_SSL|UNABLE_TO_|DEPTH_ZERO|SELF_SIGNED|EPROTO|HOSTNAME_MISMATCH)/;

/** A network failure as a coded error. Only the error code / class is kept. */
export function mapNetworkError(where: string, e: unknown): SupplierError {
  if (e instanceof SupplierError) return e;
  const err = e as { name?: string; code?: string; message?: string } & {
    cause?: { code?: string };
  };
  const code = String(err?.code ?? err?.cause?.code ?? '');
  if (TLS_CODE.test(code)) {
    return new SupplierError(
      'SUPPLIER_TLS',
      `${where}: TLS verification failed (${code})`,
    );
  }
  if (/timeout/i.test(String(err?.message ?? '')) || code === 'ETIMEDOUT') {
    return new SupplierError('SUPPLIER_TIMEOUT', `${where}: timed out`, {
      retryable: true,
    });
  }
  const label = (code || String(err?.name ?? 'Error')).replace(
    /[^A-Za-z0-9_]/g,
    '',
  );
  return new SupplierError(
    'SUPPLIER_UNAVAILABLE',
    `${where}: network error (${label.slice(0, 40)})`,
    { retryable: true },
  );
}

/** Names of answer headers that look like a rate limit (PHASE4-DESIGN 11.3). */
const LIMIT_HEADER_NAME =
  /^(?:retry-after|ratelimit(?:-[a-z0-9-]{1,32})?|x-ratelimit-[a-z0-9-]{1,32}|x-rate-limit-[a-z0-9-]{1,32})$/;
const LIMIT_HEADERS_MAX = 12;

/**
 * The limit-like headers of one answer: lower-case name -> numeric value.
 * A value that is not a plain number (an HTTP date, a policy string) is left
 * out: names and numbers only, never free text of the supplier.
 */
export function limitHeaderFacts(
  headers: Record<string, string>,
): Record<string, number> {
  const out: Record<string, number> = {};
  let n = 0;
  for (const [rawName, value] of Object.entries(headers)) {
    const name = rawName.toLowerCase();
    if (!LIMIT_HEADER_NAME.test(name)) continue;
    if (!/^\s*\d{1,12}(?:\.\d{1,6})?\s*$/.test(value)) continue;
    out[name] = Number(value);
    if (++n >= LIMIT_HEADERS_MAX) break;
  }
  return out;
}

export class SupplierHttp {
  private readonly hosts: Set<string>;
  private readonly calls: Map<string, CallSpec>;
  private readonly lookup: SupplierDnsLookup;
  private readonly transport: SupplierTransport;
  private readonly allowPrivate: boolean;
  private readonly connectMs: number;
  private readonly idleMs: number;
  /**
   * Limit-like answer headers this client saw (largest value per name).
   * One client serves one run attempt; the executor copies it into
   * `stats.calls.limit_headers` as report facts.
   */
  readonly limitHeaders: Record<string, number> = {};

  constructor(policy: SupplierHttpPolicy, deps: SupplierHttpDeps = {}) {
    this.hosts = new Set(
      policy.allowedHosts.map((h) => {
        const entry = h.toLowerCase();
        return /:\d+$/.test(entry) ? entry : `${entry}:443`;
      }),
    );
    this.calls = new Map(
      policy.calls.map((c) => [`${c.method} ${c.path}`, c] as const),
    );
    this.lookup = deps.lookup ?? defaultLookup;
    this.transport = deps.transport ?? supplierHttpsTransport;
    this.allowPrivate = deps.allowPrivate === true;
    this.connectMs = deps.timeouts?.connectMs ?? CONNECT_TIMEOUT_MS;
    this.idleMs = deps.timeouts?.idleMs ?? IDLE_TIMEOUT_MS;
  }

  /** Rules 1 to 3: the URL and call this client may make, or a coded error. */
  vet(method: string, raw: string): { url: URL; spec: CallSpec } {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new SupplierError('SUPPLIER_HOST_NOT_ALLOWED', 'invalid URL');
    }
    if (url.protocol !== 'https:') {
      throw new SupplierError(
        'SUPPLIER_HOST_NOT_ALLOWED',
        'only https is allowed',
      );
    }
    if (url.username || url.password) {
      throw new SupplierError(
        'SUPPLIER_HOST_NOT_ALLOWED',
        'user info in the URL is not allowed',
      );
    }
    const host = url.hostname.toLowerCase();
    // An https URL without a port (or with :443) is port 443.
    const port = url.port === '' ? '443' : url.port;
    if (!this.hosts.has(`${host}:${port}`)) {
      throw new SupplierError(
        'SUPPLIER_HOST_NOT_ALLOWED',
        'host or port not allowed',
      );
    }
    if (url.hash) {
      throw new SupplierError(
        'SUPPLIER_CALL_NOT_ALLOWED',
        'fragment not expected',
      );
    }
    const spec = this.calls.get(`${method} ${url.pathname}`);
    if (!spec) {
      throw new SupplierError(
        'SUPPLIER_CALL_NOT_ALLOWED',
        'call not on the allow-list',
      );
    }
    const allowed = spec.query ?? [];
    const query = new URLSearchParams();
    for (const [name, value] of url.searchParams) {
      // The parameter name is ours to check, so it is not echoed.
      if (!allowed.includes(name)) {
        throw new SupplierError(
          'SUPPLIER_CALL_NOT_ALLOWED',
          allowed.length
            ? 'query parameter not allowed on this call'
            : 'query string not expected',
        );
      }
      if (query.has(name)) {
        throw new SupplierError(
          'SUPPLIER_CALL_NOT_ALLOWED',
          `query parameter ${name} is repeated`,
        );
      }
      if (value.length > QUERY_VALUE_MAX) {
        throw new SupplierError(
          'SUPPLIER_CALL_NOT_ALLOWED',
          `query parameter ${name} is too long`,
        );
      }
      query.set(name, value);
    }
    if (url.search !== '' && allowed.length === 0) {
      // A bare '?' or a query without a name.
      throw new SupplierError(
        'SUPPLIER_CALL_NOT_ALLOWED',
        'query string not expected',
      );
    }
    // Rebuilt from the parsed parts: never the caller's raw string.
    const text = query.toString();
    return {
      url: new URL(
        `https://${host}${port === '443' ? '' : `:${port}`}${url.pathname}${text ? `?${text}` : ''}`,
      ),
      spec,
    };
  }

  /** Rule 4: the vetted address the connection is pinned to. */
  async resolve(host: string): Promise<ResolvedAddress> {
    const literal = host.replace(/^\[|\]$/g, '');
    let addrs: ResolvedAddress[];
    if (isIP(literal)) addrs = [{ address: literal, family: isIP(literal) }];
    else {
      try {
        addrs = await this.lookup(host);
      } catch (e) {
        throw mapNetworkError('DNS lookup', e);
      }
    }
    if (!addrs.length) {
      throw new SupplierError('SUPPLIER_UNAVAILABLE', 'no DNS answer', {
        retryable: true,
      });
    }
    if (
      !this.allowPrivate &&
      addrs.some((a) => isDisallowedAddress(a.address))
    ) {
      throw new SupplierError(
        'SUPPLIER_PRIVATE_ADDRESS',
        'the host resolves to a disallowed address',
      );
    }
    // IPv4 first (the supplier's own plugin forces IPv4).
    return [...addrs].sort((a, b) => a.family - b.family)[0];
  }

  async request(req: SupplierRequest): Promise<SupplierResponse> {
    // Rule 5: never run with certificate checks switched off process-wide.
    if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
      throw new SupplierError(
        'SUPPLIER_TLS',
        'TLS checks are switched off in this process (NODE_TLS_REJECT_UNAUTHORIZED=0)',
      );
    }
    const { url, spec } = this.vet(req.method, req.url);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers ?? {})) {
      if (/^(authorization|cookie|proxy-authorization|host)$/i.test(k)) {
        throw new SupplierError(
          'SUPPLIER_CALL_NOT_ALLOWED',
          'header not allowed',
        );
      }
      headers[k] = v;
    }
    headers['User-Agent'] = SUPPLIER_USER_AGENT;
    headers.Accept = 'application/json';
    // The probe of 2026-12-09 got Brotli from the supplier when it offered
    // it; gzip is kept for servers that have no Brotli.
    headers['Accept-Encoding'] = 'gzip, br';
    if (req.bearer !== undefined) {
      if (spec.isToken) {
        throw new SupplierError(
          'SUPPLIER_CALL_NOT_ALLOWED',
          'no Authorization header on the login call',
        );
      }
      headers.Authorization = `Bearer ${req.bearer}`;
    }
    if (req.body !== undefined) {
      headers['Content-Length'] = String(Buffer.byteLength(req.body));
    }

    const started = Date.now();
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(
      () => {
        timedOut = true;
        controller.abort(new Error('total timeout'));
      },
      limit(spec.totalTimeoutMs, req.totalTimeoutMs),
    );
    const outer = req.signal;
    const onOuterAbort = () => controller.abort(new Error('cancelled'));
    const cancelled = () =>
      new SupplierError('SUPPLIER_CANCELLED', 'the run was stopped', {
        shutdown: outer?.reason === 'shutdown',
      });
    if (outer?.aborted) {
      clearTimeout(timer);
      throw cancelled();
    }
    outer?.addEventListener('abort', onOuterAbort, { once: true });
    const fail = (e: unknown): SupplierError => {
      if (e instanceof SupplierError) return e;
      if (outer?.aborted) return cancelled();
      if (timedOut) {
        return new SupplierError('SUPPLIER_TIMEOUT', `${spec.key}: timed out`, {
          retryable: true,
        });
      }
      return mapNetworkError(spec.key, e);
    };

    let res: SupplierTransportResponse | null = null;
    try {
      const addr = await this.resolve(url.hostname);
      res = await this.abortable(
        this.transport({
          method: spec.method,
          url,
          address: addr.address,
          family: addr.family,
          headers,
          body: req.body,
          signal: controller.signal,
          timeouts: {
            connectMs: this.connectMs,
            headersMs: spec.headersTimeoutMs,
            idleMs: this.idleMs,
          },
        }),
        controller.signal,
      );
      const flat: Record<string, string> = {};
      for (const [k, v] of Object.entries(res.headers)) {
        const s = headerValue(v);
        if (s !== undefined) flat[k.toLowerCase()] = s;
      }
      for (const [name, value] of Object.entries(limitHeaderFacts(flat))) {
        const seen = this.limitHeaders[name];
        if (
          seen === undefined &&
          Object.keys(this.limitHeaders).length >= LIMIT_HEADERS_MAX
        ) {
          continue;
        }
        this.limitHeaders[name] = seen === undefined ? value : Math.max(seen, value);
      }
      // Rule 6.
      if (res.status >= 300 && res.status < 400) {
        throw new SupplierError(
          'SUPPLIER_REDIRECT',
          `${spec.key} answered ${res.status}: redirects are never followed`,
          { status: res.status },
        );
      }
      const ok = res.status >= 200 && res.status < 300;
      const cap = ok ? limit(spec.maxBytes, req.maxBytes) : ERROR_BODY_MAX;
      const declared = Number(flat['content-length']);
      if (ok && Number.isFinite(declared) && declared > cap) {
        throw new SupplierError(
          'SUPPLIER_TOO_LARGE',
          `${spec.key}: Content-Length ${declared} exceeds ${cap}`,
        );
      }
      const encoding = (flat['content-encoding'] ?? 'identity').toLowerCase();
      let source: AsyncIterable<Buffer | string> = res.body;
      if (encoding === 'gzip' || encoding === 'x-gzip' || encoding === 'br') {
        const decoder =
          encoding === 'br' ? createBrotliDecompress() : createGunzip();
        // A reader that stops early (a size cap, a stopped run, a sink that
        // throws) destroys the response under the pipeline: the error that
        // follows reaches the loop below while it still reads, and must not
        // become an unhandled 'error' event of the process once it does not.
        decoder.on('error', () => undefined);
        pipeline(Readable.from(res.body), decoder, () => undefined);
        source = decoder;
      } else if (encoding !== 'identity') {
        throw new SupplierError(
          'SUPPLIER_NOT_JSON',
          `${spec.key}: unsupported content encoding`,
        );
      }
      const chunks: Buffer[] = [];
      let total = 0;
      const sink = ok ? req.sink : undefined;
      for await (const chunk of this.iterate(source, controller.signal)) {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        total += buf.length;
        if (total > cap) {
          if (!ok) {
            // An error body is never stored; the rest is not read.
            total = cap;
            break;
          }
          throw new SupplierError(
            'SUPPLIER_TOO_LARGE',
            `${spec.key}: body exceeds ${cap} bytes`,
          );
        }
        if (sink) await sink(buf);
        else chunks.push(buf);
      }
      return {
        call: spec.key,
        status: res.status,
        headers: flat,
        body: Buffer.concat(chunks),
        bytes: total,
        ms: Date.now() - started,
      };
    } catch (e) {
      throw fail(e);
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener('abort', onOuterAbort);
      try {
        res?.destroy();
      } catch {
        // Nothing to do: the socket is already gone.
      }
    }
  }

  /** Rejects as soon as `signal` aborts, whatever the transport does. */
  private abortable<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) {
      // `p` is already running: its own failure (the aborted read) must not
      // be left as an unhandled rejection, which would end the process.
      p.catch(() => undefined);
      return Promise.reject(new Error('aborted'));
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(new Error('aborted'));
      signal.addEventListener('abort', onAbort, { once: true });
      p.then(
        (v) => {
          signal.removeEventListener('abort', onAbort);
          resolve(v);
        },
        (e: unknown) => {
          signal.removeEventListener('abort', onAbort);
          reject(e instanceof Error ? e : new Error(String(e)));
        },
      );
    });
  }

  /** The body, chunk by chunk; ends with an error when `signal` aborts. */
  private async *iterate(
    source: AsyncIterable<Buffer | string>,
    signal: AbortSignal,
  ): AsyncGenerator<Buffer | string> {
    const it = source[Symbol.asyncIterator]();
    try {
      for (;;) {
        const next = await this.abortable(it.next(), signal);
        if (next.done) return;
        yield next.value;
      }
    } finally {
      // Not awaited: a stalled source must not hold the caller.
      void Promise.resolve(it.return?.()).catch(() => undefined);
    }
  }
}
