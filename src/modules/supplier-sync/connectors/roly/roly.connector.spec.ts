import {
  FAKE_PASSWORD,
  FAKE_USER,
  FakeRoly,
  installNetworkGuard,
  manifest,
  readFixtureText,
} from '../../testing/fake-roly-server.mockspec';
import {
  buildTestContext,
  fakeCreds,
} from '../../testing/supplier-harness.mockspec';
import { SupplierError, SupplierShapeError } from '../supplier-errors';
import { ROLY_API_HOST, ROLY_CALLS, RolyConnector } from './roly.connector';

async function errorOf(p: Promise<unknown>): Promise<SupplierError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof SupplierError) return e;
    throw e;
  }
  throw new Error('expected a SupplierError');
}

describe('RolyConnector on the fake supplier (synthetic fixtures)', () => {
  const fake = new FakeRoly();
  const expected = manifest().expected;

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
    fake.detailsOverride = undefined;
    fake.username = FAKE_USER;
    fake.password = FAKE_PASSWORD;
  });

  it('declares its host, calls and capabilities', () => {
    const c = new RolyConnector();
    const caps = c.capabilities();
    expect(caps.allowedHosts).toEqual([ROLY_API_HOST]);
    expect(ROLY_API_HOST).toBe('apiext.gorfactory.es');
    expect(caps.mediaHostSuffixes).toEqual(['.gorfactory.es']);
    expect(caps.catalogs).toEqual(['roly', 'stamina', 'roly_stamina']);
    expect(caps.languages).toHaveLength(21);
    expect(caps.languages).toContain('nb-NO');
    expect(caps.languages).not.toContain('sv-SE');
    expect(caps.defaultLanguage).toBe('en-GB');
    expect(caps.priceCurrency).toBe('EUR');
    expect(caps.detailBatchSize).toBe(25);
    expect(caps.stockBatchSize).toBe(100);
    expect(caps.hasChangedSince).toBe(false);
    expect(
      c
        .calls()
        .map((s) => `${s.method} ${s.path}`)
        .sort(),
    ).toEqual([
      'GET /api/categories',
      'GET /api/model',
      'POST /api/model',
      'POST /api/stock',
      'POST /api/token',
    ]);
    expect(ROLY_CALLS.token.maxBytes).toBe(64 * 1024);
    expect(ROLY_CALLS.token.totalTimeoutMs).toBe(20_000);
    expect(ROLY_CALLS.modelList.totalTimeoutMs).toBe(120_000);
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

  describe('verify', () => {
    it('makes one form-encoded login call and returns only non-secret facts', async () => {
      const t = buildTestContext(fake);
      const result = await t.connector.verify(fakeCreds(), t.http);
      expect(result).toEqual({
        ok: true,
        tokenTtlSeconds: 86399,
        tokenType: 'bearer',
      });
      expect(JSON.stringify(result)).not.toContain('SYNTHETIC-TOKEN');
      expect(fake.calls).toHaveLength(1);
      const call = fake.calls[0];
      expect(call.key).toBe('POST token');
      expect(call.headers['content-type']).toBe(
        'application/x-www-form-urlencoded',
      );
      expect(call.headers.authorization).toBeUndefined();
      expect(call.headers.host).toBe(ROLY_API_HOST);
      const form = new URLSearchParams(call.body);
      expect(form.get('grant_type')).toBe('password');
      expect(form.get('username')).toBe(FAKE_USER);
      // Standard form encoding: `+`, `&` and `%` of the password survive.
      expect(form.get('password')).toBe(FAKE_PASSWORD);
    });

    it('reports a rejected login without retrying and without echoing anything', async () => {
      const t = buildTestContext(fake);
      const result = await t.connector.verify(
        { username: FAKE_USER, password: 'wrong' },
        t.http,
      );
      expect(result).toEqual({ ok: false, code: 'SUPPLIER_AUTH_REJECTED' });
      expect(fake.count('POST token')).toBe(1);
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
        { body: readFixtureText('broken.html-error-page.synthetic.html') },
        'SUPPLIER_NOT_JSON',
      ],
      [
        'a body without access_token',
        { body: '{"token":"x"}' },
        'SUPPLIER_SHAPE_MISMATCH',
      ],
      [
        'an oversized body',
        { body: `{"access_token":"${'x'.repeat(70_000)}"}` },
        'SUPPLIER_TOO_LARGE',
      ],
    ])(
      'reports %s as a coded failure, in one call',
      async (_n, fault, code) => {
        fake.script('POST token', fault);
        const t = buildTestContext(fake);
        expect(await t.connector.verify(fakeCreds(), t.http)).toEqual({
          ok: false,
          code,
        });
        expect(fake.count()).toBe(1);
      },
    );
  });

  describe('listModels', () => {
    it('reads the list as a stream and keeps code and change stamp only', async () => {
      const t = buildTestContext(fake);
      const stubs = await t.connector.listModels(t.ctx);
      expect(stubs).toHaveLength(expected.list_rows);
      expect(stubs[0]).toEqual({
        code: 'SYN0001',
        lastModified: '2026-11-02T10:00:00',
      });
      expect(Object.keys(stubs[5])).toEqual(['code', 'lastModified']);
      const call = fake.calls.find((c) => c.key === 'GET model')!;
      expect(call.headers.lang).toBe('en-GB');
      expect(call.headers.catalog).toBe('roly_stamina');
      expect(call.headers.authorization).toMatch(/^Bearer SYNTHETIC-TOKEN-/);
      expect(call.headers['user-agent']).toBe('ShopsDoorSupplierSync/1.0');
      expect(call.headers.cookie).toBeUndefined();
      expect(t.issues).toEqual([]);
    });

    it('reads a gzip answer', async () => {
      fake.script('GET model', { gzip: true });
      const t = buildTestContext(fake);
      expect(await t.connector.listModels(t.ctx)).toHaveLength(
        expected.list_rows,
      );
    });

    it.each([
      [
        'another envelope key',
        '{"models":[{"CODE":"A"}]}',
        '$.data',
        'missing',
      ],
      ['a non-array', '{"data":{"CODE":"A"}}', '$.data', 'object'],
      ['an empty list', '{"data":[]}', '$.data', 'empty array'],
      ['an array root', '[{"CODE":"A"}]', '$', 'array'],
    ])('fails loudly on %s', async (_n, body, path, actual) => {
      fake.script('GET model', { body });
      const t = buildTestContext(fake);
      const err = await errorOf(t.connector.listModels(t.ctx));
      expect(err).toBeInstanceOf(SupplierShapeError);
      expect((err as SupplierShapeError).detail).toMatchObject({
        where: 'GET model',
        path,
        actual,
      });
    });

    it('names the keys it found, never a value', async () => {
      fake.script('GET model', {
        body: '{"models":[{"CODE":"VALUE-XYZ"}],"count":1}',
      });
      const t = buildTestContext(fake);
      const err = await errorOf(t.connector.listModels(t.ctx));
      expect(err.safeMessage).toContain('top-level keys: models, count');
      expect(err.message).not.toContain('VALUE-XYZ');
    });

    it('retries an HTML error page once, then fails as not JSON', async () => {
      const html = readFixtureText('broken.html-error-page.synthetic.html');
      fake.script('GET model', { body: html }, { body: html });
      const t = buildTestContext(fake);
      const err = await errorOf(t.connector.listModels(t.ctx));
      expect(err.code).toBe('SUPPLIER_NOT_JSON');
      expect(fake.count('GET model')).toBe(2);
    });

    it('treats a truncated body as not JSON and succeeds on the retry', async () => {
      fake.script('GET model', { body: '{"data":[{"CODE":"A"},{"CO' });
      const t = buildTestContext(fake);
      const stubs = await t.connector.listModels(t.ctx);
      // No half-read row of the failed attempt is left behind.
      expect(stubs).toHaveLength(expected.list_rows);
      expect(fake.count('GET model')).toBe(2);
    });

    it('skips rows without a code and fails when too many are bad', async () => {
      const rows = (bad: number) =>
        JSON.stringify({
          data: [
            ...Array.from({ length: 100 }, (_x, i) => ({ CODE: `A${i}` })),
            ...Array.from({ length: bad }, () => ({ LASTMODIFIED: 'x' })),
          ],
        });
      fake.script('GET model', { body: rows(2) });
      const t = buildTestContext(fake);
      expect(await t.connector.listModels(t.ctx)).toHaveLength(100);
      expect(t.issues.map((i) => i.code)).toEqual(['ROW_SHAPE', 'ROW_SHAPE']);
      fake.script('GET model', { body: rows(6) });
      const err = await errorOf(t.connector.listModels(t.ctx));
      expect(err.code).toBe('SUPPLIER_SHAPE_MISMATCH');
    });
  });

  describe('fetchModels', () => {
    const codes = ['SYN0001', 'SYN0010', 'SYN0014', 'SYN0041', 'SYN0047'];

    it('sends ids, lang and include_outlet as JSON and normalizes the answer', async () => {
      const t = buildTestContext(fake);
      const batch = await t.connector.fetchModels(t.ctx, codes, 'en-GB', {
        includeOutlet: true,
      });
      const call = fake.calls.find((c) => c.key === 'POST model')!;
      expect(call.headers['content-type']).toBe('application/json');
      expect(call.headers.catalog).toBe('roly_stamina');
      expect(JSON.parse(call.body)).toEqual({
        ids: codes.join(','),
        lang: 'en-GB',
        include_outlet: true,
      });
      expect(batch.models.map((m) => m.code)).toEqual([
        'SYN0001',
        'SYN0010',
        'SYN0014',
        'SYN0041',
      ]);
      expect(batch.notReturned).toEqual(['SYN0047']);
      const m = batch.models[0];
      expect(m.text.title).toBe('Synthetic Model 01');
      expect(m.text.title_src).toBe('SYNTHETIC MODEL 01');
      expect(m.images).toHaveLength(2);
      expect(m.extra).toEqual({
        VIDEO_URL: 'https://static.gorfactory.es/synthetic/video/SYN0001.mp4',
      });
      // 6 + 9 (with the outlet colour) + 6 + 6; the duplicate row of SYN0014
      // and the orphan row are dropped.
      expect(batch.variants).toHaveLength(27);
      expect(batch.variants.every((v) => codes.includes(v.model_code))).toBe(
        true,
      );
      expect(batch.categoryLinks).toHaveLength(4);
      expect(t.issues.map((i) => `${i.code}:${i.ref}`).sort()).toEqual([
        'DUPLICATE_SKU:SYN001401S',
        'ORPHAN_VARIANT:SYN999901M',
      ]);
    });

    it('returns fewer rows without outlet items', async () => {
      const t = buildTestContext(fake);
      const batch = await t.connector.fetchModels(t.ctx, codes, 'en-GB', {
        includeOutlet: false,
      });
      expect(batch.models.map((m) => m.code)).toEqual([
        'SYN0001',
        'SYN0010',
        'SYN0014',
      ]);
      expect(batch.notReturned).toEqual(['SYN0041', 'SYN0047']);
      expect(batch.variants).toHaveLength(18);
    });

    it('reads the second language', async () => {
      const t = buildTestContext(fake);
      const batch = await t.connector.fetchModels(
        t.ctx,
        ['SYN0001', 'SYN0005'],
        'nb-NO',
        {
          includeOutlet: false,
        },
      );
      expect(batch.models[0].text.description).toMatch(
        /^Syntetisk beskrivelse/,
      );
      // SYN0005 has no translation in the fixtures: English comes back.
      expect(batch.models[1].text.description).toMatch(
        /^Synthetic description/,
      );
      expect(batch.variants[0].text.color_src).toBe('HVIT');
    });

    it('reports the unknown fields of each level', async () => {
      const t = buildTestContext(fake);
      await t.connector.fetchModels(t.ctx, ['SYN0001'], 'en-GB', {
        includeOutlet: false,
      });
      const unknown = t.observations
        .filter((o) => o.kind === 'field' && !o.known)
        .map((o) => (o.kind === 'field' ? `${o.level}.${o.field}` : ''));
      expect(unknown.sort()).toEqual(expected.unknown_fields.slice().sort());
    });

    it('fails loudly when the answer has no products array', async () => {
      fake.detailsOverride = JSON.parse(
        readFixtureText('broken.details-no-products.synthetic.json'),
      );
      const t = buildTestContext(fake);
      const err = await errorOf(
        t.connector.fetchModels(t.ctx, ['SYN0001'], 'en-GB', {
          includeOutlet: false,
        }),
      );
      expect(err).toBeInstanceOf(SupplierShapeError);
      expect((err as SupplierShapeError).detail).toMatchObject({
        where: 'POST model',
        path: '$.products',
        expected: 'array',
        actual: 'missing',
        keys_found: ['models', 'categories'],
      });
      // A shape mismatch is not retried.
      expect(fake.count('POST model')).toBe(1);
    });

    it('fails when about 5% of the rows are bad', async () => {
      fake.detailsOverride = JSON.parse(
        readFixtureText('broken.details-bad-rows.synthetic.json'),
      );
      const t = buildTestContext(fake);
      const err = await errorOf(
        t.connector.fetchModels(t.ctx, ['SYN0001'], 'en-GB', {
          includeOutlet: false,
        }),
      );
      expect(err.code).toBe('SUPPLIER_SHAPE_MISMATCH');
      expect(err.safeMessage).toMatch(/6 of 125 rows/);
      expect(t.issues.filter((i) => i.code === 'ROW_SHAPE')).toHaveLength(6);
    });
  });

  describe('fetchCategories and fetchStock', () => {
    it('reads the category tree per language', async () => {
      const t = buildTestContext(fake);
      const en = await t.connector.fetchCategories(t.ctx, 'en-GB');
      expect(en).toHaveLength(expected.categories);
      expect(en.filter((c) => c.parent_id === null)).toHaveLength(
        expected.top_level_categories,
      );
      expect(en[1]).toEqual({
        id: 'T1',
        parent_id: 'T',
        name: 'Short Sleeve',
        name_src: 'SHORT SLEEVE',
      });
      const nb = await t.connector.fetchCategories(t.ctx, 'nb-NO');
      expect(nb[1].name_src).toBe('KORTE ERMER');
      const calls = fake.calls.filter((c) => c.key === 'GET categories');
      expect(calls.map((c) => c.headers.lang)).toEqual(['en-GB', 'nb-NO']);
    });

    it('reads stock for the asked skus; a missing sku is simply absent', async () => {
      fake.stockMissing.add('SYN000101M');
      const t = buildTestContext(fake);
      const stock = await t.connector.fetchStock(t.ctx, [
        'SYN000101S',
        'SYN000101M',
      ]);
      fake.stockMissing.clear();
      expect([...stock.keys()]).toEqual(['SYN000101S']);
      expect(typeof stock.get('SYN000101S')).toBe('number');
      const call = fake.calls.find((c) => c.key === 'POST stock')!;
      expect(JSON.parse(call.body)).toEqual({ ids: 'SYN000101S,SYN000101M' });
    });
  });

  describe('token handling and the budget', () => {
    it('logs in once and reuses the token; the password only travels on the login call', async () => {
      const t = buildTestContext(fake);
      await t.connector.listModels(t.ctx);
      await t.connector.fetchCategories(t.ctx, 'en-GB');
      await t.connector.fetchModels(t.ctx, ['SYN0001'], 'en-GB', {
        includeOutlet: false,
      });
      await t.connector.fetchStock(t.ctx, ['SYN000101S']);
      expect(fake.calls.map((c) => c.key)).toEqual([
        'POST token',
        'GET model',
        'GET categories',
        'POST model',
        'POST stock',
      ]);
      for (const call of fake.calls.slice(1)) {
        const all = JSON.stringify([call.headers, call.body]);
        expect(all).not.toContain(FAKE_PASSWORD);
        expect(all).not.toContain(encodeURIComponent(FAKE_PASSWORD));
        expect(all).not.toContain(FAKE_USER);
      }
      // One call at a time with a pause before each call after the first.
      expect(t.waits).toEqual([1000, 1000, 1000, 1000]);
      expect(t.budget.stats.total).toBe(5);
      expect(Object.keys(t.budget.stats.by_endpoint).sort()).toEqual([
        'GET categories',
        'GET model',
        'POST model',
        'POST stock',
        'POST token',
      ]);
    });

    it('asks for exactly one new token when a data call answers 401', async () => {
      const t = buildTestContext(fake);
      await t.connector.fetchCategories(t.ctx, 'en-GB');
      fake.expireTokens();
      const stubs = await t.connector.listModels(t.ctx);
      expect(stubs.length).toBeGreaterThan(0);
      expect(fake.calls.map((c) => `${c.key} ${c.status}`)).toEqual([
        'POST token 200',
        'GET categories 200',
        'GET model 401',
        'POST token 200',
        'GET model 200',
      ]);
    });

    it('fails with SUPPLIER_AUTH_EXPIRED when the new token is refused too', async () => {
      const t = buildTestContext(fake);
      await t.ctx.token.get();
      fake.expireTokens();
      fake.script('GET model', { status: 401 }, { status: 401 });
      const err = await errorOf(t.connector.listModels(t.ctx));
      expect(err.code).toBe('SUPPLIER_AUTH_EXPIRED');
      expect(fake.count('GET model')).toBe(2);
      expect(fake.count('POST token')).toBe(2);
    });

    it('never retries a rejected login inside a run', async () => {
      const t = buildTestContext(fake, {
        creds: { username: FAKE_USER, password: 'wrong' },
      });
      const err = await errorOf(t.connector.listModels(t.ctx));
      expect(err.code).toBe('SUPPLIER_AUTH_REJECTED');
      expect(fake.count('POST token')).toBe(1);
      expect(fake.count()).toBe(1);
      // The token endpoint echoed the user name; the error text does not.
      expect(err.message).not.toContain(FAKE_USER);
    });

    it('retries two 500s and then succeeds', async () => {
      fake.script('POST model', { status: 500 }, { status: 500 });
      const t = buildTestContext(fake);
      const batch = await t.connector.fetchModels(t.ctx, ['SYN0001'], 'en-GB', {
        includeOutlet: false,
      });
      expect(batch.models).toHaveLength(1);
      expect(fake.count('POST model')).toBe(3);
      expect(t.waits).toEqual([1000, 2000, 8000]);
      expect(t.budget.stats.retries).toBe(2);
    });

    it('obeys Retry-After on a 429', async () => {
      fake.script('GET categories', {
        status: 429,
        headers: { 'retry-after': '7' },
      });
      const t = buildTestContext(fake);
      await t.connector.fetchCategories(t.ctx, 'en-GB');
      expect(t.waits).toEqual([1000, 7000]);
    });

    it('does not retry a 403 and never follows a redirect', async () => {
      fake.script('GET categories', { status: 403 });
      const t = buildTestContext(fake);
      expect(
        (await errorOf(t.connector.fetchCategories(t.ctx, 'en-GB'))).code,
      ).toBe('SUPPLIER_FORBIDDEN');
      expect(fake.count('GET categories')).toBe(1);
      fake.script('GET categories', {
        status: 307,
        headers: { location: 'https://evil.test/api/categories' },
      });
      expect(
        (await errorOf(t.connector.fetchCategories(t.ctx, 'en-GB'))).code,
      ).toBe('SUPPLIER_REDIRECT');
      expect(fake.count('GET categories')).toBe(2);
    });

    it('stops at the call cap of the run', async () => {
      const t = buildTestContext(fake, { maxCalls: 2 });
      await t.connector.fetchCategories(t.ctx, 'en-GB');
      const err = await errorOf(t.connector.fetchCategories(t.ctx, 'nb-NO'));
      expect(err.code).toBe('SUPPLIER_BUDGET_EXCEEDED');
      expect(fake.count()).toBe(2);
    });

    it('stops between calls when the run is cancelled', async () => {
      const t = buildTestContext(fake);
      await t.connector.fetchCategories(t.ctx, 'en-GB');
      t.abort.abort();
      const err = await errorOf(t.connector.fetchCategories(t.ctx, 'nb-NO'));
      expect(err.code).toBe('SUPPLIER_CANCELLED');
      expect(fake.count('GET categories')).toBe(1);
    });
  });
});
