/*
 * The import end to end on a real database (plans/namez-business/
 * PHASE2-DESIGN.md, test T-D11): the runner, the real connector and the
 * real dry run executor read the pilot catalogue from the local fake
 * supplier, and the apply executor writes the shop rows from the ledger
 * that read filled:
 *
 *   1. a dry run through the runner carries the import preview
 *      (`apply_preview`) with the numbers of the pilot and no blocking
 *      guard;
 *   2. an apply with `source: 'fetch'` reads the supplier and writes the
 *      same shop rows as an apply from the seeded pilot ledger does on a
 *      second store (T-D1): same products, texts, options, variants,
 *      collections and links, compared by reference;
 *   3. an apply with `source: 'ledger'` that names that run makes no
 *      supplier call and writes nothing.
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database (see listing-index/testing/loadtest-db.mockspec.ts), with the
 * migrations applied. The supplier is the in-process fake serving the
 * INVENTED pilot rows (testing/pilot-30); a network guard makes any real
 * request throw. It writes only rows of its own ids (`nb-p2g-e2e*`) and
 * removes them again. The login is the fake's, encrypted with a key of this
 * test process.
 *
 * The runs carry the pilot's 30 model codes as their allowlist and
 * `shapes_source: 'documented'`: the only kind of apply allowed before the
 * probe confirmed the payload shapes (design 9.2).
 */
import type { CryptoService } from '../../../common/crypto/crypto.service';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { ApplyPreviewBlock, ApplyReportBlock } from '../apply/apply.types';
import { shopWrites } from '../apply/writer-db.mockspec';
import { packCredentials } from '../connection/credentials.util';
import { ConnectorRegistry } from '../connectors/connector-registry';
import { listingDbSpecsEnabled } from '../listing-index/testing/loadtest-db.mockspec';
import { SupplierRunner } from '../runner/supplier-runner';
import {
  FAKE_PASSWORD,
  FAKE_USER,
  FakeRoly,
  installNetworkGuard,
} from '../testing/fake-roly-server.mockspec';
import {
  PILOT_EXPECTED,
  pilotFakeSource,
  pilotLangs,
} from '../testing/pilot-roly.mockspec';
import { loadPilotLedger } from '../testing/pilot-seed.mockspec';
import {
  expectNoSecrets,
  testCrypto,
} from '../testing/supplier-harness.mockspec';
import { openApplyDb, type ApplyDb } from './apply-db.mockspec';
import {
  forbiddenColumnCounts,
  importedShop,
  jsonKeys,
  MONEY_KEYS,
} from './apply-proof.mockspec';
import { DryRunExecutor } from './dry-run.executor';
import { LedgerWriter } from './ledger-writer';
import { RunClaimService } from './run-claim.service';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(900_000);

const OWNER = 'nb-p2g-e2e-runner#1';
/** The settings both stores queue their runs with. */
const QUEUED = {
  brand: 'roly_stamina',
  include_outlet: true,
  shapes_source: 'documented',
};

describeDb(
  'import end to end: fake supplier, ledger, shop rows (T-D11)',
  () => {
    const fake = new FakeRoly(pilotFakeSource());
    const langs = pilotLangs();
    const codes = loadPilotLedger().models.map((m) => m.supplier_code);
    let db: ApplyDb;
    let ref: ApplyDb;
    let crypto: CryptoService;
    let runner: SupplierRunner;
    let fetchRunId: string;

    const queue = async (mode: 'DRY_RUN' | 'APPLY', options: object = {}) =>
      (
        await db.prisma.supplierSyncRun.create({
          data: {
            connection_id: db.connectionId,
            store_id: db.storeId,
            kind: 'IMPORT',
            mode,
            status: 'QUEUED',
            options: {
              outlet: 'include',
              langs,
              model_limit: null,
              stock_check: false,
              model_codes: codes,
              ...options,
              queued: {
                environment: 'production',
                price_base: 'confidential',
                price_tier: 'box',
                source_langs: langs,
                platform_category_id: db.categoryId,
                write_pause_ms: 0,
                ledger_run_id: null,
                dry_run_id: null,
                ...QUEUED,
                ...((options as { queued?: object }).queued ?? {}),
              },
            },
          },
          select: { id: true },
        })
      ).id;

    const run = async (id: string) => {
      const outcome = await runner.runOnce({ runId: id, orphanSweep: false });
      expect(outcome).toMatchObject({ outcome: 'finished', runId: id });
      return db.prisma.supplierSyncRun.findUniqueOrThrow({ where: { id } });
    };

    beforeAll(async () => {
      installNetworkGuard();
      await fake.start();
      crypto = testCrypto();
      const empty = { langs, models: [], variants: [], categories: [] };
      let dryRun!: DryRunExecutor;
      db = await openApplyDb('nb-p2g-e2e', {
        ledger: empty,
        queued: QUEUED,
        dryRun: (service) => {
          dryRun = new DryRunExecutor(
            service,
            new ConnectorRegistry(),
            new LedgerWriter(),
            fake.httpFactory(),
            { sleep: () => Promise.resolve(), random: () => 0.5 },
          );
          return dryRun;
        },
      });
      // The fixture's two stored reads belong to a seeded ledger; this store
      // starts with an empty ledger and no run.
      await db.prisma.supplierSyncRun.deleteMany({
        where: { connection_id: db.connectionId },
      });
      await db.prisma.supplierConnection.update({
        where: { id: db.connectionId },
        data: {
          config: {
            environment: 'production',
            brand: QUEUED.brand,
            include_outlet: true,
            source_langs: langs,
            detail_batch: 10,
            platform_category_id: db.categoryId,
          },
          credentials_enc: packCredentials(crypto, {
            username: FAKE_USER,
            password: FAKE_PASSWORD,
          }),
          credentials_hint: 'sy***r@example.test',
          credentials_set_at: new Date(),
        },
      });
      const service = db.prisma as unknown as PrismaService;
      const claims = new RunClaimService(service);
      claims.ownerId = OWNER;
      const applyExecutor = db.executor();
      runner = new SupplierRunner(
        service,
        crypto,
        claims,
        dryRun,
        applyExecutor,
      );
      // The spec's store has no StoreApp row; the gate itself is covered by
      // the runner's own specs.
      runner.storeGate = () => Promise.resolve('ok');

      // The second store: the same pilot, seeded as ledger rows (T-D1).
      ref = await openApplyDb('nb-p2g-e2e-ref', { queued: QUEUED });
    });

    afterAll(async () => {
      await fake.stop();
      for (const store of [db, ref]) {
        if (!store) continue;
        await store.cleanup();
        await store.close();
      }
      jest.restoreAllMocks();
    });

    it('a dry run reads the supplier and carries the import preview', async () => {
      const row = await run(await queue('DRY_RUN'));
      expect(row.error).toBeNull();
      expect(row.status).toBe('SUCCEEDED');
      const preview = (
        row.report as unknown as { apply_preview?: ApplyPreviewBlock }
      ).apply_preview!;
      expect(preview).toBeDefined();
      expect(preview.v).toBe(1);
      expect(preview.blocking).toBe(false);
      expect(preview.ledger_run_id).toBe(row.id);
      expect(preview.counts.models.CREATE).toBe(PILOT_EXPECTED.products);
      expect(preview.counts.models.SKIP).toBe(PILOT_EXPECTED.skipped.length);
      expect(preview.counts.variants.create).toBe(PILOT_EXPECTED.variants);
      expect(preview.counts.collections.create).toBe(
        PILOT_EXPECTED.collections,
      );
      expect(preview.counts.links.add).toBe(PILOT_EXPECTED.links);
      // The options an apply must repeat are in the preview.
      expect([...(preview.options.model_codes ?? [])].sort()).toEqual(
        [...codes].sort(),
      );
      // The preview itself holds no amount (the dry run's own blocks may).
      const keys = jsonKeys(preview);
      for (const key of MONEY_KEYS) {
        expect([key, keys.has(key)]).toEqual([key, false]);
      }
      // A dry run writes no shop row.
      expect(await db.products()).toEqual([]);
      expect(
        await db.prisma.creatorCategory.count({
          where: { creator_id: db.creatorId },
        }),
      ).toBe(0);
    });

    it('an apply that fetches writes the pilot shop rows', async () => {
      fetchRunId = await queue('APPLY', { source: 'fetch' });
      const row = await run(fetchRunId);
      expect(row.error).toBeNull();
      expect(row.status).toBe('SUCCEEDED');
      const block = (row.report as unknown as { apply: ApplyReportBlock })
        .apply;
      expect(block.ledger_run_id).toBe(fetchRunId);
      expect(block.models.CREATE).toBe(PILOT_EXPECTED.products);
      expect(block.models.SKIP).toBe(PILOT_EXPECTED.skipped.length);
      expect(block.models.ERROR).toBe(0);
      expect(block.variants.create).toBe(PILOT_EXPECTED.variants);
      expect(block.collections.created).toBe(PILOT_EXPECTED.collections);
      expect(block.links.added).toBe(PILOT_EXPECTED.links);
      expect(block.stage_ms.fetch).toBeGreaterThan(0);

      const products = await db.products();
      expect(products).toHaveLength(PILOT_EXPECTED.products);
      expect(new Set(products.map((p) => p.status))).toEqual(
        new Set(['DRAFT']),
      );
      expect(products.flatMap((p) => p.variants)).toHaveLength(
        PILOT_EXPECTED.variants,
      );
      const counts = await forbiddenColumnCounts(db.prisma, db.creatorId);
      expect(counts).toEqual(
        Object.fromEntries(Object.keys(counts).map((k) => [k, 0])),
      );

      // The apply report holds no supplier amount, and no login or token.
      const keys = jsonKeys(row.report);
      for (const key of [...MONEY_KEYS, 'prices']) {
        expect([key, keys.has(key)]).toEqual([key, false]);
      }
      expectNoSecrets([row.report, row.stats, row.progress, row.error]);
      // Every call went to the supplier's host name, served by the local fake.
      expect(fake.wire.length).toBeGreaterThan(0);
      expect(fake.wire.every((w) => /gorfactory/.test(w))).toBe(true);
    });

    it('those rows equal what an apply from the seeded pilot ledger writes (T-D1)', async () => {
      const result = await ref.apply({ model_codes: codes });
      expect(result.error).toBeNull();
      expect(result.status).toBe('SUCCEEDED');
      const fetched = await importedShop(db.prisma, db.creatorId);
      const seeded = await importedShop(ref.prisma, ref.creatorId);
      expect((fetched as { products: unknown[] }).products.length).toBe(
        PILOT_EXPECTED.products,
      );
      expect(fetched).toEqual(seeded);
    });

    it('an apply from the ledger of that run makes no supplier call and writes nothing', async () => {
      const calls = fake.count();
      const id = await queue('APPLY', {
        source: 'ledger',
        queued: { ledger_run_id: fetchRunId },
      });
      db.log.take();
      const row = await run(id);
      const log = db.log.take();
      expect(row.error).toBeNull();
      expect(row.status).toBe('SUCCEEDED');
      expect(fake.count()).toBe(calls);
      const block = (row.report as unknown as { apply: ApplyReportBlock })
        .apply;
      expect(block.ledger_run_id).toBe(fetchRunId);
      expect(block.models.UNCHANGED).toBe(PILOT_EXPECTED.products);
      expect(block.models.CREATE).toBe(0);
      expect(shopWrites(log)).toEqual([]);
    });
  },
);
