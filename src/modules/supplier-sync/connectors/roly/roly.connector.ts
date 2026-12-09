import { JsonArrayScanner } from '../json-array-scanner';
import { jsonTypeOf } from '../normalize.util';
import { checkEnvelope, checkRows, RowChecker } from '../shape-check';
import type { BudgetedResult, SupplierBudget } from '../supplier-budget';
import type {
  ConnectorCapabilities,
  ConnectorContext,
  FieldSpec,
  ModelBatch,
  ModelStub,
  NormalizedCategory,
  NormalizedModel,
  NormalizedVariant,
  SupplierConnector,
  SupplierCredentials,
  TokenSource,
  VerifyResult,
} from '../supplier-connector';
import {
  errorForStatus,
  SupplierError,
  SupplierShapeError,
} from '../supplier-errors';
import type {
  CallSpec,
  SupplierHttp,
  SupplierResponse,
} from '../supplier-http';
import {
  normalizeCategoryLink,
  normalizeCategoryRow,
  normalizeListRow,
  normalizeModelRow,
  normalizeStockRow,
  normalizeVariantRow,
} from './roly.normalize';
import {
  ROLY_ENVELOPES,
  ROLY_FIELDS,
  ROLY_SHAPES,
  ROLY_SHAPES_SOURCE,
} from './roly.shapes';

/**
 * Roly / Stamina (Gorfactory) connector, read side (design 2.3). Five calls
 * on one host. The payload shapes are SYNTHETIC until the probe output
 * arrives (see roly.shapes.ts); every answer is checked against the table.
 */

export const ROLY_API_HOST = 'apiext.gorfactory.es';
const BASE = `https://${ROLY_API_HOST}/api/`;
const KB = 1024;
const MB = 1024 * KB;

export const ROLY_CALLS = {
  token: {
    key: 'POST token',
    method: 'POST',
    path: '/api/token',
    maxBytes: 64 * KB,
    totalTimeoutMs: 20_000,
    headersTimeoutMs: 20_000,
    isToken: true,
  },
  modelList: {
    key: 'GET model',
    method: 'GET',
    path: '/api/model',
    maxBytes: 64 * MB,
    totalTimeoutMs: 120_000,
    headersTimeoutMs: 120_000,
  },
  details: {
    key: 'POST model',
    method: 'POST',
    path: '/api/model',
    maxBytes: 24 * MB,
    totalTimeoutMs: 60_000,
    headersTimeoutMs: 30_000,
  },
  categories: {
    key: 'GET categories',
    method: 'GET',
    path: '/api/categories',
    maxBytes: 8 * MB,
    totalTimeoutMs: 60_000,
    headersTimeoutMs: 30_000,
  },
  stock: {
    key: 'POST stock',
    method: 'POST',
    path: '/api/stock',
    maxBytes: 4 * MB,
    totalTimeoutMs: 60_000,
    headersTimeoutMs: 30_000,
  },
} as const satisfies Record<string, CallSpec>;

// The language list of the supplier's plugin (no Swedish).
export const ROLY_LANGUAGES = [
  'en-GB',
  'es-ES',
  'ca-ES',
  'cs-CZ',
  'de-DE',
  'el-GR',
  'fr-FR',
  'hr-HR',
  'hu-HU',
  'it-IT',
  'lt-LT',
  'lv-LV',
  'nb-NO',
  'nl-NL',
  'pl-PL',
  'pt-PT',
  'ro-RO',
  'ru-RU',
  'sk-SK',
  'sl-SI',
  'uk-UA',
];

const CAPABILITIES: ConnectorCapabilities = {
  languages: ROLY_LANGUAGES,
  defaultLanguage: 'en-GB',
  // Assumed until the probe (and the supplier's written answer) confirm it.
  priceCurrency: 'EUR',
  catalogs: ['roly', 'stamina', 'roly_stamina'],
  defaultCatalog: 'roly_stamina',
  hasChangedSince: false,
  detailBatchSize: 25,
  stockBatchSize: 100,
  allowedHosts: [ROLY_API_HOST],
  mediaHostSuffixes: ['.gorfactory.es'],
  shapesSource: ROLY_SHAPES_SOURCE,
};

interface LoginResult {
  token: string;
  ttlSeconds: number | null;
  tokenType: string | null;
}

/** A 2xx body as JSON, or SUPPLIER_NOT_JSON (retryable once). */
function parseJson(where: string, res: SupplierResponse): unknown {
  try {
    // A leading byte order mark is not part of the document.
    return JSON.parse(
      res.body.toString('utf8').replace(/^\uFEFF/, ''),
    ) as unknown;
  } catch {
    throw new SupplierError(
      'SUPPLIER_NOT_JSON',
      `${where}: the answer is not JSON`,
      { retryable: true, maxRetries: 1 },
    );
  }
}

function assertOk(spec: CallSpec, res: SupplierResponse): void {
  if (res.status >= 200 && res.status < 300) return;
  throw errorForStatus(spec.key, res.status, res.headers, !!spec.isToken);
}

export class RolyConnector implements SupplierConnector {
  readonly key = 'roly';
  readonly nameKey = 'supplierSync.connectors.roly';

  capabilities(): ConnectorCapabilities {
    return CAPABILITIES;
  }

  credentialFields(): FieldSpec[] {
    return [
      {
        name: 'username',
        labelKey: 'supplierSync.connection.username',
        secret: false,
        maxLength: 128,
      },
      {
        name: 'password',
        labelKey: 'supplierSync.connection.password',
        secret: true,
        maxLength: 256,
      },
    ];
  }

  calls(): CallSpec[] {
    return Object.values(ROLY_CALLS);
  }

  // -- Login -----------------------------------------------------------------

  /** One login call. The body is standard form encoding. */
  private async login(
    creds: SupplierCredentials,
    http: SupplierHttp,
    signal?: AbortSignal,
  ): Promise<BudgetedResult<LoginResult>> {
    const spec = ROLY_CALLS.token;
    const res = await http.request({
      method: spec.method,
      url: `${BASE}token`,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'password',
        username: creds.username,
        password: creds.password,
      }).toString(),
      signal,
    });
    // The error body is never stored or parsed: it may echo the user name.
    assertOk(spec, res);
    const body = parseJson(spec.key, res);
    const F = ROLY_FIELDS.token;
    if (jsonTypeOf(body) !== 'object') {
      throw new SupplierShapeError({
        where: spec.key,
        path: '$',
        expected: 'object',
        actual: jsonTypeOf(body),
      });
    }
    const obj = body as Record<string, unknown>;
    const token = obj[F.accessToken];
    if (typeof token !== 'string' || token === '') {
      throw new SupplierShapeError({
        where: spec.key,
        path: `$.${F.accessToken}`,
        expected: 'string',
        actual: F.accessToken in obj ? jsonTypeOf(token) : 'missing',
        keys_found: Object.keys(obj),
      });
    }
    const ttl = Number(obj[F.expiresIn]);
    const type = obj[F.tokenType];
    return {
      bytes: res.bytes,
      value: {
        token,
        ttlSeconds: Number.isFinite(ttl) && ttl > 0 ? Math.round(ttl) : null,
        tokenType: typeof type === 'string' ? type.slice(0, 32) : null,
      },
    };
  }

  async verify(
    creds: SupplierCredentials,
    http: SupplierHttp,
  ): Promise<VerifyResult> {
    try {
      // The token is dropped at once: only non-secret facts are returned.
      const { value } = await this.login(creds, http);
      return {
        ok: true,
        tokenTtlSeconds: value.ttlSeconds,
        tokenType: value.tokenType,
      };
    } catch (e) {
      if (e instanceof SupplierError) return { ok: false, code: e.code };
      throw e;
    }
  }

  createTokenSource(
    creds: SupplierCredentials,
    http: SupplierHttp,
    budget: SupplierBudget,
    signal?: AbortSignal,
  ): TokenSource {
    let token: string | null = null;
    const obtain = async () => {
      const out = await budget.run(ROLY_CALLS.token.key, () =>
        this.login(creds, http, signal),
      );
      token = out.token;
      return out.token;
    };
    return {
      get: async () => token ?? (await obtain()),
      renew: async () => {
        token = null;
        return obtain();
      },
    };
  }

  // -- Data calls ------------------------------------------------------------

  /**
   * One data call through the budget. A 401 triggers exactly one new token
   * call; a second 401 fails with SUPPLIER_AUTH_EXPIRED.
   */
  private async authed<T>(
    ctx: ConnectorContext,
    spec: CallSpec,
    attempt: (token: string) => Promise<BudgetedResult<T>>,
  ): Promise<T> {
    let token = await ctx.token.get();
    try {
      return await ctx.budget.run(spec.key, () => attempt(token));
    } catch (e) {
      if (!(e instanceof SupplierError) || !e.unauthorized) throw e;
    }
    token = await ctx.token.renew();
    return ctx.budget.run(spec.key, () => attempt(token));
  }

  async listModels(ctx: ConnectorContext): Promise<ModelStub[]> {
    const spec = ROLY_CALLS.modelList;
    const key = ROLY_ENVELOPES.modelList.arrayKey;
    const result = await this.authed(ctx, spec, async (token) => {
      // Fresh state per attempt: a retried call leaves no half-read rows.
      const stubs: ModelStub[] = [];
      const checker = new RowChecker(
        spec.key,
        ROLY_SHAPES.listRow,
        ROLY_FIELDS.listRow.code,
      );
      let badJson = false;
      let unusable = 0;
      const scanner = new JsonArrayScanner(key, (text, index) => {
        let row: unknown;
        try {
          row = JSON.parse(text) as unknown;
        } catch {
          badJson = true;
          return;
        }
        const ok = checker.check(row, index);
        const stub = ok ? normalizeListRow(ok) : null;
        // Only the code and the change stamp are kept per row.
        if (stub) stubs.push(stub);
        else if (ok) unusable += 1;
      });
      const res = await ctx.http.request({
        method: spec.method,
        url: `${BASE}model`,
        headers: { lang: CAPABILITIES.defaultLanguage, catalog: ctx.catalog },
        bearer: token,
        signal: ctx.signal,
        sink: (chunk) => scanner.write(chunk),
      });
      assertOk(spec, res);
      const scan = scanner.end();
      const notJson = () =>
        new SupplierError(
          'SUPPLIER_NOT_JSON',
          `${spec.key}: the answer is not JSON`,
          { retryable: true, maxRetries: 1 },
        );
      if (scan.rootType !== 'object' && scan.rootType !== 'array') {
        throw notJson();
      }
      if (scan.rootType !== 'object') {
        throw new SupplierShapeError({
          where: spec.key,
          path: '$',
          expected: 'object',
          actual: scan.rootType,
        });
      }
      if (!scan.complete || badJson) throw notJson();
      if (scan.foundType !== 'array') {
        throw new SupplierShapeError({
          where: spec.key,
          path: `$.${key}`,
          expected: 'array',
          actual: scan.found ? String(scan.foundType) : 'missing',
          keys_found: scan.keys,
        });
      }
      if (scan.count === 0) {
        throw new SupplierShapeError({
          where: spec.key,
          path: `$.${key}`,
          expected: 'array with at least one row',
          actual: 'empty array',
          keys_found: scan.keys,
        });
      }
      return { bytes: res.bytes, value: { stubs, checker, unusable } };
    });
    // Findings of the successful attempt only.
    result.checker.finish(ctx);
    if (result.unusable > 0) {
      ctx.issue({
        level: 'ERROR',
        code: 'ROW_SHAPE',
        message: `${spec.key}: ${result.unusable} row(s) of the model list have no usable code (empty or longer than 64 characters); they are left out.`,
      });
    }
    return result.stubs;
  }

  async fetchModels(
    ctx: ConnectorContext,
    codes: string[],
    lang: string,
    opts: { includeOutlet: boolean },
  ): Promise<ModelBatch> {
    const spec = ROLY_CALLS.details;
    const env = ROLY_ENVELOPES.details;
    const body = await this.authed(ctx, spec, async (token) => {
      const res = await ctx.http.request({
        method: spec.method,
        url: `${BASE}model`,
        headers: { 'Content-Type': 'application/json', catalog: ctx.catalog },
        body: JSON.stringify({
          ids: codes.join(','),
          lang,
          include_outlet: opts.includeOutlet,
        }),
        bearer: token,
        signal: ctx.signal,
      });
      assertOk(spec, res);
      return { bytes: res.bytes, value: parseJson(spec.key, res) };
    });
    const arrays = checkEnvelope(spec.key, body, [
      env.models,
      env.variants,
      env.categories,
    ]);
    const media = CAPABILITIES.mediaHostSuffixes;
    // A row that passed the type check but has no usable key code (empty, or
    // longer than the ledger column): reported, never cut to fit.
    const unusable = (level: string) =>
      ctx.issue({
        level: 'ERROR',
        code: 'ROW_SHAPE',
        message: `${spec.key}: a row of ${level}[] has no usable code (empty or longer than 64 characters); it is left out.`,
      });

    const models: NormalizedModel[] = [];
    const seenModels = new Set<string>();
    for (const row of checkRows(
      spec.key,
      ROLY_SHAPES.model,
      arrays[env.models],
      ctx,
      ROLY_FIELDS.model.code,
    )) {
      const m = normalizeModelRow(row, {
        catalog: ctx.catalog,
        mediaHostSuffixes: media,
      });
      if (!m) {
        unusable(env.models);
        continue;
      }
      if (seenModels.has(m.code)) {
        ctx.issue({
          level: 'WARN',
          code: 'DUPLICATE_MODEL',
          ref: m.code,
          message:
            'The model appears more than once in one answer; the first row is kept.',
        });
        continue;
      }
      seenModels.add(m.code);
      models.push(m);
    }

    const variants: NormalizedVariant[] = [];
    const seenSkus = new Set<string>();
    for (const row of checkRows(
      spec.key,
      ROLY_SHAPES.variant,
      arrays[env.variants],
      ctx,
      ROLY_FIELDS.variant.sku,
    )) {
      const v = normalizeVariantRow(row, { mediaHostSuffixes: media });
      if (!v) {
        unusable(env.variants);
        continue;
      }
      if (!seenModels.has(v.model_code)) {
        ctx.issue({
          level: 'WARN',
          code: 'ORPHAN_VARIANT',
          ref: v.sku,
          message:
            'The variant names a model that is not in the same answer; it is dropped.',
        });
        continue;
      }
      if (seenSkus.has(v.sku)) {
        ctx.issue({
          level: 'WARN',
          code: 'DUPLICATE_SKU',
          ref: v.sku,
          message:
            'The variant sku appears more than once; the first row is kept.',
        });
        continue;
      }
      seenSkus.add(v.sku);
      variants.push(v);
    }

    const categoryLinks: { modelCode: string; categoryId: string }[] = [];
    const seenLinks = new Set<string>();
    for (const row of checkRows(
      spec.key,
      ROLY_SHAPES.categoryLink,
      arrays[env.categories],
      ctx,
      ROLY_FIELDS.categoryLink.id,
    )) {
      const link = normalizeCategoryLink(row);
      if (!link || link.modelCode === null) continue;
      if (!seenModels.has(link.modelCode)) continue;
      const k = `${link.modelCode}\u0000${link.categoryId}`;
      if (seenLinks.has(k)) continue;
      seenLinks.add(k);
      categoryLinks.push({
        modelCode: link.modelCode,
        categoryId: link.categoryId,
      });
    }

    return {
      models,
      variants,
      categoryLinks,
      notReturned: codes.filter((c) => !seenModels.has(c)),
    };
  }

  async fetchCategories(
    ctx: ConnectorContext,
    lang: string,
  ): Promise<NormalizedCategory[]> {
    const spec = ROLY_CALLS.categories;
    const key = ROLY_ENVELOPES.categories.arrayKey;
    const body = await this.authed(ctx, spec, async (token) => {
      const res = await ctx.http.request({
        method: spec.method,
        url: `${BASE}categories`,
        headers: { lang, catalog: ctx.catalog },
        bearer: token,
        signal: ctx.signal,
      });
      assertOk(spec, res);
      return { bytes: res.bytes, value: parseJson(spec.key, res) };
    });
    const arrays = checkEnvelope(spec.key, body, [key]);
    const out: NormalizedCategory[] = [];
    const seen = new Set<string>();
    for (const row of checkRows(
      spec.key,
      ROLY_SHAPES.category,
      arrays[key],
      ctx,
      ROLY_FIELDS.category.id,
    )) {
      const c = normalizeCategoryRow(row);
      if (!c || seen.has(c.id)) continue;
      seen.add(c.id);
      out.push(c);
    }
    return out;
  }

  async fetchStock(
    ctx: ConnectorContext,
    skus: string[],
  ): Promise<Map<string, number | null>> {
    const spec = ROLY_CALLS.stock;
    const key = ROLY_ENVELOPES.stock.arrayKey;
    const body = await this.authed(ctx, spec, async (token) => {
      const res = await ctx.http.request({
        method: spec.method,
        url: `${BASE}stock`,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: skus.join(',') }),
        bearer: token,
        signal: ctx.signal,
      });
      assertOk(spec, res);
      return { bytes: res.bytes, value: parseJson(spec.key, res) };
    });
    const arrays = checkEnvelope(spec.key, body, [key]);
    const out = new Map<string, number | null>();
    for (const row of checkRows(
      spec.key,
      ROLY_SHAPES.stock,
      arrays[key],
      ctx,
      ROLY_FIELDS.stock.sku,
    )) {
      const s = normalizeStockRow(row);
      if (s && !out.has(s.sku)) out.set(s.sku, s.quantity);
    }
    return out;
  }
}
