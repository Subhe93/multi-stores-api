import { Readable } from 'stream';
import { brotliCompressSync, gzipSync } from 'zlib';
import { readFileSync } from 'fs';
import { join } from 'path';
import { installNetworkGuard } from '../testing/fake-roly-server.mockspec';
import { SupplierError } from './supplier-errors';
import {
  buildHttpsRequestOptions,
  mapNetworkError,
  QUERY_VALUE_MAX,
  SUPPLIER_USER_AGENT,
  SupplierHttp,
  type CallSpec,
  type SupplierHttpDeps,
  type SupplierTransport,
  type SupplierTransportRequest,
} from './supplier-http';

const HOST = 'api.supplier.test';
const CALLS: CallSpec[] = [
  {
    key: 'POST token',
    method: 'POST',
    path: '/api/token',
    maxBytes: 1000,
    totalTimeoutMs: 200,
    headersTimeoutMs: 200,
    isToken: true,
  },
  {
    key: 'GET model',
    method: 'GET',
    path: '/api/model',
    maxBytes: 1000,
    totalTimeoutMs: 200,
    headersTimeoutMs: 200,
  },
];
const PUBLIC_IP = [{ address: '93.184.216.34', family: 4 }];

interface Answer {
  status?: number;
  headers?: Record<string, string>;
  body?: (Buffer | string)[];
  /** Never answers. */
  hang?: boolean;
  /** Body that never ends after its first chunk. */
  stall?: boolean;
  error?: Error;
}

function client(answer: Answer, deps: Partial<SupplierHttpDeps> = {}) {
  const seen: SupplierTransportRequest[] = [];
  const transport: SupplierTransport = (req) => {
    seen.push(req);
    if (answer.error) return Promise.reject(answer.error);
    if (answer.hang) return new Promise(() => undefined);
    const body = answer.stall
      ? (async function* () {
          yield Buffer.from('{"a":');
          await new Promise(() => undefined);
        })()
      : Readable.from(answer.body ?? [Buffer.from('{}')]);
    return Promise.resolve({
      status: answer.status ?? 200,
      headers: answer.headers ?? {},
      body,
      destroy: () => undefined,
    });
  };
  const lookups: string[] = [];
  const http = new SupplierHttp(
    { allowedHosts: [HOST], calls: CALLS },
    {
      transport,
      lookup: (host) => {
        lookups.push(host);
        return Promise.resolve(PUBLIC_IP);
      },
      ...deps,
    },
  );
  return { http, seen, lookups };
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof SupplierError) return e.code;
    throw e;
  }
  return 'NO_ERROR';
}

const get = (http: SupplierHttp, url: string, extra = {}) =>
  http.request({ method: 'GET', url, bearer: 'tok', ...extra });

describe('SupplierHttp', () => {
  beforeAll(() => installNetworkGuard());
  afterAll(() => jest.restoreAllMocks());

  describe('allow-list (rules 1 to 3)', () => {
    it.each([
      [
        'another host',
        `https://evil.test/api/model`,
        'SUPPLIER_HOST_NOT_ALLOWED',
      ],
      [
        'a suffix of the host',
        `https://x.${HOST}/api/model`,
        'SUPPLIER_HOST_NOT_ALLOWED',
      ],
      [
        'a host that ends like it',
        `https://${HOST}.evil.test/api/model`,
        'SUPPLIER_HOST_NOT_ALLOWED',
      ],
      ['plain http', `http://${HOST}/api/model`, 'SUPPLIER_HOST_NOT_ALLOWED'],
      [
        'another port',
        `https://${HOST}:8443/api/model`,
        'SUPPLIER_HOST_NOT_ALLOWED',
      ],
      [
        'user info',
        `https://user:pw@${HOST}/api/model`,
        'SUPPLIER_HOST_NOT_ALLOWED',
      ],
      [
        'an IP literal',
        `https://127.0.0.1/api/model`,
        'SUPPLIER_HOST_NOT_ALLOWED',
      ],
      ['not a URL', `api/model`, 'SUPPLIER_HOST_NOT_ALLOWED'],
      [
        'a query string',
        `https://${HOST}/api/model?x=1`,
        'SUPPLIER_CALL_NOT_ALLOWED',
      ],
      [
        'another path',
        `https://${HOST}/api/orders`,
        'SUPPLIER_CALL_NOT_ALLOWED',
      ],
      [
        'a path prefix',
        `https://${HOST}/api/model/1`,
        'SUPPLIER_CALL_NOT_ALLOWED',
      ],
      [
        'path tricks',
        `https://${HOST}/api/x/../orders`,
        'SUPPLIER_CALL_NOT_ALLOWED',
      ],
    ])(
      'refuses %s before anything is resolved or sent',
      async (_n, url, code) => {
        const { http, seen, lookups } = client({});
        expect(await codeOf(get(http, url))).toBe(code);
        expect(seen).toHaveLength(0);
        expect(lookups).toHaveLength(0);
      },
    );

    it('refuses a method that is not listed for the path', async () => {
      const { http, seen } = client({});
      expect(
        await codeOf(
          http.request({ method: 'POST', url: `https://${HOST}/api/model` }),
        ),
      ).toBe('SUPPLIER_CALL_NOT_ALLOWED');
      expect(
        await codeOf(
          http.request({ method: 'GET', url: `https://${HOST}/api/token` }),
        ),
      ).toBe('SUPPLIER_CALL_NOT_ALLOWED');
      expect(seen).toHaveLength(0);
    });

    it('accepts the listed call, also with the explicit port 443', async () => {
      const { http, seen } = client({ body: [Buffer.from('{"ok":true}')] });
      const res = await get(http, `https://${HOST}:443/api/model`);
      expect(res.status).toBe(200);
      expect(res.call).toBe('GET model');
      expect(res.body.toString()).toBe('{"ok":true}');
      expect(seen[0].url.toString()).toBe(`https://${HOST}/api/model`);
    });
  });

  describe('address policy (rule 4)', () => {
    it.each([
      ['loopback', [{ address: '127.0.0.1', family: 4 }]],
      ['private', [{ address: '10.1.2.3', family: 4 }]],
      ['link-local metadata', [{ address: '169.254.169.254', family: 4 }]],
      ['IPv6 loopback', [{ address: '::1', family: 6 }]],
      ['IPv4-mapped IPv6', [{ address: '::ffff:10.0.0.1', family: 6 }]],
      [
        'a mixed answer with one private address',
        [
          { address: '93.184.216.34', family: 4 },
          { address: '192.168.1.5', family: 4 },
        ],
      ],
    ])('refuses a %s DNS answer', async (_n, addrs) => {
      const { http, seen } = client(
        {},
        { lookup: () => Promise.resolve(addrs) },
      );
      expect(await codeOf(get(http, `https://${HOST}/api/model`))).toBe(
        'SUPPLIER_PRIVATE_ADDRESS',
      );
      expect(seen).toHaveLength(0);
    });

    it('pins the connection to the vetted address, IPv4 first', async () => {
      const { http, seen } = client(
        {},
        {
          lookup: () =>
            Promise.resolve([
              { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
              { address: '93.184.216.34', family: 4 },
            ]),
        },
      );
      await get(http, `https://${HOST}/api/model`);
      expect(seen[0].address).toBe('93.184.216.34');
      expect(seen[0].family).toBe(4);
    });

    it('allows a private address only with the test-only constructor option', async () => {
      const lookup = () =>
        Promise.resolve([{ address: '127.0.0.1', family: 4 }]);
      const open = client({}, { lookup, allowPrivate: true });
      expect((await get(open.http, `https://${HOST}/api/model`)).status).toBe(
        200,
      );
      // No environment variable can switch the check off.
      const saved = { ...process.env };
      process.env.IMPORTER_ALLOW_PRIVATE_HOSTS = '1';
      process.env.SUPPLIER_ALLOW_PRIVATE_HOSTS = '1';
      try {
        const closed = client({}, { lookup });
        expect(
          await codeOf(get(closed.http, `https://${HOST}/api/model`)),
        ).toBe('SUPPLIER_PRIVATE_ADDRESS');
      } finally {
        process.env = saved;
      }
    });

    it('reports a failed or empty lookup as unavailable', async () => {
      const failing = client(
        {},
        { lookup: () => Promise.reject(new Error('ENOTFOUND')) },
      );
      expect(await codeOf(get(failing.http, `https://${HOST}/api/model`))).toBe(
        'SUPPLIER_UNAVAILABLE',
      );
      const empty = client({}, { lookup: () => Promise.resolve([]) });
      expect(await codeOf(get(empty.http, `https://${HOST}/api/model`))).toBe(
        'SUPPLIER_UNAVAILABLE',
      );
    });
  });

  describe('TLS (rule 5)', () => {
    it('refuses to work when certificate checks are off in the process', async () => {
      const saved = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
      try {
        const { http, seen } = client({});
        expect(await codeOf(get(http, `https://${HOST}/api/model`))).toBe(
          'SUPPLIER_TLS',
        );
        expect(seen).toHaveLength(0);
      } finally {
        if (saved === undefined)
          delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
        else process.env.NODE_TLS_REJECT_UNAUTHORIZED = saved;
      }
    });

    it('builds the production request pinned, with SNI, and never disables verification', () => {
      const opts = buildHttpsRequestOptions({
        method: 'POST',
        url: new URL(`https://${HOST}/api/token`),
        address: '93.184.216.34',
        family: 4,
        headers: { A: 'b' },
        body: 'x',
        signal: new AbortController().signal,
        timeouts: { connectMs: 1, headersMs: 1, idleMs: 1 },
      }) as Record<string, unknown>;
      expect(opts.protocol).toBe('https:');
      expect(opts.port).toBe(443);
      expect(opts.host).toBe(HOST);
      expect(opts.servername).toBe(HOST);
      expect(opts.method).toBe('POST');
      expect(opts.path).toBe('/api/token');
      expect(opts.agent).toBe(false);
      expect('rejectUnauthorized' in opts).toBe(false);
      expect('checkServerIdentity' in opts).toBe(false);
      const lookup = opts.lookup as (
        h: string,
        o: { all?: boolean },
        cb: (...a: unknown[]) => void,
      ) => void;
      const cb = jest.fn();
      lookup('ignored.example', {}, cb);
      expect(cb).toHaveBeenCalledWith(null, '93.184.216.34', 4);
      lookup('ignored.example', { all: true }, cb);
      expect(cb).toHaveBeenLastCalledWith(null, [
        { address: '93.184.216.34', family: 4 },
      ]);
    });

    it('has no way to switch certificate checks off in its source', () => {
      const src = readFileSync(join(__dirname, 'supplier-http.ts'), 'utf8');
      expect(src).not.toMatch(/rejectUnauthorized\s*:/);
      expect(src).not.toMatch(/checkServerIdentity\s*:/);
      expect(src).not.toMatch(/process\.env\.(?!NODE_TLS_REJECT_UNAUTHORIZED)/);
    });

    it('maps a certificate failure to SUPPLIER_TLS, never retryable', async () => {
      const err = Object.assign(new Error('self signed certificate'), {
        code: 'DEPTH_ZERO_SELF_SIGNED_CERT',
      });
      const { http } = client({ error: err });
      try {
        await get(http, `https://${HOST}/api/model`);
        throw new Error('expected a failure');
      } catch (e) {
        expect((e as SupplierError).code).toBe('SUPPLIER_TLS');
        expect((e as SupplierError).retryable).toBe(false);
      }
      for (const code of [
        'CERT_HAS_EXPIRED',
        'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
        'ERR_TLS_CERT_ALTNAME_INVALID',
        'SELF_SIGNED_CERT_IN_CHAIN',
      ]) {
        expect(
          mapNetworkError('x', Object.assign(new Error('m'), { code })).code,
        ).toBe('SUPPLIER_TLS');
      }
    });
  });

  describe('redirects, headers and auth (rules 6 and 7)', () => {
    it.each([301, 302, 303, 307, 308])('never follows a %i', async (status) => {
      const { http, seen } = client({
        status,
        headers: { location: 'https://evil.test/steal' },
      });
      expect(await codeOf(get(http, `https://${HOST}/api/model`))).toBe(
        'SUPPLIER_REDIRECT',
      );
      expect(seen).toHaveLength(1);
    });

    it('attaches the Bearer header itself, plus fixed client headers', async () => {
      const { http, seen } = client({});
      await http.request({
        method: 'GET',
        url: `https://${HOST}/api/model`,
        bearer: 'tok-123',
        headers: { lang: 'en-GB', catalog: 'roly' },
      });
      expect(seen[0].headers).toEqual({
        lang: 'en-GB',
        catalog: 'roly',
        'User-Agent': SUPPLIER_USER_AGENT,
        Accept: 'application/json',
        'Accept-Encoding': 'gzip, br',
        Authorization: 'Bearer tok-123',
      });
    });

    it('sends no Authorization without a token and none on the login call', async () => {
      const { http, seen } = client({});
      await http.request({
        method: 'POST',
        url: `https://${HOST}/api/token`,
        body: 'grant_type=password',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      });
      expect(seen[0].headers.Authorization).toBeUndefined();
      expect(seen[0].headers['Content-Length']).toBe('19');
      expect(seen[0].body).toBe('grant_type=password');
      expect(
        await codeOf(
          http.request({
            method: 'POST',
            url: `https://${HOST}/api/token`,
            bearer: 'tok',
          }),
        ),
      ).toBe('SUPPLIER_CALL_NOT_ALLOWED');
    });

    it.each([
      'Authorization',
      'authorization',
      'Cookie',
      'Host',
      'Proxy-Authorization',
    ])('refuses a caller-supplied %s header', async (name) => {
      const { http, seen } = client({});
      expect(
        await codeOf(
          http.request({
            method: 'GET',
            url: `https://${HOST}/api/model`,
            headers: { [name]: 'x' },
          }),
        ),
      ).toBe('SUPPLIER_CALL_NOT_ALLOWED');
      expect(seen).toHaveLength(0);
    });
  });

  describe('timeouts (rule 8)', () => {
    it('gives up after the total timeout when no answer comes', async () => {
      const { http } = client({ hang: true });
      const t0 = Date.now();
      try {
        await get(http, `https://${HOST}/api/model`);
        throw new Error('expected a timeout');
      } catch (e) {
        expect((e as SupplierError).code).toBe('SUPPLIER_TIMEOUT');
        expect((e as SupplierError).retryable).toBe(true);
      }
      expect(Date.now() - t0).toBeLessThan(2000);
    });

    it('gives up when the body stalls', async () => {
      const { http } = client({ stall: true });
      expect(await codeOf(get(http, `https://${HOST}/api/model`))).toBe(
        'SUPPLIER_TIMEOUT',
      );
    });

    it('maps the transport timeouts (connect, headers, idle)', () => {
      for (const m of ['connect timeout', 'headers timeout', 'idle timeout']) {
        const e = mapNetworkError('GET model', new Error(m));
        expect(e.code).toBe('SUPPLIER_TIMEOUT');
        expect(e.retryable).toBe(true);
      }
      const reset = mapNetworkError(
        'GET model',
        Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
      );
      expect(reset.code).toBe('SUPPLIER_UNAVAILABLE');
      expect(reset.retryable).toBe(true);
      expect(reset.safeMessage).toBe('GET model: network error (ECONNRESET)');
    });

    it('hands the per-call timeouts to the transport', async () => {
      const { http, seen } = client({});
      await get(http, `https://${HOST}/api/model`);
      expect(seen[0].timeouts).toEqual({
        connectMs: 10_000,
        headersMs: 200,
        idleMs: 30_000,
      });
    });

    it('stops at once on a cancel signal and says whether it was a shutdown', async () => {
      const abort = new AbortController();
      const { http } = client({ hang: true });
      const p = get(http, `https://${HOST}/api/model`, {
        signal: abort.signal,
      });
      abort.abort('shutdown');
      try {
        await p;
        throw new Error('expected a cancel');
      } catch (e) {
        expect((e as SupplierError).code).toBe('SUPPLIER_CANCELLED');
        expect((e as SupplierError).shutdown).toBe(true);
      }
      const done = new AbortController();
      done.abort();
      const again = client({});
      expect(
        await codeOf(
          get(again.http, `https://${HOST}/api/model`, { signal: done.signal }),
        ),
      ).toBe('SUPPLIER_CANCELLED');
      expect(again.seen).toHaveLength(0);
    });
  });

  describe('size caps and gzip (rule 9)', () => {
    it('rejects by Content-Length before reading', async () => {
      const { http } = client({
        headers: { 'content-length': '1001' },
        body: [Buffer.alloc(1001, 0x20)],
      });
      expect(await codeOf(get(http, `https://${HOST}/api/model`))).toBe(
        'SUPPLIER_TOO_LARGE',
      );
    });

    it('rejects a stream that grows past the cap', async () => {
      const { http } = client({
        body: [Buffer.alloc(600, 0x20), Buffer.alloc(600, 0x20)],
      });
      expect(await codeOf(get(http, `https://${HOST}/api/model`))).toBe(
        'SUPPLIER_TOO_LARGE',
      );
    });

    it('decodes gzip and counts decoded bytes against the cap', async () => {
      const small = client({
        headers: { 'content-encoding': 'gzip' },
        body: [gzipSync(Buffer.from('{"data":[1,2,3]}'))],
      });
      const res = await get(small.http, `https://${HOST}/api/model`);
      expect(res.body.toString()).toBe('{"data":[1,2,3]}');
      expect(res.bytes).toBe(16);
      // 50 KB of spaces compress to a few bytes: the cap is on the decoded size.
      const bomb = client({
        headers: { 'content-encoding': 'gzip' },
        body: [gzipSync(Buffer.alloc(50_000, 0x20))],
      });
      expect(await codeOf(get(bomb.http, `https://${HOST}/api/model`))).toBe(
        'SUPPLIER_TOO_LARGE',
      );
    });

    it('decodes Brotli (what the supplier sent the probe) with the cap on the decoded size', async () => {
      const small = client({
        headers: { 'content-encoding': 'br' },
        body: [brotliCompressSync(Buffer.from('{"stock":[]}'))],
      });
      const res = await get(small.http, `https://${HOST}/api/model`);
      expect(res.body.toString()).toBe('{"stock":[]}');
      expect(res.bytes).toBe(12);
      const bomb = client({
        headers: { 'content-encoding': 'br' },
        body: [brotliCompressSync(Buffer.alloc(50_000, 0x20))],
      });
      expect(await codeOf(get(bomb.http, `https://${HOST}/api/model`))).toBe(
        'SUPPLIER_TOO_LARGE',
      );
    });

    it('refuses an encoding it does not decode', async () => {
      const { http } = client({ headers: { 'content-encoding': 'deflate' } });
      expect(await codeOf(get(http, `https://${HOST}/api/model`))).toBe(
        'SUPPLIER_NOT_JSON',
      );
    });

    it('streams a 2xx body to the sink without buffering it', async () => {
      const { http } = client({
        body: [Buffer.from('{"da'), Buffer.from('ta":[]}')],
      });
      const parts: string[] = [];
      const res = await get(http, `https://${HOST}/api/model`, {
        sink: (c: Buffer) => parts.push(c.toString()),
      });
      expect(parts.join('')).toBe('{"data":[]}');
      expect(res.body.length).toBe(0);
      expect(res.bytes).toBe(11);
    });

    it('returns a non-2xx answer with a bounded body and never feeds the sink', async () => {
      const { http } = client({
        status: 500,
        body: [Buffer.alloc(70_000, 0x41), Buffer.alloc(70_000, 0x41)],
      });
      const sink = jest.fn();
      const res = await get(http, `https://${HOST}/api/model`, { sink });
      expect(res.status).toBe(500);
      expect(res.body.length).toBeLessThanOrEqual(70_000);
      expect(sink).not.toHaveBeenCalled();
    });
  });

  it('keeps payload and credentials out of every error text', async () => {
    const secret = 'S3cret-Value-XYZ';
    const { http } = client({
      error: Object.assign(new Error(`failed for password=${secret}`), {
        code: 'ECONNREFUSED',
      }),
    });
    try {
      await http.request({
        method: 'POST',
        url: `https://${HOST}/api/token`,
        body: `password=${secret}`,
      });
      throw new Error('expected a failure');
    } catch (e) {
      expect((e as Error).message).not.toContain(secret);
      expect((e as SupplierError).safeMessage).toBe(
        'POST token: network error (ECONNREFUSED)',
      );
    }
  });

  describe('hosts with a port and query strings by name (WSCLIENTS)', () => {
    const API = 'clientsws.supplier.test';
    const DEV = 'devclientsws.supplier.test';
    const PORT_CALLS: CallSpec[] = [
      {
        key: 'POST login',
        method: 'POST',
        path: '/api/v1/login',
        maxBytes: 1000,
        totalTimeoutMs: 200,
        headersTimeoutMs: 200,
        isToken: true,
      },
      {
        key: 'GET catalog',
        method: 'GET',
        path: '/api/v2.4/item/getcatalog',
        query: ['lang', 'brand', 'modelList'],
        maxBytes: 1000,
        totalTimeoutMs: 200,
        headersTimeoutMs: 200,
      },
      {
        key: 'POST stock',
        method: 'POST',
        path: '/api/v1/stock/getuserstock',
        maxBytes: 1000,
        totalTimeoutMs: 200,
        headersTimeoutMs: 200,
      },
    ];
    const PATH = '/api/v2.4/item/getcatalog';
    const CATALOG = `https://${API}:2096${PATH}`;

    function portClient(hosts = [`${API}:2096`], answer: Answer = {}) {
      const seen: SupplierTransportRequest[] = [];
      const lookups: string[] = [];
      const http = new SupplierHttp(
        { allowedHosts: hosts, calls: PORT_CALLS },
        {
          transport: (req) => {
            seen.push(req);
            return Promise.resolve({
              status: answer.status ?? 200,
              headers: answer.headers ?? {},
              body: Readable.from(answer.body ?? [Buffer.from('{}')]),
              destroy: () => undefined,
            });
          },
          lookup: (host) => {
            lookups.push(host);
            return Promise.resolve(PUBLIC_IP);
          },
        },
      );
      return { http, seen, lookups };
    }

    it.each([
      ['the right host without a port (443)', `https://${API}${PATH}`],
      ['the right host on 443', `https://${API}:443${PATH}`],
      ['the right host on another port', `https://${API}:2097${PATH}`],
      ['another host on the right port', `https://evil.test:2096${PATH}`],
      ['the other environment', `https://${DEV}:2096${PATH}`],
      ['a suffix of the host', `https://x.${API}:2096${PATH}`],
      ['plain http', `http://${API}:2096${PATH}`],
      ['user info', `https://user:pw@${API}:2096${PATH}`],
      ['an IP literal', `https://127.0.0.1:2096${PATH}`],
    ])('refuses %s', async (_n, url) => {
      const { http, seen, lookups } = portClient();
      expect(await codeOf(get(http, url))).toBe('SUPPLIER_HOST_NOT_ALLOWED');
      expect(seen).toHaveLength(0);
      expect(lookups).toHaveLength(0);
    });

    it('a client of one environment cannot call the other, in either direction', async () => {
      const dev = portClient([`${DEV}:2096`]);
      expect(await codeOf(get(dev.http, CATALOG))).toBe(
        'SUPPLIER_HOST_NOT_ALLOWED',
      );
      const prod = portClient([`${API}:2096`]);
      expect(await codeOf(get(prod.http, `https://${DEV}:2096${PATH}`))).toBe(
        'SUPPLIER_HOST_NOT_ALLOWED',
      );
      const ok = await get(dev.http, `https://${DEV}:2096${PATH}?lang=en-GB`);
      expect(ok.status).toBe(200);
      expect(dev.seen).toHaveLength(1);
      expect(dev.seen[0].url.host).toBe(`${DEV}:2096`);
      expect(prod.seen).toHaveLength(0);
    });

    it('an entry without a port still means 443 only', async () => {
      const { http, seen } = portClient([API]);
      expect(await codeOf(get(http, CATALOG))).toBe(
        'SUPPLIER_HOST_NOT_ALLOWED',
      );
      const res = await get(http, `https://${API}${PATH}`);
      expect(res.status).toBe(200);
      expect(seen[0].url.port).toBe('');
    });

    it('sends the listed parameters, rebuilt from the parsed values', async () => {
      const { http, seen, lookups } = portClient();
      const res = await get(
        http,
        `${CATALOG}?lang=en-GB&brand=roly_stamina&modelList=6424;6502;0100`,
      );
      expect(res.call).toBe('GET catalog');
      expect(lookups).toEqual([API]);
      const url = seen[0].url;
      expect(url.protocol).toBe('https:');
      expect(url.hostname).toBe(API);
      expect(url.port).toBe('2096');
      expect(url.pathname).toBe(PATH);
      expect(Object.fromEntries(url.searchParams)).toEqual({
        lang: 'en-GB',
        brand: 'roly_stamina',
        modelList: '6424;6502;0100',
      });
      // Encoded by the client, not copied from the caller's string.
      expect(url.search).toBe(
        '?lang=en-GB&brand=roly_stamina&modelList=6424%3B6502%3B0100',
      );
    });

    it('encodes a value that tries to add a parameter or a path', async () => {
      const { http, seen } = portClient();
      await get(
        http,
        `${CATALOG}?lang=${encodeURIComponent('en-GB&brand=x#frag/../order')}`,
      );
      const url = seen[0].url;
      expect([...url.searchParams.keys()]).toEqual(['lang']);
      expect(url.searchParams.get('lang')).toBe('en-GB&brand=x#frag/../order');
      expect(url.hash).toBe('');
      expect(url.pathname).toBe(PATH);
    });

    it.each([
      ['an unlisted parameter', '?lang=en-GB&category=1'],
      ['a parameter in another case', '?Lang=en-GB'],
      ['a repeated parameter', '?lang=en-GB&lang=nb-NO'],
      [
        'a value that is too long',
        `?modelList=${'1'.repeat(QUERY_VALUE_MAX + 1)}`,
      ],
      ['a parameter without a name', '?=x'],
      ['a fragment', '?lang=en-GB#x'],
    ])('refuses %s before anything is resolved or sent', async (_n, search) => {
      const { http, seen, lookups } = portClient();
      expect(await codeOf(get(http, `${CATALOG}${search}`))).toBe(
        'SUPPLIER_CALL_NOT_ALLOWED',
      );
      expect(seen).toHaveLength(0);
      expect(lookups).toHaveLength(0);
    });

    it('accepts a value of exactly the longest length and a call without any parameter', async () => {
      const { http, seen } = portClient();
      await get(http, `${CATALOG}?modelList=${'1'.repeat(QUERY_VALUE_MAX)}`);
      await get(http, CATALOG);
      expect(seen).toHaveLength(2);
      expect(seen[1].url.search).toBe('');
    });

    it.each([
      ['a parameter', '?brand=roly'],
      ['a name without a value', '?brand'],
    ])('refuses %s on a call that lists none', async (_n, search) => {
      const { http, seen } = portClient();
      const url = `https://${API}:2096/api/v1/stock/getuserstock${search}`;
      expect(
        await codeOf(http.request({ method: 'POST', url, bearer: 'tok' })),
      ).toBe('SUPPLIER_CALL_NOT_ALLOWED');
      expect(
        await codeOf(
          http.request({
            method: 'POST',
            url: `https://${API}:2096/api/v1/login${search}`,
          }),
        ),
      ).toBe('SUPPLIER_CALL_NOT_ALLOWED');
      expect(seen).toHaveLength(0);
    });

    it('never echoes a query value or an unlisted name in the error', async () => {
      const { http } = portClient();
      for (const search of [
        '?secretname=SECRET-VALUE-1',
        `?lang=${'SECRET-VALUE-2'.repeat(100)}`,
        '?lang=a&lang=SECRET-VALUE-3',
      ]) {
        try {
          await get(http, `${CATALOG}${search}`);
          throw new Error('expected a refusal');
        } catch (e) {
          expect(e).toBeInstanceOf(SupplierError);
          expect((e as Error).message).not.toMatch(/SECRET-VALUE|secretname/);
        }
      }
    });

    it('pins the real request to the port of the vetted URL, with SNI = host and the query', () => {
      const opts = buildHttpsRequestOptions({
        method: 'GET',
        url: new URL(`${CATALOG}?lang=en-GB&brand=roly`),
        address: '93.184.216.34',
        family: 4,
        headers: {},
        signal: new AbortController().signal,
        timeouts: { connectMs: 1, headersMs: 1, idleMs: 1 },
      }) as Record<string, unknown>;
      expect(opts.port).toBe(2096);
      expect(opts.host).toBe(API);
      expect(opts.servername).toBe(API);
      expect(opts.path).toBe(`${PATH}?lang=en-GB&brand=roly`);
      expect('rejectUnauthorized' in opts).toBe(false);
      const cb = jest.fn();
      (opts.lookup as (h: string, o: object, cb: unknown) => void)(
        'ignored.example',
        {},
        cb,
      );
      expect(cb).toHaveBeenCalledWith(null, '93.184.216.34', 4);
    });

    it.each([301, 302, 307, 308])(
      'never follows a %i and sends the bearer once only',
      async (status) => {
        const { http, seen } = portClient([`${API}:2096`], {
          status,
          headers: { location: `https://${API}:2096/api/v1/order` },
        });
        expect(await codeOf(get(http, `${CATALOG}?lang=en-GB`))).toBe(
          'SUPPLIER_REDIRECT',
        );
        expect(seen).toHaveLength(1);
        expect(seen[0].headers.Authorization).toBe('Bearer tok');
      },
    );

    it('lets a request lower the limits of its call, never raise them', async () => {
      const big = Buffer.alloc(600, 0x20);
      const lower = portClient([`${API}:2096`], { body: [big] });
      expect(await codeOf(get(lower.http, CATALOG, { maxBytes: 500 }))).toBe(
        'SUPPLIER_TOO_LARGE',
      );
      const same = portClient([`${API}:2096`], { body: [big] });
      expect((await get(same.http, CATALOG, { maxBytes: 5000 })).bytes).toBe(
        600,
      );
      // The call's own cap (1000) still holds when the request asks for more.
      const raise = portClient([`${API}:2096`], {
        body: [Buffer.alloc(1200, 0x20)],
      });
      expect(
        await codeOf(get(raise.http, CATALOG, { maxBytes: 1_000_000 })),
      ).toBe('SUPPLIER_TOO_LARGE');
    });

    it('waits for an async sink before it reads the next chunk', async () => {
      const { http } = portClient([`${API}:2096`], {
        body: [Buffer.from('[1,'), Buffer.from('2,'), Buffer.from('3]')],
      });
      const order: string[] = [];
      await get(http, CATALOG, {
        sink: async (chunk: Buffer) => {
          order.push(`start ${chunk.toString()}`);
          await new Promise((r) => setTimeout(r, 5));
          order.push(`end ${chunk.toString()}`);
        },
      });
      expect(order).toEqual([
        'start [1,',
        'end [1,',
        'start 2,',
        'end 2,',
        'start 3]',
        'end 3]',
      ]);
    });
  });
});
