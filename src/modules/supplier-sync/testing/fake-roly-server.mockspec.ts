/*
 * In-process fake of the Roly / Gorfactory API for specs (design 7.2). It
 * listens on 127.0.0.1 on a random port, serves the SYNTHETIC fixtures and
 * scripted faults, counts calls and records request headers and bodies.
 *
 * Nothing here can reach the real supplier: the transport below connects to
 * 127.0.0.1 only, and `installNetworkGuard` makes every real DNS lookup and
 * every https request throw.
 */
import type * as dns from 'dns';
import * as http from 'http';
import type * as https from 'https';
import { readFileSync, readdirSync } from 'fs';
import { isIP } from 'net';
import { join } from 'path';
import { gzipSync } from 'zlib';
import {
  supplierHttpFactoryWith,
  type SupplierHttpFactory,
} from '../connectors/connector-registry';
import type {
  SupplierDnsLookup,
  SupplierTransport,
} from '../connectors/supplier-http';

export const FIXTURE_DIR = join(
  __dirname,
  '..',
  'connectors',
  'roly',
  '__fixtures__',
  'synthetic',
);

export function fixtureFiles(): string[] {
  return readdirSync(FIXTURE_DIR).sort();
}

export function readFixtureText(name: string): string {
  return readFileSync(join(FIXTURE_DIR, name), 'utf8');
}

export function readFixture<T = unknown>(name: string): T {
  return JSON.parse(readFixtureText(name)) as T;
}

export interface FixtureManifest {
  synthetic: boolean;
  notice: string;
  built_from: string;
  date: string;
  outlet_only_models: string[];
  outlet_only_skus: string[];
  never_returned_models: string[];
  expected: Record<string, number> & { unknown_fields: string[] };
}

export const manifest = (): FixtureManifest =>
  readFixture<FixtureManifest>('MANIFEST.json');

type Row = Record<string, unknown>;
interface DetailsBody {
  models: Row[];
  products: Row[];
  categories: Row[];
}

export interface RecordedCall {
  key: string;
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
  status: number;
}

/** One scripted answer of an endpoint; consumed in order. */
export interface Fault {
  status?: number;
  headers?: Record<string, string>;
  /** Raw body text (default: a small JSON object). */
  body?: string;
  /** Wait before answering. */
  delayMs?: number;
  /** Answer normally but gzip the body. */
  gzip?: boolean;
  /** Fall through to the normal answer after the delay. */
  passThrough?: boolean;
}

export const FAKE_USER = 'synthetic-api-user@example.test';
export const FAKE_PASSWORD = 'synthetic pass+word&1%';

export class FakeRoly {
  readonly calls: RecordedCall[] = [];
  private readonly faults = new Map<string, Fault[]>();
  private readonly validTokens = new Set<string>();
  private issued = 0;
  private server: http.Server | null = null;
  port = 0;

  username = FAKE_USER;
  password = FAKE_PASSWORD;
  /** Models the supplier no longer lists or returns. */
  readonly removedModels = new Set<string>();
  /** sku -> PRICE the supplier now sends. */
  readonly priceOverride = new Map<string, unknown>();
  /** Skus the stock call leaves out. */
  readonly stockMissing = new Set<string>();
  /** When set, every details answer is this body. */
  detailsOverride: unknown = undefined;

  private readonly outletModels: Set<string>;
  private readonly outletSkus: Set<string>;
  private readonly details: Record<string, DetailsBody> = {};

  constructor() {
    const m = manifest();
    this.outletModels = new Set(m.outlet_only_models);
    this.outletSkus = new Set(m.outlet_only_skus);
    for (const lang of ['en-GB', 'nb-NO']) {
      const merged: DetailsBody = { models: [], products: [], categories: [] };
      for (const n of [1, 2]) {
        const part = readFixture<DetailsBody>(
          `details-${n}.${lang}.synthetic.json`,
        );
        merged.models.push(...part.models);
        merged.products.push(...part.products);
        merged.categories.push(...part.categories);
      }
      this.details[lang] = merged;
    }
  }

  // -- Scripting -------------------------------------------------------------

  /** Queues answers for an endpoint key such as 'POST model'. */
  script(key: string, ...faults: Fault[]): this {
    this.faults.set(key, [...(this.faults.get(key) ?? []), ...faults]);
    return this;
  }

  /** Every token issued so far stops working (expiry mid-run). */
  expireTokens(): void {
    this.validTokens.clear();
  }

  count(key?: string): number {
    return key
      ? this.calls.filter((c) => c.key === key).length
      : this.calls.length;
  }

  reset(): void {
    this.calls.length = 0;
    this.faults.clear();
  }

  // -- Server ----------------------------------------------------------------

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        void this.handle(req, res, Buffer.concat(chunks).toString('utf8'));
      });
    });
    await new Promise<void>((resolve) =>
      this.server!.listen(0, '127.0.0.1', resolve),
    );
    const addr = this.server.address();
    this.port = typeof addr === 'object' && addr ? addr.port : 0;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private async handle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: string,
  ): Promise<void> {
    const method = req.method ?? 'GET';
    const path = (req.url ?? '/').split('?')[0];
    const key = `${method} ${path.replace(/^\/api\//, '')}`;
    const record: RecordedCall = {
      key,
      method,
      path,
      headers: req.headers,
      body,
      status: 0,
    };
    this.calls.push(record);
    const send = (
      status: number,
      payload: string,
      headers: Record<string, string> = {},
      gzip = false,
    ) => {
      record.status = status;
      const data = gzip ? gzipSync(Buffer.from(payload)) : Buffer.from(payload);
      res.writeHead(status, {
        'content-type': 'application/json',
        ...(gzip ? { 'content-encoding': 'gzip' } : {}),
        ...headers,
      });
      res.end(data);
    };
    const json = (status: number, obj: unknown, gzip = false) =>
      send(status, JSON.stringify(obj), {}, gzip);

    const fault = this.faults.get(key)?.shift();
    if (fault?.delayMs) {
      await new Promise((r) => setTimeout(r, fault.delayMs));
      if (res.destroyed) return;
    }
    if (fault && !fault.passThrough && !fault.gzip) {
      send(
        fault.status ?? 200,
        fault.body ?? '{"Message":"synthetic fault"}',
        fault.headers ?? {},
      );
      return;
    }
    const gzip = fault?.gzip === true;

    if (key === 'POST token') {
      const form = new URLSearchParams(body);
      if (
        form.get('grant_type') !== 'password' ||
        form.get('username') !== this.username ||
        form.get('password') !== this.password
      ) {
        // Like a real OAuth server, the error echoes the user name.
        json(400, {
          error: 'invalid_grant',
          error_description: `The user ${form.get('username')} is not valid`,
        });
        return;
      }
      this.issued += 1;
      const token = `SYNTHETIC-TOKEN-${String(this.issued).padStart(4, '0')}-not-a-real-token`;
      this.validTokens.add(token);
      json(200, {
        ...readFixture<Row>('token.synthetic.json'),
        access_token: token,
      });
      return;
    }

    const auth = String(req.headers.authorization ?? '');
    if (!auth.startsWith('Bearer ') || !this.validTokens.has(auth.slice(7))) {
      json(401, { Message: 'Authorization has been denied for this request.' });
      return;
    }

    if (key === 'GET model') {
      const list = readFixture<{ data: Row[] }>('model-list.synthetic.json');
      json(
        200,
        {
          data: list.data.filter(
            (r) => !this.removedModels.has(String(r.CODE)),
          ),
        },
        gzip,
      );
      return;
    }
    if (key === 'GET categories') {
      const lang = String(req.headers.lang ?? 'en-GB');
      const file =
        lang === 'nb-NO'
          ? 'categories.nb-NO.synthetic.json'
          : 'categories.en-GB.synthetic.json';
      json(200, readFixture(file), gzip);
      return;
    }
    if (key === 'POST model') {
      if (this.detailsOverride !== undefined) {
        json(200, this.detailsOverride, gzip);
        return;
      }
      const ask = JSON.parse(body) as {
        ids: string;
        lang: string;
        include_outlet: boolean;
      };
      const ids = new Set(String(ask.ids).split(','));
      // An unknown language falls back to English, as the real API seems to.
      const source = this.details[ask.lang] ?? this.details['en-GB'];
      const withOutlet = ask.include_outlet === true;
      const keepModel = (code: string) =>
        ids.has(code) &&
        !this.removedModels.has(code) &&
        (withOutlet || !this.outletModels.has(code));
      json(
        200,
        {
          models: source.models.filter((m) => keepModel(String(m.SKU))),
          products: source.products
            .filter(
              (p) =>
                (keepModel(String(p.PARENT_SKU)) ||
                  (ids.has('SYN0001') && String(p.PARENT_SKU) === 'SYN9999')) &&
                (withOutlet || !this.outletSkus.has(String(p.CHILD_SKU))),
            )
            .map((p) =>
              this.priceOverride.has(String(p.CHILD_SKU))
                ? { ...p, PRICE: this.priceOverride.get(String(p.CHILD_SKU)) }
                : p,
            ),
          categories: source.categories.filter((c) =>
            keepModel(String(c.MODEL)),
          ),
        },
        gzip,
      );
      return;
    }
    if (key === 'POST stock') {
      const ask = JSON.parse(body) as { ids: string };
      const ids = new Set(String(ask.ids).split(','));
      const stock = readFixture<{ products: Row[] }>('stock.synthetic.json');
      json(
        200,
        {
          products: stock.products.filter(
            (p) =>
              ids.has(String(p.PRODUCT)) &&
              !this.stockMissing.has(String(p.PRODUCT)),
          ),
        },
        gzip,
      );
      return;
    }
    json(404, { Message: 'synthetic: no such route' });
  }

  // -- Client side -----------------------------------------------------------

  /**
   * Transport of SupplierHttp for specs: plain http to 127.0.0.1 on the
   * fake's port, whatever host the (https) URL names.
   */
  readonly transport: SupplierTransport = (req) =>
    new Promise((resolve, reject) => {
      const r = http.request({
        host: '127.0.0.1',
        port: this.port,
        method: req.method,
        path: req.url.pathname,
        headers: { ...req.headers, host: req.url.hostname },
        agent: false,
        signal: req.signal,
      });
      const timer = setTimeout(
        () => r.destroy(new Error('headers timeout')),
        req.timeouts.headersMs,
      );
      r.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      r.on('response', (res) => {
        clearTimeout(timer);
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: res,
          destroy: () => res.destroy(),
        });
      });
      r.end(req.body);
    });

  /** DNS answer for the supplier host in specs: the loopback address. */
  readonly lookup: SupplierDnsLookup = () =>
    Promise.resolve([{ address: '127.0.0.1', family: 4 }]);

  /** HTTP factory for services: the allow-list stays, only the wire is local. */
  httpFactory(): SupplierHttpFactory {
    return supplierHttpFactoryWith({
      transport: this.transport,
      lookup: this.lookup,
      // Test-only constructor option; production code never passes it.
      allowPrivate: true,
    });
  }
}

/**
 * Safety net of the supplier specs: any real DNS lookup or https request
 * throws, so a test can never reach apiext.gorfactory.es (or anything else).
 */
export function installNetworkGuard(): void {
  const blocked = (what: string) => () => {
    throw new Error(`NETWORK GUARD: ${what} was called in a supplier spec`);
  };
  // The real CommonJS module objects: a namespace import only exposes
  // read-only getters, which cannot be spied on.
  /* eslint-disable @typescript-eslint/no-require-imports */
  const httpsModule = require('https') as typeof https;
  const dnsModule = require('dns') as typeof dns;
  /* eslint-enable @typescript-eslint/no-require-imports */
  jest
    .spyOn(httpsModule, 'request')
    .mockImplementation(blocked('https.request'));
  jest.spyOn(httpsModule, 'get').mockImplementation(blocked('https.get'));
  // Node resolves the literal 127.0.0.1 of the fake server through
  // dns.lookup as well; an IP literal never leaves the machine, a name does.
  const realLookup = dnsModule.lookup.bind(dnsModule) as (
    ...args: unknown[]
  ) => unknown;
  jest.spyOn(dnsModule, 'lookup').mockImplementation(((
    host: string,
    ...rest: unknown[]
  ) => {
    if (isIP(host)) return realLookup(host, ...rest);
    throw new Error(
      'NETWORK GUARD: dns.lookup of a host name was called in a supplier spec',
    );
  }) as unknown as typeof dns.lookup);
  jest
    .spyOn(dnsModule.promises, 'lookup')
    .mockImplementation(blocked('dns.promises.lookup'));
}
