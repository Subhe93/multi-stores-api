import {
  buildMediaHeaders,
  buildMediaRequestOptions,
  fetchWithRetry,
  MediaFetchAbortedError,
  MediaHttp,
  MediaTlsDisabledError,
  parseRetryAfter,
  type MediaResolvedAddress,
  type MediaTransport,
  type MediaTransportRequest,
} from './media-http';

// T-U3: the fetcher's rules (PHASE5-DESIGN 5.2). No real host is ever
// contacted: DNS and transport are fakes.

const HOSTS = ['static.gorfactory.es'];
const URL_OK = 'https://static.gorfactory.es/images/models/1/model/large/1_01_1_1.jpg';
const PUBLIC = '93.184.216.34';

const jpeg = (size = 2048) => {
  const b = Buffer.alloc(size, 0x11);
  b[0] = 0xff;
  b[1] = 0xd8;
  b[2] = 0xff;
  return b;
};

interface Answer {
  status?: number;
  headers?: Record<string, string>;
  body?: Buffer[];
  remote?: string | null;
}

function fakeTransport(answers: Answer[]) {
  const calls: MediaTransportRequest[] = [];
  let destroyed = 0;
  const transport: MediaTransport = async (req) => {
    calls.push(req);
    const a = answers[Math.min(calls.length - 1, answers.length - 1)];
    return {
      status: a.status ?? 200,
      headers: a.headers ?? {},
      remoteAddress: a.remote === undefined ? req.address : a.remote,
      body: (async function* () {
        for (const chunk of a.body ?? [jpeg()]) yield chunk;
      })(),
      destroy: () => {
        destroyed += 1;
      },
    };
  };
  return { transport, calls, destroyed: () => destroyed };
}

function client(
  answers: Answer[],
  dns: MediaResolvedAddress[][] = [[{ address: PUBLIC, family: 4 }]],
) {
  const t = fakeTransport(answers);
  let lookups = 0;
  const http = new MediaHttp({
    transport: t.transport,
    lookup: async () => dns[Math.min(lookups++, dns.length - 1)],
    timeouts: { totalMs: 200 },
  });
  return { http, ...t, lookups: () => lookups };
}

const signal = () => new AbortController().signal;

describe('MediaHttp (T-U3)', () => {
  const saved = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  afterEach(() => {
    if (saved === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = saved;
  });

  it('downloads a JPEG from the pinned, vetted address', async () => {
    const c = client([{ headers: { etag: '"abc"', 'last-modified': 'Tue, 01 Dec 2026 10:00:00 GMT', 'content-type': 'image/jpeg' } }]);
    const r = await c.http.fetch(URL_OK, { hosts: HOSTS, signal: signal() });
    expect(r.kind).toBe('ok');
    if (r.kind === 'ok') {
      expect(r.bytes.length).toBe(2048);
      expect(r.validators).toEqual({ etag: '"abc"', last_modified: 'Tue, 01 Dec 2026 10:00:00 GMT' });
    }
    expect(c.calls).toHaveLength(1);
    expect(c.calls[0].address).toBe(PUBLIC);
    expect(c.calls[0].url.hostname).toBe('static.gorfactory.es');
  });

  it.each([
    [[{ address: '127.0.0.1', family: 4 }]],
    [[{ address: '10.0.0.5', family: 4 }]],
    [[{ address: '169.254.169.254', family: 4 }]],
    [[{ address: '::1', family: 6 }]],
    [[{ address: '::ffff:127.0.0.1', family: 6 }]],
    [[{ address: 'fe80::1', family: 6 }]],
    [[{ address: PUBLIC, family: 4 }, { address: '192.168.1.1', family: 4 }]],
  ])('any disallowed DNS answer rejects the request: %j', async (answers) => {
    const c = client([{}], [answers]);
    const r = await c.http.fetch(URL_OK, { hosts: HOSTS, signal: signal() });
    expect(r).toMatchObject({ kind: 'failed', code: 'MEDIA_PRIVATE_ADDRESS', retryable: false });
    expect(c.calls).toHaveLength(0);
  });

  it('asks DNS again for every request (rebinding: the second answer is private)', async () => {
    const c = client([{}], [[{ address: PUBLIC, family: 4 }], [{ address: '127.0.0.1', family: 4 }]]);
    expect((await c.http.fetch(URL_OK, { hosts: HOSTS, signal: signal() })).kind).toBe('ok');
    const second = await c.http.fetch(URL_OK, { hosts: HOSTS, signal: signal() });
    expect(second).toMatchObject({ code: 'MEDIA_PRIVATE_ADDRESS' });
    expect(c.lookups()).toBe(2);
    expect(c.calls).toHaveLength(1);
  });

  it('refuses an answer whose socket reports another remote address', async () => {
    const c = client([{ remote: '10.1.1.1' }]);
    const r = await c.http.fetch(URL_OK, { hosts: HOSTS, signal: signal() });
    expect(r).toMatchObject({ code: 'MEDIA_PRIVATE_ADDRESS' });
    expect(c.destroyed()).toBe(1);
    const unknown = client([{ remote: null }]);
    expect(await unknown.http.fetch(URL_OK, { hosts: HOSTS, signal: signal() })).toMatchObject({
      code: 'MEDIA_PRIVATE_ADDRESS',
    });
  });

  it.each([301, 302, 303, 307, 308])('refuses a %i and never requests the Location', async (status) => {
    const c = client([{ status, headers: { location: 'https://static.gorfactory.es/other.jpg' } }]);
    const r = await c.http.fetch(URL_OK, { hosts: HOSTS, signal: signal() });
    expect(r).toMatchObject({ kind: 'failed', code: 'MEDIA_REDIRECT', retryable: false });
    expect(c.calls).toHaveLength(1);
  });

  it('refuses an address outside the exact host list before any lookup', async () => {
    const c = client([{}]);
    const r = await c.http.fetch('https://cdn.gorfactory.es/a.jpg', { hosts: HOSTS, signal: signal() });
    expect(r).toMatchObject({ code: 'MEDIA_URL_REFUSED' });
    expect(c.lookups()).toBe(0);
  });

  it('sends no credential, cookie or referer; there is no way to pass one', () => {
    const h = buildMediaHeaders({ etag: '"e"', last_modified: 'x' });
    expect(Object.keys(h).sort()).toEqual(
      ['Accept', 'Accept-Encoding', 'If-Modified-Since', 'If-None-Match', 'User-Agent'].sort(),
    );
    expect(Object.keys(buildMediaHeaders(null)).sort()).toEqual(['Accept', 'Accept-Encoding', 'User-Agent']);
    expect(h['Accept-Encoding']).toBe('identity');
  });

  it('request options pin the address, keep SNI and default TLS verification', () => {
    const opts = buildMediaRequestOptions({
      url: new URL(URL_OK),
      address: PUBLIC,
      family: 4,
      headers: buildMediaHeaders(null),
      signal: signal(),
      timeouts: { connectMs: 1, headersMs: 1, idleMs: 1 },
    });
    expect(opts.servername).toBe('static.gorfactory.es');
    expect(opts.port).toBe(443);
    expect(opts.agent).toBe(false);
    expect('rejectUnauthorized' in opts).toBe(false);
    const got: unknown[] = [];
    (opts.lookup as unknown as (h: string, o: object, cb: (...a: unknown[]) => void) => void)(
      'static.gorfactory.es',
      {},
      (...a) => got.push(...a),
    );
    expect(got).toEqual([null, PUBLIC, 4]);
  });

  it('caps the declared and the streamed size, and refuses tiny files', async () => {
    const declared = client([{ headers: { 'content-length': String(16 * 1024 * 1024) } }]);
    expect(await declared.http.fetch(URL_OK, { hosts: HOSTS, signal: signal() })).toMatchObject({
      code: 'MEDIA_TOO_LARGE',
    });
    const big = Buffer.alloc(8 * 1024 * 1024);
    const streamed = client([{ body: [jpeg(1024), big, big] }]);
    expect(await streamed.http.fetch(URL_OK, { hosts: HOSTS, signal: signal() })).toMatchObject({
      code: 'MEDIA_TOO_LARGE',
    });
    const tiny = client([{ body: [jpeg(100)] }]);
    expect(await tiny.http.fetch(URL_OK, { hosts: HOSTS, signal: signal() })).toMatchObject({
      code: 'MEDIA_TOO_SMALL',
    });
  });

  it('trusts the bytes, not the Content-Type: GIF and HTML are refused', async () => {
    const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(1000)]);
    const html = Buffer.from(`<html>${'x'.repeat(1000)}</html>`);
    for (const body of [gif, html]) {
      const c = client([{ body: [body], headers: { 'content-type': 'image/jpeg' } }]);
      expect(await c.http.fetch(URL_OK, { hosts: HOSTS, signal: signal() })).toMatchObject({
        code: 'MEDIA_TYPE',
      });
    }
  });

  it('maps 404/410 to gone, 5xx and 429 to retryable failures, 403 to final', async () => {
    const cases: Array<[number, object]> = [
      [404, { kind: 'gone', status: 404 }],
      [410, { kind: 'gone', status: 410 }],
      [500, { kind: 'failed', retryable: true, code: 'MEDIA_FETCH_FAILED' }],
      [429, { kind: 'failed', retryable: true, code: 'MEDIA_RATE_LIMITED' }],
      [403, { kind: 'failed', retryable: false, status: 403 }],
    ];
    for (const [status, expected] of cases) {
      const c = client([{ status }]);
      expect(await c.http.fetch(URL_OK, { hosts: HOSTS, signal: signal() })).toMatchObject(expected);
    }
  });

  it('a 304 answer to a conditional request is not_modified; validators are sent', async () => {
    const c = client([{ status: 304 }]);
    const r = await c.http.fetch(URL_OK, {
      hosts: HOSTS,
      validators: { etag: '"v1"', last_modified: null },
      signal: signal(),
    });
    expect(r.kind).toBe('not_modified');
    expect(c.calls[0].headers['If-None-Match']).toBe('"v1"');
  });

  it('a transport error or the total timeout is a retryable failure', async () => {
    const failing = new MediaHttp({
      lookup: async () => [{ address: PUBLIC, family: 4 }],
      transport: async () => {
        throw new Error('connect timeout');
      },
    });
    expect(await failing.fetch(URL_OK, { hosts: HOSTS, signal: signal() })).toMatchObject({
      kind: 'failed',
      retryable: true,
    });
    const hanging = new MediaHttp({
      lookup: async () => [{ address: PUBLIC, family: 4 }],
      timeouts: { totalMs: 20 },
      transport: (req) =>
        new Promise((_resolve, reject) =>
          req.signal.addEventListener('abort', () => reject(new Error('aborted'))),
        ),
    });
    expect(await hanging.fetch(URL_OK, { hosts: HOSTS, signal: signal() })).toMatchObject({
      kind: 'failed',
      code: 'MEDIA_FETCH_FAILED',
      retryable: true,
    });
  });

  it('the run signal stops a request with an abort error, not a failure', async () => {
    const ctrl = new AbortController();
    const http = new MediaHttp({
      lookup: async () => [{ address: PUBLIC, family: 4 }],
      transport: (req) =>
        new Promise((_resolve, reject) => {
          req.signal.addEventListener('abort', () => reject(new Error('aborted')));
          setTimeout(() => ctrl.abort('shutdown'), 5);
        }),
    });
    await expect(http.fetch(URL_OK, { hosts: HOSTS, signal: ctrl.signal })).rejects.toBeInstanceOf(
      MediaFetchAbortedError,
    );
  });

  it('refuses to work when TLS checks are switched off', async () => {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    const c = client([{}]);
    await expect(c.http.fetch(URL_OK, { hosts: HOSTS, signal: signal() })).rejects.toBeInstanceOf(
      MediaTlsDisabledError,
    );
    expect(c.calls).toHaveLength(0);
  });

  it('sample reads only the first bytes and reports the declared length', async () => {
    const c = client([{ headers: { 'content-length': '450000' }, body: [jpeg(40_000), jpeg(40_000)] }]);
    const r = await c.http.sample(URL_OK, { hosts: HOSTS, maxBytes: 64 * 1024, signal: signal() });
    expect(r).toEqual({ content_length: 450000, bytes_seen: 64 * 1024 });
  });
});

describe('fetchWithRetry (T-U3 retry rules)', () => {
  const ok = { kind: 'ok' as const, bytes: jpeg(), content_type: null, validators: { etag: null, last_modified: null }, ms: 1 };
  const fail = (status: number | null, retryable: boolean, after: number | null = null) => ({
    kind: 'failed' as const,
    code: (status === 429 ? 'MEDIA_RATE_LIMITED' : 'MEDIA_FETCH_FAILED') as 'MEDIA_FETCH_FAILED',
    status,
    retryable,
    retry_after_ms: after,
    ms: 1,
  });
  const fetcherOf = (results: unknown[]) => {
    let i = 0;
    return {
      fetch: jest.fn(async () => results[Math.min(i++, results.length - 1)]),
      sample: jest.fn(),
    } as never;
  };

  it('tries a 5xx at most twice more, waiting 2 s and 8 s', async () => {
    const sleeps: number[] = [];
    const r = await fetchWithRetry(fetcherOf([fail(500, true), fail(503, true), ok]), URL_OK, { hosts: HOSTS, signal: signal() }, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(r.result.kind).toBe('ok');
    expect(r.tries).toBe(3);
    expect(sleeps).toEqual([2000, 8000]);
  });

  it('gives up after two retries', async () => {
    const r = await fetchWithRetry(fetcherOf([fail(500, true)]), URL_OK, { hosts: HOSTS, signal: signal() }, {
      sleep: async () => undefined,
    });
    expect(r.tries).toBe(3);
    expect(r.result.kind).toBe('failed');
  });

  it('never retries 404 or a final refusal', async () => {
    const gone = { kind: 'gone' as const, status: 404 as const, ms: 1 };
    const r1 = await fetchWithRetry(fetcherOf([gone]), URL_OK, { hosts: HOSTS, signal: signal() }, { sleep: async () => undefined });
    expect(r1.tries).toBe(1);
    const r2 = await fetchWithRetry(fetcherOf([fail(403, false)]), URL_OK, { hosts: HOSTS, signal: signal() }, { sleep: async () => undefined });
    expect(r2.tries).toBe(1);
  });

  it('obeys Retry-After up to 120 s and counts the 429 answers', async () => {
    const sleeps: number[] = [];
    const r = await fetchWithRetry(
      fetcherOf([fail(429, true, 30_000), fail(429, true, 120_000), ok]),
      URL_OK,
      { hosts: HOSTS, signal: signal() },
      { sleep: async (ms) => void sleeps.push(ms) },
    );
    expect(sleeps).toEqual([30_000, 120_000]);
    expect(r.rate_limited).toBe(2);
  });

  it('parseRetryAfter reads seconds and dates and caps at 120 s', () => {
    expect(parseRetryAfter('5', 0)).toBe(5000);
    expect(parseRetryAfter('9999', 0)).toBe(120_000);
    expect(parseRetryAfter(new Date(60_000).toUTCString(), 0)).toBe(60_000);
    expect(parseRetryAfter(null, 0)).toBeNull();
    expect(parseRetryAfter('soon', 0)).toBeNull();
  });
});
