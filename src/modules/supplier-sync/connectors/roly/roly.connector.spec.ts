import {
  FAKE_PASSWORD,
  FAKE_TOKEN_MARK,
  FAKE_USER,
  FakeRoly,
  installNetworkGuard,
  manifest,
  readFixture,
  readFixtureText,
} from '../../testing/fake-roly-server.mockspec';
import {
  buildTestContext,
  expectNoSecrets,
  fakeCreds,
} from '../../testing/supplier-harness.mockspec';
import { httpPolicyOf } from '../connector-registry';
import type {
  NormalizedPrice,
  NormalizedStock,
  StreamedModel,
} from '../supplier-connector';
import { SupplierError, SupplierShapeError } from '../supplier-errors';
import { SupplierHttp } from '../supplier-http';
import {
  CATALOG_BATCH_MAX_BYTES,
  CATALOG_BATCH_TIMEOUT_MS,
  ROLY_CALLS,
  ROLY_HOSTS,
} from './roly.calls';
import { jwtExpiry, RolyConnector } from './roly.connector';

async function errorOf(p: Promise<unknown>): Promise<SupplierError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof SupplierError) return e;
    throw e;
  }
  throw new Error('expected a SupplierError');
}

type Row = Record<string, unknown>;

const DEV_HOST = 'devclientsws.gorfactory.es';
const PROD_HOST = 'clientsws.gorfactory.es';

describe('RolyConnector on the fake supplier (documented fixtures)', () => {
  const fake = new FakeRoly();
  const m = manifest();
  const expected = m.expected;
  const cases = m.cases;

  beforeAll(async () => {
    installNetworkGuard();
    await fake.start();
  });
  afterAll(async () => {
    await fake.stop();
    jest.restoreAllMocks();
  });
  beforeEach(() => {
    fake.reset();
    fake.catalogOverride = undefined;
    fake.interleaveCatalog = false;
    fake.username = FAKE_USER;
    fake.password = FAKE_PASSWORD;
    fake.tokenTtlSeconds = 24 * 3600;
    fake.noExpClaim = false;
    fake.now = Date.now;
    fake.removedModels.clear();
    fake.priceOverride.clear();
    fake.stockMissing.clear();
  });

  it('declares its hosts, environments, calls and capabilities', () => {
    const c = new RolyConnector();
    const caps = c.capabilities();
    expect(ROLY_HOSTS).toEqual({
      production: `${PROD_HOST}:2096`,
      development: `${DEV_HOST}:2096`,
    });
    expect(caps.hostByEnvironment).toEqual(ROLY_HOSTS);
    expect(caps.environments).toEqual(['production', 'development']);
    // The test system first; only the real one may feed shop tables.
    expect(caps.defaultEnvironment).toBe('development');
    expect(caps.writeEnvironments).toEqual(['production']);
    expect(caps.mediaHostSuffixes).toEqual(['.gorfactory.es']);
    expect(caps.brands).toEqual(['roly', 'stamina', 'roly_stamina']);
    expect(caps.defaultBrand).toBe('roly_stamina');
    expect(caps.warehouses).toEqual(['2010', '2020', '2030', '2040']);
    expect(caps.defaultWarehouses).toEqual(['2010']);
    expect(caps.stockMode).toBe('warehouse');
    expect(caps.hasPriceList).toBe(true);
    expect(caps.languages).toHaveLength(22);
    expect(caps.languages).toContain('nb-NO');
    // The probe of 2026-12-09 got Swedish text that differs from English.
    expect(caps.languages).toContain('sv-SE');
    expect(caps.defaultLanguage).toBe('en-GB');
    expect(caps.priceCurrency).toBe('EUR');
    expect(caps.detailBatchSize).toBe(25);
    expect(caps.hasChangedSince).toBe(false);
    expect(caps.shapesSource).toBe('documented');
    expect(caps.catalogVersion).toBe('v2.4');
    expect(c.key).toBe('roly');
    expect(c.credentialFields()).toEqual([
      expect.objectContaining({
        name: 'username',
        secret: false,
        maxLength: 128,
      }),
      expect.objectContaining({
        name: 'password',
        secret: true,
        maxLength: 256,
      }),
    ]);
  });

  it('can make six read calls and nothing else', () => {
    const calls = new RolyConnector().calls();
    expect(calls.map((s) => `${s.method} ${s.path}`).sort()).toEqual([
      'GET /api/v1/item/categories/tree',
      'GET /api/v1/item/getmodelsidlist',
      'GET /api/v2.4/item/getcatalog',
      'POST /api/v1/item/pricelist',
      'POST /api/v1/login',
      'POST /api/v1/stock/getuserstock',
    ]);
    // The login could reach orders, documents and consignment stock: no such
    // path may ever be added to the list, and only GET and POST exist.
    for (const call of calls) {
      expect(call.path).not.toMatch(/order|\/doc|consignment|jobsheet|print/i);
      expect(['GET', 'POST']).toContain(call.method);
    }
    expect(calls.filter((c) => c.isToken).map((c) => c.key)).toEqual([
      'POST login',
    ]);
    // Query parameters by name; a form call takes none.
    expect(ROLY_CALLS.models.query).toEqual(['brand']);
    expect(ROLY_CALLS.catalog.query).toEqual(['lang', 'brand', 'modelList']);
    expect(ROLY_CALLS.tree.query).toEqual(['lang', 'brand']);
    for (const call of [
      ROLY_CALLS.login,
      ROLY_CALLS.pricelist,
      ROLY_CALLS.stock,
    ]) {
      expect('query' in call).toBe(false);
    }
    expect(ROLY_CALLS.login.maxBytes).toBe(64 * 1024);
    expect(ROLY_CALLS.login.totalTimeoutMs).toBe(20_000);
    expect(CATALOG_BATCH_MAX_BYTES).toBe(32 * 1024 * 1024);
    expect(CATALOG_BATCH_TIMEOUT_MS).toBe(90_000);
    expect(ROLY_CALLS.catalog.maxBytes).toBe(192 * 1024 * 1024);
    expect(ROLY_CALLS.pricelist.maxBytes).toBe(96 * 1024 * 1024);
    expect(ROLY_CALLS.stock.maxBytes).toBe(64 * 1024 * 1024);
  });

  it('cannot send an order, document or consignment call, nor a PUT', async () => {
    const t = buildTestContext(fake);
    const token = await t.ctx.token.get();
    for (const [method, path] of [
      ['POST', '/api/v1.0/order'],
      ['POST', '/api/v1.1/order'],
      ['GET', '/api/v1.1/order/info'],
      ['GET', '/api/v1/doc/navmap'],
      ['POST', '/api/v1/stock/consignment'],
      ['GET', '/api/v1/item/get'],
      ['GET', '/api/v2.3/item/getcatalog'],
      ['PUT', '/api/v1/stock/consignment'],
      ['PUT', '/api/v1/login'],
    ]) {
      const err = await errorOf(
        t.http.request({
          method: method as 'GET',
          url: `https://${DEV_HOST}:2096${path}`,
          bearer: token,
        }),
      );
      expect(err.code).toBe('SUPPLIER_CALL_NOT_ALLOWED');
    }
    // Only the login reached the wire.
    expect(fake.count()).toBe(1);
  });

  describe('jwtExpiry', () => {
    const jwt = (claims: unknown) =>
      `${Buffer.from('{}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;

    it('reads the exp claim as epoch ms and nothing else', () => {
      expect(jwtExpiry(jwt({ exp: 1_800_000_000, sub: 'x' }))).toBe(
        1_800_000_000_000,
      );
    });

    it('is null for anything that is not a JWT with a numeric exp', () => {
      for (const token of [
        'opaque-token',
        'a.b',
        'a.b.c',
        jwt({}),
        jwt({ exp: '1800000000' }),
        jwt({ exp: -5 }),
        jwt(null),
        jwt([1]),
      ]) {
        expect(jwtExpiry(token)).toBeNull();
      }
    });
  });

  describe('verify', () => {
    it('makes one form-data login call and returns only non-secret facts', async () => {
      const t = buildTestContext(fake);
      const result = await t.connector.verify(
        fakeCreds(),
        t.http,
        'development',
      );
      expect(result.ok).toBe(true);
      // The exp claim of the token: 24 hours.
      expect(result.tokenTtlSeconds).toBeGreaterThan(24 * 3600 - 60);
      expect(result.tokenTtlSeconds).toBeLessThanOrEqual(24 * 3600);
      expect(Object.keys(result).sort()).toEqual(['ok', 'tokenTtlSeconds']);
      expectNoSecrets(result);
      expect(fake.calls).toHaveLength(1);
      const call = fake.calls[0];
      expect(call.key).toBe('POST login');
      expect(call.path).toBe('/api/v1/login');
      expect(call.search).toBe('');
      expect(call.headers['content-type']).toMatch(
        /^multipart\/form-data; boundary=----sdsync[0-9a-f]{36}$/,
      );
      expect(call.formEncoding).toBe('multipart');
      // No bearer on the login call.
      expect(call.headers.authorization).toBeUndefined();
      expect(call.headers.cookie).toBeUndefined();
      expect(call.headers.host).toBe(DEV_HOST);
      // `scope` is never sent; `+`, `&` and `%` of the password survive.
      expect(call.form).toEqual({
        username: FAKE_USER,
        password: FAKE_PASSWORD,
      });
      expect(fake.wire).toEqual([`${DEV_HOST}:2096`]);
    });

    it('logs in on the host of the environment, and only there', async () => {
      const t = buildTestContext(fake, { environment: 'production' });
      await t.connector.verify(fakeCreds(), t.http, 'production');
      expect(fake.wire).toEqual([`${PROD_HOST}:2096`]);
      // A client of one environment cannot call the other one.
      const res = await t.connector.verify(fakeCreds(), t.http, 'development');
      expect(res).toEqual({ ok: false, code: 'SUPPLIER_HOST_NOT_ALLOWED' });
      expect(fake.count()).toBe(1);
      const unknown = await t.connector.verify(fakeCreds(), t.http, 'staging');
      expect(unknown).toEqual({ ok: false, code: 'SUPPLIER_HOST_NOT_ALLOWED' });
    });

    it('reports a token without an exp claim as "lifetime unknown"', async () => {
      fake.noExpClaim = true;
      const t = buildTestContext(fake);
      expect(
        await t.connector.verify(fakeCreds(), t.http, 'development'),
      ).toEqual({ ok: true, tokenTtlSeconds: null });
    });

    it('reports a rejected login (400) without retrying and without echoing anything', async () => {
      const t = buildTestContext(fake);
      const result = await t.connector.verify(
        { username: FAKE_USER, password: 'wrong' },
        t.http,
        'development',
      );
      expect(result).toEqual({ ok: false, code: 'SUPPLIER_AUTH_REJECTED' });
      expect(fake.count('POST login')).toBe(1);
      expectNoSecrets(result, [FAKE_USER, 'wrong']);
    });

    it.each([
      ['a 500', { status: 500 }, 'SUPPLIER_UNAVAILABLE'],
      ['a 403', { status: 403 }, 'SUPPLIER_FORBIDDEN'],
      [
        'a redirect',
        { status: 302, headers: { location: 'https://evil.test/' } },
        'SUPPLIER_REDIRECT',
      ],
      [
        'an HTML page',
        { body: readFixtureText('broken.html-error-page.documented.html') },
        'SUPPLIER_NOT_JSON',
      ],
      [
        'another field name',
        { body: '{"access_token":"x"}' },
        'SUPPLIER_SHAPE_MISMATCH',
      ],
      ['an empty token', { body: '{"token":""}' }, 'SUPPLIER_SHAPE_MISMATCH'],
      ['an array', { body: '["x"]' }, 'SUPPLIER_SHAPE_MISMATCH'],
    ])('reports %s as a code, in one call', async (_n, fault, code) => {
      fake.script('POST login', fault);
      const t = buildTestContext(fake);
      expect(
        await t.connector.verify(fakeCreds(), t.http, 'development'),
      ).toEqual({ ok: false, code });
      // Verify never retries: one call whatever happened.
      expect(fake.count()).toBe(1);
    });
  });

  describe('token', () => {
    it('logs in once for a whole run and sends the bearer on every data call', async () => {
      const t = buildTestContext(fake);
      await t.connector.fetchCategories(t.ctx, 'en-GB');
      const stubs = await t.connector.listModels(t.ctx);
      await t.connector.fetchPrices(t.ctx, { includeOutlet: true }, () => {});
      await t.connector.fetchModels(
        t.ctx,
        stubs.slice(0, 3).map((s) => s.id),
        'en-GB',
      );
      await t.connector.fetchStock(t.ctx, '2010', () => {});
      expect(fake.count('POST login')).toBe(1);
      const data = fake.calls.filter((c) => c.key !== 'POST login');
      expect(data).toHaveLength(6);
      const bearers = new Set(data.map((c) => c.headers.authorization));
      expect(bearers.size).toBe(1);
      expect([...bearers][0]).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
      // Every request went to the one host of the environment.
      expect(new Set(fake.wire)).toEqual(new Set([`${DEV_HOST}:2096`]));
      expect(t.budget.stats.total).toBe(7);
      expect(t.budget.stats.by_endpoint['POST login'].n).toBe(1);
    });

    it('renews a token that is about to expire before the next call', async () => {
      let now = 1_900_000_000_000;
      fake.now = () => now;
      // A token of 30 minutes.
      fake.tokenTtlSeconds = 30 * 60;
      const t = buildTestContext(fake, { now: () => now });
      await t.connector.listModels(t.ctx);
      // 15 minutes later: still more than the 10-minute margin.
      now += 15 * 60_000;
      await t.connector.listModels(t.ctx);
      expect(fake.count('POST login')).toBe(1);
      // 25 minutes after the login: inside the margin.
      now += 10 * 60_000;
      await t.connector.listModels(t.ctx);
      expect(fake.count('POST login')).toBe(2);
      const calls = fake.callsOf('GET models');
      expect(calls[1].headers.authorization).toBe(
        calls[0].headers.authorization,
      );
      expect(calls[2].headers.authorization).not.toBe(
        calls[0].headers.authorization,
      );
    });

    it('ignores an exp hint that is already past instead of logging in per call', async () => {
      fake.tokenTtlSeconds = -3600;
      const t = buildTestContext(fake);
      await t.connector.listModels(t.ctx);
      await t.connector.listModels(t.ctx);
      expect(fake.count('POST login')).toBe(1);
    });

    it('obtains exactly one new token after a 401 and repeats the call', async () => {
      const t = buildTestContext(fake);
      await t.connector.listModels(t.ctx);
      fake.expireTokens();
      const stubs = await t.connector.listModels(t.ctx);
      expect(stubs.length).toBeGreaterThan(0);
      expect(fake.calls.map((c) => `${c.key} ${c.status}`)).toEqual([
        'POST login 200',
        'GET models 200',
        'GET models 401',
        'POST login 200',
        'GET models 200',
      ]);
    });

    it('fails with SUPPLIER_AUTH_EXPIRED on a second 401', async () => {
      fake.script('GET models', { status: 401 }, { status: 401 });
      const t = buildTestContext(fake);
      const err = await errorOf(t.connector.listModels(t.ctx));
      expect(err.code).toBe('SUPPLIER_AUTH_EXPIRED');
      expect(fake.count('POST login')).toBe(2);
      expect(fake.count('GET models')).toBe(2);
    });

    it('never retries a rejected login and never echoes the user name', async () => {
      const t = buildTestContext(fake, {
        creds: { username: FAKE_USER, password: 'wrong' },
      });
      const err = await errorOf(t.connector.listModels(t.ctx));
      expect(err.code).toBe('SUPPLIER_AUTH_REJECTED');
      expect(err.retryable).toBe(false);
      expect(fake.count('POST login')).toBe(1);
      expect(fake.count()).toBe(1);
      // The login answer echoed the user name; the error text does not.
      expect(err.message).not.toContain(FAKE_USER);
      expect(err.safeMessage).not.toContain(FAKE_USER);
    });
  });

  describe('listModels', () => {
    it('asks for the ids of the brand and returns them in order', async () => {
      const t = buildTestContext(fake);
      const stubs = await t.connector.listModels(t.ctx);
      expect(stubs).toHaveLength(
        expected.listed_roly + expected.listed_stamina,
      );
      expect(stubs[0]).toEqual({ id: '6424' });
      const call = fake.callsOf('GET models')[0];
      expect(call.path).toBe('/api/v1/item/getmodelsidlist');
      expect(call.query).toEqual({ brand: 'roly_stamina' });
      expect(call.body).toBe('');
      const roly = buildTestContext(fake, { brand: 'roly' });
      expect(await roly.connector.listModels(roly.ctx)).toHaveLength(
        expected.listed_roly,
      );
    });

    it.each([
      ['an object', '{"data":["6424"]}', 'object'],
      ['an empty list', '[]', 'empty array'],
      ['text', '"6424"', 'string'],
    ])('fails loudly on %s', async (_n, body, actual) => {
      fake.script('GET models', { body });
      const t = buildTestContext(fake);
      const err = await errorOf(t.connector.listModels(t.ctx));
      expect(err).toBeInstanceOf(SupplierShapeError);
      expect((err as SupplierShapeError).detail).toMatchObject({
        where: 'GET models',
        path: '$',
        actual,
      });
    });

    it('names the keys it found, never a value', async () => {
      fake.script('GET models', { body: '{"models":["VALUE-XYZ"],"count":1}' });
      const t = buildTestContext(fake);
      const err = await errorOf(t.connector.listModels(t.ctx));
      expect(err.safeMessage).toContain('top-level keys: models, count');
      expect(err.message).not.toContain('VALUE-XYZ');
    });

    it('leaves out entries that are no usable id and says how many', async () => {
      fake.script('GET models', {
        body: JSON.stringify(['6424', '', null, { id: 1 }, '65;02', 6502]),
      });
      const t = buildTestContext(fake);
      expect(await t.connector.listModels(t.ctx)).toEqual([
        { id: '6424' },
        { id: '6502' },
      ]);
      expect(t.issues).toHaveLength(1);
      expect(t.issues[0]).toMatchObject({ level: 'ERROR', code: 'ROW_SHAPE' });
      expect(t.issues[0].message).toMatch(/^GET models: 4 entr\(ies\)/);
      fake.script('GET models', { body: '[null, ""]' });
      const err = await errorOf(t.connector.listModels(t.ctx));
      expect(err.code).toBe('SUPPLIER_SHAPE_MISMATCH');
    });

    it('retries an HTML error page once, then fails as not JSON', async () => {
      const html = readFixtureText('broken.html-error-page.documented.html');
      fake.script('GET models', { body: html }, { body: html });
      const t = buildTestContext(fake);
      const err = await errorOf(t.connector.listModels(t.ctx));
      expect(err.code).toBe('SUPPLIER_NOT_JSON');
      expect(fake.count('GET models')).toBe(2);
    });

    it('treats a truncated body as not JSON and succeeds on the retry', async () => {
      fake.script('GET models', { body: '["6424","65' });
      const t = buildTestContext(fake);
      const stubs = await t.connector.listModels(t.ctx);
      expect(stubs).toHaveLength(
        expected.listed_roly + expected.listed_stamina,
      );
      expect(fake.count('GET models')).toBe(2);
    });

    it('reads a gzip answer', async () => {
      fake.script('GET models', { gzip: true });
      const t = buildTestContext(fake);
      expect(await t.connector.listModels(t.ctx)).toHaveLength(
        expected.listed_roly + expected.listed_stamina,
      );
    });
  });

  describe('fetchModels', () => {
    const ids = ['6424', '6502', '6554', '0407', '7501'];

    it('sends lang, brand and the ids joined with ";" and groups the rows per model', async () => {
      const t = buildTestContext(fake);
      const batch = await t.connector.fetchModels(t.ctx, ids, 'en-GB');
      const call = fake.callsOf('GET catalog')[0];
      expect(call.path).toBe('/api/v2.4/item/getcatalog');
      expect(call.query).toEqual({
        lang: 'en-GB',
        brand: 'roly_stamina',
        modelList: '6424;6502;6554;0407;7501',
      });
      expect(call.body).toBe('');
      expect(batch.notReturned).toEqual([]);
      expect(batch.models.map((x) => x.code)).toEqual([
        'CA6424',
        'CA6502',
        'CA6554',
        'CA0407',
        'BO7501',
      ]);
      const rows = readFixture<{ item: Row[] }>(
        'catalog.en-GB.documented.json',
      ).item.filter((r) => ids.includes(String(r.modelid)));
      expect(batch.variants).toHaveLength(rows.length);
      const model = batch.models[0];
      expect(model).toMatchObject({
        code: 'CA6424',
        model_id: '6424',
        origin: 'roly',
        family: 'CA',
        sibling_key: null,
      });
      expect(batch.models[4]).toMatchObject({
        origin: 'stamina',
        family: 'BO',
      });
      // Supplier media addresses only.
      for (const url of batch.models.flatMap((x) => x.images)) {
        expect(url).toMatch(/^https:\/\/static\.gorfactory\.es\//);
      }
    });

    it('reports the cases of the fixture as findings, never with a value', async () => {
      const all = readFixture<string[]>('models.roly.documented.json').filter(
        (id) => id !== cases.never_returned_model_id,
      );
      const t = buildTestContext(fake, { brand: 'roly' });
      const batch = await t.connector.fetchModels(
        t.ctx,
        [...new Set(all)],
        'en-GB',
      );
      const byCode = (code: string) => t.issues.filter((i) => i.code === code);
      // A model whose rows disagree: the field name, not the text.
      const varies = byCode('MODEL_FIELD_VARIES');
      expect(varies.map((i) => i.ref).sort()).toEqual(
        [cases.field_varies_model, cases.mixed_children_model].sort(),
      );
      expect(
        varies.find((i) => i.ref === cases.field_varies_model)?.message,
      ).toBe('Rows of the model disagree on: composition.');
      expect(JSON.stringify(varies)).not.toContain('elastane');
      const mixed = batch.models.find(
        (x) => x.code === cases.mixed_children_model,
      )!;
      expect(mixed.children_mixed).toBe(true);
      expect(mixed.is_for_children).toBeNull();
      expect(mixed.images_by_kind.child).toHaveLength(1);
      // One item code that is not its four parts.
      expect(byCode('ITEMCODE_COMPOSITION')).toHaveLength(1);
      expect(byCode('ITEMCODE_COMPOSITION')[0].ref).toMatch(
        new RegExp(`^${cases.itemcode_composition_model}`),
      );
      // An unknown flag word: named by field, kept as unknown.
      expect(byCode('FLAG_UNPARSED')).toEqual([
        expect.objectContaining({ level: 'WARN', ref: 'uncatalog' }),
      ]);
      expect(
        batch.variants.filter(
          (v) =>
            v.model_code === cases.flag_unparsed_model && v.uncatalog === null,
        ),
      ).toHaveLength(1);
      // The repeated row: first one kept.
      expect(byCode('DUPLICATE_SKU')).toHaveLength(expected.duplicate_rows);
      expect(new Set(batch.variants.map((v) => v.sku)).size).toBe(
        batch.variants.length,
      );
      // Outlet and uncatalogue marks, per row and per model.
      const model = (code: string) =>
        batch.models.find((x) => x.code === code)!;
      expect(model(cases.outlet_only_model).outlet).toBe(true);
      expect(model(cases.outlet_partial_model).outlet).toBe(false);
      expect(model(cases.uncatalog_model).uncatalog).toBe(true);
      expect(model(cases.novelty_model).is_novelty).toBe(true);
      // Colour data: composite and swatch-only colours.
      const colour = batch.variants.filter(
        (v) => v.model_code === cases.colour_data_model,
      );
      expect(colour.some((v) => v.color_hexes.length === 2)).toBe(true);
      expect(
        colour.some((v) => v.color_hex === null && v.color_swatch_url !== null),
      ).toBe(true);
      // Images: foreign hosts dropped and counted, a model without a picture.
      expect(model(cases.foreign_images_model).images_dropped).toBe(1);
      expect(
        batch.variants.filter(
          (v) => v.model_code === cases.foreign_images_model && v.image_dropped,
        ),
      ).toHaveLength(1);
      expect(model(cases.no_image_model).images).toEqual([]);
      // `measures` as text.
      expect(model(cases.measures_text_model).measures).toBe('60 x 40 cm');
      // Markup stays text, control characters go.
      const hostile = model(cases.hostile_text_model).text.description;
      expect(hostile).toBe('Polo <script>alert(1)</script> with <b>markup</b>');
      // The link to a category the tree does not hold is still reported
      // by the run; the connector hands the id over.
      expect(model(cases.unknown_category_model).category_ids).toContain(
        cases.unknown_category_id,
      );
      // What the documentation leaves open, as measured.
      const facts = t.observations.filter((o) => o.kind === 'fact');
      expect(facts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            topic: 'list_separators',
            key: 'detailsimages',
            value: ',',
          }),
          expect.objectContaining({
            topic: 'list_separators',
            key: 'detailsimages',
            value: ';',
          }),
          expect.objectContaining({
            topic: 'flag_vocab',
            key: 'isoutlet',
            value: '1',
          }),
          expect.objectContaining({
            topic: 'flag_vocab',
            key: 'uncatalog',
            value: 'x',
          }),
          expect.objectContaining({
            topic: 'field_varies',
            key: 'composition',
            value: 'models',
          }),
        ]),
      );
      // The fixture rows hold exactly the documented fields.
      expect(
        t.observations.filter((o) => o.kind === 'field' && !o.known),
      ).toEqual([]);
      expect(t.observations.filter((o) => o.kind === 'row_mismatch')).toEqual(
        [],
      );
    });

    it('names an asked id the answer holds no row for', async () => {
      const t = buildTestContext(fake);
      const batch = await t.connector.fetchModels(
        t.ctx,
        ['6424', cases.never_returned_model_id],
        'en-GB',
      );
      expect(batch.models).toHaveLength(1);
      expect(batch.notReturned).toEqual([cases.never_returned_model_id]);
    });

    it('does not report an asked id as missing when its rows carry no model id', async () => {
      // Swagger allows `modelid` to be null: the model is then matched by
      // its code, which ends with the id (family code + model id).
      const rows = readFixture<{ item: Row[] }>(
        'catalog.en-GB.documented.json',
      ).item.filter((r) => r.modelid === '6424');
      fake.catalogOverride = {
        item: rows.map((r) => ({ ...r, modelid: null })),
      };
      const t = buildTestContext(fake);
      const batch = await t.connector.fetchModels(
        t.ctx,
        ['6424', cases.never_returned_model_id],
        'en-GB',
      );
      expect(batch.models).toHaveLength(1);
      expect(batch.models[0].model_id).toBeNull();
      expect(batch.notReturned).toEqual([cases.never_returned_model_id]);
    });

    it('reads a second language with its own text', async () => {
      const t = buildTestContext(fake);
      const en = await t.connector.fetchModels(
        t.ctx,
        ['6424', '7501'],
        'en-GB',
      );
      const nb = await t.connector.fetchModels(
        t.ctx,
        ['6424', '7501'],
        'nb-NO',
      );
      expect(fake.callsOf('GET catalog')[1].query.lang).toBe('nb-NO');
      expect(nb.models[0].text.description).not.toBe(
        en.models[0].text.description,
      );
      // Stamina has no translation in the fixture: the same text.
      expect(nb.models[1].text.description).toBe(en.models[1].text.description);
      // Codes are the keys, not the names.
      expect(nb.models[0].gender).toBe(en.models[0].gender);
      expect(nb.models[0].text.gender).not.toBe(en.models[0].text.gender);
    });

    it('holds a batch to its own size cap, below the cap of the stream', async () => {
      const t = buildTestContext(fake);
      const request = jest.spyOn(t.http, 'request');
      await t.connector.fetchModels(t.ctx, ['6424'], 'en-GB');
      expect(request.mock.calls.at(-1)?.[0]).toMatchObject({
        maxBytes: CATALOG_BATCH_MAX_BYTES,
        totalTimeoutMs: CATALOG_BATCH_TIMEOUT_MS,
      });
    });

    it.each([
      ['an array root', '[{"itemcode":"A"}]', '$', 'array'],
      ['another envelope key', '{"items":[]}', '$.item', 'missing'],
      ['a non-array', '{"item":{"itemcode":"A"}}', '$.item', 'object'],
    ])('fails loudly on %s', async (_n, body, path, actual) => {
      fake.script('GET catalog', { body });
      const t = buildTestContext(fake);
      const err = await errorOf(
        t.connector.fetchModels(t.ctx, ['6424'], 'en-GB'),
      );
      expect(err).toBeInstanceOf(SupplierShapeError);
      expect((err as SupplierShapeError).detail).toMatchObject({
        where: 'GET catalog',
        path,
        actual,
      });
    });

    it('skips rows that do not fit, reports unknown fields and fails when too many are bad', async () => {
      const good = readFixture<{ item: Row[] }>(
        'catalog.en-GB.documented.json',
      ).item.filter((r) => r.modelid === '6424');
      fake.catalogOverride = {
        item: [
          ...good,
          { ...good[0], itemcode: null },
          { ...good[0], itemcode: 'X'.repeat(80) },
          {
            ...good[1],
            itemcode: 'CA6424EXTRA',
            videourl: 'https://x.test/v.mp4',
            weight: 5,
          },
        ],
      };
      const t = buildTestContext(fake);
      const batch = await t.connector.fetchModels(t.ctx, ['6424'], 'en-GB');
      expect(batch.variants).toHaveLength(good.length + 1);
      const shape = t.issues.filter((i) => i.code === 'ROW_SHAPE');
      expect(shape.map((i) => i.message)).toEqual([
        `GET catalog: catalog.item[${good.length}].itemcode expected string, got null`,
        'GET catalog: 1 row(s) have no usable item or model code (empty or longer than 64 characters); they are left out.',
      ]);
      expect(
        t.observations.find(
          (o) => o.kind === 'field' && o.field === 'videourl',
        ),
      ).toMatchObject({ known: false, count: 1, types: ['string'] });
      // An optional field of a wrong type is dropped, the row stays.
      expect(
        t.observations.find(
          (o) =>
            o.kind === 'row_mismatch' && o.mismatch.path.endsWith('.weight'),
        ),
      ).toMatchObject({ skipped: false });
      const extra = batch.variants.find((v) => v.sku === 'CA6424EXTRA')!;
      expect(extra.weight).toBeNull();
      expect(extra.extra).toEqual({ videourl: 'https://x.test/v.mp4' });
      // Too many bad rows: the answer is refused.
      fake.catalogOverride = {
        item: [...good.slice(0, 5), ...Array.from({ length: 6 }, () => ({}))],
      };
      const err = await errorOf(
        t.connector.fetchModels(t.ctx, ['6424'], 'en-GB'),
      );
      expect(err.code).toBe('SUPPLIER_SHAPE_MISMATCH');
    });

    it('leaves no finding of a failed attempt behind', async () => {
      fake.script('GET catalog', { body: '{"item":[{"itemcode":"A","modelc' });
      const t = buildTestContext(fake);
      await t.connector.fetchModels(t.ctx, ['6502'], 'en-GB');
      expect(fake.count('GET catalog')).toBe(2);
      expect(
        t.issues.filter((i) => i.code === 'MODEL_FIELD_VARIES'),
      ).toHaveLength(1);
      expect(t.observations.filter((o) => o.kind === 'level')).toHaveLength(1);
    });
  });

  describe('streamModels (whole brand in one call)', () => {
    it('hands the models over one at a time, without a model list', async () => {
      const t = buildTestContext(fake, { brand: 'stamina' });
      const got: StreamedModel[] = [];
      const out = await t.connector.streamModels(t.ctx, 'en-GB', (model) => {
        got.push(model);
        return Promise.resolve();
      });
      expect(out).toEqual({ models: expected.models_stamina });
      expect(got).toHaveLength(expected.models_stamina);
      expect(got.every((g) => g.model.origin === 'stamina')).toBe(true);
      expect(got.every((g) => g.variants.length === 3)).toBe(true);
      const call = fake.callsOf('GET catalog')[0];
      expect(call.query).toEqual({ lang: 'en-GB', brand: 'stamina' });
      expect(fake.count('GET catalog')).toBe(1);
    });

    it('refuses an answer whose rows of one model are not adjacent', async () => {
      fake.interleaveCatalog = true;
      const t = buildTestContext(fake, { brand: 'stamina' });
      const err = await errorOf(
        t.connector.streamModels(t.ctx, 'en-GB', () => Promise.resolve()),
      );
      expect(err).toBeInstanceOf(SupplierShapeError);
      expect((err as SupplierShapeError).detail).toMatchObject({
        where: 'GET catalog',
        path: 'item[]',
        expected: 'the rows of one model next to each other',
      });
    });

    it('fails on a root that is not the documented object', async () => {
      fake.script('GET catalog', { body: '[{"itemcode":"A"}]' });
      const t = buildTestContext(fake);
      const err = await errorOf(
        t.connector.streamModels(t.ctx, 'en-GB', () => Promise.resolve()),
      );
      expect(err.code).toBe('SUPPLIER_SHAPE_MISMATCH');
    });

    it('passes on the failure of the caller and is not read twice', async () => {
      const t = buildTestContext(fake, { brand: 'stamina' });
      const boom = new Error('the run was lost');
      let seen = 0;
      await expect(
        t.connector.streamModels(t.ctx, 'en-GB', () => {
          seen += 1;
          return seen === 2 ? Promise.reject(boom) : Promise.resolve();
        }),
      ).rejects.toBe(boom);
      expect(fake.count('GET catalog')).toBe(1);
    });
  });

  describe('fetchCategories', () => {
    it('makes one tree call per brand and merges the trees', async () => {
      const t = buildTestContext(fake);
      const cats = await t.connector.fetchCategories(t.ctx, 'en-GB');
      const calls = fake.callsOf('GET tree');
      expect(calls.map((c) => c.query)).toEqual([
        { lang: 'en-GB', brand: 'roly' },
        { lang: 'en-GB', brand: 'stamina' },
      ]);
      expect(calls[0].path).toBe('/api/v1/item/categories/tree');
      expect(cats).toHaveLength(
        expected.categories_roly + expected.categories_stamina,
      );
      expect(cats.find((c) => c.id === '110')).toEqual({
        id: '110',
        parent_id: '100',
        name: 'Short Sleeve',
        name_src: 'Short sleeve',
        brand: 'roly',
        sort_order: 1,
      });
      expect(cats.find((c) => c.id === '500')).toMatchObject({
        parent_id: null,
        brand: 'stamina',
      });
    });

    it('makes one call for a single brand, never with the combined brand', async () => {
      const t = buildTestContext(fake, { brand: 'stamina' });
      const cats = await t.connector.fetchCategories(t.ctx, 'nb-NO');
      expect(fake.callsOf('GET tree').map((c) => c.query)).toEqual([
        { lang: 'nb-NO', brand: 'stamina' },
      ]);
      expect(cats).toHaveLength(expected.categories_stamina);
    });

    it('stops on a category id that means two things in the two trees', async () => {
      const roly = readFixture<Row[]>('tree.roly.en-GB.documented.json');
      fake.script(
        'GET tree',
        { passThrough: true },
        {
          body: JSON.stringify([
            {
              ...roly[0],
              category: 'SOMETHING ELSE',
              brand: 'stamina',
              subcategories: [],
            },
          ]),
        },
      );
      const t = buildTestContext(fake);
      const err = await errorOf(t.connector.fetchCategories(t.ctx, 'en-GB'));
      expect(err.code).toBe('SUPPLIER_SHAPE_MISMATCH');
      expect(t.issues).toEqual([
        expect.objectContaining({
          level: 'ERROR',
          code: 'CATEGORY_ID_COLLISION',
          ref: '100',
        }),
      ]);
      expect(JSON.stringify(t.issues)).not.toContain('SOMETHING ELSE');
    });

    it('accepts the same id in both trees when it means the same', async () => {
      const roly = readFixture<Row[]>('tree.roly.en-GB.documented.json');
      fake.script(
        'GET tree',
        { passThrough: true },
        {
          body: JSON.stringify([
            { ...roly[0], brand: 'stamina', subcategories: [] },
          ]),
        },
      );
      const t = buildTestContext(fake);
      const cats = await t.connector.fetchCategories(t.ctx, 'en-GB');
      expect(cats).toHaveLength(expected.categories_roly);
    });

    it('takes branchOrder in either spelling and fails on a non-array', async () => {
      fake.script('GET tree', {
        body: JSON.stringify([{ id: '1', category: 'A', branchOrder: '7' }]),
      });
      const t = buildTestContext(fake, { brand: 'roly' });
      const cats = await t.connector.fetchCategories(t.ctx, 'en-GB');
      expect(cats[0].sort_order).toBe(7);
      expect(t.observations).toEqual(
        expect.arrayContaining([
          {
            kind: 'fact',
            topic: 'field_case',
            key: 'tree[].branchorder',
            value: 'branchOrder',
          },
        ]),
      );
      fake.script('GET tree', { body: '{"tree":[]}' });
      const err = await errorOf(t.connector.fetchCategories(t.ctx, 'en-GB'));
      expect(err.code).toBe('SUPPLIER_SHAPE_MISMATCH');
      expect(err.safeMessage).toContain('top-level keys: tree');
    });
  });

  describe('fetchPrices', () => {
    const collect = async (
      opts: { includeOutlet: boolean },
      brand = 'roly_stamina',
    ) => {
      const t = buildTestContext(fake, { brand });
      const rows: NormalizedPrice[] = [];
      const out = await t.connector.fetchPrices(t.ctx, opts, (r) =>
        rows.push(r),
      );
      return { t, rows, out };
    };

    it('posts brand and includeoutlet as form data, once, and reads every row', async () => {
      const { t, rows, out } = await collect({ includeOutlet: true });
      expect(fake.count('POST pricelist')).toBe(1);
      const call = fake.callsOf('POST pricelist')[0];
      expect(call.path).toBe('/api/v1/item/pricelist');
      expect(call.search).toBe('');
      expect(call.formEncoding).toBe('multipart');
      expect(call.form).toEqual({ brand: 'roly_stamina', includeoutlet: '1' });
      expect(call.headers.authorization).toMatch(/^Bearer /);
      expect(out).toEqual({ rows: expected.price_rows });
      expect(rows).toHaveLength(expected.price_rows);
      expect(rows.filter((r) => r.kind === 'range')).toHaveLength(
        expected.price_rows_range,
      );
      const row = rows.find((r) => r.sku === 'CA64240101')!;
      expect(row.currency).toBe('EUR');
      expect(row.customer.box).toMatch(/^\d+(\.\d{1,4})?$/);
      expect(row.pvp_checked).toBe(true);
      // The envelope and the real spelling of the names go to the report.
      expect(t.observations).toEqual(
        expect.arrayContaining([
          {
            kind: 'fact',
            topic: 'envelopes',
            key: 'POST pricelist',
            value: 'key:pricelist',
          },
          {
            kind: 'fact',
            topic: 'field_case',
            key: 'pricelist[].productcode',
            value: 'Productcode',
          },
        ]),
      );
    });

    it('asks without outlet items when the run excludes them', async () => {
      const { rows } = await collect({ includeOutlet: false });
      expect(fake.callsOf('POST pricelist')[0].form).toEqual({
        brand: 'roly_stamina',
        includeoutlet: '0',
      });
      expect(rows).toHaveLength(
        expected.price_rows - expected.price_rows_outlet,
      );
    });

    it('reads the special rows: another currency, an unreadable amount, a retail mismatch', async () => {
      const { rows } = await collect({ includeOutlet: true }, 'roly');
      const of = (sku: string) => rows.find((r) => r.sku === sku)!;
      expect(of(cases.non_eur_sku).currency).toBe('USD');
      expect(of(cases.unparsed_price_sku).unparsed).toBe(true);
      expect(of(cases.unparsed_price_sku).conf.box).toBeNull();
      expect(of(cases.pvp_mismatch_sku).pvp_checked).toBe(false);
      expect(of(cases.zero_price_sku).conf.box).toBe('0');
      expect(rows.some((r) => r.sku === cases.price_row_without_variant)).toBe(
        true,
      );
    });

    it('assumes the expected currency for rows that name none, with one finding for the read', async () => {
      // The probe of 2026-12-09 saw `currency: null` on every row.
      fake.script('POST pricelist', {
        body: JSON.stringify({
          pricelist: [
            { productcode: 'CA64240101', currency: null, price_1: 1.5 },
            { productcode: 'CA64240201', currency: null, price_1: 1.5 },
            { productcode: 'CA64240301', currency: 'EUR', price_1: 1.5 },
          ],
        }),
      });
      const { t, rows } = await collect({ includeOutlet: true });
      expect(rows.map((r) => [r.currency, r.currency_assumed])).toEqual([
        ['EUR', true],
        ['EUR', true],
        ['EUR', false],
      ]);
      expect(t.issues).toEqual([
        {
          level: 'INFO',
          code: 'CURRENCY_ASSUMED',
          ref: 'POST pricelist:currency',
          message:
            "POST pricelist: 2 price row(s) name no currency; EUR is assumed (the manual's currency of the lists).",
        },
      ]);
    });

    it.each([
      ['a root array', '[]', /a root array/],
      ['another key', '{"status":"ok","prices":[]}', /another key/],
      ['two arrays', '{"pricelist":[],"b":[]}', /an object with 2 arrays/],
      ['no array', '{"status":"ok"}', /an object without an array/],
    ])(
      'refuses %s: the probe saw { pricelist: [...] }',
      async (_n, body, actual) => {
        fake.script('POST pricelist', { body });
        const t = buildTestContext(fake);
        const err = await errorOf(
          t.connector.fetchPrices(t.ctx, { includeOutlet: true }, () => {}),
        );
        expect(err).toBeInstanceOf(SupplierShapeError);
        expect((err as SupplierShapeError).detail.actual).toMatch(actual);
      },
    );

    it('drops the rows of a failed attempt and never puts an amount in a finding', async () => {
      const first = readFixture<Row[]>('pricelist.documented.json').slice(0, 2);
      const text = JSON.stringify(first);
      fake.script('POST pricelist', { body: text.slice(0, text.length - 5) });
      const { t, rows } = await collect({ includeOutlet: true });
      expect(fake.count('POST pricelist')).toBe(2);
      expect(rows).toHaveLength(expected.price_rows);
      expect(new Set(rows.map((r) => r.sku)).size).toBe(rows.length);
      // No finding or observation carries a price.
      const said = JSON.stringify([t.issues, t.observations]);
      for (const row of rows.slice(0, 50)) {
        for (const amount of [row.customer.box, row.conf.box]) {
          if (amount && amount.includes('.')) {
            expect(said).not.toContain(`"${amount}"`);
          }
        }
      }
    });

    it('leaves out a row without a usable item code and says how many', async () => {
      fake.script('POST pricelist', {
        body: JSON.stringify({
          pricelist: [
            { Productcode: 'CA64240101', Currency: 'EUR', price_box: 1 },
            { Productcode: 'X'.repeat(70), price_box: 1 },
            { Productcode: '', price_box: 1 },
          ],
        }),
      });
      const { t, rows } = await collect({ includeOutlet: true });
      expect(rows.map((r) => r.sku)).toEqual(['CA64240101']);
      expect(t.issues).toEqual([
        expect.objectContaining({
          level: 'ERROR',
          code: 'ROW_SHAPE',
          message:
            'POST pricelist: 2 row(s) have no usable item code (empty or longer than 64 characters); they are left out.',
        }),
      ]);
    });
  });

  describe('fetchStock', () => {
    it('posts the warehouse and the brand, once per warehouse', async () => {
      const t = buildTestContext(fake);
      const rows: Record<string, NormalizedStock[]> = {};
      for (const warehouse of ['2010', '2040']) {
        rows[warehouse] = [];
        const out = await t.connector.fetchStock(t.ctx, warehouse, (r) =>
          rows[warehouse].push(r),
        );
        expect(out).toEqual({ rows: expected.stock_rows[warehouse] });
      }
      const calls = fake.callsOf('POST stock');
      expect(calls.map((c) => c.form)).toEqual([
        { whscode: '2010', brand: 'roly_stamina' },
        { whscode: '2040', brand: 'roly_stamina' },
      ]);
      expect(calls[0].path).toBe('/api/v1/stock/getuserstock');
      expect(calls[0].formEncoding).toBe('multipart');
      const row = rows['2010'].find((r) => r.incoming !== null)!;
      expect(row).toMatchObject({
        incoming: '2027-01-15',
        incoming_qty: 120,
        state: 'A',
      });
      expect(rows['2010'].some((r) => r.onhand === 0)).toBe(true);
      expect(
        rows['2040'].some((r) => r.sku === cases.stock_row_without_variant),
      ).toBe(true);
      expect(t.observations).toContainEqual({
        kind: 'fact',
        topic: 'envelopes',
        key: 'POST stock',
        value: 'key:stock',
      });
    });

    it('refuses a warehouse code that is not in the list, without a call', async () => {
      const t = buildTestContext(fake);
      for (const code of ['2050', '', '2010&brand=x', "2010' OR 1=1"]) {
        const err = await errorOf(
          t.connector.fetchStock(t.ctx, code, () => {}),
        );
        expect(err.code).toBe('SUPPLIER_CALL_NOT_ALLOWED');
      }
      expect(fake.count()).toBe(0);
    });

    it('filters by the brand of the connection', async () => {
      const t = buildTestContext(fake, { brand: 'stamina' });
      const rows: NormalizedStock[] = [];
      await t.connector.fetchStock(t.ctx, '2010', (r) => rows.push(r));
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.brand === 'stamina')).toBe(true);
    });
  });

  describe('retries, limits and secrets', () => {
    it('retries a 500 ("wrong request") once only, after 8 s', async () => {
      fake.script('GET models', { status: 500 }, { status: 500 });
      const t = buildTestContext(fake);
      const err = await errorOf(t.connector.listModels(t.ctx));
      expect(err.code).toBe('SUPPLIER_UNAVAILABLE');
      expect(fake.count('GET models')).toBe(2);
      // The pause before the call, then the single retry wait.
      expect(t.waits).toEqual([1000, 8000]);
      expect(t.budget.stats.retries).toBe(1);
    });

    it('a single 500 is followed by one successful retry', async () => {
      fake.script('GET catalog', { status: 500 });
      const t = buildTestContext(fake);
      const batch = await t.connector.fetchModels(t.ctx, ['6424'], 'en-GB');
      expect(batch.models).toHaveLength(1);
      expect(fake.count('GET catalog')).toBe(2);
    });

    it('keeps the three waits for 502 / 503 / 504', async () => {
      fake.script(
        'GET catalog',
        { status: 502 },
        { status: 503 },
        { status: 504 },
      );
      const t = buildTestContext(fake);
      const batch = await t.connector.fetchModels(t.ctx, ['6424'], 'en-GB');
      expect(batch.models).toHaveLength(1);
      expect(fake.count('GET catalog')).toBe(4);
      expect(t.waits).toEqual([1000, 2000, 8000, 30000]);
    });

    it('never retries a 400 on a data call', async () => {
      fake.script('GET models', { status: 400 });
      const t = buildTestContext(fake);
      const err = await errorOf(t.connector.listModels(t.ctx));
      expect(err.retryable).toBe(false);
      expect(fake.count('GET models')).toBe(1);
      fake.script('POST stock', { status: 400 });
      await errorOf(t.connector.fetchStock(t.ctx, '2010', () => {}));
      expect(fake.count('POST stock')).toBe(1);
    });

    it('obeys Retry-After on a 503 and on a 429', async () => {
      fake.script('GET tree', {
        status: 503,
        headers: { 'retry-after': '7' },
      });
      const t = buildTestContext(fake, { brand: 'roly' });
      await t.connector.fetchCategories(t.ctx, 'en-GB');
      expect(t.waits).toEqual([1000, 7000]);
      fake.script('GET tree', {
        status: 429,
        headers: { 'retry-after': '11' },
      });
      await t.connector.fetchCategories(t.ctx, 'en-GB');
      expect(t.waits.at(-1)).toBe(11000);
    });

    it('does not retry a 403 and never follows a redirect', async () => {
      fake.script('GET tree', { status: 403 });
      const t = buildTestContext(fake, { brand: 'roly' });
      expect(
        (await errorOf(t.connector.fetchCategories(t.ctx, 'en-GB'))).code,
      ).toBe('SUPPLIER_FORBIDDEN');
      expect(fake.count('GET tree')).toBe(1);
      for (const status of [301, 302, 307, 308]) {
        fake.reset();
        fake.script('GET tree', {
          status,
          headers: {
            location: `https://${PROD_HOST}:2096/api/v1/item/categories/tree`,
          },
        });
        const u = buildTestContext(fake, { brand: 'roly' });
        expect(
          (await errorOf(u.connector.fetchCategories(u.ctx, 'en-GB'))).code,
        ).toBe('SUPPLIER_REDIRECT');
        // One login, one tree call: the bearer was not sent a second time.
        expect(fake.calls.map((c) => c.key)).toEqual([
          'POST login',
          'GET tree',
        ]);
        expect(fake.wire).toEqual([`${DEV_HOST}:2096`, `${DEV_HOST}:2096`]);
      }
    });

    it('refuses an answer above the size cap, declared or not', async () => {
      // A client with small caps on the same calls (the real caps are MBs).
      const connector = new RolyConnector();
      const policy = httpPolicyOf(connector, 'development');
      const small = new SupplierHttp(
        {
          ...policy,
          calls: policy.calls.map((c) => ({ ...c, maxBytes: 2048 })),
        },
        { transport: fake.transport, lookup: fake.lookup, allowPrivate: true },
      );
      const t = buildTestContext(fake);
      const ctx = { ...t.ctx, http: small };
      // Declared by content-length.
      const declared = await errorOf(
        connector.fetchModels(ctx, ['6424'], 'en-GB'),
      );
      expect(declared.code).toBe('SUPPLIER_TOO_LARGE');
      // Not declared (gzip: the decoded size counts), on a buffered call.
      fake.script('GET catalog', { gzip: true });
      const undeclared = await errorOf(
        connector.fetchModels(ctx, ['6424'], 'en-GB'),
      );
      expect(undeclared.code).toBe('SUPPLIER_TOO_LARGE');
      // And on a streamed one.
      fake.script('POST pricelist', { gzip: true });
      const streamed = await errorOf(
        connector.fetchPrices(ctx, { includeOutlet: true }, () => {}),
      );
      expect(streamed.code).toBe('SUPPLIER_TOO_LARGE');
      for (const err of [declared, undeclared, streamed]) {
        expect(err.retryable).toBe(false);
      }
    });

    it('stops at the call cap of the run', async () => {
      const t = buildTestContext(fake, { maxCalls: 2, brand: 'roly' });
      await t.connector.fetchCategories(t.ctx, 'en-GB');
      const err = await errorOf(t.connector.fetchCategories(t.ctx, 'nb-NO'));
      expect(err.code).toBe('SUPPLIER_BUDGET_EXCEEDED');
      expect(fake.count()).toBe(2);
    });

    it('stops between calls when the run is cancelled', async () => {
      const t = buildTestContext(fake, { brand: 'roly' });
      await t.connector.fetchCategories(t.ctx, 'en-GB');
      t.abort.abort();
      const err = await errorOf(t.connector.fetchCategories(t.ctx, 'nb-NO'));
      expect(err.code).toBe('SUPPLIER_CANCELLED');
      expect(fake.count('GET tree')).toBe(1);
    });

    it('puts no login, token or header into any thrown message', async () => {
      const errors: SupplierError[] = [];
      const run = async (
        key: Parameters<FakeRoly['script']>[0],
        fault: Parameters<FakeRoly['script']>[1],
        act: (t: ReturnType<typeof buildTestContext>) => Promise<unknown>,
      ) => {
        fake.reset();
        // Twice: a retryable fault must still fail after its retry.
        fake.script(key, fault, fault, fault, fault);
        const t = buildTestContext(fake);
        errors.push(await errorOf(act(t)));
      };
      // An error body that echoes what the client sent.
      const echo = {
        status: 400,
        body: JSON.stringify({
          message: `denied ${FAKE_USER} ${FAKE_PASSWORD} Bearer abc.def.ghi`,
        }),
      };
      await run('POST login', echo, (t) => t.connector.listModels(t.ctx));
      await run('GET models', echo, (t) => t.connector.listModels(t.ctx));
      await run('GET models', { status: 401 }, (t) =>
        t.connector.listModels(t.ctx),
      );
      await run('GET catalog', { status: 500 }, (t) =>
        t.connector.fetchModels(t.ctx, ['6424'], 'en-GB'),
      );
      await run(
        'POST pricelist',
        { body: `<html>${FAKE_PASSWORD}</html>` },
        (t) =>
          t.connector.fetchPrices(t.ctx, { includeOutlet: true }, () => {}),
      );
      await run('POST stock', { body: `{"error":"${FAKE_PASSWORD}"}` }, (t) =>
        t.connector.fetchStock(t.ctx, '2010', () => {}),
      );
      expect(errors).toHaveLength(6);
      for (const err of errors) {
        const text = [err.message, err.safeMessage, err.stack ?? ''];
        expectNoSecrets(text);
        expect(text.join('\n').includes(FAKE_TOKEN_MARK)).toBe(false);
        if (err instanceof SupplierShapeError) expectNoSecrets(err.detail);
      }
    });
  });
});
