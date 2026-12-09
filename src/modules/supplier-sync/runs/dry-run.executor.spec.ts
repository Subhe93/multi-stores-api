/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return -- report and row JSON is untyped in tests */
/*
 * The dry run end to end without a database: the real executor and the real
 * connector against the local fake supplier (fixtures built from the
 * documented schemas, never compared with real data), on an in-memory
 * double of the run row and the ledger. The SQL of the ledger writer is
 * covered by dry-run.executor.db.spec.ts.
 */
import { ConnectorRegistry } from '../connectors/connector-registry';
import { SupplierError } from '../connectors/supplier-errors';
import {
  FAKE_PASSWORD,
  FAKE_USER,
  FakeRoly,
  installNetworkGuard,
  manifest,
} from '../testing/fake-roly-server.mockspec';
import { MemoryLedgerDb } from '../testing/memory-ledger.mockspec';
import { expectNoSecrets } from '../testing/supplier-harness.mockspec';
import {
  DryRunExecutor,
  type ExecuteResult,
  type RunTuning,
} from './dry-run.executor';

jest.setTimeout(60_000);

type Json = Record<string, any>;

const OWNER = 'spec-runner';
const CONNECTION = 'conn-1';
const STORE = 'store-1';

describe('dry run on the WSCLIENTS connector (in memory)', () => {
  const fake = new FakeRoly();
  const m = manifest();
  const expected = m.expected as Json;
  const cases = m.cases as Json;
  let db: MemoryLedgerDb;
  let runSeq = 0;

  const executor = (tuning: RunTuning = {}) =>
    new DryRunExecutor(
      db.asService(),
      new ConnectorRegistry(),
      db.writer(),
      fake.httpFactory(),
      { sleep: () => Promise.resolve(), random: () => 0.5, ...tuning },
    );

  // Like SupplierRunsService.start: the options carry the settings the run
  // is queued under.
  const queue = (options: object = {}, config: Json = {}): string => {
    options = {
      queued: {
        environment: config.environment ?? 'development',
        brand: config.brand ?? 'roly_stamina',
        price_base: config.price_base ?? 'confidential',
        price_tier: config.price_tier ?? 'box',
      },
      ...options,
    };
    runSeq += 1;
    const id = `run-${runSeq}`;
    db.runs.push({
      id,
      connection_id: CONNECTION,
      store_id: STORE,
      status: 'RUNNING',
      claimed_by: OWNER,
      options,
      cursor: null,
      stats: null,
      progress: null,
      issue_count: 0,
      cancel_requested_at: null,
      attempt: 1,
    });
    return id;
  };

  const runRow = (id: string): Json => db.runs.find((r) => r.id === id) as Json;

  /** One attempt of a run, from its stored resume point. */
  const attempt = (
    id: string,
    config: object = {},
    tuning: RunTuning = {},
    signal: AbortSignal = new AbortController().signal,
    creds = { username: FAKE_USER, password: FAKE_PASSWORD },
  ): Promise<ExecuteResult> => {
    const row = runRow(id);
    return executor(tuning).execute({
      run: {
        id,
        connection_id: CONNECTION,
        store_id: STORE,
        kind: 'IMPORT',
        mode: 'DRY_RUN',
        options: row.options,
        cursor: row.cursor,
        stats: row.stats,
        attempt: row.attempt,
      },
      connection: {
        id: CONNECTION,
        store_id: STORE,
        connector_key: 'roly',
        config: { detail_batch: 10, ...config },
      },
      creds,
      owner: OWNER,
      signal,
    });
  };

  /** A whole run in one attempt; the run row ends as the runner leaves it. */
  const fullRun = async (
    options: object = {},
    config: object = {},
    tuning: RunTuning = {},
  ) => {
    const id = queue(options, config);
    const result = await attempt(id, config, tuning);
    runRow(id).status = result.status;
    return { id, result, report: result.report as Json };
  };

  const ledger = () => ({
    models: db.models.length,
    variants: db.variants.length,
    categories: db.categories.length,
  });

  const issuesOf = (id: string, code?: string): Json[] =>
    db.issues.filter(
      (i) => i.run_id === id && (code === undefined || i.code === code),
    ) as Json[];

  const allCategories = expected.categories_roly + expected.categories_stamina;
  const keptModels = expected.models - expected.outlet_models;

  beforeAll(async () => {
    installNetworkGuard();
    await fake.start();
  });
  afterAll(async () => {
    await fake.stop();
  });
  beforeEach(() => {
    fake.reset();
    fake.removedModels.clear();
    fake.priceOverride.clear();
    fake.stockMissing.clear();
    fake.catalogOverride = undefined;
    fake.interleaveCatalog = false;
    db = new MemoryLedgerDb();
  });

  const DEV = 'devclientsws.gorfactory.es:2096';
  const PROD = 'clientsws.gorfactory.es:2096';
  const variantOf = (sku: string): Json =>
    db.variants.find((v) => v.supplier_sku === sku) as Json;
  const modelOf = (code: string): Json =>
    db.models.find((x) => x.supplier_code === code) as Json;
  const allNew = (n: number) => ({
    new: n,
    changed: 0,
    unchanged: 0,
    missing: 0,
  });
  const allSame = (n: number) => ({
    new: 0,
    changed: 0,
    unchanged: n,
    missing: 0,
  });

  describe('a first run with the default settings', () => {
    it('reads the six calls in order, from the test system only', async () => {
      const { result } = await fullRun();
      expect(result.error).toBeNull();
      expect(result.status).toBe('SUCCEEDED');
      // Login, one tree per brand, the id list, the price list, the
      // catalogue in batches of ten ids, the stock of one warehouse.
      expect(fake.calls.map((c) => c.key)).toEqual([
        'POST login',
        'GET tree',
        'GET tree',
        'GET models',
        'POST pricelist',
        ...Array.from(
          { length: Math.ceil(expected.listed_distinct / 10) },
          () => 'GET catalog',
        ),
        'POST stock',
      ]);
      expect(new Set(fake.wire)).toEqual(new Set([DEV]));
      expect(fake.callsOf('GET tree').map((c) => c.query.brand)).toEqual([
        'roly',
        'stamina',
      ]);
      expect(fake.callsOf('GET models')[0].query).toEqual({
        brand: 'roly_stamina',
      });
      const first = fake.callsOf('GET catalog')[0];
      expect(first.path).toBe('/api/v2.4/item/getcatalog');
      expect(Object.keys(first.query).sort()).toEqual([
        'brand',
        'lang',
        'modelList',
      ]);
      expect(first.query.modelList.split(';')).toHaveLength(10);
      // Outlet prices are not asked for when the run leaves outlet items out.
      expect(fake.callsOf('POST pricelist')[0].form).toEqual({
        brand: 'roly_stamina',
        includeoutlet: '0',
      });
      expect(fake.callsOf('POST stock')[0].form).toEqual({
        brand: 'roly_stamina',
        whscode: '2010',
      });
      expect(result.stats.calls.total).toBe(fake.count());
    });

    it('fills the ledger without the outlet items and writes the report', async () => {
      const { id, result, report } = await fullRun();
      expect(ledger()).toEqual({
        models: keptModels,
        variants: expected.variants_without_outlet,
        categories: allCategories,
      });
      expect(report).toMatchObject({
        v: 2,
        complete: true,
        connector: 'roly',
        environment: 'development',
        brand: 'roly_stamina',
        catalog_version: 'v2.4',
        fetch_mode: 'batched',
        langs: ['en-GB'],
        outlet_mode: 'exclude',
        warehouses: ['2010'],
        price_base: 'confidential',
        price_tier: 'box',
        model_limit: null,
        failed_code: null,
        // No answer of the supplier was ever compared with the shapes.
        shapes_source: 'documented',
      });
      expect(report.counts.models).toMatchObject({
        listed: expected.listed_distinct,
        detailed: keptModels,
        with_model_id: keptModels,
        not_returned: expected.not_returned,
        duplicates: expected.list_duplicates,
        duplicates_in_details: 0,
        by_origin: {
          roly: expected.models_roly - expected.outlet_models,
          stamina: expected.models_stamina,
        },
      });
      expect(report.counts.variants).toMatchObject({
        total: expected.variants_without_outlet,
        duplicates: expected.duplicate_rows,
      });
      expect(report.counts.categories).toMatchObject({
        tree: allCategories,
        linked_models: keptModels,
        unknown_links: 1,
      });
      expect(report.counts.outlet).toEqual({
        measured: true,
        models: 0,
        variants: 0,
        skipped_variants: expected.outlet_variants,
      });
      expect(report.counts.price).toMatchObject({
        currency_expected: 'EUR',
        list_rows: expected.price_rows - expected.price_rows_outlet,
        kinds: {
          fixed:
            expected.variants_without_outlet -
            expected.variants_without_price_row -
            expected.price_rows_range,
          range: expected.price_rows_range,
        },
        without_price_row: expected.variants_without_price_row,
        // The one price row of an item the catalogue does not have.
        price_rows_without_variant: 1,
        currency_unexpected: 1,
        pvp_mismatch: 1,
        // The base could not be read for one variant; no row and a foreign
        // currency leave four variants without a usable price.
        unparsed: 1,
        missing: expected.variants_without_price_row + 1,
      });
      expect(report.counts.price.currencies.USD).toBe(1);
      expect(report.counts.zero_price).toEqual({
        variants: 1,
        models_all_zero: 0,
      });
      expect(report.counts.stock).toEqual({
        checked: true,
        variants: expected.variants_without_outlet,
        variants_matched:
          expected.variants_without_outlet - expected.variants_in_no_warehouse,
        warehouses: {
          '2010': {
            rows: expected.stock_rows['2010'],
            with_onhand: expect.any(Number),
            with_incoming: expect.any(Number),
            matched:
              expected.variants_without_outlet -
              expected.variants_in_no_warehouse,
            // The outlet items the run left out, and nothing else.
            unmatched: expected.outlet_variants,
          },
        },
      });
      expect(report.ledger_diff).toEqual({
        models: allNew(keptModels),
        variants: allNew(expected.variants_without_outlet),
        categories: allNew(allCategories),
      });
      expect(report.shape.fatal).toBeNull();
      expect(report.shape.unknown_fields).toEqual([]);
      expect(report.shape.envelopes).toEqual([
        { key: 'POST pricelist', values: { 'key:pricelist': 1 } },
        { key: 'POST stock', values: { 'key:stock': 1 } },
      ]);
      expect(report.shape.flag_vocab.map((f: Json) => f.key)).toEqual([
        'isforchildren',
        'isnovelty',
        'isoutlet',
        'uncatalog',
      ]);
      expect(report.issues.by_code).toEqual({
        DUPLICATE_MODEL: 1,
        ITEMCODE_COMPOSITION: 1,
        MODEL_FIELD_VARIES: 2,
        FLAG_UNPARSED: 1,
        IMAGE_HOST_UNKNOWN: 2,
        MISSING_IMAGE: 1,
        DUPLICATE_SKU: 1,
        CATEGORY_UNKNOWN: 1,
        EMPTY_TITLE: 1,
        MODEL_NOT_RETURNED: 1,
        CURRENCY_UNEXPECTED: 1,
        PRICE_UNPARSED: expected.variants_without_price_row + 1,
        PVP_MISMATCH: 1,
        ZERO_PRICE: 1,
        STOCK_NOT_RETURNED: 1,
      });
      expect(issuesOf(id)).toHaveLength(result.stats.issues.total);
      expect(runRow(id).issue_count).toBe(result.stats.issues.total);
      expect(issuesOf(id, 'MODEL_NOT_RETURNED')[0].supplier_ref).toBe(
        cases.never_returned_model_id,
      );
      expect(issuesOf(id, 'DUPLICATE_MODEL')[0].supplier_ref).toBe(
        cases.duplicate_list_id,
      );
      expect(result.reportBytes).toBe(
        Buffer.byteLength(JSON.stringify(result.report)),
      );
      expect(runRow(id).cursor).toEqual({
        stage: 'report',
        total: expected.listed_distinct,
      });
    });

    it('stores typed values: model id, both prices, the tiers apart, states', async () => {
      const { id } = await fullRun();
      const model = modelOf(cases.mixed_children_model);
      expect(model).toMatchObject({
        model_id: cases.duplicate_list_id,
        origin: 'roly',
        // No documented field links the versions of a design.
        sibling_key: null,
        source_modified: null,
        state: 'ACTIVE',
        first_seen_run_id: id,
        last_seen_run_id: id,
        store_id: STORE,
      });
      expect(model.variant_count).toBe(
        db.variants.filter((v) => v.model_code === model.supplier_code).length,
      );
      expect(model.source_hash).toMatch(/^[0-9a-f]{64}$/);

      const priced = variantOf('CA64240101');
      expect(priced).toMatchObject({
        model_code: 'CA6424',
        // The account's own price at the box tier ...
        cost_amount: '2.133',
        cost_currency: 'EUR',
        // ... and the confidential price the sale price is computed from.
        price_base_amount: '2.37',
        state: 'ACTIVE',
      });
      expect(priced.price_detail).toMatchObject({
        kind: 'fixed',
        customer: { box: '2.133', pack: '2.2397', unit: '2.2397' },
        conf: { box: '2.37', pack: '2.4885', unit: '2.4885' },
      });
      expect(priced.raw.price_state).toBe('ok');
      // The private amounts are columns only: the raw payload has none.
      expect(JSON.stringify(priced.raw)).not.toMatch(/2\.133|2\.37|4\.74/);

      for (const sku of cases.no_price_row_skus) {
        expect(variantOf(sku)).toMatchObject({
          cost_amount: null,
          price_base_amount: null,
          price_detail: null,
          cost_currency: 'EUR',
        });
        expect(variantOf(sku).raw.price_state).toBe('empty');
      }
      // Another currency is refused: no amount of that row is kept.
      const foreign = variantOf(cases.non_eur_sku);
      expect(foreign).toMatchObject({
        cost_amount: null,
        price_base_amount: null,
        price_detail: null,
        cost_currency: 'USD',
      });
      expect(foreign.raw.price_state).toBe('currency');
      // A base that is not a number: the account's price stays, the base
      // (and so the sale price) does not.
      const unparsed = variantOf(cases.unparsed_price_sku);
      expect(unparsed).toMatchObject({
        cost_amount: '2.025',
        price_base_amount: null,
      });
      expect(unparsed.raw.price_state).toBe('unparsed');
      expect(variantOf(cases.zero_price_sku)).toMatchObject({
        cost_amount: '0',
        price_base_amount: '0',
      });

      const category = db.categories.find(
        (c) => c.supplier_cat_id === '110',
      ) as Json;
      expect(category).toMatchObject({
        parent_cat_id: '100',
        brand: 'roly',
        sort_order: 1,
        name_src: { 'en-GB': 'Short sleeve' },
        state: 'ACTIVE',
      });
    });

    it('never writes an amount into an issue, the counters or the progress', async () => {
      const { id, result } = await fullRun({ outlet: 'include' });
      const amounts = new Set<string>();
      for (const v of db.variants as Json[]) {
        for (const a of [v.cost_amount, v.price_base_amount]) {
          // Short amounts would match counters by accident.
          if (typeof a === 'string' && a.length >= 5) amounts.add(a);
        }
      }
      expect(amounts.size).toBeGreaterThan(100);
      const row = runRow(id);
      const quiet = JSON.stringify({
        issues: issuesOf(id),
        stats: { ...result.stats, calls: null },
        cursor: row.cursor,
        progress: row.progress,
      });
      for (const amount of amounts) expect(quiet).not.toContain(amount);
      for (const code of [
        'PVP_MISMATCH',
        'CURRENCY_UNEXPECTED',
        'ZERO_PRICE',
        'PRICE_UNPARSED',
      ]) {
        for (const issue of issuesOf(id, code)) {
          expect(issue.message).not.toMatch(/\d[.,]\d/);
        }
      }
    });

    it('keeps the login and the token out of every stored row and of the result', async () => {
      const { result } = await fullRun();
      expectNoSecrets(result);
      for (const rows of [
        db.runs,
        db.issues,
        db.models,
        db.variants,
        db.categories,
      ]) {
        expectNoSecrets(JSON.parse(JSON.stringify(rows)));
      }
    });
  });

  describe('outlet items', () => {
    it('are kept when the run asks for them, with their prices', async () => {
      const { report } = await fullRun({ outlet: 'include' });
      expect(ledger()).toEqual({
        models: expected.models,
        variants: expected.variants,
        categories: allCategories,
      });
      expect(fake.callsOf('POST pricelist')[0].form?.includeoutlet).not.toBe(
        '0',
      );
      expect(report.outlet_mode).toBe('include');
      expect(report.counts.outlet).toEqual({
        measured: true,
        models: expected.outlet_models,
        variants: expected.outlet_variants,
        skipped_variants: 0,
      });
      expect(report.counts.price.list_rows).toBe(expected.price_rows);
      expect(modelOf(cases.outlet_only_model).raw.outlet).toBe(true);
      // Every variant of a warehouse row is known now.
      expect(report.counts.stock.warehouses['2010'].unmatched).toBe(0);
    });

    it('follow the setting of the connection when the run says nothing', async () => {
      const { report } = await fullRun({}, { include_outlet: true });
      expect(report.outlet_mode).toBe('include');
      expect(ledger().models).toBe(expected.models);
    });

    it('the first run that leaves them out marks nothing (another outlet choice than the last read)', async () => {
      await fullRun({ outlet: 'include' });
      const { id, result, report } = await fullRun({ outlet: 'exclude' });
      expect(report.complete).toBe(true);
      expect(report.ledger_diff.models.missing).toBe(0);
      expect(db.models.filter((x) => x.state === 'MISSING')).toEqual([]);
      expect(result.stats.missing_sweep).toBe('settings_changed');
      expect(issuesOf(id, 'MISSING_SWEEP_SKIPPED')).toMatchObject([
        { level: 'WARN', supplier_ref: 'settings_changed' },
      ]);
    });

    it('the second such run marks the ones an earlier run kept as MISSING', async () => {
      await fullRun({ outlet: 'include' });
      await fullRun({ outlet: 'exclude' });
      const { id, result, report } = await fullRun({ outlet: 'exclude' });
      expect(result.stats.missing_sweep).toBe('done');
      expect(issuesOf(id, 'MISSING_SWEEP_SKIPPED')).toEqual([]);
      expect(report.ledger_diff.models).toEqual({
        new: 0,
        changed: 0,
        unchanged: keptModels,
        missing: expected.outlet_models,
      });
      expect(report.ledger_diff.variants.missing).toBe(
        expected.outlet_variants,
      );
      expect(modelOf(cases.outlet_only_model).state).toBe('MISSING');
      // Nothing is deleted.
      expect(ledger().variants).toBe(expected.variants);
    });
  });

  describe('later runs', () => {
    it('a second run finds everything unchanged', async () => {
      await fullRun({ outlet: 'include' });
      const hashes = db.variants.map((v) => v.source_hash);
      const { id, report } = await fullRun({ outlet: 'include' });
      expect(report.ledger_diff).toEqual({
        models: allSame(expected.models),
        variants: allSame(expected.variants),
        categories: allSame(allCategories),
      });
      expect(db.variants.map((v) => v.source_hash)).toEqual(hashes);
      expect(db.variants.every((v) => v.last_seen_run_id === id)).toBe(true);
    });

    it('a changed price is one changed variant and no changed model', async () => {
      await fullRun({ outlet: 'include' });
      const before = variantOf('CA64240101').source_hash;
      fake.priceOverride.set('CA64240101', {
        price_box: 2.5,
        price_box_conf: 2.75,
        price_box_pvp: 5.5,
      });
      const { report } = await fullRun({ outlet: 'include' });
      expect(report.ledger_diff.variants).toEqual({
        new: 0,
        changed: 1,
        unchanged: expected.variants - 1,
        missing: 0,
      });
      expect(report.ledger_diff.models).toEqual(allSame(expected.models));
      expect(variantOf('CA64240101')).toMatchObject({
        cost_amount: '2.5',
        price_base_amount: '2.75',
      });
      expect(variantOf('CA64240101').source_hash).not.toBe(before);
    });

    it('a change of a tier the shop does not use is still a change of the variant', async () => {
      await fullRun({ outlet: 'include' });
      fake.priceOverride.set('CA64240101', { price_unit_conf: 2.6 });
      const { report } = await fullRun({ outlet: 'include' });
      expect(report.ledger_diff.variants.changed).toBe(1);
      expect(variantOf('CA64240101')).toMatchObject({
        cost_amount: '2.133',
        price_base_amount: '2.37',
      });
      expect(variantOf('CA64240101').price_detail.conf.unit).toBe('2.6');
    });

    it('another price base or tier changes the stored amounts of the variants', async () => {
      await fullRun();
      const { report } = await fullRun(
        {},
        { price_base: 'customer', price_tier: 'unit' },
      );
      expect(report).toMatchObject({
        price_base: 'customer',
        price_tier: 'unit',
      });
      // The base of the sale price is now the account's own unit price.
      expect(variantOf('CA64240101')).toMatchObject({
        cost_amount: '2.2397',
        price_base_amount: '2.2397',
      });
      expect(report.ledger_diff.variants.changed).toBeGreaterThan(300);
      expect(report.ledger_diff.models).toEqual(allSame(keptModels));
    });

    it('a model gone from the supplier is not marked by a partial run', async () => {
      await fullRun();
      fake.removedModels.add('6627');
      const { report } = await fullRun({ model_limit: 5 });
      expect(report).toMatchObject({ complete: false, model_limit: 5 });
      expect(fake.count('GET catalog')).toBe(5 + 1);
      expect(db.models.filter((x) => x.state === 'MISSING')).toEqual([]);
      expect(ledger().models).toBe(keptModels);
    });

    it('a list much shorter than at the last whole read marks nothing', async () => {
      await fullRun();
      // A short but valid answer: a fifth of the models and more are gone.
      const ids = db.models
        .map((x) => String(x.model_id))
        .slice(0, Math.ceil(keptModels / 4));
      for (const modelId of ids) fake.removedModels.add(modelId);
      const { id, result, report } = await fullRun();
      expect(report.complete).toBe(true);
      expect(result.stats.missing_sweep).toBe('short_list');
      expect(db.models.filter((x) => x.state === 'MISSING')).toEqual([]);
      expect(report.ledger_diff.models.missing).toBe(0);
      expect(issuesOf(id, 'MISSING_SWEEP_SKIPPED')).toHaveLength(1);
    });

    it('an import that wrote from the ledger is not "the read before": a short list after it still marks nothing (R1)', async () => {
      const first = await fullRun();
      // What SupplierRunsService queues for `source: 'ledger'`: a SUCCEEDED
      // run without a model limit that made no read (no list count).
      db.runs.push({
        id: 'run-ledger-apply',
        connection_id: CONNECTION,
        store_id: STORE,
        mode: 'APPLY',
        status: 'SUCCEEDED',
        claimed_by: null,
        options: {
          ...(runRow(first.id).options as Json),
          source: 'ledger',
        },
        cursor: null,
        stats: { listed: 0, calls: { total: 0 } },
        progress: null,
        issue_count: 0,
        cancel_requested_at: null,
        attempt: 1,
      });
      const ids = db.models
        .map((x) => String(x.model_id))
        .slice(0, Math.ceil(keptModels / 4));
      for (const modelId of ids) fake.removedModels.add(modelId);
      const { result } = await fullRun();
      expect(result.stats.missing_sweep).toBe('short_list');
      expect(db.models.filter((x) => x.state === 'MISSING')).toEqual([]);
    });

    it('a run whose connection settings differ from the ones it was queued with stops before any call', async () => {
      const id = queue({}, { environment: 'development' });
      const before = fake.count();
      const result = await attempt(id, { environment: 'production' });
      expect(result.status).toBe('FAILED');
      expect(result.error).toMatch(/^SUPPLIER_NOT_VERIFIED: /);
      expect(fake.count()).toBe(before);
      expect(ledger().models).toBe(0);
    });

    it('a complete run marks it MISSING with its variants, deletes nothing, and it can come back', async () => {
      await fullRun();
      fake.removedModels.add('6627');
      const { id, report } = await fullRun();
      expect(report.complete).toBe(true);
      const gone = modelOf(cases.semicolon_list_model);
      expect(gone).toMatchObject({ state: 'MISSING', missing_count: 1 });
      expect(gone.last_seen_run_id).not.toBe(id);
      const variants = db.variants.filter(
        (v) => v.model_code === gone.supplier_code,
      );
      expect(variants.length).toBeGreaterThan(0);
      expect(variants.every((v) => v.state === 'MISSING')).toBe(true);
      expect(report.ledger_diff.models.missing).toBe(1);
      expect(report.ledger_diff.variants.missing).toBe(variants.length);
      expect(ledger().models).toBe(keptModels);

      fake.removedModels.clear();
      await fullRun();
      expect(db.models.filter((x) => x.state === 'MISSING')).toEqual([]);
      expect(db.variants.filter((v) => v.state === 'MISSING')).toEqual([]);
      expect(modelOf(cases.semicolon_list_model).missing_count).toBe(0);
    });
  });

  describe('a run that is interrupted', () => {
    it('resumes inside the catalogue: the price list is read again, nothing is counted twice', async () => {
      const id = queue();
      const stop = new AbortController();
      const first = attempt(
        id,
        {},
        {
          afterBatch: (i) => {
            if (i === 1) stop.abort('shutdown');
          },
        },
        stop.signal,
      );
      await expect(first).rejects.toMatchObject({
        code: 'SUPPLIER_CANCELLED',
        shutdown: true,
      });
      const parked = runRow(id);
      expect(parked.cursor).toMatchObject({ stage: 'details', batch_i: 2 });
      expect(parked.cursor.codes).toHaveLength(expected.listed_distinct);
      const partial = ledger();
      expect(partial.models).toBeGreaterThan(0);
      expect(partial.models).toBeLessThan(keptModels);
      expect(fake.count('GET catalog')).toBe(2);

      const result = await attempt(id);
      expect(result.status).toBe('SUCCEEDED');
      const report = result.report as Json;
      expect(ledger()).toEqual({
        models: keptModels,
        variants: expected.variants_without_outlet,
        categories: allCategories,
      });
      // The second attempt: a new login and the price list again, then the
      // three batches that were left. No tree, no id list.
      expect(fake.count('POST login')).toBe(2);
      expect(fake.count('GET tree')).toBe(2);
      expect(fake.count('GET models')).toBe(1);
      expect(fake.count('POST pricelist')).toBe(2);
      expect(fake.count('GET catalog')).toBe(5);
      expect(result.stats.calls.total).toBe(fake.count());
      expect(report.counts.models.detailed).toBe(keptModels);
      expect(result.stats.detailed).toBe(keptModels);
      expect(result.stats.variants).toBe(expected.variants_without_outlet);
      expect(report.ledger_diff.models).toEqual(allNew(keptModels));
      expect(report.ledger_diff.variants).toEqual(
        allNew(expected.variants_without_outlet),
      );
      expect(report.counts.outlet.skipped_variants).toBe(
        expected.outlet_variants,
      );
      // A snapshot of the last read, not a sum over both.
      expect(report.counts.price.list_rows).toBe(
        expected.price_rows - expected.price_rows_outlet,
      );
      expect(
        report.counts.price.kinds.fixed + report.counts.price.kinds.range,
      ).toBe(
        expected.variants_without_outlet - expected.variants_without_price_row,
      );
      // Not every variant met this attempt's price list: unknown, not zero.
      expect(report.counts.price.price_rows_without_variant).toBeNull();
      // Every variant of the first attempt still has its price.
      expect(variantOf('CA64240101').cost_amount).toBe('2.133');
      expect(report.issues.by_code.DUPLICATE_MODEL).toBe(1);
    });

    it('resumes before the price list without reading the id list again', async () => {
      const id = queue();
      const stop = new AbortController();
      const first = attempt(
        id,
        {},
        {
          // The pause before the next call: stop once the id list is in.
          sleep: () => {
            if (fake.count('GET models') === 1) stop.abort('shutdown');
            return Promise.resolve();
          },
        },
        stop.signal,
      );
      await expect(first).rejects.toMatchObject({
        code: 'SUPPLIER_CANCELLED',
        shutdown: true,
      });
      expect(runRow(id).cursor).toMatchObject({ stage: 'prices' });
      expect(fake.count('POST pricelist')).toBe(0);
      expect(ledger().models).toBe(0);

      const result = await attempt(id);
      expect(result.status).toBe('SUCCEEDED');
      expect(fake.count('GET models')).toBe(1);
      expect(fake.count('GET tree')).toBe(2);
      expect(fake.count('POST pricelist')).toBe(1);
      expect(ledger().models).toBe(keptModels);
      // The whole catalogue met the price list in this attempt.
      expect(
        (result.report as Json).counts.price.price_rows_without_variant,
      ).toBe(1);
    });

    it('stops between calls on a cancel request and writes no report', async () => {
      const id = queue();
      const result = await attempt(
        id,
        {},
        {
          afterBatch: (i) => {
            if (i === 0) runRow(id).cancel_requested_at = new Date();
          },
        },
      );
      expect(result).toMatchObject({
        status: 'CANCELLED',
        error: null,
        report: null,
        reportBytes: null,
      });
      expect(fake.count('GET catalog')).toBe(1);
      expect(fake.count('POST stock')).toBe(0);
      expect(db.models.filter((x) => x.state === 'MISSING')).toEqual([]);
    });

    it('stops writing when the run is no longer its own', async () => {
      const id = queue();
      const lost = attempt(
        id,
        {},
        {
          afterBatch: (i) => {
            if (i === 0) runRow(id).claimed_by = 'another-runner';
          },
        },
      );
      await expect(lost).rejects.toMatchObject({ name: 'RunLostError' });
      const after = ledger();
      expect(fake.count('GET catalog')).toBe(1);
      expect(after.models).toBeGreaterThan(0);
      expect(after.models).toBeLessThan(keptModels);
    });

    it('renews an expired token once and goes on', async () => {
      const { result } = await fullRun(
        {},
        {},
        {
          afterBatch: (i) => {
            if (i === 0) fake.expireTokens();
          },
        },
      );
      expect(result.status).toBe('SUCCEEDED');
      expect(fake.count('POST login')).toBe(2);
      expect(ledger().models).toBe(keptModels);
    });
  });

  describe('a run that cannot go on', () => {
    it('fails before the price list when it cannot fit the call cap', async () => {
      const id = queue();
      // Login, two trees and the id list are made; the rest would need
      // seven calls and twenty are kept free for retries.
      const result = await attempt(id, {}, { maxCalls: 30 });
      expect(result.status).toBe('FAILED');
      expect(result.error).toMatch(
        /^SUPPLIER_BUDGET_EXCEEDED: the run would need about 7 more supplier calls/,
      );
      expect(fake.count()).toBe(4);
      expect(fake.count('POST pricelist')).toBe(0);
      expect(fake.count('GET catalog')).toBe(0);
      expect(ledger()).toEqual({
        models: 0,
        variants: 0,
        categories: allCategories,
      });
      expect(result.report).toMatchObject({
        complete: false,
        failed_code: 'SUPPLIER_BUDGET_EXCEEDED',
      });
      // One more call of room is enough.
      db = new MemoryLedgerDb();
      fake.reset();
      const ok = await attempt(queue(), {}, { maxCalls: 31 });
      expect(ok.status).toBe('SUCCEEDED');
    });

    it('fails loudly on an answer without the documented envelope and names the place', async () => {
      await fullRun();
      const before = ledger();
      fake.catalogOverride = { items: [], total: 0 };
      const { id, result } = await fullRun();
      expect(result.status).toBe('FAILED');
      expect(result.error).toMatch(/^SUPPLIER_SHAPE_MISMATCH: /);
      const report = result.report as Json;
      expect(report).toMatchObject({
        complete: false,
        failed_code: 'SUPPLIER_SHAPE_MISMATCH',
      });
      expect(report.shape.fatal).toMatchObject({
        where: 'GET catalog',
        expected: expect.any(String),
        actual: expect.any(String),
      });
      expectNoSecrets(result);
      // Nothing was removed or marked by the failed run.
      expect(ledger()).toEqual(before);
      expect(db.models.filter((x) => x.state === 'MISSING')).toEqual([]);
      expect(runRow(id).cursor).toMatchObject({ stage: 'details', batch_i: 0 });
      expect(fake.count('POST stock')).toBe(1);
    });

    it('stores the issues that explain rows that do not fit', async () => {
      // No row has its item code or its model code.
      fake.catalogOverride = {
        item: Array.from({ length: 6 }, () => ({ itemname: 'DOCUMENTED' })),
      };
      const { id, result } = await fullRun({ model_limit: 2 });
      expect(result.status).toBe('FAILED');
      expect(result.error).toMatch(/^SUPPLIER_SHAPE_MISMATCH: /);
      expect(issuesOf(id, 'ROW_SHAPE').length).toBeGreaterThan(0);
      expect(runRow(id).issue_count).toBe(issuesOf(id).length);
      expect(ledger().models).toBe(0);
    });

    it('tries an HTML error page again, and fails instead of reading it as an empty catalogue', async () => {
      const page = {
        status: 200,
        body: '<html><body>Service temporarily unavailable</body></html>',
      };
      fake.script('GET catalog', page);
      const once = await fullRun();
      expect(once.result.status).toBe('SUCCEEDED');
      expect(once.result.stats.calls.retries).toBe(1);
      expect(ledger().models).toBe(keptModels);

      fake.reset();
      fake.script('GET catalog', page, page);
      const { result } = await fullRun();
      expect(result.status).toBe('FAILED');
      expect(result.error).toMatch(/^SUPPLIER_NOT_JSON/);
      // An answer that is not JSON is tried once more, not three times.
      expect(fake.count('GET catalog')).toBe(2);
      expect(fake.count('POST stock')).toBe(0);
      // The failed run marked nothing and removed nothing.
      expect(ledger().models).toBe(keptModels);
      expect(db.models.filter((x) => x.state === 'MISSING')).toEqual([]);
    });

    it('a rejected login ends the run after one call, without the login in the error', async () => {
      const id = queue();
      const result = await attempt(id, {}, {}, undefined, {
        username: FAKE_USER,
        password: 'wrong documented password',
      });
      expect(result.status).toBe('FAILED');
      expect(result.error).toMatch(/^SUPPLIER_AUTH_REJECTED/);
      expect(fake.count()).toBe(1);
      expectNoSecrets(result, [FAKE_USER, 'wrong documented password']);
      expect(ledger()).toEqual({ models: 0, variants: 0, categories: 0 });
    });

    it('an unknown connector fails without a call', async () => {
      const id = queue();
      const row = runRow(id);
      const result = await executor().execute({
        run: { ...(row as any), kind: 'IMPORT', mode: 'DRY_RUN' },
        connection: {
          id: CONNECTION,
          store_id: STORE,
          connector_key: 'acme',
          config: {},
        },
        creds: { username: FAKE_USER, password: FAKE_PASSWORD },
        owner: OWNER,
        signal: new AbortController().signal,
      });
      expect(result.error).toMatch(/^SUPPLIER_CONNECTOR_UNKNOWN/);
      expect(fake.count()).toBe(0);
    });
  });

  describe('settings of the connection', () => {
    it('production: every call goes to the production host, none to the test system', async () => {
      const { report } = await fullRun({}, { environment: 'production' });
      expect(report.environment).toBe('production');
      expect(new Set(fake.wire)).toEqual(new Set([PROD]));
    });

    it('one brand: one tree, that brand in every call, its models only', async () => {
      const { report } = await fullRun(
        { outlet: 'include' },
        { brand: 'roly' },
      );
      expect(report.brand).toBe('roly');
      expect(fake.count('GET tree')).toBe(1);
      for (const call of [
        ...fake.callsOf('GET tree'),
        ...fake.callsOf('GET models'),
        ...fake.callsOf('GET catalog'),
      ]) {
        expect(call.query.brand).toBe('roly');
      }
      expect(fake.callsOf('POST pricelist')[0].form?.brand).toBe('roly');
      expect(fake.callsOf('POST stock')[0].form?.brand).toBe('roly');
      expect(ledger()).toMatchObject({
        models: expected.models_roly,
        categories: expected.categories_roly,
      });
      expect(report.counts.models.by_origin).toEqual({
        roly: expected.models_roly,
      });
    });

    it('two languages: texts of both, twice the catalogue and tree calls, the same rows', async () => {
      const { id, report } = await fullRun({ langs: ['en-GB', 'nb-NO'] });
      expect(fake.count('GET tree')).toBe(4);
      expect(fake.count('GET catalog')).toBe(10);
      expect(fake.count('POST pricelist')).toBe(1);
      expect(ledger()).toEqual({
        models: keptModels,
        variants: expected.variants_without_outlet,
        categories: allCategories,
      });
      expect(Object.keys(variantOf('CA64240101').raw.text)).toEqual([
        'en-GB',
        'nb-NO',
      ]);
      expect(Object.keys(modelOf('CA6424').raw.text)).toEqual([
        'en-GB',
        'nb-NO',
      ]);
      const category = db.categories.find(
        (c) => c.supplier_cat_id === '110',
      ) as Json;
      expect(Object.keys(category.name_src)).toEqual(['en-GB', 'nb-NO']);
      // A finding of both languages is one issue, and outlet rows are
      // counted once.
      expect(report.issues.by_code.EMPTY_TITLE).toBe(1);
      expect(report.counts.outlet.skipped_variants).toBe(
        expected.outlet_variants,
      );
      expect(report.shape.language_fallback_models).toBe(
        issuesOf(id, 'LANG_FALLBACK').length,
      );
    });

    it('stock of several warehouses: one call each, a variant counts once', async () => {
      const { report } = await fullRun(
        { outlet: 'include' },
        { warehouses: ['2010', '2040'] },
      );
      expect(fake.callsOf('POST stock').map((c) => c.form?.whscode)).toEqual([
        '2010',
        '2040',
      ]);
      expect(report.warehouses).toEqual(['2010', '2040']);
      const stock = report.counts.stock;
      expect(stock.warehouses['2010'].rows).toBe(expected.stock_rows['2010']);
      expect(stock.warehouses['2040'].rows).toBe(expected.stock_rows['2040']);
      expect(stock.variants).toBe(expected.variants);
      expect(stock.variants_matched).toBeLessThanOrEqual(expected.variants);
      expect(stock.variants_matched).toBeGreaterThanOrEqual(
        stock.warehouses['2010'].matched,
      );
    });

    it('a run without the stock check makes no stock call and says so', async () => {
      const { id, report } = await fullRun({ stock_check: false });
      expect(fake.count('POST stock')).toBe(0);
      expect(report.warehouses).toEqual([]);
      expect(report.counts.stock).toEqual({
        checked: false,
        variants: 0,
        variants_matched: 0,
        warehouses: {},
      });
      expect(issuesOf(id, 'STOCK_NOT_RETURNED')).toEqual([]);
    });

    it('a variant the stock call leaves out is unknown, not zero', async () => {
      fake.stockMissing.add('CA64240101');
      const { id, report } = await fullRun();
      expect(report.counts.stock.variants_matched).toBe(
        expected.variants_without_outlet -
          expected.variants_in_no_warehouse -
          1,
      );
      const issue = issuesOf(id, 'STOCK_NOT_RETURNED')[0];
      expect(issue.message).toMatch(/unknown, not as zero/);
      // Stock is counted, never stored.
      expect(JSON.stringify(variantOf('CA64240101'))).not.toMatch(
        /onhand|incoming|stock/i,
      );
    });
  });

  describe('the whole brand as one stream', () => {
    const STREAM = { fetch_mode: 'brand_stream' };

    it('writes the same ledger as the batches, with one catalogue call', async () => {
      const { id, report } = await fullRun({}, STREAM);
      expect(report.fetch_mode).toBe('brand_stream');
      expect(fake.count('GET catalog')).toBe(1);
      expect(fake.callsOf('GET catalog')[0].query).toEqual({
        lang: 'en-GB',
        brand: 'roly_stamina',
      });
      expect(ledger()).toEqual({
        models: keptModels,
        variants: expected.variants_without_outlet,
        categories: allCategories,
      });
      expect(report.counts.models.not_returned).toBe(expected.not_returned);
      expect(issuesOf(id, 'MODEL_NOT_RETURNED')[0].supplier_ref).toBe(
        cases.never_returned_model_id,
      );
      expect(report.counts.price.price_rows_without_variant).toBe(1);
      // The batched read of the same catalogue changes nothing.
      const batched = await fullRun();
      expect(batched.report.fetch_mode).toBe('batched');
      expect(batched.report.ledger_diff).toEqual({
        models: allSame(keptModels),
        variants: allSame(expected.variants_without_outlet),
        categories: allSame(allCategories),
      });
    });

    it('fails loudly when the rows of a model are not next to each other', async () => {
      await fullRun();
      fake.interleaveCatalog = true;
      const { result } = await fullRun({}, STREAM);
      expect(result.status).toBe('FAILED');
      expect(result.error).toMatch(/^SUPPLIER_SHAPE_MISMATCH: /);
      expect((result.report as Json).shape.fatal).toMatchObject({
        where: 'GET catalog',
        expected: 'the rows of one model next to each other',
      });
      // Nothing is marked MISSING by the failed run, and the batched read
      // takes the same answer (it groups over the whole batch).
      expect(db.models.filter((x) => x.state === 'MISSING')).toEqual([]);
      const batched = await fullRun();
      expect(batched.result.status).toBe('SUCCEEDED');
      expect(batched.report.ledger_diff.models).toEqual(allSame(keptModels));
      expect(batched.report.ledger_diff.variants).toEqual(
        allSame(expected.variants_without_outlet),
      );
      expect(
        db.models.every(
          (x) =>
            x.variant_count ===
            db.variants.filter((v) => v.model_code === x.supplier_code).length,
        ),
      ).toBe(true);
    });

    it('is not used for a model limit or two languages', async () => {
      const limited = await fullRun({ model_limit: 3 }, STREAM);
      expect(limited.report.fetch_mode).toBe('batched');
      expect(fake.callsOf('GET catalog')[0].query.modelList).toBeDefined();
      const two = await fullRun({ langs: ['en-GB', 'nb-NO'] }, STREAM);
      expect(two.report.fetch_mode).toBe('batched');
    });

    it('cannot be resumed: an interrupted read fails the run on the next attempt', async () => {
      const id = queue();
      const stop = new AbortController();
      const first = attempt(
        id,
        STREAM,
        {
          afterBatch: (i) => {
            if (i === 0) stop.abort('shutdown');
          },
        },
        stop.signal,
      );
      await expect(first).rejects.toBeInstanceOf(SupplierError);
      expect(runRow(id).cursor).toMatchObject({
        stage: 'details',
        stream_started: true,
      });
      const calls = fake.count('GET catalog');
      const second = await attempt(id, STREAM);
      expect(second.status).toBe('FAILED');
      expect(second.error).toMatch(
        /^SUPPLIER_UNAVAILABLE: the whole-brand catalogue read was interrupted/,
      );
      expect(fake.count('GET catalog')).toBe(calls);
      expect(db.models.filter((x) => x.state === 'MISSING')).toEqual([]);
    });
  });
});
