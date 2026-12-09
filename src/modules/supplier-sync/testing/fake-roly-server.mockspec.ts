/*
 * In-process fake of the supplier's client API "WSCLIENTS" for specs
 * (WSCLIENTS-CONNECTOR-DESIGN.md, section 5.3). It listens on 127.0.0.1 on
 * a random port, serves the six read calls of the connector from the
 * DOCUMENTED fixtures and scripted faults, counts calls and records query
 * strings, request headers and form bodies.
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
  httpPolicyOf,
  type SupplierHttpFactory,
} from '../connectors/connector-registry';
import { ROLY_CALLS } from '../connectors/roly/roly.calls';
import {
  SupplierHttp,
  type SupplierDnsLookup,
  type SupplierHttpDeps,
  type SupplierTransport,
} from '../connectors/supplier-http';

export const FIXTURE_DIR = join(
  __dirname,
  '..',
  'connectors',
  'roly',
  '__fixtures__',
  'documented',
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
  source: string;
  notice: string;
  built_from: { swagger: string[]; schemas: string[]; manual: string };
  assumed: Record<string, string>;
  date: string;
  langs: string[];
  cases: {
    mixed_children_model: string;
    field_varies_model: string;
    semicolon_list_model: string;
    colour_data_model: string;
    itemcode_composition_model: string;
    outlet_only_model: string;
    outlet_partial_model: string;
    flag_unparsed_model: string;
    foreign_images_model: string;
    no_image_model: string;
    unknown_category_model: string;
    unknown_category_id: string;
    empty_title_model: string;
    hostile_text_model: string;
    measures_text_model: string;
    uncatalog_model: string;
    novelty_model: string;
    duplicate_row_model: string;
    no_discount_family: string;
    zero_price_sku: string;
    non_eur_sku: string;
    unparsed_price_sku: string;
    pvp_mismatch_sku: string;
    no_price_row_skus: string[];
    price_row_without_variant: string;
    stamina_fixed_models: string[];
    stock_row_without_variant: string;
    never_returned_model_id: string;
    duplicate_list_id: string;
  };
  outlet_only_models: string[];
  outlet_skus: string[];
  expected: {
    listed_roly: number;
    listed_stamina: number;
    listed_distinct: number;
    list_duplicates: number;
    not_returned: number;
    models: number;
    models_roly: number;
    models_stamina: number;
    catalog_rows: number;
    variants: number;
    duplicate_rows: number;
    outlet_models: number;
    outlet_variants: number;
    variants_without_outlet: number;
    categories_roly: number;
    categories_stamina: number;
    price_rows: number;
    price_rows_range: number;
    price_rows_outlet: number;
    variants_without_price_row: number;
    stock_rows: Record<string, number>;
    variants_in_no_warehouse: number;
    catalog_fields: number;
  };
}

export const manifest = (): FixtureManifest =>
  readFixture<FixtureManifest>('MANIFEST.json');

type Row = Record<string, unknown>;

export type FakeCallKey = (typeof ROLY_CALLS)[keyof typeof ROLY_CALLS]['key'];

export interface RecordedCall {
  /** Key of the connector's call list, e.g. 'GET catalog'; else method + path. */
  key: string;
  method: string;
  path: string;
  /** Query parameters as sent (a repeated name keeps its last value). */
  query: Record<string, string>;
  /** The raw query string. */
  search: string;
  headers: http.IncomingHttpHeaders;
  body: string;
  /** Fields of a form body (multipart or urlencoded); null without one. */
  form: Record<string, string> | null;
  /** 'multipart' | 'urlencoded' | null. */
  formEncoding: 'multipart' | 'urlencoded' | null;
  status: number;
}

/** One scripted answer of a call; consumed in order. */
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

export const FAKE_USER = 'synthetic-extranet-user@example.test';
export const FAKE_PASSWORD = 'synthetic pass+word&1%';
/** Marker inside every token of the fake: never a real signature. */
export const FAKE_TOKEN_MARK = 'FAKE-SIGNATURE-not-a-real-token';

const BRANDS = ['roly', 'stamina', 'roly_stamina'];
const TREE_BRANDS = ['roly', 'stamina'];
const WAREHOUSES = ['2010', '2020', '2030', '2040'];

const b64url = (v: unknown) =>
  Buffer.from(JSON.stringify(v)).toString('base64url');

/** Fields of a multipart/form-data or urlencoded body. */
function parseForm(
  contentType: string,
  body: string,
): {
  form: Record<string, string>;
  encoding: 'multipart' | 'urlencoded';
} | null {
  const boundary = /^multipart\/form-data;\s*boundary=(.+)$/i.exec(contentType);
  if (boundary) {
    const form: Record<string, string> = {};
    for (const part of body.split(`--${boundary[1]}`)) {
      const m =
        /^\r\nContent-Disposition: form-data; name="([^"]+)"\r\n\r\n([\s\S]*)\r\n$/.exec(
          part,
        );
      if (m) form[m[1]] = m[2];
    }
    return { form, encoding: 'multipart' };
  }
  if (/^application\/x-www-form-urlencoded/i.test(contentType)) {
    return {
      form: Object.fromEntries(new URLSearchParams(body)),
      encoding: 'urlencoded',
    };
  }
  return null;
}

/**
 * Other answers for the fake than the documented fixture files: the same
 * calls and checks, another catalogue. Used by the apply end-to-end spec to
 * serve the invented 30-model pilot (testing/pilot-30).
 */
export interface FakeRolySource {
  /** Language -> catalogue rows. An unknown language answers the first one. */
  catalog: Record<string, Row[]>;
  /** Brand -> model ids of its list. */
  modelIds: { roly: string[]; stamina: string[] };
  /** The category tree answer of a brand in a language. */
  tree(brand: string, lang: string): unknown;
  /** Rows of the price list call (may be empty: no variant gets a price). */
  pricelist: Row[];
}

export class FakeRoly {
  readonly calls: RecordedCall[] = [];
  /** `host:port` of every request the client put on the wire. */
  readonly wire: string[] = [];
  private readonly faults = new Map<string, Fault[]>();
  private readonly validTokens = new Set<string>();
  private issued = 0;
  private server: http.Server | null = null;
  port = 0;

  username = FAKE_USER;
  password = FAKE_PASSWORD;
  /** Lifetime written into the `exp` claim of a token (the manual: 24 h). */
  tokenTtlSeconds = 24 * 3600;
  /** Clock of the `exp` claim (epoch ms). */
  now: () => number = Date.now;
  /** Issue tokens without an `exp` claim. */
  noExpClaim = false;
  /** Model ids the supplier no longer lists or returns. */
  readonly removedModels = new Set<string>();
  /** Item code -> fields the price list now sends for it. */
  readonly priceOverride = new Map<string, Row>();
  /** Item codes the stock call leaves out. */
  readonly stockMissing = new Set<string>();
  /** When set, every catalogue answer is this body. */
  catalogOverride: unknown = undefined;
  /** The whole-brand answer comes with the rows of the models interleaved. */
  interleaveCatalog = false;

  private readonly catalog: Record<string, Row[]> = {};
  private readonly modelIds: Record<string, string[]>;
  private readonly brandOfSku = new Map<string, string>();

  constructor(private readonly source?: FakeRolySource) {
    if (source) {
      Object.assign(this.catalog, source.catalog);
      this.catalog['en-GB'] ??= Object.values(source.catalog)[0] ?? [];
      this.modelIds = source.modelIds;
    } else {
      for (const lang of manifest().langs) {
        this.catalog[lang] = readFixture<{ item: Row[] }>(
          `catalog.${lang}.documented.json`,
        ).item;
      }
      this.modelIds = {
        roly: readFixture<string[]>('models.roly.documented.json'),
        stamina: readFixture<string[]>('models.stamina.documented.json'),
      };
    }
    for (const row of this.catalog['en-GB']) {
      this.brandOfSku.set(String(row.itemcode), String(row.originalbrand));
    }
  }

  // -- Scripting -------------------------------------------------------------

  /** Queues answers for a call key such as 'GET catalog'. */
  script(key: FakeCallKey, ...faults: Fault[]): this {
    this.faults.set(key, [...(this.faults.get(key) ?? []), ...faults]);
    return this;
  }

  /** Every token issued so far stops working (expiry mid-run). */
  expireTokens(): void {
    this.validTokens.clear();
  }

  count(key?: FakeCallKey): number {
    return key
      ? this.calls.filter((c) => c.key === key).length
      : this.calls.length;
  }

  callsOf(key: FakeCallKey): RecordedCall[] {
    return this.calls.filter((c) => c.key === key);
  }

  reset(): void {
    this.calls.length = 0;
    this.wire.length = 0;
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

  private brandMatches(asked: string, own: string | undefined): boolean {
    return asked === 'roly_stamina' ? true : own === asked;
  }

  private async handle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: string,
  ): Promise<void> {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://fake.invalid');
    const path = url.pathname;
    const spec = Object.values(ROLY_CALLS).find(
      (c) => c.method === method && c.path === path,
    );
    const key = spec?.key ?? `${method} ${path}`;
    const parsed = parseForm(String(req.headers['content-type'] ?? ''), body);
    const record: RecordedCall = {
      key,
      method,
      path,
      query: Object.fromEntries(url.searchParams),
      search: url.search,
      headers: req.headers,
      body,
      form: parsed?.form ?? null,
      formEncoding: parsed?.encoding ?? null,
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
        fault.body ?? '{"message":"synthetic fault"}',
        fault.headers ?? {},
      );
      return;
    }
    const gzip = fault?.gzip === true;
    const query = record.query;
    const form = record.form ?? {};

    if (key === ROLY_CALLS.login.key) {
      if (
        !record.form ||
        form.username !== this.username ||
        form.password !== this.password
      ) {
        // Like a real server may do, the error echoes the user name.
        json(400, {
          message: `Access denied for the user ${form.username ?? '(none)'}`,
        });
        return;
      }
      this.issued += 1;
      const claims: Row = { sub: 'synthetic', jti: this.issued };
      if (!this.noExpClaim) {
        claims.exp = Math.floor(this.now() / 1000) + this.tokenTtlSeconds;
      }
      const token = `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url(claims)}.${FAKE_TOKEN_MARK}-${String(this.issued).padStart(4, '0')}`;
      this.validTokens.add(token);
      json(200, { token });
      return;
    }

    const auth = String(req.headers.authorization ?? '');
    if (!auth.startsWith('Bearer ') || !this.validTokens.has(auth.slice(7))) {
      json(401, { message: 'Authorization has been denied for this request.' });
      return;
    }

    if (key === ROLY_CALLS.models.key) {
      if (!BRANDS.includes(query.brand)) {
        json(400, { message: 'Incorrect parameter' });
        return;
      }
      const ids =
        query.brand === 'roly_stamina'
          ? [...this.modelIds.roly, ...this.modelIds.stamina]
          : this.modelIds[query.brand];
      json(
        200,
        ids.filter((id) => !this.removedModels.has(id)),
        gzip,
      );
      return;
    }
    if (key === ROLY_CALLS.catalog.key) {
      if (this.catalogOverride !== undefined) {
        json(200, this.catalogOverride, gzip);
        return;
      }
      if (
        !BRANDS.includes(query.brand) ||
        !/^[a-z]{2}-[A-Z]{2}$/.test(query.lang ?? '')
      ) {
        json(400, { message: 'Incorrect parameter' });
        return;
      }
      // An unknown language falls back to English (an assumption of the fake).
      const source = this.catalog[query.lang] ?? this.catalog['en-GB'];
      const ids =
        query.modelList === undefined
          ? null
          : new Set(query.modelList.split(';'));
      let rows = source.filter(
        (r) =>
          this.brandMatches(query.brand, String(r.originalbrand)) &&
          !this.removedModels.has(String(r.modelid)) &&
          (ids === null || ids.has(String(r.modelid))),
      );
      if (this.interleaveCatalog) {
        // Even rows first, then the odd ones: a model comes back later.
        rows = [
          ...rows.filter((_r, i) => i % 2 === 0),
          ...rows.filter((_r, i) => i % 2 === 1),
        ];
      }
      json(200, { item: rows }, gzip);
      return;
    }
    if (key === ROLY_CALLS.tree.key) {
      // The manual lists no combined brand for this call.
      if (!TREE_BRANDS.includes(query.brand)) {
        json(400, { message: 'Incorrect parameter' });
        return;
      }
      const lang = Object.hasOwn(this.catalog, query.lang ?? '')
        ? query.lang
        : 'en-GB';
      json(
        200,
        this.source
          ? this.source.tree(query.brand, lang)
          : readFixture(`tree.${query.brand}.${lang}.documented.json`),
        gzip,
      );
      return;
    }
    if (key === ROLY_CALLS.pricelist.key) {
      const mode = form.includeoutlet ?? '0';
      if (!BRANDS.includes(form.brand) || !['0', '1', '2'].includes(mode)) {
        json(400, { message: 'Incorrect parameter' });
        return;
      }
      const rows = (
        this.source?.pricelist ??
        readFixture<Row[]>('pricelist.documented.json')
      )
        .filter((p) => {
          const sku = String(p.Productcode);
          const outlet = String(p.Outlet) === '1';
          return (
            this.brandMatches(form.brand, this.brandOfSku.get(sku) ?? 'roly') &&
            (mode === '1' || (mode === '2' ? outlet : !outlet))
          );
        })
        .map((p) => {
          const patch = this.priceOverride.get(String(p.Productcode));
          return patch ? { ...p, ...patch } : p;
        });
      // The envelope the probe of 2026-12-09 saw.
      json(200, { pricelist: rows }, gzip);
      return;
    }
    if (key === ROLY_CALLS.stock.key) {
      if (!BRANDS.includes(form.brand) || !WAREHOUSES.includes(form.whscode)) {
        json(400, { message: 'Incorrect parameter' });
        return;
      }
      json(
        200,
        // The envelope the probe of 2026-12-09 saw.
        {
          stock: readFixture<Row[]>(
            `stock.${form.whscode}.documented.json`,
          ).filter(
            (r) =>
              this.brandMatches(form.brand, String(r.brand)) &&
              !this.stockMissing.has(String(r.sku)),
          ),
        },
        gzip,
      );
      return;
    }
    json(404, { message: 'synthetic: no such route' });
  }

  // -- Client side -----------------------------------------------------------

  /**
   * Transport of SupplierHttp for specs: plain http to 127.0.0.1 on the
   * fake's port, whatever host and port the (https) URL names. The host and
   * port asked for are recorded in `wire`.
   */
  readonly transport: SupplierTransport = (req) =>
    new Promise((resolve, reject) => {
      this.wire.push(`${req.url.hostname}:${req.url.port || '443'}`);
      const r = http.request({
        host: '127.0.0.1',
        port: this.port,
        method: req.method,
        path: req.url.pathname + req.url.search,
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
    // Built here, in test code: production code has no factory that takes
    // injected dependencies (and so none that could pass `allowPrivate`).
    const deps: SupplierHttpDeps = {
      transport: this.transport,
      lookup: this.lookup,
      // Test-only constructor option; production code never passes it.
      allowPrivate: true,
    };
    return (connector, environment) =>
      new SupplierHttp(httpPolicyOf(connector, environment), deps);
  }
}

/**
 * Safety net of the supplier specs: any real DNS lookup or https request
 * throws, so a test can never reach a gorfactory host (or anything else).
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
