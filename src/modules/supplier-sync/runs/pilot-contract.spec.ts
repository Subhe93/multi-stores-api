/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument -- ledger row JSON is untyped in tests */
/*
 * Contract between the connector and the import writer (plans/
 * namez-business/PHASE2-DESIGN.md, section 2 and test T-C1): the real
 * connector and the real dry run executor read the pilot's catalogue rows
 * (testing/pilot-30/pilot-30.rows.json, pilot-30.tree.json) from the local
 * fake supplier, and the ledger rows they store hold, for every column and
 * `raw` key stage B reads, the values of the pilot ledger file
 * (pilot-30.ledger.json) the apply specs are seeded with.
 *
 * So what the DB specs prove on the seeded ledger holds for a ledger the
 * connector filled. No database: the run row and the ledger are the
 * in-memory double. Hashes are not compared (the connector's hash covers
 * prices, the file's does not), nor any cost, price or EAN value.
 */
import type { LedgerSeedFile } from '../apply/apply.types';
import { ConnectorRegistry } from '../connectors/connector-registry';
import {
  FAKE_PASSWORD,
  FAKE_USER,
  FakeRoly,
  installNetworkGuard,
} from '../testing/fake-roly-server.mockspec';
import { MemoryLedgerDb } from '../testing/memory-ledger.mockspec';
import { pilotFakeSource, pilotLangs } from '../testing/pilot-roly.mockspec';
import { loadPilotLedger } from '../testing/pilot-seed.mockspec';
import { DryRunExecutor, type ExecuteResult } from './dry-run.executor';

jest.setTimeout(120_000);

type Json = Record<string, any>;

const OWNER = 'contract-runner';
const CONNECTION = 'conn-contract';
const STORE = 'store-contract';

/** Section 2: the `raw` keys of a model stage B reads. */
const MODEL_RAW_KEYS = [
  'images_by_kind',
  'images',
  'category_ids',
  'is_for_children',
  'children_mixed',
  'outlet',
  'uncatalog',
] as const;
const MODEL_TEXT_KEYS = [
  'title_src',
  'description',
  'composition',
  'family',
  'gender',
] as const;
/** Section 2: the `raw` keys of a variant stage B reads. */
const VARIANT_RAW_KEYS = [
  'color_hex',
  'color_hex2',
  'image',
  'outlet',
  'uncatalog',
  'moq',
  'step_qty',
] as const;
const VARIANT_TEXT_KEYS = ['color_src', 'size'] as const;

const pick = (o: Json | null | undefined, keys: readonly string[]): Json =>
  Object.fromEntries(keys.map((k) => [k, o?.[k] ?? null]));

describe('ledger contract of the pilot fixture (T-C1)', () => {
  const fake = new FakeRoly(pilotFakeSource());
  const langs = pilotLangs();
  const file: LedgerSeedFile = loadPilotLedger();
  let db: MemoryLedgerDb;
  let result: ExecuteResult;

  beforeAll(async () => {
    installNetworkGuard();
    await fake.start();
    db = new MemoryLedgerDb();
    const options = {
      outlet: 'include',
      langs,
      model_limit: null,
      stock_check: false,
      queued: {
        environment: 'development',
        brand: 'roly_stamina',
        price_base: 'confidential',
        price_tier: 'box',
      },
    };
    db.runs.push({
      id: 'run-contract',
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
    const executor = new DryRunExecutor(
      db.asService(),
      new ConnectorRegistry(),
      db.writer(),
      fake.httpFactory(),
      { sleep: () => Promise.resolve(), random: () => 0.5 },
    );
    result = await executor.execute({
      run: {
        id: 'run-contract',
        connection_id: CONNECTION,
        store_id: STORE,
        kind: 'IMPORT',
        mode: 'DRY_RUN',
        options,
        cursor: null,
        stats: null,
        attempt: 1,
      },
      connection: {
        id: CONNECTION,
        store_id: STORE,
        connector_key: 'roly',
        config: {
          environment: 'development',
          brand: 'roly_stamina',
          include_outlet: true,
          source_langs: langs,
          detail_batch: 10,
        },
      },
      creds: { username: FAKE_USER, password: FAKE_PASSWORD },
      owner: OWNER,
      signal: new AbortController().signal,
    });
  });

  afterAll(async () => {
    await fake.stop();
    jest.restoreAllMocks();
  });

  it('the connector reads the pilot rows as one whole, successful read', () => {
    expect(result.error).toBeNull();
    expect(result.status).toBe('SUCCEEDED');
    expect(result.stats.listed).toBe(file.models.length);
    expect(fake.wire.every((w) => /gorfactory/.test(w))).toBe(true);
  });

  it('stores the same models, variants and categories as the pilot ledger file', () => {
    const codes = (rows: Json[], key: string) =>
      rows.map((r) => String(r[key])).sort();
    expect(codes(db.models, 'supplier_code')).toEqual(
      codes(file.models, 'supplier_code'),
    );
    expect(codes(db.variants, 'supplier_sku')).toEqual(
      codes(file.variants, 'supplier_sku'),
    );
    expect(codes(db.categories, 'supplier_cat_id')).toEqual(
      codes(file.categories, 'supplier_cat_id'),
    );
  });

  it('every model column and raw key stage B reads has the file value', () => {
    const stored = new Map(db.models.map((m) => [m.supplier_code, m as Json]));
    for (const want of file.models as unknown as Json[]) {
      const got = stored.get(want.supplier_code)!;
      const view = (m: Json) => ({
        supplier_code: m.supplier_code,
        model_id: m.model_id ?? null,
        origin: m.origin ?? null,
        gender: m.gender ?? null,
        family: m.family ?? null,
        state: m.state,
        variant_count: m.variant_count,
        raw: pick(m.raw, MODEL_RAW_KEYS),
        text: Object.fromEntries(
          langs.map((l) => [
            l,
            m.raw?.text?.[l] ? pick(m.raw.text[l], MODEL_TEXT_KEYS) : null,
          ]),
        ),
      });
      expect(view(got)).toEqual(view(want));
    }
  });

  it('every variant column and raw key stage B reads has the file value', () => {
    const stored = new Map(db.variants.map((v) => [v.supplier_sku, v as Json]));
    for (const want of file.variants as unknown as Json[]) {
      const got = stored.get(want.supplier_sku)!;
      const view = (v: Json) => ({
        supplier_sku: v.supplier_sku,
        model_code: v.model_code,
        color_code: v.color_code ?? null,
        size_code: v.size_code ?? null,
        state: v.state,
        raw: pick(v.raw, VARIANT_RAW_KEYS),
        text: Object.fromEntries(
          langs.map((l) => [
            l,
            v.raw?.text?.[l] ? pick(v.raw.text[l], VARIANT_TEXT_KEYS) : null,
          ]),
        ),
      });
      expect(view(got)).toEqual(view(want));
    }
  });

  it('every category column stage B reads has the file value', () => {
    const stored = new Map(
      db.categories.map((c) => [c.supplier_cat_id, c as Json]),
    );
    for (const want of file.categories as unknown as Json[]) {
      const got = stored.get(want.supplier_cat_id)!;
      const view = (c: Json) => ({
        supplier_cat_id: c.supplier_cat_id,
        parent_cat_id: c.parent_cat_id ?? null,
        name_src: c.name_src,
        brand: c.brand ?? null,
        sort_order: c.sort_order ?? null,
        state: c.state,
      });
      expect(view(got)).toEqual(view(want));
    }
  });

  it('the pilot file holds no money: the price seam has nothing to read', () => {
    for (const row of [...file.models, ...file.variants] as unknown as Json[]) {
      for (const key of [
        'cost_amount',
        'price_base_amount',
        'price_detail',
        'ean',
      ]) {
        expect(Object.hasOwn(row, key)).toBe(false);
      }
    }
    // The fake's price list is empty: the connector stored no amount either.
    for (const v of db.variants as Json[]) {
      expect(v.cost_amount ?? null).toBeNull();
      expect(v.price_base_amount ?? null).toBeNull();
    }
  });
});
