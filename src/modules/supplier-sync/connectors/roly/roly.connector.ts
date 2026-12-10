import { WRONG_REQUEST_RETRY_WAIT_MS } from '../../supplier-sync.constants';
import { encodeForm } from '../form-body';
import { ANY_ARRAY, JsonArrayScanner } from '../json-array-scanner';
import { jsonTypeOf } from '../normalize.util';
import { checkEnvelope, RowChecker, type LevelShape } from '../shape-check';
import type { BudgetedResult, SupplierBudget } from '../supplier-budget';
import type {
  ConnectorCapabilities,
  ConnectorContext,
  ConnectorIssue,
  FieldSpec,
  ModelBatch,
  ModelStub,
  NormalizedCategory,
  NormalizedModel,
  NormalizedPrice,
  NormalizedStock,
  NormalizedVariant,
  ShapeObservation,
  StreamedModel,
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
  CATALOG_BATCH_MAX_BYTES,
  CATALOG_BATCH_TIMEOUT_MS,
  CATALOG_VERSION,
  MODEL_LIST_SEPARATOR,
  ROLY_BRANDS,
  ROLY_CALLS,
  ROLY_ENVIRONMENTS,
  ROLY_HOSTS,
  ROLY_TREE_BRANDS,
  ROLY_WAREHOUSES,
  type RolyEnvironment,
} from './roly.calls';
import {
  groupModel,
  normalizeCatalogRow,
  normalizeCategoryTree,
  normalizeModelId,
  normalizePriceRow,
  normalizeStockRow,
  type RowModelPart,
} from './roly.normalize';
import {
  ROLY_ENVELOPES,
  ROLY_FIELDS,
  ROLY_SHAPES,
  ROLY_SHAPES_SOURCE,
} from './roly.shapes';

/**
 * Roly / Stamina (Gorfactory) connector, read side, on the supplier's
 * official client API "WSCLIENTS" (plans/namez-business/
 * WSCLIENTS-CONNECTOR-DESIGN.md). Six read calls on the one host of the
 * connection's environment. The payload shapes were compared with the
 * read-only probe of 2026-12-09 except the Roly price tiers (see
 * roly.shapes.ts, ROLY_SHAPES_BY_PART); every answer is checked against the
 * table.
 *
 * The login is the supplier's Extranet user and its token could reach order
 * and document calls: none of them is in the call list, so the HTTP client
 * cannot send one.
 */

// The language list of the supplier's older plugin API. WSCLIENTS documents
// the format (xx-XX) but no list, so these are unverified here, except
// en-GB and sv-SE: the probe of 2026-12-09 got a Swedish answer whose text
// differs from the English one for the same models.
export const ROLY_LANGUAGES = [
  'en-GB',
  'sv-SE',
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
  // The currency a price row is expected to carry; another one is refused.
  priceCurrency: 'EUR',
  brands: ROLY_BRANDS,
  defaultBrand: 'roly_stamina',
  environments: ROLY_ENVIRONMENTS,
  // The test system first: its data may be stale, but nothing real is touched.
  defaultEnvironment: 'development',
  writeEnvironments: ['production'],
  hostByEnvironment: { ...ROLY_HOSTS },
  warehouses: ROLY_WAREHOUSES,
  // Murcia, the central warehouse: showing less stock than exists is safer
  // than promising stock of a branch that may not ship to the customer.
  defaultWarehouses: ['2010'],
  stockMode: 'warehouse',
  // The probe of 2026-12-09 (PROBE-FINDINGS.md, phase 4): the stock answer
  // lists zero rows too, so a missing row says nothing about stock.
  stockAbsentMeans: 'unknown',
  hasPriceList: true,
  // No change stamp exists: change detection is the ledger's content hash.
  hasChangedSince: false,
  detailBatchSize: 25,
  mediaHostSuffixes: ['.gorfactory.es'],
  // Every image field of the probe sample of 2026-12-09 was on this one
  // host (PROBE-FINDINGS.md, phase 5). Redirects and picture headers were
  // not probed: the fetcher never follows a redirect.
  mediaHosts: ['static.gorfactory.es'],
  mediaHostsSource: 'probe',
  shapesSource: ROLY_SHAPES_SOURCE,
  catalogVersion: CATALOG_VERSION,
};

/** A token this close to its expiry is renewed before the next call. */
const TOKEN_RENEW_MARGIN_MS = 10 * 60_000;
/** Models handed over per chunk of the whole-brand stream, at most. */
const STREAM_QUEUE_MAX = 5_000;

interface LoginResult {
  token: string;
  /** Epoch ms of the token's `exp` claim; null when it has none. */
  expiresAt: number | null;
}

/**
 * The `exp` claim of a JWT, as epoch ms. The signature is not checked and no
 * other claim is read: the value is only a hint for when to log in again.
 */
export function jwtExpiry(token: string): number | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const claims = JSON.parse(
      Buffer.from(parts[1], 'base64url').toString('utf8'),
    ) as { exp?: unknown } | null;
    const exp = claims?.exp;
    return typeof exp === 'number' && Number.isFinite(exp) && exp > 0
      ? Math.round(exp * 1000)
      : null;
  } catch {
    return null;
  }
}

const notJson = (where: string) =>
  new SupplierError('SUPPLIER_NOT_JSON', `${where}: the answer is not JSON`, {
    retryable: true,
    maxRetries: 1,
  });

/** A 2xx body as JSON, or SUPPLIER_NOT_JSON (retryable once). */
function parseJson(where: string, res: SupplierResponse): unknown {
  try {
    // A leading byte order mark is not part of the document.
    return JSON.parse(
      res.body.toString('utf8').replace(/^\uFEFF/, ''),
    ) as unknown;
  } catch {
    throw notJson(where);
  }
}

function assertOk(spec: CallSpec, res: SupplierResponse): void {
  if (res.status >= 200 && res.status < 300) return;
  // The manual documents 500 as "wrong request" on the item calls: the same
  // request would fail again, so it is tried once more and no further.
  throw errorForStatus(
    spec.key,
    res.status,
    res.headers,
    !!spec.isToken,
    WRONG_REQUEST_RETRY_WAIT_MS,
  );
}

function baseUrl(environment: string): string {
  if (!Object.hasOwn(ROLY_HOSTS, environment)) {
    throw new SupplierError(
      'SUPPLIER_HOST_NOT_ALLOWED',
      'unknown supplier environment',
    );
  }
  return `https://${ROLY_HOSTS[environment as RolyEnvironment]}`;
}

function callUrl(
  environment: string,
  spec: CallSpec,
  query?: Record<string, string>,
): string {
  const search = query ? `?${new URLSearchParams(query).toString()}` : '';
  return `${baseUrl(environment)}${spec.path}${search}`;
}

type Sink = Pick<ConnectorContext, 'issue' | 'observe'>;

/**
 * Reads catalogue rows one at a time: shape check, normalization and the
 * findings about them. Findings are buffered and handed to the context by
 * `finish`, so a retried call leaves no trace of its failed attempt.
 */
class CatalogReader {
  private readonly checker: RowChecker;
  private readonly seenSkus = new Set<string>();
  private readonly issues: ConnectorIssue[] = [];
  private readonly facts = new Map<
    string,
    ShapeObservation & { kind: 'fact' }
  >();
  private readonly flagsUnparsed = new Set<string>();
  private unusable = 0;

  constructor(
    private readonly where: string,
    private readonly media: readonly string[],
  ) {
    this.checker = new RowChecker(
      where,
      ROLY_SHAPES.catalogRow,
      ROLY_FIELDS.catalog.sku,
    );
  }

  private fact(
    topic: 'flag_vocab' | 'list_separators' | 'field_varies',
    key: string,
    value: string,
  ): void {
    const id = `${topic}\u0000${key}\u0000${value}`;
    const known = this.facts.get(id);
    if (known) known.count = (known.count ?? 1) + 1;
    else this.facts.set(id, { kind: 'fact', topic, key, value, count: 1 });
  }

  /** The usable row, else null (not an object, no key code, a repeated sku). */
  read(raw: unknown, index: number) {
    const checked = this.checker.check(raw, index);
    if (!checked) return null;
    const row = normalizeCatalogRow(checked, { mediaHostSuffixes: this.media });
    if (!row) {
      this.unusable += 1;
      return null;
    }
    const sku = row.variant.sku;
    if (this.seenSkus.has(sku)) {
      this.issues.push({
        level: 'WARN',
        code: 'DUPLICATE_SKU',
        ref: sku,
        message: 'The item code appears more than once; the first row is kept.',
      });
      return null;
    }
    this.seenSkus.add(sku);
    if (row.composition_ok === false) {
      this.issues.push({
        level: 'INFO',
        code: 'ITEMCODE_COMPOSITION',
        ref: sku,
        message:
          'The item code is not family code + model id + size code + colour code.',
      });
    }
    for (const field of row.flags_unparsed) this.flagsUnparsed.add(field);
    for (const [field, word] of Object.entries(row.flag_words)) {
      this.fact('flag_vocab', field, word);
    }
    for (const [field, seps] of Object.entries(row.separators)) {
      if (seps.length === 0) this.fact('list_separators', field, 'single');
      for (const sep of seps) this.fact('list_separators', field, sep);
    }
    return row;
  }

  /** The model of its rows, with a finding when the rows disagree. */
  group(parts: RowModelPart[], variants: NormalizedVariant[]): NormalizedModel {
    const { model, varies } = groupModel(parts, variants, {
      mediaHostSuffixes: this.media,
    });
    if (varies.length > 0) {
      for (const field of varies) this.fact('field_varies', field, 'models');
      this.issues.push({
        level: 'INFO',
        code: 'MODEL_FIELD_VARIES',
        ref: model.code,
        // Field names only, never a value.
        message: `Rows of the model disagree on: ${varies.join(', ')}.`,
      });
    }
    return model;
  }

  finish(ctx: Sink): void {
    this.checker.finish(ctx);
    for (const fact of this.facts.values()) ctx.observe(fact);
    for (const issue of this.issues) ctx.issue(issue);
    for (const field of this.flagsUnparsed) {
      ctx.issue({
        level: 'WARN',
        code: 'FLAG_UNPARSED',
        ref: field,
        message: `${this.where}: the field ${field} holds a word that is neither yes nor no; it is kept as unknown.`,
      });
    }
    if (this.unusable > 0) {
      ctx.issue({
        level: 'ERROR',
        code: 'ROW_SHAPE',
        message: `${this.where}: ${this.unusable} row(s) have no usable item or model code (empty or longer than 64 characters); they are left out.`,
      });
    }
  }
}

export interface RolyConnectorDeps {
  /** Clock of the token expiry hint (specs). */
  now?: () => number;
}

export class RolyConnector implements SupplierConnector {
  readonly key = 'roly';
  readonly nameKey = 'supplierSync.connectors.roly';
  private readonly now: () => number;

  constructor(deps: RolyConnectorDeps = {}) {
    this.now = deps.now ?? Date.now;
  }

  capabilities(): ConnectorCapabilities {
    return CAPABILITIES;
  }

  credentialFields(): FieldSpec[] {
    return [
      {
        name: 'username',
        // The supplier's Extranet user (API access is enabled by its sales
        // representative).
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

  /** One login call. The body is form data; `scope` is never sent. */
  private async login(
    creds: SupplierCredentials,
    http: SupplierHttp,
    environment: string,
    signal?: AbortSignal,
  ): Promise<BudgetedResult<LoginResult>> {
    const spec = ROLY_CALLS.login;
    const form = encodeForm({
      username: creds.username,
      password: creds.password,
    });
    const res = await http.request({
      method: spec.method,
      url: callUrl(environment, spec),
      headers: { 'Content-Type': form.contentType },
      body: form.body,
      signal,
    });
    // The error body is never stored or parsed: it may echo the user name.
    assertOk(spec, res);
    const body = parseJson(spec.key, res);
    const field = ROLY_FIELDS.login.token;
    if (jsonTypeOf(body) !== 'object') {
      throw new SupplierShapeError({
        where: spec.key,
        path: '$',
        expected: 'object',
        actual: jsonTypeOf(body),
      });
    }
    const obj = body as Record<string, unknown>;
    const token = Object.hasOwn(obj, field) ? obj[field] : undefined;
    if (typeof token !== 'string' || token === '') {
      throw new SupplierShapeError({
        where: spec.key,
        path: `$.${field}`,
        expected: 'string',
        actual: Object.hasOwn(obj, field) ? jsonTypeOf(token) : 'missing',
        keys_found: Object.keys(obj),
      });
    }
    return { bytes: res.bytes, value: { token, expiresAt: jwtExpiry(token) } };
  }

  async verify(
    creds: SupplierCredentials,
    http: SupplierHttp,
    environment: string,
  ): Promise<VerifyResult> {
    try {
      // The token is dropped at once: only non-secret facts are returned.
      const { value } = await this.login(creds, http, environment);
      return {
        ok: true,
        tokenTtlSeconds:
          value.expiresAt === null
            ? null
            : Math.max(0, Math.round((value.expiresAt - this.now()) / 1000)),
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
    environment: string,
    signal?: AbortSignal,
  ): TokenSource {
    // Memory of this run only: never written to the database, a file or a log.
    let token: string | null = null;
    let expiresAt: number | null = null;
    const obtain = async () => {
      const out = await budget.run(ROLY_CALLS.login.key, () =>
        this.login(creds, http, environment, signal),
      );
      token = out.token;
      // A hint that already says "expires now" would mean a login per call:
      // such a hint is ignored, a 401 still renews the token.
      expiresAt =
        out.expiresAt !== null &&
        out.expiresAt - this.now() > TOKEN_RENEW_MARGIN_MS
          ? out.expiresAt
          : null;
      return out.token;
    };
    return {
      get: async () => {
        if (
          token !== null &&
          (expiresAt === null || expiresAt - this.now() > TOKEN_RENEW_MARGIN_MS)
        ) {
          return token;
        }
        return obtain();
      },
      renew: async () => {
        token = null;
        return obtain();
      },
    };
  }

  // -- Data calls ------------------------------------------------------------

  /**
   * One data call through the budget. A 401 triggers exactly one new login;
   * a second 401 fails with SUPPLIER_AUTH_EXPIRED.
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
    const spec = ROLY_CALLS.models;
    const body = await this.authed(ctx, spec, async (token) => {
      const res = await ctx.http.request({
        method: spec.method,
        url: callUrl(ctx.environment, spec, { brand: ctx.brand }),
        bearer: token,
        signal: ctx.signal,
      });
      assertOk(spec, res);
      return { bytes: res.bytes, value: parseJson(spec.key, res) };
    });
    if (!Array.isArray(body) || body.length === 0) {
      throw new SupplierShapeError({
        where: spec.key,
        path: '$',
        expected: 'array with at least one model id',
        actual: Array.isArray(body) ? 'empty array' : jsonTypeOf(body),
        ...(jsonTypeOf(body) === 'object'
          ? { keys_found: Object.keys(body as object) }
          : {}),
      });
    }
    const stubs: ModelStub[] = [];
    let unusable = 0;
    for (const entry of body) {
      const stub = normalizeModelId(entry);
      if (stub) stubs.push(stub);
      else unusable += 1;
    }
    ctx.observe({
      kind: 'level',
      level: 'models[]',
      rows: body.length,
      expected: [],
    });
    if (unusable > 0) {
      ctx.issue({
        level: 'ERROR',
        code: 'ROW_SHAPE',
        message: `${spec.key}: ${unusable} entr(ies) of the model id list are not a usable id (not text, empty, longer than 32 characters or with other characters than letters, digits, '.', '_' and '-'); they are left out.`,
      });
    }
    if (stubs.length === 0) {
      throw new SupplierShapeError({
        where: spec.key,
        path: 'models[]',
        expected: 'at least one usable model id',
        actual: `0 of ${body.length} entries`,
      });
    }
    return stubs;
  }

  async fetchModels(
    ctx: ConnectorContext,
    ids: string[],
    lang: string,
  ): Promise<ModelBatch> {
    const spec = ROLY_CALLS.catalog;
    const key = ROLY_ENVELOPES.catalog.arrayKey;
    const body = await this.authed(ctx, spec, async (token) => {
      const res = await ctx.http.request({
        method: spec.method,
        url: callUrl(ctx.environment, spec, {
          lang,
          brand: ctx.brand,
          modelList: ids.join(MODEL_LIST_SEPARATOR),
        }),
        bearer: token,
        signal: ctx.signal,
        // A batch is held to less than the whole-brand stream of this call.
        maxBytes: CATALOG_BATCH_MAX_BYTES,
        totalTimeoutMs: CATALOG_BATCH_TIMEOUT_MS,
      });
      assertOk(spec, res);
      return { bytes: res.bytes, value: parseJson(spec.key, res) };
    });
    const rows = checkEnvelope(spec.key, body, [key])[key];
    const reader = new CatalogReader(spec.key, CAPABILITIES.mediaHostSuffixes);
    // Grouped by model code over the whole answer (rows of one model need
    // not be adjacent here), in the order the models first appear.
    const groups = new Map<
      string,
      { parts: RowModelPart[]; variants: NormalizedVariant[] }
    >();
    rows.forEach((raw, index) => {
      const row = reader.read(raw, index);
      if (!row) return;
      const group = groups.get(row.model.code) ?? { parts: [], variants: [] };
      group.parts.push(row.model);
      group.variants.push(row.variant);
      groups.set(row.model.code, group);
    });
    const models: NormalizedModel[] = [];
    const variants: NormalizedVariant[] = [];
    for (const group of groups.values()) {
      models.push(reader.group(group.parts, group.variants));
      variants.push(...group.variants);
    }
    reader.finish(ctx);
    const returned = new Set(models.map((m) => m.model_id));
    // `modelid` may be null in a row (Swagger allows it). Such a model is
    // matched by its code, which ends with the model id (family + model):
    // without this every asked id would be reported as not returned.
    const unnamed = models
      .filter((m) => m.model_id === null)
      .map((m) => m.code);
    return {
      models,
      variants,
      notReturned: ids.filter(
        (id) => !returned.has(id) && !unnamed.some((c) => c.endsWith(id)),
      ),
    };
  }

  async streamModels(
    ctx: ConnectorContext,
    lang: string,
    onModel: (model: StreamedModel) => Promise<void>,
  ): Promise<{ models: number }> {
    const spec = ROLY_CALLS.catalog;
    const key = ROLY_ENVELOPES.catalog.arrayKey;
    // Models handed over so far. Once one was, nothing is tried again: the
    // caller has already written it.
    let delivered = 0;
    let callbackError: Error | null = null;
    const result = await this.authed(ctx, spec, async (token) => {
      if (delivered > 0) {
        throw new SupplierError(
          'SUPPLIER_UNAVAILABLE',
          `${spec.key}: the whole-brand answer broke off after ${delivered} model(s); it is not read twice`,
        );
      }
      const reader = new CatalogReader(
        spec.key,
        CAPABILITIES.mediaHostSuffixes,
      );
      const closed = new Set<string>();
      interface Group {
        code: string;
        parts: RowModelPart[];
        variants: NormalizedVariant[];
      }
      let current: Group | null = null;
      const ready: StreamedModel[] = [];
      let badJson = false;
      let nonAdjacent = false;
      const close = (group: Group | null) => {
        current = null;
        if (!group) return;
        closed.add(group.code);
        ready.push({
          model: reader.group(group.parts, group.variants),
          variants: group.variants,
        });
      };
      const scanner = new JsonArrayScanner(key, (text, index) => {
        let raw: unknown;
        try {
          raw = JSON.parse(text) as unknown;
        } catch {
          badJson = true;
          return;
        }
        const row = reader.read(raw, index);
        if (!row) return;
        let group: Group | null = current;
        if (group && group.code !== row.model.code) {
          close(group);
          group = null;
        }
        if (!group) {
          // A model whose rows already ended comes back: the rows are not
          // adjacent, so a model cannot be closed while streaming.
          if (closed.has(row.model.code)) nonAdjacent = true;
          group = { code: row.model.code, parts: [], variants: [] };
          current = group;
        }
        group.parts.push(row.model);
        group.variants.push(row.variant);
      });
      const drain = async () => {
        if (nonAdjacent) {
          throw new SupplierShapeError({
            where: spec.key,
            path: `${key}[]`,
            expected: 'the rows of one model next to each other',
            actual: 'a model code that comes back after other models',
          });
        }
        if (ready.length > STREAM_QUEUE_MAX) {
          throw new SupplierError(
            'SUPPLIER_TOO_LARGE',
            `${spec.key}: too many models in one chunk of the answer`,
          );
        }
        for (const model of ready.splice(0)) {
          try {
            await onModel(model);
          } catch (e) {
            callbackError =
              e instanceof Error ? e : new Error('stream callback failed');
            throw e;
          }
          delivered += 1;
        }
      };
      let res: SupplierResponse;
      try {
        res = await ctx.http.request({
          method: spec.method,
          url: callUrl(ctx.environment, spec, { lang, brand: ctx.brand }),
          bearer: token,
          signal: ctx.signal,
          sink: async (chunk) => {
            scanner.write(chunk);
            await drain();
          },
        });
      } catch (e) {
        // The caller's own failure (a lost run, a cancel), not the supplier's.
        if (callbackError !== null) throw callbackError;
        if (e instanceof SupplierError && e.retryable && delivered > 0) {
          throw new SupplierError(e.code, e.safeMessage, { status: e.status });
        }
        throw e;
      }
      assertOk(spec, res);
      const scan = scanner.end();
      if (scan.rootType !== 'object' && scan.rootType !== 'array') {
        throw notJson(spec.key);
      }
      if (scan.rootType !== 'object') {
        throw new SupplierShapeError({
          where: spec.key,
          path: '$',
          expected: 'object',
          actual: scan.rootType,
        });
      }
      if (!scan.complete || badJson) {
        if (delivered > 0) {
          throw new SupplierError(
            'SUPPLIER_NOT_JSON',
            `${spec.key}: the answer is not complete JSON`,
          );
        }
        throw notJson(spec.key);
      }
      if (scan.foundType !== 'array') {
        throw new SupplierShapeError({
          where: spec.key,
          path: `$.${key}`,
          expected: 'array',
          actual: scan.found ? String(scan.foundType) : 'missing',
          keys_found: scan.keys,
        });
      }
      close(current);
      try {
        await drain();
      } catch (e) {
        if (callbackError !== null) throw callbackError;
        throw e;
      }
      return { bytes: res.bytes, value: reader };
    });
    result.finish(ctx);
    return { models: delivered };
  }

  async fetchCategories(
    ctx: ConnectorContext,
    lang: string,
  ): Promise<NormalizedCategory[]> {
    const spec = ROLY_CALLS.tree;
    // The manual lists no combined brand for this call: one call per brand.
    const brands = (ROLY_TREE_BRANDS as readonly string[]).includes(ctx.brand)
      ? [ctx.brand]
      : [...ROLY_TREE_BRANDS];
    const merged = new Map<string, NormalizedCategory>();
    const collisions = new Set<string>();
    for (const brand of brands) {
      const body = await this.authed(ctx, spec, async (token) => {
        const res = await ctx.http.request({
          method: spec.method,
          url: callUrl(ctx.environment, spec, { lang, brand }),
          bearer: token,
          signal: ctx.signal,
        });
        assertOk(spec, res);
        return { bytes: res.bytes, value: parseJson(spec.key, res) };
      });
      if (!Array.isArray(body)) {
        throw new SupplierShapeError({
          where: spec.key,
          path: '$',
          expected: 'array',
          actual: jsonTypeOf(body),
          ...(jsonTypeOf(body) === 'object'
            ? { keys_found: Object.keys(body as object) }
            : {}),
        });
      }
      const checker = new RowChecker(
        spec.key,
        ROLY_SHAPES.tree,
        ROLY_FIELDS.tree.id,
      );
      let index = 0;
      const tree = normalizeCategoryTree(
        body,
        (node) => checker.check(node, index++),
        brand,
      );
      checker.finish(ctx);
      if (tree.truncated) {
        ctx.issue({
          level: 'WARN',
          code: 'ROW_SHAPE',
          ref: `tree:${brand}`,
          message: `${spec.key}: the category tree is deeper or larger than the reader allows; the rest of it is left out.`,
        });
      }
      for (const category of tree.categories) {
        const known = merged.get(category.id);
        if (!known) {
          merged.set(category.id, category);
          continue;
        }
        if (
          known.brand !== category.brand &&
          (known.parent_id !== category.parent_id ||
            known.name_src !== category.name_src)
        ) {
          collisions.add(category.id);
        }
      }
    }
    if (collisions.size > 0) {
      for (const id of [...collisions].slice(0, 50)) {
        ctx.issue({
          level: 'ERROR',
          code: 'CATEGORY_ID_COLLISION',
          ref: id,
          message:
            'The category id is in both brand trees with another parent or name.',
        });
      }
      // The ledger key is the id alone: writing would mix two categories.
      throw new SupplierShapeError({
        where: spec.key,
        path: 'tree[].id',
        expected: 'category ids that are unique across the brand trees',
        actual: `${collisions.size} id(s) with another parent or name in the other tree`,
      });
    }
    return [...merged.values()];
  }

  /**
   * A form call whose answer is one array of rows under the key `arrayKey`
   * of an object (the envelope the probe saw). Any other envelope (a root
   * array, another key, several arrays) is a shape error. Parsed as a
   * stream; the rows of a failed attempt are dropped.
   */
  private async rowsOf<T>(
    ctx: ConnectorContext,
    spec: CallSpec,
    form: Record<string, string>,
    shape: LevelShape,
    refField: string,
    arrayKey: string,
    normalize: (row: Record<string, unknown>) => T | null,
  ): Promise<T[]> {
    const result = await this.authed(ctx, spec, async (token) => {
      // Fresh state per attempt: a retried call leaves no half-read rows.
      const rows: T[] = [];
      const checker = new RowChecker(spec.key, shape, refField);
      let badJson = false;
      let unusable = 0;
      const scanner = new JsonArrayScanner(ANY_ARRAY, (text, index) => {
        let raw: unknown;
        try {
          raw = JSON.parse(text) as unknown;
        } catch {
          badJson = true;
          return;
        }
        const ok = checker.check(raw, index);
        const row = ok ? normalize(ok) : null;
        if (row) rows.push(row);
        else if (ok) unusable += 1;
      });
      const body = encodeForm(form);
      const res = await ctx.http.request({
        method: spec.method,
        url: callUrl(ctx.environment, spec),
        headers: { 'Content-Type': body.contentType },
        body: body.body,
        bearer: token,
        signal: ctx.signal,
        sink: (chunk) => scanner.write(chunk),
      });
      assertOk(spec, res);
      const scan = scanner.end();
      if (scan.rootType !== 'object' && scan.rootType !== 'array') {
        throw notJson(spec.key);
      }
      if (!scan.complete || badJson) throw notJson(spec.key);
      if (
        !scan.found ||
        scan.arrayKeys.length > 1 ||
        scan.foundKey !== arrayKey
      ) {
        throw new SupplierShapeError({
          where: spec.key,
          path: '$',
          expected: `an object with exactly one array, under the key ${arrayKey}`,
          actual: !scan.found
            ? `an ${scan.rootType ?? 'answer'} without an array`
            : scan.foundKey === null
              ? 'a root array'
              : scan.arrayKeys.length > 1
                ? `an object with ${scan.arrayKeys.length} arrays`
                : 'an array under another key',
          keys_found: scan.keys,
        });
      }
      const envelope =
        scan.foundKey === null
          ? 'root_array'
          : `key:${scan.foundKey.slice(0, 40)}`;
      return { bytes: res.bytes, value: { rows, checker, unusable, envelope } };
    });
    // Findings of the successful attempt only.
    result.checker.finish(ctx);
    ctx.observe({
      kind: 'fact',
      topic: 'envelopes',
      key: spec.key,
      value: result.envelope,
    });
    if (result.unusable > 0) {
      ctx.issue({
        level: 'ERROR',
        code: 'ROW_SHAPE',
        ref: `${spec.key}:code`,
        message: `${spec.key}: ${result.unusable} row(s) have no usable item code (empty or longer than 64 characters); they are left out.`,
      });
    }
    return result.rows;
  }

  async fetchPrices(
    ctx: ConnectorContext,
    opts: { includeOutlet: boolean },
    onRow: (row: NormalizedPrice) => void,
  ): Promise<{ rows: number }> {
    const rows = await this.rowsOf(
      ctx,
      ROLY_CALLS.pricelist,
      // 0: no outlet items, 1: all items (manual 4.3).
      { brand: ctx.brand, includeoutlet: opts.includeOutlet ? '1' : '0' },
      ROLY_SHAPES.price,
      ROLY_FIELDS.price.sku,
      ROLY_ENVELOPES.price.arrayKey,
      // The probe saw no currency on any row; the manual says EUR.
      (row) =>
        normalizePriceRow(row, {
          assumedCurrency: CAPABILITIES.priceCurrency,
        }),
    );
    let assumed = 0;
    for (const row of rows) {
      if (row.currency_assumed) assumed += 1;
      onRow(row);
    }
    if (assumed > 0) {
      // One finding per read, not one per row: a count, never an amount.
      ctx.issue({
        level: 'INFO',
        code: 'CURRENCY_ASSUMED',
        ref: `${ROLY_CALLS.pricelist.key}:currency`,
        message: `${ROLY_CALLS.pricelist.key}: ${assumed} price row(s) name no currency; ${CAPABILITIES.priceCurrency} is assumed (the manual's currency of the lists).`,
      });
    }
    return { rows: rows.length };
  }

  async fetchStock(
    ctx: ConnectorContext,
    warehouse: string,
    onRow: (row: NormalizedStock) => void,
  ): Promise<{ rows: number }> {
    if (!ROLY_WAREHOUSES.includes(warehouse)) {
      throw new SupplierError(
        'SUPPLIER_CALL_NOT_ALLOWED',
        'unknown warehouse code',
      );
    }
    const rows = await this.rowsOf(
      ctx,
      ROLY_CALLS.stock,
      { whscode: warehouse, brand: ctx.brand },
      ROLY_SHAPES.stock,
      ROLY_FIELDS.stock.sku,
      ROLY_ENVELOPES.stock.arrayKey,
      normalizeStockRow,
    );
    for (const row of rows) onRow(row);
    return { rows: rows.length };
  }
}
