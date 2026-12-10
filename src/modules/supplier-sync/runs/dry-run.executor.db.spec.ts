/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access -- report and row JSON is untyped in tests */
/*
 * The supplier ledger and the dry run on a real database (plans/
 * namez-business/PHASE1-DESIGN.md, tests L1 to L4).
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database (see listing-index/testing/loadtest-db.mockspec.ts). The supplier
 * is the in-process fake on fixtures built from the DOCUMENTED schemas of
 * the WSCLIENTS API (never compared with real data); nothing here can reach
 * the real one. It writes only supplier rows of its own store ids
 * (`nb-p1-*`) and removes them again.
 *
 * The same runs are covered without a database by dry-run.executor.spec.ts
 * (in-memory ledger); this file adds the SQL of the ledger writer, the
 * typed columns and the claim of a run.
 */
import type { PrismaClient } from '@prisma/client';
import type { CryptoService } from '../../../common/crypto/crypto.service';
import type { PrismaService } from '../../../prisma/prisma.service';
import { packCredentials } from '../connection/credentials.util';
import { ConnectorRegistry } from '../connectors/connector-registry';
import {
  listingDbSpecsEnabled,
  openGuardedPrisma,
} from '../listing-index/testing/loadtest-db.mockspec';
import { SupplierRunner, type StoreGate } from '../runner/supplier-runner';
import { REPORT_MAX_BYTES, RUN_MAX_ATTEMPTS } from '../supplier-sync.constants';
import {
  FAKE_PASSWORD,
  FAKE_USER,
  FakeRoly,
  installNetworkGuard,
  manifest,
} from '../testing/fake-roly-server.mockspec';
import {
  expectNoSecrets,
  testCrypto,
} from '../testing/supplier-harness.mockspec';
import { DryRunExecutor, type RunTuning } from './dry-run.executor';
import { LedgerWriter } from './ledger-writer';
import { RunClaimService } from './run-claim.service';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(300_000);

const STORE = 'nb-p1-store-a';
const STORE_B = 'nb-p1-store-b';
const TABLES = [
  'SupplierSyncIssue',
  'SupplierSyncRun',
  // Added by the import writer (phase 2 migration).
  'SupplierAutoCollection',
  // Added by the sale prices (phase 3 migration 20261217120000).
  'SupplierPriceRuleSet',
  'SupplierPendingPrice',
  // Added by the stock schedule (phase 4 migration 20261218120000).
  'SupplierSyncSchedule',
  // Added by the supplier media (phase 5 migration 20261219120000).
  'SupplierMediaSource',
  'SupplierMediaBlob',
  'SupplierVariant',
  'SupplierModel',
  'SupplierCategoryMap',
  'SupplierConnection',
];
const SHOP_TABLES = [
  'Product',
  'ProductVariant',
  'ProductImage',
  'CreatorCategory',
  'Store',
  'Order',
  'OrderItem',
  'StoreApp',
];

type Json = Record<string, any>;

describeDb('supplier ledger and dry run on the database', () => {
  const fake = new FakeRoly();
  const expected = manifest().expected as Json;
  // Both brands are read: one category tree per brand.
  const categories = expected.categories_roly + expected.categories_stamina;
  let prisma: PrismaClient;
  let crypto: CryptoService;
  let connectionId: string;
  let shopBefore: Record<string, string>;

  const service = () => prisma as unknown as PrismaService;
  /** What the runner's store check answers (see `runner`). */
  let gate: StoreGate = 'ok';

  const cleanup = async () => {
    for (const table of TABLES) {
      await prisma.$executeRawUnsafe(
        `DELETE FROM "${table}" WHERE "store_id" IN ($1, $2)`,
        STORE,
        STORE_B,
      );
    }
  };

  /**
   * Row count and the highest row version of every shop table: any insert,
   * update or delete by this spec would change one of the two.
   */
  const shopState = async () => {
    const out: Record<string, string> = {};
    for (const table of SHOP_TABLES) {
      const rows = await prisma.$queryRawUnsafe<
        { n: bigint; v: bigint | null }[]
      >(`SELECT count(*) AS n, max(xmin::text::bigint) AS v FROM "${table}"`);
      out[table] = `${rows[0].n}:${rows[0].v ?? 0}`;
    }
    return out;
  };

  const addConnection = async (store: string, config: object = {}) =>
    (
      await prisma.supplierConnection.create({
        data: {
          store_id: store,
          connector_key: 'roly',
          status: 'ACTIVE',
          config: { detail_batch: 10, include_outlet: true, ...config },
          credentials_enc: packCredentials(crypto, {
            username: FAKE_USER,
            password: FAKE_PASSWORD,
          }),
          credentials_hint: 'sy***r@example.test',
          credentials_set_at: new Date(),
        },
        select: { id: true },
      })
    ).id;

  const queue = async (
    options: object = {},
    connection = connectionId,
    store = STORE,
  ) =>
    (
      await prisma.supplierSyncRun.create({
        data: {
          connection_id: connection,
          store_id: store,
          kind: 'IMPORT',
          mode: 'DRY_RUN',
          status: 'QUEUED',
          options,
        },
        select: { id: true },
      })
    ).id;

  const runner = (tuning: RunTuning = {}, owner = 'spec-runner-1') => {
    const claims = new RunClaimService(service());
    claims.ownerId = owner;
    const executor = new DryRunExecutor(
      service(),
      new ConnectorRegistry(),
      new LedgerWriter(),
      fake.httpFactory(),
      { sleep: () => Promise.resolve(), random: () => 0.5, ...tuning },
    );
    const supplierRunner = new SupplierRunner(
      service(),
      crypto,
      claims,
      executor,
    );
    // The spec's supplier rows belong to store ids without a Store row.
    supplierRunner.storeGate = () => Promise.resolve(gate);
    return { claims, runner: supplierRunner };
  };

  const runRow = async (id: string) =>
    (await prisma.supplierSyncRun.findUniqueOrThrow({
      where: { id },
    })) as unknown as Json;

  const ledger = async (connection = connectionId) => ({
    models: await prisma.supplierModel.count({
      where: { connection_id: connection },
    }),
    variants: await prisma.supplierVariant.count({
      where: { connection_id: connection },
    }),
    categories: await prisma.supplierCategoryMap.count({
      where: { connection_id: connection },
    }),
  });

  /** One full run through the runner; returns the finished run row. */
  const fullRun = async (options: object = {}) => {
    const id = await queue(options);
    const outcome = await runner().runner.runOnce({ runId: id });
    expect(outcome).toMatchObject({ outcome: 'finished', runId: id });
    return runRow(id);
  };

  beforeAll(async () => {
    installNetworkGuard();
    await fake.start();
    ({ prisma } = await openGuardedPrisma());
    crypto = testCrypto();
    await cleanup();
    shopBefore = await shopState();
    connectionId = await addConnection(STORE);
  });

  afterAll(async () => {
    if (prisma) {
      await cleanup();
      await prisma.$disconnect();
    }
    await fake.stop();
    jest.restoreAllMocks();
  });

  describe('L1: the migration', () => {
    it('created the twelve tables and the partial unique index', async () => {
      const tables = await prisma.$queryRawUnsafe<{ tablename: string }[]>(
        `SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND tablename LIKE 'Supplier%' AND tablename NOT LIKE 'SupplierListing%'`,
      );
      expect(tables.map((t) => t.tablename).sort()).toEqual([...TABLES].sort());
      const index = await prisma.$queryRawUnsafe<{ indexdef: string }[]>(
        `SELECT indexdef FROM pg_indexes WHERE indexname = 'SupplierSyncRun_one_active_per_connection'`,
      );
      expect(index).toHaveLength(1);
      expect(index[0].indexdef).toMatch(/UNIQUE INDEX/);
      expect(index[0].indexdef).toMatch(/WHERE .*QUEUED.*RUNNING/);
    });

    it('has foreign keys between the new tables only, and none from an existing table', async () => {
      const fks = await prisma.$queryRawUnsafe<{ src: string; dst: string }[]>(
        `SELECT c.conrelid::regclass::text AS src, c.confrelid::regclass::text AS dst
           FROM pg_constraint c
          WHERE c.contype = 'f'
            AND (c.conrelid::regclass::text LIKE '%Supplier%' OR c.confrelid::regclass::text LIKE '%Supplier%')`,
      );
      const names = (v: string) => v.replace(/"/g, '');
      const ours = fks.filter(
        (f) => TABLES.includes(names(f.src)) || TABLES.includes(names(f.dst)),
      );
      // Five of the ledger migration, one of the import writer's table
      // (SupplierAutoCollection -> SupplierConnection), two of the sale
      // prices (SupplierPriceRuleSet and SupplierPendingPrice ->
      // SupplierConnection; PHASE3-DESIGN: no key to a shop table), one of
      // the stock schedule (SupplierSyncSchedule -> SupplierConnection) and
      // one of the supplier media (SupplierMediaSource -> SupplierConnection;
      // SupplierMediaBlob has no foreign key at all).
      expect(ours).toHaveLength(10);
      for (const f of ours) {
        expect(TABLES).toContain(names(f.src));
        expect(TABLES).toContain(names(f.dst));
      }
    });

    it('added no column to the shop tables', async () => {
      const cols = await prisma.$queryRawUnsafe<
        { table_name: string; column_name: string }[]
      >(
        `SELECT table_name, column_name FROM information_schema.columns
          WHERE table_schema = current_schema()
            AND table_name IN ('Product', 'ProductVariant', 'Store', 'CreatorCategory')
            AND (column_name ILIKE '%supplier%' OR column_name ILIKE '%ledger%')`,
      );
      expect(cols).toEqual([]);
    });
  });

  describe('L2: the encrypted login column', () => {
    it('is left out of every default read and comes back only on an explicit select', async () => {
      const byDefault = (await prisma.supplierConnection.findFirstOrThrow({
        where: { id: connectionId },
      })) as unknown as Json;
      expect('credentials_enc' in byDefault).toBe(false);
      const many = (await prisma.supplierConnection.findMany({
        where: { store_id: STORE },
      })) as unknown as Json[];
      expect(many.every((r) => !('credentials_enc' in r))).toBe(true);
      const updated = (await prisma.supplierConnection.update({
        where: { id: connectionId },
        data: { last_check_at: null },
      })) as unknown as Json;
      expect('credentials_enc' in updated).toBe(false);

      const explicit = await prisma.supplierConnection.findUniqueOrThrow({
        where: { id: connectionId },
        select: { credentials_enc: true },
      });
      expect(explicit.credentials_enc).toMatch(/^v\d+:/);
      expect(explicit.credentials_enc).not.toContain(FAKE_PASSWORD);
    });

    it('allows one connection per store and connector', async () => {
      await expect(addConnection(STORE)).rejects.toMatchObject({
        code: 'P2002',
      });
    });
  });

  describe('L4: claiming a run', () => {
    afterEach(async () => {
      await prisma.supplierSyncRun.deleteMany({
        where: { connection_id: connectionId },
      });
    });

    it('lets the database allow one active run per connection', async () => {
      const first = await queue();
      await expect(queue()).rejects.toMatchObject({ code: 'P2002' });
      await prisma.supplierSyncRun.update({
        where: { id: first },
        data: { status: 'RUNNING' },
      });
      await expect(queue()).rejects.toMatchObject({ code: 'P2002' });
      await prisma.supplierSyncRun.update({
        where: { id: first },
        data: { status: 'FAILED' },
      });
      await expect(queue()).resolves.toEqual(expect.any(String));
    });

    it('gives a run to exactly one of two runners', async () => {
      const id = await queue();
      const a = runner({}, 'runner-a').claims;
      const b = runner({}, 'runner-b').claims;
      const got = await Promise.all([
        a.claimNext(),
        b.claimNext(),
        a.claimNext(id),
        b.claimNext(id),
      ]);
      expect(got.filter(Boolean)).toHaveLength(1);
      const row = await runRow(id);
      expect(row).toMatchObject({ status: 'RUNNING', attempt: 1 });
      const [owner, other] = row.claimed_by === 'runner-a' ? [a, b] : [b, a];
      expect(await owner.heartbeat(id)).toBe(true);
      expect(await other.heartbeat(id)).toBe(false);
      // Only the owner can end it.
      expect(await other.finish(id, { status: 'SUCCEEDED' })).toBe(false);
      expect((await runRow(id)).status).toBe('RUNNING');
      expect(await owner.finish(id, { status: 'FAILED', error: 'X: y' })).toBe(
        true,
      );
      expect(await runRow(id)).toMatchObject({
        status: 'FAILED',
        claimed_by: null,
        error: 'X: y',
      });
    });

    it('requeues a run whose runner died and fails it after three attempts', async () => {
      const id = await queue();
      const { claims } = runner();
      for (let attempt = 1; attempt <= RUN_MAX_ATTEMPTS; attempt++) {
        expect((await claims.claimNext())?.attempt).toBe(attempt);
        // A fresh heartbeat is not stale.
        expect(await claims.requeueStale()).toEqual({ requeued: 0, failed: 0 });
        await prisma.supplierSyncRun.update({
          where: { id },
          data: { heartbeat_at: new Date(Date.now() - 10 * 60 * 1000) },
        });
        const res = await claims.requeueStale();
        if (attempt < RUN_MAX_ATTEMPTS) {
          expect(res).toEqual({ requeued: 1, failed: 0 });
          expect((await runRow(id)).status).toBe('QUEUED');
        } else {
          expect(res).toEqual({ requeued: 0, failed: 1 });
        }
      }
      const row = await runRow(id);
      expect(row.status).toBe('FAILED');
      expect(row.error).toMatch(/^RUN_ATTEMPTS_EXHAUSTED/);
      expect(await claims.claimNext()).toBeNull();
    });

    it('gives the attempt back on a graceful release', async () => {
      const id = await queue();
      const { claims } = runner();
      await claims.claimNext();
      await claims.release(id);
      expect(await runRow(id)).toMatchObject({
        status: 'QUEUED',
        attempt: 0,
        claimed_by: null,
      });
    });

    it('fails a run whose connection has no login, without a supplier call', async () => {
      const other = await addConnection(STORE_B);
      await prisma.supplierConnection.update({
        where: { id: other },
        data: { credentials_enc: null, credentials_set_at: null },
      });
      const id = await queue({}, other, STORE_B);
      fake.reset();
      const outcome = await runner().runner.runOnce({ runId: id });
      expect(outcome).toEqual({
        outcome: 'finished',
        runId: id,
        status: 'FAILED',
      });
      expect((await runRow(id)).error).toMatch(/^SUPPLIER_NO_CREDENTIALS/);
      expect(fake.count()).toBe(0);
      await prisma.supplierConnection.delete({ where: { id: other } });
    });
  });

  describe('L3: the dry run', () => {
    it('reports "nothing queued" without a supplier call', async () => {
      fake.reset();
      expect(await runner().runner.runOnce()).toEqual({ outcome: 'idle' });
      expect(fake.count()).toBe(0);
    });

    it('first run: fills the ledger from the fixture and writes the report', async () => {
      fake.reset();
      const run = await fullRun();
      expect(run.error).toBeNull();
      expect(run.status).toBe('SUCCEEDED');
      expect(await ledger()).toEqual({
        models: expected.models,
        variants: expected.variants,
        categories,
      });
      const report = run.report as Json;
      expect(report).toMatchObject({
        v: 2,
        complete: true,
        shapes_source: 'probe',
        connector: 'roly',
        environment: 'development',
        brand: 'roly_stamina',
        outlet_mode: 'include',
        price_base: 'confidential',
        price_tier: 'box',
      });
      expect(report.counts.models).toMatchObject({
        listed: expected.listed_distinct,
        detailed: expected.models,
        with_model_id: expected.models,
        not_returned: expected.not_returned,
        duplicates: expected.list_duplicates,
      });
      expect(report.counts.variants).toMatchObject({
        total: expected.variants,
        duplicates: expected.duplicate_rows,
      });
      expect(report.counts.outlet).toEqual({
        measured: true,
        models: expected.outlet_models,
        variants: expected.outlet_variants,
        skipped_variants: 0,
      });
      expect(report.counts.zero_price).toEqual({
        variants: 1,
        models_all_zero: 0,
      });
      expect(report.counts.price).toMatchObject({
        list_rows: expected.price_rows,
        without_price_row: expected.variants_without_price_row,
        price_rows_without_variant: 1,
        currency_unexpected: 1,
        pvp_mismatch: 1,
        unparsed: 1,
        // No price row, or a row in another currency.
        missing: expected.variants_without_price_row + 1,
      });
      expect(report.counts.price.kinds.range).toBe(expected.price_rows_range);
      expect(report.counts.categories).toMatchObject({
        tree: categories,
        linked_models: expected.models,
        unknown_links: 1,
      });
      expect(report.counts.images).toMatchObject({
        models_without_image: 1,
        dropped_foreign_host: 2,
      });
      expect(report.counts.stock).toMatchObject({
        checked: true,
        variants: expected.variants,
        variants_matched: expected.variants - expected.variants_in_no_warehouse,
      });
      expect(report.counts.stock.warehouses['2010'].rows).toBe(
        expected.stock_rows['2010'],
      );
      expect(report.shape.language_fallback_models).toBe(0);
      expect(report.shape.unknown_fields).toEqual([]);
      expect(report.ledger_diff).toEqual({
        models: {
          new: expected.models,
          changed: 0,
          unchanged: 0,
          missing: 0,
        },
        variants: {
          new: expected.variants,
          changed: 0,
          unchanged: 0,
          missing: 0,
        },
        categories: {
          new: categories,
          changed: 0,
          unchanged: 0,
          missing: 0,
        },
      });
      expect(run.report_bytes).toBe(Buffer.byteLength(JSON.stringify(report)));
      expect(run.report_bytes).toBeLessThanOrEqual(REPORT_MAX_BYTES);
      expect(run.issue_count).toBe(
        await prisma.supplierSyncIssue.count({ where: { run_id: run.id } }),
      );
      expect(run.issue_count).toBeGreaterThan(0);
      expect(run.claimed_by).toBeNull();
      expect(run.finished_at).toBeInstanceOf(Date);
      // One login for the whole run, and one read of the price list.
      expect(fake.count('POST login')).toBe(1);
      expect(fake.count('POST pricelist')).toBe(1);
      expect(new Set(fake.wire)).toEqual(
        new Set(['devclientsws.gorfactory.es:2096']),
      );
    });

    it('stores typed columns: both decimal prices, model id, states, run stamps', async () => {
      const priced = await prisma.supplierVariant.findFirstOrThrow({
        where: { connection_id: connectionId, supplier_sku: 'CA64240101' },
      });
      // The account's own price and the base of the sale price, at the box
      // tier: two decimal columns, never a float. Private: read only on an
      // explicit select (PRISMA_GLOBAL_OMIT).
      expect('cost_amount' in (priced as unknown as Json)).toBe(false);
      expect('price_base_amount' in (priced as unknown as Json)).toBe(false);
      const amounts = await prisma.supplierVariant.findUniqueOrThrow({
        where: { id: priced.id },
        select: { cost_amount: true, price_base_amount: true },
      });
      expect(amounts.cost_amount!.toString()).toBe('2.133');
      expect(amounts.price_base_amount!.toString()).toBe('2.37');
      expect(priced.cost_currency).toBe('EUR');
      expect(priced.state).toBe('ACTIVE');
      expect(priced.store_id).toBe(STORE);
      expect(priced.source_hash).toMatch(/^[0-9a-f]{64}$/);
      // The tiers and ranges are left out of every default read ...
      expect('price_detail' in (priced as unknown as Json)).toBe(false);
      // ... and come back only on an explicit select.
      const detail = await prisma.supplierVariant.findUniqueOrThrow({
        where: { id: priced.id },
        select: { price_detail: true },
      });
      expect(detail.price_detail).toMatchObject({
        kind: 'fixed',
        customer: { box: '2.133' },
        conf: { box: '2.37', unit: '2.4885' },
      });
      expect(
        await prisma.supplierVariant.count({
          where: { connection_id: connectionId, cost_amount: null },
        }),
      ).toBe(expected.variants_without_price_row + 1);
      // One more variant has a price but no readable base.
      expect(
        await prisma.supplierVariant.count({
          where: { connection_id: connectionId, price_base_amount: null },
        }),
      ).toBe(expected.variants_without_price_row + 2);
      const model = await prisma.supplierModel.findFirstOrThrow({
        where: { connection_id: connectionId, supplier_code: 'CA6424' },
      });
      expect(model).toMatchObject({
        model_id: '6424',
        origin: 'roly',
        sibling_key: null,
      });
      expect(model.first_seen_run_id).toBe(model.last_seen_run_id);
      expect(model.variant_count).toBe(
        await prisma.supplierVariant.count({
          where: {
            connection_id: connectionId,
            model_code: model.supplier_code,
          },
        }),
      );
      expect(typeof model.raw).toBe('object');
      // The two indexes of the migration serve these lookups.
      expect(
        await prisma.supplierModel.count({
          where: { connection_id: connectionId, model_id: '6424' },
        }),
      ).toBe(1);
      const category = await prisma.supplierCategoryMap.findFirstOrThrow({
        where: { connection_id: connectionId, supplier_cat_id: '110' },
      });
      expect(category).toMatchObject({
        parent_cat_id: '100',
        brand: 'roly',
        sort_order: 1,
      });
    });

    it('keeps the login and the token out of every stored row', async () => {
      const runs = await prisma.supplierSyncRun.findMany({
        where: { store_id: STORE },
      });
      const issues = await prisma.supplierSyncIssue.findMany({
        where: { store_id: STORE },
      });
      const models = await prisma.supplierModel.findMany({
        where: { store_id: STORE },
      });
      const variants = await prisma.supplierVariant.findMany({
        where: { store_id: STORE },
      });
      const cats = await prisma.supplierCategoryMap.findMany({
        where: { store_id: STORE },
      });
      for (const rows of [runs, issues, models, variants, cats]) {
        expectNoSecrets(JSON.parse(JSON.stringify(rows)));
      }
    });

    it('second run: everything is unchanged', async () => {
      const before = await prisma.supplierVariant.findMany({
        where: { connection_id: connectionId },
        orderBy: { supplier_sku: 'asc' },
        select: { supplier_sku: true, source_hash: true, updated_at: true },
      });
      const run = await fullRun();
      expect(run.status).toBe('SUCCEEDED');
      expect((run.report as Json).ledger_diff).toEqual({
        models: {
          new: 0,
          changed: 0,
          unchanged: expected.models,
          missing: 0,
        },
        variants: {
          new: 0,
          changed: 0,
          unchanged: expected.variants,
          missing: 0,
        },
        categories: {
          new: 0,
          changed: 0,
          unchanged: categories,
          missing: 0,
        },
      });
      const after = await prisma.supplierVariant.findMany({
        where: { connection_id: connectionId },
        orderBy: { supplier_sku: 'asc' },
        select: {
          supplier_sku: true,
          source_hash: true,
          updated_at: true,
          last_seen_run_id: true,
        },
      });
      expect(after.map((v) => v.source_hash)).toEqual(
        before.map((v) => v.source_hash),
      );
      expect(after.every((v) => v.last_seen_run_id === run.id)).toBe(true);
    });

    it('a changed price shows as one changed variant', async () => {
      const victim = await prisma.supplierVariant.findFirstOrThrow({
        where: { connection_id: connectionId, supplier_sku: 'CA64240101' },
      });
      fake.priceOverride.set(victim.supplier_sku, {
        price_box: 99.5,
        price_box_conf: 110.25,
        price_box_pvp: 220.5,
      });
      const run = await fullRun();
      expect((run.report as Json).ledger_diff.variants).toEqual({
        new: 0,
        changed: 1,
        unchanged: expected.variants - 1,
        missing: 0,
      });
      expect((run.report as Json).ledger_diff.models.changed).toBe(0);
      const now = await prisma.supplierVariant.findUniqueOrThrow({
        where: { id: victim.id },
        select: {
          cost_amount: true,
          price_base_amount: true,
          source_hash: true,
        },
      });
      expect(Number(now.cost_amount)).toBe(99.5);
      expect(Number(now.price_base_amount)).toBe(110.25);
      expect(now.source_hash).not.toBe(victim.source_hash);
      fake.priceOverride.clear();
    });

    it('a removed model is NOT marked missing by a partial run', async () => {
      const gone = await prisma.supplierModel.findFirstOrThrow({
        where: { connection_id: connectionId, model_id: { not: null } },
        orderBy: { supplier_code: 'desc' },
      });
      // The supplier lists and returns models by their id.
      fake.removedModels.add(gone.model_id!);
      const run = await fullRun({ model_limit: 5 });
      expect(run.status).toBe('SUCCEEDED');
      expect((run.report as Json).complete).toBe(false);
      expect(
        await prisma.supplierModel.count({
          where: { connection_id: connectionId, state: 'MISSING' },
        }),
      ).toBe(0);
      expect((await ledger()).models).toBe(expected.models);
    });

    it('a complete run marks it missing, with its variants, and deletes nothing', async () => {
      const [modelId] = [...fake.removedModels];
      const code = (
        await prisma.supplierModel.findFirstOrThrow({
          where: { connection_id: connectionId, model_id: modelId },
        })
      ).supplier_code;
      const run = await fullRun();
      expect((run.report as Json).complete).toBe(true);
      const model = await prisma.supplierModel.findFirstOrThrow({
        where: { connection_id: connectionId, supplier_code: code },
      });
      expect(model).toMatchObject({ state: 'MISSING', missing_count: 1 });
      expect(model.last_seen_run_id).not.toBe(run.id);
      const variants = await prisma.supplierVariant.findMany({
        where: { connection_id: connectionId, model_code: code },
      });
      expect(variants.length).toBeGreaterThan(0);
      expect(variants.every((v) => v.state === 'MISSING')).toBe(true);
      expect((run.report as Json).ledger_diff.models.missing).toBe(1);
      expect((await ledger()).models).toBe(expected.models);

      // It comes back: ACTIVE again.
      fake.removedModels.clear();
      await fullRun();
      expect(
        await prisma.supplierModel.count({
          where: { connection_id: connectionId, state: 'MISSING' },
        }),
      ).toBe(0);
      expect(
        await prisma.supplierVariant.count({
          where: { connection_id: connectionId, state: 'MISSING' },
        }),
      ).toBe(0);
    });

    it('a shutdown hands the run back and the next pass resumes from the cursor', async () => {
      await prisma.supplierSyncRun.deleteMany({
        where: { connection_id: connectionId },
      });
      await prisma.supplierModel.deleteMany({
        where: { connection_id: connectionId },
      });
      await prisma.supplierVariant.deleteMany({
        where: { connection_id: connectionId },
      });
      const id = await queue();
      const stop = new AbortController();
      fake.reset();
      const first = await runner({
        afterBatch: (i) => {
          if (i === 1) stop.abort('shutdown');
        },
      }).runner.runOnce({ runId: id, signal: stop.signal });
      expect(first).toEqual({ outcome: 'released', runId: id });
      const parked = await runRow(id);
      expect(parked).toMatchObject({
        status: 'QUEUED',
        attempt: 0,
        claimed_by: null,
      });
      expect(parked.cursor).toMatchObject({ stage: 'details' });
      const partial = await ledger();
      expect(partial.models).toBeGreaterThan(0);
      expect(partial.models).toBeLessThan(Number(expected.models));
      const before = {
        list: fake.count('GET models'),
        trees: fake.count('GET tree'),
        prices: fake.count('POST pricelist'),
      };
      expect(before).toEqual({ list: 1, trees: 2, prices: 1 });

      const second = await runner().runner.runOnce();
      expect(second).toEqual({
        outcome: 'finished',
        runId: id,
        status: 'SUCCEEDED',
      });
      const done = await runRow(id);
      expect(await ledger()).toEqual({
        models: expected.models,
        variants: expected.variants,
        categories,
      });
      // The resumed pass did not read the model id list or the categories
      // again; the price list is kept in memory only, so it is read again.
      expect(fake.count('GET models')).toBe(before.list);
      expect(fake.count('GET tree')).toBe(before.trees);
      expect(fake.count('POST pricelist')).toBe(before.prices + 1);
      // Every variant has its price, whichever attempt wrote it.
      expect(
        await prisma.supplierVariant.count({
          where: { connection_id: connectionId, cost_amount: null },
        }),
      ).toBe(expected.variants_without_price_row + 1);
      expect((done.report as Json).counts.models.detailed).toBe(
        expected.models,
      );
      expect((done.report as Json).complete).toBe(true);
    });

    it('a cancel request stops the run between calls', async () => {
      const id = await queue();
      const outcome = await runner({
        afterBatch: async (i) => {
          if (i === 0) {
            await prisma.supplierSyncRun.update({
              where: { id },
              data: { cancel_requested_at: new Date() },
            });
          }
        },
      }).runner.runOnce({ runId: id });
      expect(outcome).toEqual({
        outcome: 'finished',
        runId: id,
        status: 'CANCELLED',
      });
      const row = await runRow(id);
      expect(row.status).toBe('CANCELLED');
      expect(row.report).toBeNull();
    });

    it('a broken answer fails the run loudly, keeps earlier batches and names the place', async () => {
      const before = await ledger();
      const id = await queue();
      fake.reset();
      // The documented envelope is { item: [...] }.
      fake.catalogOverride = { items: [], total: 0 };
      const outcome = await runner().runner.runOnce({ runId: id });
      fake.catalogOverride = undefined;
      expect(outcome).toEqual({
        outcome: 'finished',
        runId: id,
        status: 'FAILED',
      });
      const row = await runRow(id);
      expect(row.error).toMatch(/^SUPPLIER_SHAPE_MISMATCH: /);
      const report = row.report as Json;
      expect(report).toMatchObject({
        complete: false,
        failed_code: 'SUPPLIER_SHAPE_MISMATCH',
      });
      expect(report.shape.fatal).toMatchObject({
        expected: expect.any(String),
      });
      expectNoSecrets(JSON.parse(JSON.stringify(row)));
      // Nothing was removed or marked by the failed run.
      expect(await ledger()).toEqual(before);
      expect(
        await prisma.supplierModel.count({
          where: { connection_id: connectionId, state: 'MISSING' },
        }),
      ).toBe(0);
    });

    it('stores the issues that explain a failed run', async () => {
      const id = await queue({ model_limit: 2, outlet: 'include' });
      fake.reset();
      // Every row lacks its item code and its model code: nothing usable.
      fake.catalogOverride = {
        item: Array.from({ length: 6 }, () => ({ itemname: 'DOCUMENTED' })),
      };
      await runner().runner.runOnce({ runId: id });
      fake.catalogOverride = undefined;
      const row = await runRow(id);
      expect(row.status).toBe('FAILED');
      expect(row.error).toMatch(/^SUPPLIER_SHAPE_MISMATCH: /);
      const issues = await prisma.supplierSyncIssue.findMany({
        where: { run_id: id, code: 'ROW_SHAPE' },
      });
      expect(issues.length).toBeGreaterThan(0);
      // The counter covers them too (plus the list stage's duplicate model).
      expect(row.issue_count).toBe(
        await prisma.supplierSyncIssue.count({ where: { run_id: id } }),
      );
      expect(row.issue_count).toBeGreaterThanOrEqual(issues.length);
    });

    it('fails before the price list when the run cannot fit the call cap', async () => {
      const before = await ledger();
      const id = await queue({ langs: ['en-GB'] });
      fake.reset();
      const outcome = await runner({ maxCalls: 30 }).runner.runOnce({
        runId: id,
      });
      expect(outcome).toMatchObject({ status: 'FAILED' });
      const row = await runRow(id);
      expect(row.error).toMatch(
        /^SUPPLIER_BUDGET_EXCEEDED: the run would need/,
      );
      // Login, one tree per brand, the model id list: neither the price
      // list nor a catalogue call was made.
      expect(fake.count('POST pricelist')).toBe(0);
      expect(fake.count('GET catalog')).toBe(0);
      expect(fake.count()).toBe(4);
      expect(await ledger()).toEqual(before);
    });

    it('does not run for a store whose app was switched off after queueing', async () => {
      const id = await queue();
      fake.reset();
      gate = 'app_off';
      try {
        const outcome = await runner().runner.runOnce({ runId: id });
        expect(outcome).toEqual({
          outcome: 'finished',
          runId: id,
          status: 'FAILED',
        });
      } finally {
        gate = 'ok';
      }
      expect((await runRow(id)).error).toMatch(/^SUPPLIER_APP_OFF/);
      expect(fake.count()).toBe(0);
      // The login stays: the owner may switch the app on again.
      const conn = await prisma.supplierConnection.findUniqueOrThrow({
        where: { id: connectionId },
        select: { credentials_enc: true, status: true },
      });
      expect(conn.credentials_enc).not.toBeNull();
    });

    it('removes the stored login of a store that is gone, and keeps the ledger', async () => {
      const other = await addConnection(STORE_B);
      const queued = await queue({}, other, STORE_B);
      const before = await ledger();
      fake.reset();
      const r = runner().runner;
      r.storeGate = (storeId) =>
        Promise.resolve(storeId === STORE_B ? 'store_gone' : 'ok');
      expect(await r.clearOrphanLogins()).toBe(1);
      const gone = await prisma.supplierConnection.findUniqueOrThrow({
        where: { id: other },
        select: {
          credentials_enc: true,
          credentials_hint: true,
          credentials_set_at: true,
          status: true,
        },
      });
      expect(gone).toEqual({
        credentials_enc: null,
        credentials_hint: null,
        credentials_set_at: null,
        status: 'DISABLED',
      });
      expect((await runRow(queued)).status).toBe('CANCELLED');
      // The other store is untouched, and nothing was called.
      const mine = await prisma.supplierConnection.findUniqueOrThrow({
        where: { id: connectionId },
        select: { credentials_enc: true },
      });
      expect(mine.credentials_enc).not.toBeNull();
      expect(await ledger()).toEqual(before);
      expect(fake.count()).toBe(0);
      await prisma.supplierSyncRun.deleteMany({
        where: { connection_id: other },
      });
      await prisma.supplierConnection.delete({ where: { id: other } });
    });

    it('a rejected login fails the run and asks the owner to reconnect', async () => {
      await prisma.supplierConnection.update({
        where: { id: connectionId },
        data: {
          credentials_enc: packCredentials(crypto, {
            username: FAKE_USER,
            password: 'wrong documented',
          }),
        },
      });
      const id = await queue();
      fake.reset();
      const outcome = await runner().runner.runOnce({ runId: id });
      expect(outcome).toEqual({
        outcome: 'finished',
        runId: id,
        status: 'FAILED',
      });
      expect(fake.count()).toBe(1);
      const row = await runRow(id);
      expect(row.error).toMatch(/^SUPPLIER_AUTH_REJECTED/);
      expectNoSecrets(JSON.parse(JSON.stringify(row)), [
        FAKE_USER,
        'wrong documented',
      ]);
      const conn = await prisma.supplierConnection.findUniqueOrThrow({
        where: { id: connectionId },
      });
      expect(conn).toMatchObject({
        status: 'NEEDS_RECONNECT',
        last_error_code: 'SUPPLIER_AUTH_REJECTED',
      });
    });

    it('keeps two stores apart', async () => {
      const other = await addConnection(STORE_B);
      const id = await queue({ model_limit: 3 }, other, STORE_B);
      await runner().runner.runOnce({ runId: id });
      expect((await ledger(other)).models).toBeGreaterThan(0);
      expect((await ledger(other)).models).toBeLessThanOrEqual(3);
      expect(
        await prisma.supplierModel.count({
          where: { store_id: STORE_B, connection_id: connectionId },
        }),
      ).toBe(0);
      expect((await ledger()).models).toBe(expected.models);
    });

    it('a text PostgreSQL refuses (U+0000, a lone surrogate) never fails a ledger write', async () => {
      const other = await prisma.supplierConnection.findFirstOrThrow({
        where: { store_id: STORE_B },
        select: { id: true },
      });
      const scope = {
        connectionId: other.id,
        storeId: STORE_B,
        runId: 'spec-hostile-run',
      };
      const NUL = String.fromCharCode(0);
      const LONE = String.fromCharCode(0xd83d);
      const writer = new LedgerWriter();
      await prisma.$transaction(async (tx) => {
        await writer.writeCategories(tx, scope, [
          {
            supplier_cat_id: 'HOSTILE-CAT',
            parent_cat_id: null,
            name_src: { 'en-GB': `Na${NUL}me${LONE}` },
            brand: 'roly',
            sort_order: 1,
            source_hash: 'h'.repeat(64),
          },
        ]);
        await writer.writeModels(tx, scope, [
          {
            supplier_code: 'HOSTILE-1',
            model_id: 'H1',
            origin: `ro${NUL}ly`,
            gender: null,
            family: null,
            sibling_key: null,
            source_modified: null,
            source_hash: 'h'.repeat(64),
            raw: { text: { [`k${NUL}`]: `t${NUL}itle${LONE}` } },
            variant_count: 1,
          },
        ]);
        await writer.writeVariants(tx, scope, [
          {
            model_code: 'HOSTILE-1',
            supplier_sku: 'HOSTILE-1-01',
            color_code: null,
            size_code: null,
            ean: null,
            cost_amount: '1.5',
            cost_currency: 'EUR',
            price_base_amount: '1.5',
            price_detail: { note: `x${NUL}` },
            source_hash: 'h'.repeat(64),
            raw: { extra: { [`video${NUL}url`]: `v${LONE}` } },
          },
        ]);
      });
      const model = await prisma.supplierModel.findFirstOrThrow({
        where: { connection_id: other.id, supplier_code: 'HOSTILE-1' },
      });
      expect(model.origin).toBe('roly');
      expect(model.raw).toEqual({ text: { k: 'title' } });
      const variant = await prisma.supplierVariant.findFirstOrThrow({
        where: { connection_id: other.id, supplier_sku: 'HOSTILE-1-01' },
        select: { raw: true, price_detail: true },
      });
      expect(variant.raw).toEqual({ extra: { videourl: 'v' } });
      expect(variant.price_detail).toEqual({ note: 'x' });
      const category = await prisma.supplierCategoryMap.findFirstOrThrow({
        where: { connection_id: other.id, supplier_cat_id: 'HOSTILE-CAT' },
      });
      expect(category.name_src).toEqual({ 'en-GB': 'Name' });
    });

    it('the cost columns are left out of a default read of a variant', async () => {
      const row = (await prisma.supplierVariant.findFirstOrThrow({
        where: { connection_id: connectionId },
      })) as unknown as Json;
      expect(row).not.toHaveProperty('cost_amount');
      expect(row).not.toHaveProperty('price_base_amount');
      expect(row).not.toHaveProperty('price_detail');
      const opted = await prisma.supplierVariant.findFirstOrThrow({
        where: { connection_id: connectionId, cost_amount: { not: null } },
        select: { cost_amount: true, price_base_amount: true },
      });
      expect(opted.cost_amount).not.toBeNull();
    });
  });

  it('left every shop table exactly as it was (no product is written)', async () => {
    expect(await shopState()).toEqual(shopBefore);
  });
});
