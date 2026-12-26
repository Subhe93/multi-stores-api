import type { PrismaService } from '../../prisma/prisma.service';
import type { SearchDirtyPort } from '../ports/product-search.port';
import {
  createResolverLookup,
  parseExternalRevalidateTarget,
  type ExternalPostRequest,
} from './external-revalidate';
import { RevalidationService, SEARCH_CHANGED } from './revalidation.service';

// A store's own website (`checkout_settings.external_revalidate_url`) is told
// to drop its cache whenever the platform drops the store's storefront cache.
// No test here touches the network: the DNS lookup and the transport are the
// injected test seam, and the platform's own POST is a mocked `fetch`.

const URL_OK = 'https://mollstrands.se/api/revalidate';
const PUBLIC_IP = '93.184.216.34';

interface Row {
  slug: string;
  checkout_settings: unknown;
}

describe('RevalidationService: external site endpoint', () => {
  const env = { ...process.env };
  const realFetch = global.fetch;
  let fetchMock: jest.Mock;
  let warn: jest.SpyInstance;
  const warned = () => warn.mock.calls.map((c: unknown[]) => String(c[0]));

  function make(
    rows: Row[] | (() => Promise<Row[]>),
    opts: {
      lookup?: (host: string) => Promise<{ address: string; family: number }[]>;
      transport?: (req: ExternalPostRequest) => Promise<{ status: number }>;
      port?: SearchDirtyPort;
    } = {},
  ) {
    const findMany = jest.fn((_args: unknown) =>
      typeof rows === 'function' ? rows() : Promise.resolve(rows),
    );
    const lookup = jest.fn(
      opts.lookup ??
        (() => Promise.resolve([{ address: PUBLIC_IP, family: 4 }])),
    );
    const transport = jest.fn(
      opts.transport ?? (() => Promise.resolve({ status: 202 })),
    );
    const svc = new RevalidationService(
      { store: { findMany } } as unknown as PrismaService,
      opts.port,
      { lookup, transport },
    );
    warn = jest
      .spyOn((svc as unknown as { logger: { warn(): void } }).logger, 'warn')
      .mockImplementation(() => undefined);
    return { svc, findMany, lookup, transport };
  }

  const store = (slug: string, url: unknown): Row => ({
    slug,
    checkout_settings: {
      external_site_url: 'https://mollstrands.se/',
      external_revalidate_url: url,
    },
  });

  beforeEach(() => {
    jest.useFakeTimers();
    process.env.STOREFRONT_URL = 'http://web.test';
    process.env.REVALIDATE_SECRET = 's3cret';
    fetchMock = jest.fn(() =>
      Promise.resolve({ ok: true, status: 200, statusText: 'OK' }),
    );
    (global as unknown as { fetch: unknown }).fetch = fetchMock;
  });

  afterEach(() => {
    jest.useRealTimers();
    process.env = { ...env };
    global.fetch = realFetch;
  });

  it('off by default: no store names an endpoint, nothing is sent', async () => {
    const { svc, findMany, lookup, transport } = make([]);
    await svc.revalidateStoreBySlug('namez');
    await jest.advanceTimersByTimeAsync(300);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(lookup).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(findMany).toHaveBeenCalledTimes(1);
  });

  it('the endpoint list is read once per window, not once per write', async () => {
    const { svc, findMany, transport } = make([]);
    for (let i = 0; i < 5; i++) {
      await svc.revalidateStoreBySlug(`s${i}`);
      await jest.advanceTimersByTimeAsync(400);
    }
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0][0]).toEqual({
      where: {
        checkout_settings: {
          path: ['external_revalidate_url'],
          string_starts_with: 'https://',
        },
      },
      select: { slug: true, checkout_settings: true },
    });
    // The list expires: the next send after the window reads it again.
    await jest.advanceTimersByTimeAsync(15_000);
    await svc.revalidateStoreBySlug('s0');
    await jest.advanceTimersByTimeAsync(400);
    expect(findMany).toHaveBeenCalledTimes(2);
    expect(transport).not.toHaveBeenCalled();
  });

  it('a set endpoint gets one POST with the JSON body, pinned to the vetted address', async () => {
    const { svc, lookup, transport } = make([store('mollstrands', URL_OK)]);
    await svc.revalidateStoreBySlug('mollstrands');
    expect(transport).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(300);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledWith('mollstrands.se', 8000);
    expect(transport).toHaveBeenCalledTimes(1);
    const req = transport.mock.calls[0][0];
    expect(req.url.href).toBe(URL_OK);
    expect(req.address).toBe(PUBLIC_IP);
    expect(req.family).toBe(4);
    expect(req.body).toBe('{"store":"mollstrands"}');
    expect(req.headers['Content-Type']).toBe('application/json');
    expect(req.headers['Content-Length']).toBe('23');
    // No secret of the platform travels to the client's site.
    expect(JSON.stringify(req.headers)).not.toContain('s3cret');
    expect(Object.keys(req.headers).map((h) => h.toLowerCase())).not.toContain(
      'x-revalidate-secret',
    );
    expect(req.timeoutMs).toBeGreaterThanOrEqual(5000);
    expect(warn).not.toHaveBeenCalled();
  });

  it('only the store that names an endpoint is notified', async () => {
    const { svc, transport } = make([store('mollstrands', URL_OK)]);
    await svc.revalidateStoreBySlug('namez');
    await svc.revalidateTag('legal');
    await jest.advanceTimersByTimeAsync(300);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(transport).not.toHaveBeenCalled();
  });

  it('coalescing: many writes in one debounce window are one POST', async () => {
    const { svc, transport } = make([store('mollstrands', URL_OK)]);
    for (let i = 0; i < 20; i++) await svc.revalidateStoreBySlug('mollstrands');
    await jest.advanceTimersByTimeAsync(300);
    expect(transport).toHaveBeenCalledTimes(1);
    // A later window sends again, once the pause between two POSTs to one
    // site (1 s) is over.
    await svc.revalidateStoreBySlug('mollstrands');
    await jest.advanceTimersByTimeAsync(300);
    expect(transport).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(700);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('at most one POST per second to one site, whatever asks (manual flush included)', async () => {
    const { svc, transport } = make([store('mollstrands', URL_OK)]);
    // The manual flush has no debounce: hammer it for five seconds.
    for (let i = 0; i < 50; i++) {
      await svc.revalidateStoreBySlugNow('mollstrands');
      await jest.advanceTimersByTimeAsync(100);
    }
    // The platform's own storefront is told every time, as before.
    expect(fetchMock).toHaveBeenCalledTimes(50);
    // The site: the first at once, then one per second.
    expect(transport.mock.calls.length).toBeGreaterThanOrEqual(4);
    expect(transport.mock.calls.length).toBeLessThanOrEqual(6);
    // What was asked for during the last pause still goes out, once.
    const before = transport.mock.calls.length;
    await jest.advanceTimersByTimeAsync(5000);
    expect(transport.mock.calls.length - before).toBeLessThanOrEqual(1);
    expect(warn).not.toHaveBeenCalled();
    // A quiet store is not slowed down: the next write goes at once.
    const quiet = transport.mock.calls.length;
    await svc.revalidateStoreBySlugNow('mollstrands');
    await jest.advanceTimersByTimeAsync(0);
    expect(transport).toHaveBeenCalledTimes(quiet + 1);
  });

  it('the pause is per store: another store is not held back', async () => {
    const { svc, transport } = make([
      store('mollstrands', URL_OK),
      store('other', 'https://other.example/api/revalidate'),
    ]);
    await svc.revalidateStoreBySlugNow('mollstrands');
    await svc.revalidateStoreBySlugNow('other');
    await jest.advanceTimersByTimeAsync(0);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('coalescing: sends asked for while one is in flight become one follow-up', async () => {
    let release: (v: { status: number }) => void = () => undefined;
    const { svc, transport } = make([store('mollstrands', URL_OK)], {
      transport: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    });
    await svc.revalidateStoreBySlug('mollstrands');
    await jest.advanceTimersByTimeAsync(300);
    expect(transport).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 3; i++) {
      await svc.revalidateStoreBySlug('mollstrands');
      await jest.advanceTimersByTimeAsync(300);
    }
    expect(transport).toHaveBeenCalledTimes(1);
    release({ status: 202 });
    await jest.advanceTimersByTimeAsync(0);
    // The follow-up waits for the pause between two POSTs to one site.
    expect(transport).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1000);
    expect(transport).toHaveBeenCalledTimes(2);
    release({ status: 202 });
    await jest.advanceTimersByTimeAsync(0);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('a site that never answers does not delay or reject the caller', async () => {
    const { svc, transport } = make([store('mollstrands', URL_OK)], {
      transport: () => new Promise(() => undefined),
    });
    // The scheduling call and the waited manual flush both come back while
    // the site is still silent.
    await expect(
      svc.revalidateStoreBySlug('mollstrands'),
    ).resolves.toBeUndefined();
    await jest.advanceTimersByTimeAsync(300);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    let done = false;
    void svc.revalidateStoreBySlugNow('mollstrands').then(() => {
      done = true;
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(done).toBe(true);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
    // Three attempts of 8 s each, 1 s and 5 s apart, then one warning.
    await jest.advanceTimersByTimeAsync(8000 + 1000 + 8000 + 5000 + 8000);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warned()[0]).toContain('store "mollstrands" (mollstrands.se)');
    expect(warned()[0]).toContain('after 3 attempt(s)');
    expect(warned()[0]).toContain('timeout');
  });

  it('a 5xx answer is retried a bounded number of times, then logged', async () => {
    const { svc, transport } = make([store('mollstrands', URL_OK)], {
      transport: () => Promise.resolve({ status: 503 }),
    });
    await svc.revalidateStoreBySlug('mollstrands');
    await jest.advanceTimersByTimeAsync(300 + 1000 + 5000);
    expect(transport).toHaveBeenCalledTimes(3);
    await jest.advanceTimersByTimeAsync(120_000);
    expect(transport).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warned()[0]).toContain('answered 503');
  });

  it('a 4xx answer is final at once', async () => {
    const { svc, transport } = make([store('mollstrands', URL_OK)], {
      transport: () => Promise.resolve({ status: 404 }),
    });
    await svc.revalidateStoreBySlug('mollstrands');
    await jest.advanceTimersByTimeAsync(10_000);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warned()[0]).toContain('answered 404');
  });

  it('a network error is swallowed and logged without the path or the query', async () => {
    const { svc, transport } = make(
      [store('mollstrands', `${URL_OK}?token=hush`)],
      { transport: () => Promise.reject(new Error('ECONNRESET')) },
    );
    await expect(
      svc.revalidateStoreBySlug('mollstrands'),
    ).resolves.toBeUndefined();
    await jest.advanceTimersByTimeAsync(300 + 1000 + 5000);
    expect(transport).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warned()[0]).toContain('ECONNRESET');
    expect(warned()[0]).toContain('mollstrands.se');
    expect(warned()[0]).not.toContain('hush');
    expect(warned()[0]).not.toContain('/api/revalidate');
  });

  it('a very long failure text is cut in the log', async () => {
    const { svc } = make([store('mollstrands', URL_OK)], {
      transport: () => Promise.reject(new Error('x'.repeat(5000))),
    });
    await svc.revalidateStoreBySlug('mollstrands');
    await jest.advanceTimersByTimeAsync(300 + 1000 + 5000);
    expect(warned()[0].length).toBeLessThan(400);
  });

  it('a redirect is never followed: one attempt, final', async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      const { svc, transport, lookup } = make([store('mollstrands', URL_OK)], {
        transport: () => Promise.resolve({ status }),
      });
      await svc.revalidateStoreBySlug('mollstrands');
      await jest.advanceTimersByTimeAsync(10_000);
      expect(transport).toHaveBeenCalledTimes(1);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warned()[0]).toContain('redirects are not followed');
    }
  });

  it('private, loopback, link-local, CGNAT, multicast and metadata targets are refused', async () => {
    const refused = [
      '127.0.0.1',
      '10.0.0.5',
      '172.16.3.4',
      '192.168.1.10',
      '169.254.169.254',
      '100.64.0.1',
      '224.0.0.1',
      '0.0.0.0',
      '::1',
      '::ffff:10.0.0.1',
      '::ffff:169.254.169.254',
      'fe80::1',
      'fc00::1',
      'fd00:ec2::254',
      'ff02::1',
      '64:ff9b::a00:1',
    ];
    for (const address of refused) {
      const { svc, transport } = make([store('mollstrands', URL_OK)], {
        lookup: () =>
          Promise.resolve([{ address, family: address.includes(':') ? 6 : 4 }]),
      });
      await svc.revalidateStoreBySlug('mollstrands');
      await jest.advanceTimersByTimeAsync(10_000);
      expect([address, transport.mock.calls.length]).toEqual([address, 0]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warned()[0]).toContain('disallowed address');
      expect(warned()[0]).toContain('after 1 attempt(s)');
    }
  });

  it('a host with one private answer among public ones is refused as a whole', async () => {
    const { svc, transport } = make([store('mollstrands', URL_OK)], {
      lookup: () =>
        Promise.resolve([
          { address: PUBLIC_IP, family: 4 },
          { address: '10.0.0.1', family: 4 },
        ]),
    });
    await svc.revalidateStoreBySlug('mollstrands');
    await jest.advanceTimersByTimeAsync(10_000);
    expect(transport).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('a failing DNS lookup is retried, swallowed and logged', async () => {
    const { svc, transport, lookup } = make([store('mollstrands', URL_OK)], {
      lookup: () => Promise.reject(new Error('ENOTFOUND')),
    });
    await svc.revalidateStoreBySlug('mollstrands');
    await jest.advanceTimersByTimeAsync(10_000);
    expect(lookup).toHaveBeenCalledTimes(3);
    expect(transport).not.toHaveBeenCalled();
    expect(warned()[0]).toContain('DNS lookup failed');
  });

  it('a hand-edited row with a bad endpoint is ignored', async () => {
    const { svc, lookup, transport } = make([
      store('a', 'http://mollstrands.se/api/revalidate'),
      store('b', 'https://user:pw@mollstrands.se/api/revalidate'),
      store('c', 'https://127.0.0.1/api/revalidate'),
      store('d', 'https://[::1]/api/revalidate'),
      store('e', 'https://mollstrands.se:8443/api/revalidate'),
      store('f', 'https://localhost/api/revalidate'),
      store('g', 42),
      { slug: 'h', checkout_settings: null },
    ]);
    await svc.revalidateStoreSlugs(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
    await jest.advanceTimersByTimeAsync(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(8);
    expect(lookup).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
  });

  it('a failing read of the endpoint list never breaks the storefront POST', async () => {
    const { svc, findMany, transport } = make(() =>
      Promise.reject(new Error('db down')),
    );
    await expect(
      svc.revalidateStoreBySlug('mollstrands'),
    ).resolves.toBeUndefined();
    await jest.advanceTimersByTimeAsync(300);
    await svc.revalidateStoreBySlug('mollstrands');
    await jest.advanceTimersByTimeAsync(300);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(transport).not.toHaveBeenCalled();
    // Logged once for the (short) retry pause, not once per write.
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warned()[0]).toContain('db down');
  });

  it('a failed read is not kept as "no store": it is read again a few seconds later', async () => {
    let fail = true;
    const { svc, findMany, transport } = make(() =>
      fail
        ? Promise.reject(new Error('db down'))
        : Promise.resolve([store('mollstrands', URL_OK)]),
    );
    await svc.revalidateStoreBySlug('mollstrands');
    await jest.advanceTimersByTimeAsync(300);
    expect(transport).not.toHaveBeenCalled();
    // The database is back: well inside the normal window (15 s) the next
    // write reads the list again and the site is told.
    fail = false;
    await jest.advanceTimersByTimeAsync(3000);
    await svc.revalidateStoreBySlug('mollstrands');
    await jest.advanceTimersByTimeAsync(300);
    expect(findMany).toHaveBeenCalledTimes(2);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('a failed refresh keeps the last good list: the write is still announced', async () => {
    let fail = false;
    const { svc, findMany, transport } = make(() =>
      fail
        ? Promise.reject(new Error('db down'))
        : Promise.resolve([store('mollstrands', URL_OK)]),
    );
    await svc.revalidateStoreBySlug('mollstrands');
    await jest.advanceTimersByTimeAsync(300);
    expect(transport).toHaveBeenCalledTimes(1);
    // The list expires and its refresh fails (a passing database error).
    fail = true;
    await jest.advanceTimersByTimeAsync(15_000);
    await svc.revalidateStoreBySlug('mollstrands');
    await jest.advanceTimersByTimeAsync(300);
    expect(findMany).toHaveBeenCalledTimes(2);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(warned().filter((w) => w.includes('db down'))).toHaveLength(1);
    // And a later good read replaces it.
    fail = false;
    await jest.advanceTimersByTimeAsync(3000);
    await svc.revalidateStoreBySlug('mollstrands');
    await jest.advanceTimersByTimeAsync(300);
    expect(findMany).toHaveBeenCalledTimes(3);
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it('the site is notified even when the platform storefront is not configured', async () => {
    delete process.env.STOREFRONT_URL;
    const { svc, transport } = make([store('mollstrands', URL_OK)]);
    await svc.revalidateStoreBySlug('mollstrands');
    await jest.advanceTimersByTimeAsync(300);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('a saved setting is used by the next send (forgetExternalRevalidateTargets)', async () => {
    const rows: Row[] = [];
    const { svc, findMany, transport } = make(() => Promise.resolve(rows));
    await svc.revalidateStoreBySlug('mollstrands');
    await jest.advanceTimersByTimeAsync(300);
    expect(transport).not.toHaveBeenCalled();
    // The owner saves the endpoint: the stores service drops the list.
    rows.push(store('mollstrands', URL_OK));
    svc.forgetExternalRevalidateTargets();
    await svc.revalidateStoreBySlug('mollstrands');
    await jest.advanceTimersByTimeAsync(300);
    expect(findMany).toHaveBeenCalledTimes(2);
    expect(transport).toHaveBeenCalledTimes(1);
    // Cleared again: nothing more is sent.
    rows.length = 0;
    svc.forgetExternalRevalidateTargets();
    await svc.revalidateStoreBySlug('mollstrands');
    await jest.advanceTimersByTimeAsync(300);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('every entry point reaches the site: by id, by creator, slugs, now, shutdown', async () => {
    const findUnique = jest.fn(() => Promise.resolve({ slug: 'mollstrands' }));
    const { svc, transport } = make([store('mollstrands', URL_OK)]);
    (
      svc as unknown as { prisma: { store: { findUnique: unknown } } }
    ).prisma.store.findUnique = findUnique;
    // Longer than the debounce plus the pause between two POSTs to a site.
    const settle = () => jest.advanceTimersByTimeAsync(1400);
    await svc.revalidateStoreById('s1');
    await settle();
    expect(transport).toHaveBeenCalledTimes(1);
    await svc.revalidateStoreByCreatorId('c1');
    await settle();
    expect(transport).toHaveBeenCalledTimes(2);
    await svc.revalidateStoreSlugs(['mollstrands', 'namez']);
    await settle();
    expect(transport).toHaveBeenCalledTimes(3);
    await svc.revalidateStoreBySlugNow('mollstrands');
    await settle();
    expect(transport).toHaveBeenCalledTimes(4);
    // A send still inside its debounce window at shutdown goes out too.
    await svc.revalidateStoreBySlug('mollstrands');
    await svc.onModuleDestroy();
    await settle();
    expect(transport).toHaveBeenCalledTimes(5);
  });

  it('the search index dirty mark is unchanged next to an endpoint', async () => {
    const port = {
      markStoreDirty: jest.fn(() => Promise.resolve()),
      markStoreSlugDirty: jest.fn((_slug: string) => Promise.resolve()),
      markCreatorDirty: jest.fn(() => Promise.resolve()),
    };
    const { svc, transport } = make([store('mollstrands', URL_OK)], {
      port: port as unknown as SearchDirtyPort,
    });
    // Without the flag: the site is told, the search index is not touched.
    await svc.revalidateStoreBySlug('mollstrands');
    await jest.advanceTimersByTimeAsync(300);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(port.markStoreSlugDirty).not.toHaveBeenCalled();
    // With the flag: one mark per debounce window, one POST to the site.
    await svc.revalidateStoreBySlug('mollstrands', SEARCH_CHANGED);
    await svc.revalidateStoreBySlug('mollstrands', SEARCH_CHANGED);
    await svc.revalidateStoreBySlug('mollstrands');
    await jest.advanceTimersByTimeAsync(1300);
    expect(port.markStoreSlugDirty).toHaveBeenCalledTimes(1);
    expect(port.markStoreSlugDirty).toHaveBeenCalledWith('mollstrands');
    expect(transport).toHaveBeenCalledTimes(2);
  });
});

describe('parseExternalRevalidateTarget (send-time check)', () => {
  it('accepts an https endpoint on a DNS host', () => {
    expect(parseExternalRevalidateTarget(URL_OK)?.href).toBe(URL_OK);
    expect(
      parseExternalRevalidateTarget('https://www.example.se:443/x?y=1')?.href,
    ).toBe('https://www.example.se/x?y=1');
  });

  it('refuses everything else', () => {
    for (const bad of [
      null,
      undefined,
      42,
      '',
      'mollstrands.se/api/revalidate',
      'http://mollstrands.se/api/revalidate',
      'ftp://mollstrands.se/x',
      'https://user@mollstrands.se/x',
      'https://user:pw@mollstrands.se/x',
      'https://mollstrands.se:8443/x',
      'https://127.0.0.1/x',
      'https://169.254.169.254/latest/meta-data',
      'https://2130706433/x',
      'https://0x7f.1/x',
      'https://[::1]/x',
      'https://[::ffff:127.0.0.1]/x',
      'https://localhost/x',
      'https://intranet/x',
      'https://mollstrands.se/a b',
      'https://mollstrands.se/\\evil',
      `https://mollstrands.se/${'a'.repeat(500)}`,
    ])
      expect([bad, parseExternalRevalidateTarget(bad)]).toEqual([bad, null]);
  });
});

describe('createResolverLookup (default DNS lookup, no thread pool)', () => {
  function fake(over: {
    v4?: () => Promise<string[]>;
    v6?: () => Promise<string[]>;
  }) {
    const cancel = jest.fn();
    const options: { timeout: number; tries: number }[] = [];
    const lookup = createResolverLookup((o) => {
      options.push(o);
      return {
        resolve4: over.v4 ?? (() => Promise.resolve([])),
        resolve6: over.v6 ?? (() => Promise.resolve([])),
        cancel,
      };
    });
    return { lookup, cancel, options };
  }
  const coded = (code: string) =>
    Object.assign(new Error(`query ${code} secret-host.example`), { code });

  afterEach(() => jest.useRealTimers());

  it('answers A before AAAA, each with its family', async () => {
    const { lookup, cancel, options } = fake({
      v4: () => Promise.resolve(['93.184.216.34']),
      v6: () => Promise.resolve(['2606:2800:220:1::1']),
    });
    await expect(lookup('mollstrands.se', 8000)).resolves.toEqual([
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1::1', family: 6 },
    ]);
    expect(cancel).not.toHaveBeenCalled();
    // A bounded resolver: few tries, each well inside the budget.
    expect(options[0].tries).toBeLessThanOrEqual(2);
    expect(options[0].timeout * options[0].tries).toBeLessThan(8000);
  });

  it('one family without records is fine', async () => {
    const { lookup } = fake({
      v4: () => Promise.resolve(['93.184.216.34']),
      v6: () => Promise.reject(coded('ENODATA')),
    });
    await expect(lookup('mollstrands.se', 8000)).resolves.toEqual([
      { address: '93.184.216.34', family: 4 },
    ]);
  });

  it('no address at all rejects with the bare error code', async () => {
    const { lookup } = fake({
      v4: () => Promise.reject(coded('ENOTFOUND')),
      v6: () => Promise.reject(coded('ENOTFOUND')),
    });
    await expect(lookup('nope.example', 8000)).rejects.toThrow(/^ENOTFOUND$/);
  });

  it('name servers that never answer: the query is cancelled when the budget ends', async () => {
    jest.useFakeTimers();
    let rejectV4: (e: Error) => void = () => undefined;
    let rejectV6: (e: Error) => void = () => undefined;
    const { lookup, cancel } = fake({
      v4: () => new Promise((_r, reject) => (rejectV4 = reject)),
      v6: () => new Promise((_r, reject) => (rejectV6 = reject)),
    });
    // As the real resolver does: cancel() rejects what is outstanding.
    cancel.mockImplementation(() => {
      rejectV4(coded('ECANCELLED'));
      rejectV6(coded('ECANCELLED'));
    });
    const outcome = lookup('dead-dns.example', 8000).then(
      () => 'resolved',
      (e: Error) => e.message,
    );
    await jest.advanceTimersByTimeAsync(7999);
    expect(cancel).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(cancel).toHaveBeenCalledTimes(1);
    await expect(outcome).resolves.toBe('ECANCELLED');
    expect(jest.getTimerCount()).toBe(0);
  });
});
