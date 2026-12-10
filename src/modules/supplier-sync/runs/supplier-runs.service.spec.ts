import type { SupplierConnectionService } from '../connection/supplier-connection.service';
import { SupplierConnectionService as RealConnectionService } from '../connection/supplier-connection.service';
import { ConnectorRegistry } from '../connectors/connector-registry';
import type { StartRunDto } from '../dto/run.dto';
import type { SupplierConnector } from '../connectors/supplier-connector';
import {
  CONFIRMABLE_PRICE_GUARD_CODES,
  REPRICE_REFUSAL_CODES,
} from '../pricing/pricing.constants';
import type { RuleSetRow } from '../pricing/pricing.types';
import { StoreCurrencyReader } from '../pricing/store-currency.reader';
import {
  defaultRules,
  emptyPriceShop,
  MemoryRuleSets,
  pricePrisma,
  type PriceShop,
} from '../pricing/supplier-prices.fakes.mockspec';
import {
  APPLY_REFUSAL_CODES,
  MAX_APPLY_RUNS_PER_DAY,
  MAX_DRY_RUNS_PER_DAY,
  storedQueuedSettings,
  storedRepriceQueued,
} from '../supplier-sync.constants';
import { MemoryPrisma } from '../testing/memory-prisma.mockspec';
import {
  emptyShop,
  ownerPrisma,
  type OwnerShop,
} from '../testing/owner-memory.mockspec';
import {
  allStrings,
  expectNoSecrets,
} from '../testing/supplier-harness.mockspec';
import { SupplierRunsService } from './supplier-runs.service';

const STORE = 'store-a';
const OTHER = 'store-b';
const START = { kind: 'IMPORT', mode: 'DRY_RUN' } as StartRunDto;

async function failure(
  p: Promise<unknown>,
): Promise<{ status: number; code: string }> {
  try {
    await p;
  } catch (e) {
    const err = e as { getStatus(): number; getResponse(): { code: string } };
    return { status: err.getStatus(), code: err.getResponse().code };
  }
  throw new Error('expected a rejection');
}

/** The whole body of a refusal: code, message and the field it names. */
async function refusal(
  p: Promise<unknown>,
): Promise<{ code: string; message: string; field?: string }> {
  try {
    await p;
  } catch (e) {
    return (
      e as {
        getResponse(): { code: string; message: string; field?: string };
      }
    ).getResponse();
  }
  throw new Error('expected a rejection');
}

describe('SupplierRunsService', () => {
  let db: MemoryPrisma;
  let shop: OwnerShop;
  let registry: ConnectorRegistry;
  let service: SupplierRunsService;
  let connections: SupplierConnectionService;
  let ruleSets: MemoryRuleSets;
  let priceShop: PriceShop;

  const addConnection = async (
    store: string,
    status = 'ACTIVE',
    config: object = {},
  ) =>
    (
      await db.supplierConnection.create({
        data: {
          store_id: store,
          connector_key: 'roly',
          status,
          config,
          credentials_enc: 'v1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
          credentials_set_at: new Date(),
        },
      })
    ).id as string;

  beforeEach(() => {
    db = new MemoryPrisma();
    db.stores.set(STORE, { store_type: 'INDEPENDENT' });
    db.stores.set(OTHER, { store_type: 'INDEPENDENT' });
    db.stores.set('store-creator', { store_type: 'CREATOR' });
    shop = emptyShop();
    registry = new ConnectorRegistry();
    // The real connection service: only its two read helpers are used here.
    connections = new RealConnectionService(
      ownerPrisma(db, shop),
      null as never,
      null as never,
      null as never,
      registry,
    );
    ruleSets = new MemoryRuleSets();
    priceShop = emptyPriceShop();
    service = new SupplierRunsService(
      pricePrisma(ownerPrisma(db, shop), priceShop),
      connections,
      registry,
      ruleSets,
      new StoreCurrencyReader(pricePrisma(ownerPrisma(db, shop), priceShop)),
    );
  });

  describe('start', () => {
    it('queues one dry run with the defaults filled in and executes nothing', async () => {
      const conn = await addConnection(STORE, 'ACTIVE', {
        source_langs: ['nb-NO'],
      });
      const run = await service.start('user-1', STORE, START);
      expect(run).toMatchObject({
        kind: 'IMPORT',
        mode: 'DRY_RUN',
        status: 'QUEUED',
        attempt: 0,
        has_report: false,
        started_at: null,
        options: {
          // Outlet items stay out unless the connection or the run asks.
          outlet: 'exclude',
          langs: ['nb-NO'],
          model_limit: null,
          stock_check: true,
        },
      });
      // The fetch options, the import options (their defaults: the preview
      // of a dry run is planned with them) and the queued settings.
      expect(Object.keys(run.options as object).sort()).toEqual([
        'image_mode',
        'langs',
        'model_codes',
        'model_limit',
        'origin',
        'outlet',
        'publish',
        'queued',
        'refresh_text',
        'source',
        'stock_check',
      ]);
      expect(run.options).toMatchObject({
        source: 'fetch',
        model_codes: null,
        origin: null,
        image_mode: 'none',
        publish: 'never',
        refresh_text: false,
      });
      // The settings the run is queued under: which environment and brand
      // fill the ledger is on the run row, not only in its report. All
      // eleven keys, so a later apply can execute from the record.
      expect((run.options as { queued: unknown }).queued).toEqual({
        environment: 'development',
        brand: 'roly_stamina',
        price_base: 'confidential',
        price_tier: 'box',
        include_outlet: false,
        source_langs: ['nb-NO'],
        platform_category_id: null,
        write_pause_ms: 50,
        shapes_source: 'probe',
        ledger_run_id: null,
        dry_run_id: null,
      });
      expect(storedQueuedSettings(run.options)).not.toBeNull();
      // A dry run reads no shop table.
      expect(shop.reads).toEqual([]);
      expect(db.supplierSyncRun.rows).toHaveLength(1);
      expect(db.supplierSyncRun.rows[0]).toMatchObject({
        connection_id: conn,
        store_id: STORE,
        created_by: 'user-1',
      });
      expectNoSecrets(run);
    });

    it('takes the run options of the request', async () => {
      await addConnection(STORE);
      const run = await service.start('user-1', STORE, {
        ...START,
        options: {
          outlet: 'exclude',
          langs: ['en-GB', 'nb-NO'],
          model_limit: 5,
          stock_check: false,
        },
      } as StartRunDto);
      expect(run.options).toMatchObject({
        outlet: 'exclude',
        langs: ['en-GB', 'nb-NO'],
        model_limit: 5,
        stock_check: false,
      });
    });

    it('takes the outlet default from the connection and lets a run override it', async () => {
      await addConnection(STORE, 'ACTIVE', { include_outlet: true });
      const kept = await service.start('user-1', STORE, START);
      expect(kept.options).toMatchObject({ outlet: 'include' });
      db.supplierSyncRun.rows[0].status = 'SUCCEEDED';
      const left = await service.start('user-1', STORE, {
        ...START,
        options: { outlet: 'exclude' },
      } as StartRunDto);
      expect(left.options).toMatchObject({ outlet: 'exclude' });
    });

    it('refuses a run when the login was verified against another environment', async () => {
      const id = await addConnection(STORE, 'ACTIVE', {
        environment: 'production',
      });
      const row = db.supplierConnection.rows.find((r) => r.id === id)!;
      row.verify_info = { environment: 'development', token_ttl_s: 86400 };
      expect(await failure(service.start('user-1', STORE, START))).toEqual({
        status: 409,
        code: 'SUPPLIER_NOT_VERIFIED',
      });
      expect(db.supplierSyncRun.rows).toHaveLength(0);
      row.verify_info = { environment: 'production', token_ttl_s: 86400 };
      expect((await service.start('user-1', STORE, START)).status).toBe(
        'QUEUED',
      );
    });

    it('refuses languages the connector does not have', async () => {
      await addConnection(STORE);
      for (const langs of [['xx-XX'], ['en-GB', 'en-GB']]) {
        expect(
          await failure(
            service.start('u', STORE, {
              ...START,
              options: { langs },
            } as StartRunDto),
          ),
        ).toEqual({ status: 400, code: 'SUPPLIER_RUN_OPTIONS_INVALID' });
      }
      expect(db.supplierSyncRun.rows).toHaveLength(0);
    });

    it('needs a verified connection', async () => {
      expect(await failure(service.start('u', STORE, START))).toEqual({
        status: 409,
        code: 'SUPPLIER_NOT_VERIFIED',
      });
      const id = await addConnection(STORE, 'UNVERIFIED');
      for (const status of ['UNVERIFIED', 'NEEDS_RECONNECT', 'DISABLED']) {
        db.supplierConnection.rows.find((r) => r.id === id)!.status = status;
        expect(await failure(service.start('u', STORE, START))).toEqual({
          status: 409,
          code: 'SUPPLIER_NOT_VERIFIED',
        });
      }
      expect(db.supplierSyncRun.rows).toHaveLength(0);
    });

    it('allows one active run per connection', async () => {
      await addConnection(STORE);
      await service.start('u', STORE, START);
      expect(await failure(service.start('u', STORE, START))).toEqual({
        status: 409,
        code: 'SUPPLIER_RUN_ACTIVE',
      });
      db.supplierSyncRun.rows[0].status = 'RUNNING';
      expect(await failure(service.start('u', STORE, START))).toEqual({
        status: 409,
        code: 'SUPPLIER_RUN_ACTIVE',
      });
    });

    it('turns the unique-index race into the same 409', async () => {
      await addConnection(STORE);
      await service.start('u', STORE, START);
      // Both requests passed the count; the index decides.
      const count = jest
        .spyOn(db.supplierSyncRun, 'count')
        .mockResolvedValue(0);
      expect(await failure(service.start('u', STORE, START))).toEqual({
        status: 409,
        code: 'SUPPLIER_RUN_ACTIVE',
      });
      count.mockRestore();
      expect(db.supplierSyncRun.rows).toHaveLength(1);
    });

    it(`allows at most ${MAX_DRY_RUNS_PER_DAY} dry runs in 24 hours`, async () => {
      await addConnection(STORE);
      for (let i = 0; i < MAX_DRY_RUNS_PER_DAY; i++) {
        await service.start('u', STORE, START);
        db.supplierSyncRun.rows[i].status = 'SUCCEEDED';
      }
      expect(await failure(service.start('u', STORE, START))).toEqual({
        status: 429,
        code: 'SUPPLIER_RUN_LIMIT',
      });
      // A run older than a day no longer counts.
      db.supplierSyncRun.rows[0].created_at = new Date(
        Date.now() - 25 * 3600 * 1000,
      );
      await expect(service.start('u', STORE, START)).resolves.toMatchObject({
        status: 'QUEUED',
      });
    });

    it('refuses a store that is not independent', async () => {
      expect(await failure(service.start('u', 'store-creator', START))).toEqual(
        {
          status: 403,
          code: 'SUPPLIER_SYNC_INDEPENDENT_ONLY',
        },
      );
    });
  });

  // PHASE2-DESIGN 9.2 (T-U7): what the API checks before it queues an apply.
  describe('start: apply', () => {
    const DAY = 24 * 3600 * 1000;
    const CODES = ['CA6554', 'CA6627'];
    const APPLY = {
      kind: 'IMPORT',
      mode: 'APPLY',
      options: { model_codes: CODES },
    } as StartRunDto;
    const applyWith = (options: object): StartRunDto =>
      ({
        kind: 'IMPORT',
        mode: 'APPLY',
        options: { model_codes: CODES, ...options },
      }) as StartRunDto;
    let conn: string;

    const connRow = () =>
      db.supplierConnection.rows.find((r) => r.id === conn)!;
    const runRow = (id: string) =>
      db.supplierSyncRun.rows.find((r) => r.id === id)!;
    const queuedRows = () =>
      db.supplierSyncRun.rows.filter((r) => r.status === 'QUEUED');

    /** A finished run row, written straight into the table. */
    const addRun = async (data: Record<string, unknown>) =>
      (
        await db.supplierSyncRun.create({
          data: {
            connection_id: conn,
            store_id: STORE,
            kind: 'IMPORT',
            mode: 'DRY_RUN',
            status: 'SUCCEEDED',
            finished_at: new Date(),
            ...data,
          },
        })
      ).id as string;

    const QUEUED = {
      environment: 'production',
      brand: 'roly_stamina',
      price_base: 'confidential',
      price_tier: 'box',
      include_outlet: false,
      source_langs: ['en-GB'],
      platform_category_id: 'cat-1',
      write_pause_ms: 50,
      shapes_source: 'probe',
      ledger_run_id: null,
      dry_run_id: null,
    };
    const WHOLE_READ = {
      calls: { total: 90 },
      listed: 30,
      missing_sweep: 'done',
      read: {
        environment: 'production',
        brand: 'roly_stamina',
        outlet: 'exclude',
      },
    };
    const PREVIEW_OPTIONS = {
      source: 'fetch',
      model_codes: CODES as string[] | null,
      origin: null,
      image_mode: 'none',
      publish: 'never',
      refresh_text: false,
    };
    const previewOf = (extra: object = {}) => ({
      v: 2,
      apply_preview: {
        v: 1,
        options: PREVIEW_OPTIONS,
        blocking: false,
        guards: [],
        ...extra,
      },
    });
    /** The dry run an apply needs: a whole production read, a clean preview. */
    const addDryRun = async (data: Record<string, unknown> = {}) => {
      const id = await addRun({
        options: { model_codes: CODES, queued: QUEUED },
        stats: WHOLE_READ,
        report: previewOf(),
        ...data,
      });
      const report = runRow(id).report as {
        apply_preview?: Record<string, unknown>;
      } | null;
      // The preview names the read it was planned from: the dry run itself.
      if (report?.apply_preview && !('ledger_run_id' in report.apply_preview)) {
        report.apply_preview.ledger_run_id = id;
      }
      return id;
    };

    beforeEach(async () => {
      conn = await addConnection(STORE, 'ACTIVE', {
        environment: 'production',
        platform_category_id: 'cat-1',
      });
      connRow().verify_info = { environment: 'production', token_ttl_s: 86400 };
      shop.categories.set('cat-1', true);
    });

    it('names every refusal code of the contract', () => {
      expect([...APPLY_REFUSAL_CODES].sort()).toEqual([
        'SUPPLIER_DRY_RUN_REQUIRED',
        'SUPPLIER_ENV_DEVELOPMENT',
        'SUPPLIER_IMAGE_MODE_REFUSED',
        'SUPPLIER_LEDGER_STALE',
        'SUPPLIER_NOT_VERIFIED',
        'SUPPLIER_PLATFORM_CATEGORY_REQUIRED',
        'SUPPLIER_RUN_ACTIVE',
        'SUPPLIER_RUN_LIMIT',
        'SUPPLIER_RUN_OPTIONS_INVALID',
        'SUPPLIER_SHAPES_UNVERIFIED',
      ]);
    });

    it('queues an apply that reads the supplier, and executes nothing', async () => {
      const dry = await addDryRun();
      const run = await service.start('user-1', STORE, APPLY);
      expect(run).toMatchObject({
        kind: 'IMPORT',
        mode: 'APPLY',
        status: 'QUEUED',
        attempt: 0,
        started_at: null,
        options: {
          source: 'fetch',
          model_codes: CODES,
          origin: null,
          image_mode: 'none',
          publish: 'never',
          refresh_text: false,
        },
      });
      // The run is its own read; the dry run that allowed it is recorded.
      expect((run.options as { queued: unknown }).queued).toEqual({
        ...QUEUED,
        ledger_run_id: null,
        dry_run_id: dry,
      });
      expect(storedQueuedSettings(run.options)).toEqual({
        ...QUEUED,
        dry_run_id: dry,
      });
      // The API wrote one run row and no shop row: its only shop read is
      // the platform category.
      expect(shop.reads.map((r) => r.call)).toEqual(['category.findUnique']);
      expect(shop.raw).toEqual([]);
      expect(
        db.supplierSyncRun.rows.filter((r) => r.mode === 'APPLY'),
      ).toHaveLength(1);
      expectNoSecrets(run);
      expect(allStrings(run).join(' ')).not.toMatch(
        /cost|price_detail|\bean\b/i,
      );
    });

    it('queues an apply from the ledger on the read its preview was planned from', async () => {
      const dry = await addDryRun();
      const run = await service.start(
        'user-1',
        STORE,
        applyWith({ source: 'ledger' }),
      );
      expect(run.mode).toBe('APPLY');
      expect((run.options as { queued: object }).queued).toMatchObject({
        ledger_run_id: dry,
        dry_run_id: dry,
      });
    });

    it('needs no login for an apply from the ledger, but one for every run that reads the supplier', async () => {
      await addDryRun();
      for (const status of ['UNVERIFIED', 'NEEDS_RECONNECT', 'DISABLED']) {
        connRow().status = status;
        expect(await failure(service.start('u', STORE, APPLY))).toEqual({
          status: 409,
          code: 'SUPPLIER_NOT_VERIFIED',
        });
        // A dry run always reads the supplier, whatever its source says.
        expect(
          await failure(
            service.start('u', STORE, {
              kind: 'IMPORT',
              mode: 'DRY_RUN',
              options: { source: 'ledger' },
            } as StartRunDto),
          ),
        ).toEqual({ status: 409, code: 'SUPPLIER_NOT_VERIFIED' });
      }
      expect(queuedRows()).toEqual([]);
      const run = await service.start(
        'u',
        STORE,
        applyWith({ source: 'ledger' }),
      );
      expect(run.status).toBe('QUEUED');
    });

    it('refuses an apply from the development environment', async () => {
      await addDryRun();
      connRow().config = {
        environment: 'development',
        platform_category_id: 'cat-1',
      };
      connRow().verify_info = { environment: 'development', token_ttl_s: 1 };
      for (const options of [{}, { source: 'ledger' }]) {
        expect(
          await failure(service.start('u', STORE, applyWith(options))),
        ).toEqual({ status: 409, code: 'SUPPLIER_ENV_DEVELOPMENT' });
      }
    });

    it('refuses an apply from a ledger that was last filled from development', async () => {
      const refusal = { status: 409, code: 'SUPPLIER_ENV_DEVELOPMENT' };
      const fromLedger = applyWith({ source: 'ledger' });
      // The connection is on production now, the last whole read is not.
      const id = await addDryRun({
        options: {
          model_codes: CODES,
          queued: { ...QUEUED, environment: 'development' },
        },
        stats: {
          ...WHOLE_READ,
          read: { ...WHOLE_READ.read, environment: 'development' },
        },
      });
      expect(await failure(service.start('u', STORE, fromLedger))).toEqual(
        refusal,
      );
      // A read that recorded no environment at all is not trusted either.
      runRow(id).stats = { ...WHOLE_READ, read: null };
      runRow(id).options = { model_codes: CODES };
      expect(await failure(service.start('u', STORE, fromLedger))).toEqual(
        refusal,
      );
    });

    it('needs an active platform category', async () => {
      await addDryRun();
      const refusal = {
        status: 409,
        code: 'SUPPLIER_PLATFORM_CATEGORY_REQUIRED',
      };
      shop.categories.set('cat-1', false);
      expect(await failure(service.start('u', STORE, APPLY))).toEqual(refusal);
      shop.categories.delete('cat-1');
      expect(await failure(service.start('u', STORE, APPLY))).toEqual(refusal);
      connRow().config = { environment: 'production' };
      expect(await failure(service.start('u', STORE, APPLY))).toEqual(refusal);
      // A dry run does not need it.
      await expect(service.start('u', STORE, START)).resolves.toMatchObject({
        status: 'QUEUED',
      });
    });

    describe('the dry run that allows it', () => {
      const refusal = { status: 409, code: 'SUPPLIER_DRY_RUN_REQUIRED' };

      it('must exist', async () => {
        expect(await failure(service.start('u', STORE, APPLY))).toEqual(
          refusal,
        );
        // A failed or cancelled dry run does not count.
        await addDryRun({ status: 'FAILED' });
        await addDryRun({ status: 'CANCELLED' });
        expect(await failure(service.start('u', STORE, APPLY))).toEqual(
          refusal,
        );
        expect(
          db.supplierSyncRun.rows.filter((r) => r.mode === 'APPLY'),
        ).toEqual([]);
      });

      it('must have succeeded in the last 24 hours', async () => {
        const id = await addDryRun({
          finished_at: new Date(Date.now() - DAY - 60_000),
        });
        expect(await failure(service.start('u', STORE, APPLY))).toEqual(
          refusal,
        );
        runRow(id).finished_at = new Date(Date.now() - DAY + 60_000);
        await expect(service.start('u', STORE, APPLY)).resolves.toMatchObject({
          mode: 'APPLY',
        });
      });

      it('must hold a preview without a blocking guard', async () => {
        const id = await addDryRun({ report: { v: 2 } });
        expect(await failure(service.start('u', STORE, APPLY))).toEqual(
          refusal,
        );
        runRow(id).report = null;
        expect(await failure(service.start('u', STORE, APPLY))).toEqual(
          refusal,
        );
        runRow(id).report = previewOf({
          blocking: true,
          guards: [
            { code: 'GUARD_DEACTIVATION_SHARE', blocking: true, detail: {} },
          ],
        });
        expect(await failure(service.start('u', STORE, APPLY))).toEqual(
          refusal,
        );
        // Only the LATEST successful dry run counts: an older clean one
        // does not outvote a newer blocked one.
        runRow(id).report = previewOf();
        await addDryRun({ report: previewOf({ blocking: true }) });
        expect(await failure(service.start('u', STORE, APPLY))).toEqual(
          refusal,
        );
      });

      it('must have been planned with the same import options', async () => {
        await addDryRun();
        for (const options of [
          { model_codes: ['CA6554'] },
          { model_codes: [...CODES, 'CA9999'] },
          { origin: 'roly' },
          { publish: 'when_ready' },
          { refresh_text: true },
        ]) {
          expect(
            await failure(service.start('u', STORE, applyWith(options))),
          ).toEqual(refusal);
        }
        // The order of the allowlist and the source do not matter.
        await expect(
          service.start(
            'u',
            STORE,
            applyWith({ model_codes: [...CODES].reverse(), source: 'ledger' }),
          ),
        ).resolves.toMatchObject({ mode: 'APPLY' });
      });

      it('must have been queued under the same connection settings', async () => {
        const id = await addDryRun({
          options: {
            model_codes: CODES,
            queued: { ...QUEUED, brand: 'roly' },
          },
        });
        expect(await failure(service.start('u', STORE, APPLY))).toEqual(
          refusal,
        );
        // A dry run queued before the settings were recorded allows none.
        runRow(id).options = { model_codes: CODES };
        expect(await failure(service.start('u', STORE, APPLY))).toEqual(
          refusal,
        );
        // Choosing the platform category after the dry run needs no new one.
        runRow(id).options = {
          model_codes: CODES,
          queued: { ...QUEUED, platform_category_id: null },
        };
        await expect(service.start('u', STORE, APPLY)).resolves.toMatchObject({
          mode: 'APPLY',
        });
      });

      it('must be planned from the read an apply from the ledger writes', async () => {
        const dry = await addDryRun();
        (
          runRow(dry).report as { apply_preview: { ledger_run_id: string } }
        ).apply_preview.ledger_run_id = 'another-read';
        expect(
          await failure(
            service.start('u', STORE, applyWith({ source: 'ledger' })),
          ),
        ).toEqual(refusal);
        // An apply that reads the supplier itself is not bound to it.
        await expect(service.start('u', STORE, APPLY)).resolves.toMatchObject({
          mode: 'APPLY',
        });
      });
    });

    describe('a ledger read that can be written from', () => {
      const stale = { status: 409, code: 'SUPPLIER_LEDGER_STALE' };
      const fromLedger = applyWith({ source: 'ledger' });

      it('must exist', async () => {
        expect(await failure(service.start('u', STORE, fromLedger))).toEqual(
          stale,
        );
        // A run that made no supplier call filled nothing.
        await addRun({ stats: { calls: { total: 0 }, missing_sweep: 'done' } });
        await addRun({ stats: null });
        expect(await failure(service.start('u', STORE, fromLedger))).toEqual(
          stale,
        );
      });

      it('must be at most 48 hours old', async () => {
        const id = await addDryRun({
          finished_at: new Date(Date.now() - 2 * DAY - 60_000),
        });
        expect(await failure(service.start('u', STORE, fromLedger))).toEqual(
          stale,
        );
        // Inside 48 hours the read is fine, but its preview is too old.
        runRow(id).finished_at = new Date(Date.now() - 2 * DAY + 60_000);
        expect(await failure(service.start('u', STORE, fromLedger))).toEqual({
          status: 409,
          code: 'SUPPLIER_DRY_RUN_REQUIRED',
        });
      });

      it('must be a whole read', async () => {
        const id = await addDryRun();
        for (const sweep of [
          'pending',
          'model_limit',
          'empty_list',
          'not_returned',
          'short_list',
        ]) {
          runRow(id).stats = { ...WHOLE_READ, missing_sweep: sweep };
          expect(await failure(service.start('u', STORE, fromLedger))).toEqual(
            stale,
          );
        }
        runRow(id).stats = WHOLE_READ;
        runRow(id).options = {
          model_codes: CODES,
          model_limit: 10,
          queued: QUEUED,
        };
        expect(await failure(service.start('u', STORE, fromLedger))).toEqual(
          stale,
        );
        // The first whole read after a settings change is whole all the same.
        runRow(id).options = { model_codes: CODES, queued: QUEUED };
        runRow(id).stats = { ...WHOLE_READ, missing_sweep: 'settings_changed' };
        await expect(
          service.start('u', STORE, fromLedger),
        ).resolves.toMatchObject({ mode: 'APPLY' });
      });

      it('must be the last read: a later partial or failed one moved the rows', async () => {
        await addDryRun();
        const later = await addRun({
          status: 'FAILED',
          stats: { calls: { total: 12 }, missing_sweep: 'pending' },
        });
        expect(await failure(service.start('u', STORE, fromLedger))).toEqual(
          stale,
        );
        // An apply that fetched under an allowlist is not taken as whole.
        Object.assign(runRow(later), {
          status: 'SUCCEEDED',
          mode: 'APPLY',
          options: { source: 'fetch', model_codes: CODES, queued: QUEUED },
          stats: WHOLE_READ,
        });
        expect(await failure(service.start('u', STORE, fromLedger))).toEqual(
          stale,
        );
        // An apply from the ledger made no call: the read before it stands.
        Object.assign(runRow(later), {
          options: { source: 'ledger', model_codes: CODES, queued: QUEUED },
          stats: { calls: { total: 0 } },
        });
        await expect(
          service.start('u', STORE, fromLedger),
        ).resolves.toMatchObject({ mode: 'APPLY' });
      });

      it('is not needed by a dry run: it always reads the supplier itself', async () => {
        const run = await service.start('u', STORE, {
          kind: 'IMPORT',
          mode: 'DRY_RUN',
          options: { source: 'ledger' },
        } as StartRunDto);
        expect(run.options).toMatchObject({
          source: 'ledger',
          queued: { ledger_run_id: null, dry_run_id: null },
        });
      });
    });

    it('allows a full import only once the shapes are confirmed by the probe', async () => {
      const refusal = { status: 409, code: 'SUPPLIER_SHAPES_UNVERIFIED' };
      // A connector whose shapes are still 'documented' (the real Roly one
      // is 'probe' since 2026-12-10): the 50-model limit applies.
      const real = registry.find('roly')!;
      expect(real.capabilities().shapesSource).toBe('probe');
      const documented = {
        key: real.key,
        capabilities: () => ({
          ...real.capabilities(),
          shapesSource: 'documented',
        }),
      } as unknown as SupplierConnector;
      const documentedService = new SupplierRunsService(
        ownerPrisma(db, shop),
        connections,
        { find: () => documented } as unknown as ConnectorRegistry,
        ruleSets,
        new StoreCurrencyReader(pricePrisma(ownerPrisma(db, shop), priceShop)),
      );
      const many = Array.from({ length: 51 }, (_, i) => `M${i}`);
      const id = await addDryRun({
        options: { queued: QUEUED },
        report: previewOf({
          options: { ...PREVIEW_OPTIONS, model_codes: null },
        }),
      });
      const all = { kind: 'IMPORT', mode: 'APPLY' } as StartRunDto;
      expect(await failure(documentedService.start('u', STORE, all))).toEqual(
        refusal,
      );
      expect(
        await failure(
          documentedService.start('u', STORE, applyWith({ model_codes: many })),
        ),
      ).toEqual(refusal);
      // A model limit is not an allowlist: an import never takes one.
      expect(
        await failure(
          documentedService.start('u', STORE, {
            ...all,
            options: { model_limit: 10 },
          } as StartRunDto),
        ),
      ).toEqual({ status: 400, code: 'SUPPLIER_RUN_OPTIONS_INVALID' });

      // The same request with confirmed shapes (the real connector).
      runRow(id).options = { queued: { ...QUEUED, shapes_source: 'probe' } };
      const run = await service.start('u', STORE, all);
      expect(run.options).toMatchObject({
        model_codes: null,
        queued: { shapes_source: 'probe' },
      });
    });

    it('allows supplier image addresses only for a short list on a store that is not live', async () => {
      const refusal = { status: 409, code: 'SUPPLIER_IMAGE_MODE_REFUSED' };
      const withImages = (options: object = {}) =>
        applyWith({ image_mode: 'supplier_url', ...options });
      const stores = db.stores as Map<string, Record<string, string>>;
      stores.set(STORE, { store_type: 'INDEPENDENT', status: 'LIVE' });
      await addDryRun({
        report: previewOf({
          options: { ...PREVIEW_OPTIONS, image_mode: 'supplier_url' },
        }),
      });
      // A live store, whatever the list.
      expect(await failure(service.start('u', STORE, withImages()))).toEqual(
        refusal,
      );
      stores.set(STORE, { store_type: 'INDEPENDENT', status: 'DRAFT' });
      // No list, or a list above 50.
      expect(
        await failure(
          service.start('u', STORE, {
            kind: 'IMPORT',
            mode: 'APPLY',
            options: { image_mode: 'supplier_url' },
          } as StartRunDto),
        ),
      ).toEqual(refusal);
      expect(
        await failure(
          service.start(
            'u',
            STORE,
            withImages({
              model_codes: Array.from({ length: 51 }, (_, i) => `M${i}`),
            }),
          ),
        ),
      ).toEqual(refusal);
      // The dry run that would preview it is refused the same way.
      expect(
        await failure(
          service.start('u', STORE, {
            kind: 'IMPORT',
            mode: 'DRY_RUN',
            options: { image_mode: 'supplier_url' },
          } as StartRunDto),
        ),
      ).toEqual(refusal);
      expect(queuedRows()).toEqual([]);
      const run = await service.start('u', STORE, withImages());
      expect(run.options).toMatchObject({ image_mode: 'supplier_url' });
    });

    it('refuses option values outside the lists, and an allowlist that would be empty', async () => {
      await addDryRun();
      const bad: [object, string][] = [
        [{ source: 'file' }, 'source'],
        [{ origin: 'other' }, 'origin'],
        [{ image_mode: 'copy' }, 'image_mode'],
        [{ publish: 'always' }, 'publish'],
        // Never widened to "every model".
        [{ model_codes: ['  '] }, 'model_codes'],
        [{ model_codes: ['CA6554', ''] }, 'model_codes'],
        [{ model_codes: ['x'.repeat(65)] }, 'model_codes'],
        [{ model_codes: ['CA\n6554'] }, 'model_codes'],
      ];
      for (const [options, field] of bad) {
        for (const mode of ['DRY_RUN', 'APPLY']) {
          let answer: { code?: string; field?: string; message?: string } = {};
          try {
            await service.start('u', STORE, {
              kind: 'IMPORT',
              mode,
              options,
            } as StartRunDto);
          } catch (e) {
            answer = (e as { getResponse(): typeof answer }).getResponse();
          }
          // The option name only, never the value sent.
          expect(answer).toEqual({
            code: 'SUPPLIER_RUN_OPTIONS_INVALID',
            field,
            message: `Invalid run option: ${field}`,
          });
        }
      }
      expect(queuedRows()).toEqual([]);
      // Surrounding blanks and repeats of a pasted list are tidied.
      const run = await service.start(
        'u',
        STORE,
        applyWith({ model_codes: [' CA6554', 'CA6627 ', 'CA6554'] }),
      );
      expect(run.options).toMatchObject({ model_codes: CODES });
    });

    it('reads with the connection settings only: no model limit, no other outlet choice or languages', async () => {
      await addDryRun();
      const bad: [object, string][] = [
        [{ model_limit: 5 }, 'model_limit'],
        // The connection leaves outlet items out and reads en-GB.
        [{ outlet: 'include' }, 'outlet'],
        [{ langs: ['nb-NO'] }, 'langs'],
        [{ langs: ['en-GB', 'nb-NO'] }, 'langs'],
      ];
      for (const [options, field] of bad) {
        let answer: { code?: string; field?: string } = {};
        try {
          await service.start('u', STORE, applyWith(options));
        } catch (e) {
          answer = (e as { getResponse(): typeof answer }).getResponse();
        }
        expect(answer).toMatchObject({
          code: 'SUPPLIER_RUN_OPTIONS_INVALID',
          field,
        });
      }
      expect(queuedRows()).toEqual([]);
      // The settings themselves may be sent (the dashboard sends the outlet).
      await expect(
        service.start(
          'u',
          STORE,
          applyWith({ outlet: 'exclude', langs: ['en-GB'] }),
        ),
      ).resolves.toMatchObject({ mode: 'APPLY' });
    });

    it('needs a dry run that read with the outlet choice and languages of the import', async () => {
      const refusal = { status: 409, code: 'SUPPLIER_DRY_RUN_REQUIRED' };
      const id = await addDryRun({
        options: { model_codes: CODES, outlet: 'include', queued: QUEUED },
      });
      expect(await failure(service.start('u', STORE, APPLY))).toEqual(refusal);
      runRow(id).options = {
        model_codes: CODES,
        langs: ['nb-NO'],
        queued: QUEUED,
      };
      expect(await failure(service.start('u', STORE, APPLY))).toEqual(refusal);
      runRow(id).options = {
        model_codes: CODES,
        outlet: 'exclude',
        langs: ['en-GB'],
        queued: QUEUED,
      };
      await expect(service.start('u', STORE, APPLY)).resolves.toMatchObject({
        mode: 'APPLY',
      });
    });

    it('allows one active run per connection, whatever its mode', async () => {
      await addDryRun();
      await service.start('u', STORE, APPLY);
      const active = { status: 409, code: 'SUPPLIER_RUN_ACTIVE' };
      expect(await failure(service.start('u', STORE, APPLY))).toEqual(active);
      expect(await failure(service.start('u', STORE, START))).toEqual(active);
    });

    it(`allows at most ${MAX_APPLY_RUNS_PER_DAY} applies in 24 hours, counted apart from dry runs`, async () => {
      await addDryRun();
      const fromLedger = applyWith({ source: 'ledger' });
      for (let i = 0; i < MAX_APPLY_RUNS_PER_DAY; i++) {
        const run = await service.start('u', STORE, fromLedger);
        runRow(run.id).status = 'SUCCEEDED';
        runRow(run.id).stats = { calls: { total: 0 } };
      }
      expect(await failure(service.start('u', STORE, fromLedger))).toEqual({
        status: 429,
        code: 'SUPPLIER_RUN_LIMIT',
      });
      // Dry runs have their own allowance.
      await expect(service.start('u', STORE, START)).resolves.toMatchObject({
        mode: 'DRY_RUN',
      });
    });

    it('refuses a store that is not independent, before anything else', async () => {
      expect(await failure(service.start('u', 'store-creator', APPLY))).toEqual(
        {
          status: 403,
          code: 'SUPPLIER_SYNC_INDEPENDENT_ONLY',
        },
      );
    });
  });

  // PHASE3-DESIGN 7.1, 7.9 (T-U7): what the API checks before it queues a
  // price run, and that a price run is never queued as an import.
  describe('start: reprice', () => {
    const DAY = 24 * 3600 * 1000;
    const CODES = ['CA6554', 'CA6627'];
    const DIGEST = 'a'.repeat(64);
    const PREVIEW = { kind: 'REPRICE', mode: 'DRY_RUN' } as StartRunDto;
    const previewWith = (options: object): StartRunDto =>
      ({ kind: 'REPRICE', mode: 'DRY_RUN', options }) as StartRunDto;
    const applyWith = (options: object = {}): StartRunDto =>
      ({
        kind: 'REPRICE',
        mode: 'APPLY',
        options: { model_codes: CODES, confirm_digest: DIGEST, ...options },
      }) as StartRunDto;
    const WHOLE_READ = {
      calls: { total: 90 },
      listed: 30,
      missing_sweep: 'done',
      read: { environment: 'production', brand: 'roly_stamina' },
    };
    let conn: string;
    let read: string;
    let draft: RuleSetRow;

    const runRow = (id: string) =>
      db.supplierSyncRun.rows.find((r) => r.id === id)!;
    const queuedRows = () =>
      db.supplierSyncRun.rows.filter((r) => r.status === 'QUEUED');
    const addRun = async (data: Record<string, unknown>) =>
      (
        await db.supplierSyncRun.create({
          data: {
            connection_id: conn,
            store_id: STORE,
            kind: 'IMPORT',
            mode: 'DRY_RUN',
            status: 'SUCCEEDED',
            finished_at: new Date(),
            ...data,
          },
        })
      ).id as string;
    const addModel = (code: string, data: Record<string, unknown> = {}) =>
      db.supplierModel.create({
        data: {
          connection_id: conn,
          store_id: STORE,
          supplier_code: code,
          origin: 'roly',
          product_id: `prod-${code}`,
          ...data,
        },
      });

    /** The options a price preview of the pilot list is stored with. */
    const planned = (extra: object = {}) => ({
      rule_set_version: draft.version,
      model_codes: CODES as string[] | null,
      origin: null,
      trigger: 'manual',
      approve_held: false,
      confirm_digest: null,
      accept: [],
      ...extra,
    });
    const queuedOf = (extra: object = {}) => ({
      rule_set_version: draft.version,
      rule_set_fingerprint: draft.fingerprint,
      store_currency: 'SEK',
      ledger_run_id: read,
      include_outlet: false,
      write_pause_ms: 50,
      shapes_source: 'probe',
      dry_run_id: null,
      ...extra,
    });
    const previewBlock = (extra: object = {}) => ({
      v: 1,
      options: planned(),
      rule_set: { version: draft.version, fingerprint: draft.fingerprint },
      currency: 'SEK',
      ledger_run_id: read,
      guards: [],
      blocking: false,
      needs_accept: [] as string[],
      digest: DIGEST,
      ...extra,
    });
    /** A succeeded price preview of the pilot list, as the runner leaves it. */
    const addPreview = async (
      block: object = {},
      data: Record<string, unknown> = {},
    ) =>
      addRun({
        kind: 'REPRICE',
        options: { ...planned(), queued: queuedOf() },
        report: { v: 1, reprice_preview: previewBlock(block) },
        ...data,
      });
    const required = { status: 409, code: 'PRICE_DRY_RUN_REQUIRED' };

    beforeEach(async () => {
      conn = await addConnection(STORE, 'ACTIVE', {
        environment: 'production',
      });
      db.stores.set(STORE, {
        store_type: 'INDEPENDENT',
        currency: 'SEK',
      } as never);
      read = await addRun({ stats: WHOLE_READ });
      draft = ruleSets.seed(conn, { status: 'DRAFT' });
      await addModel('CA6554');
      await addModel('CA6627', { origin: 'stamina' });
    });

    it('names every refusal code of the contract', () => {
      expect([...REPRICE_REFUSAL_CODES].sort()).toEqual([
        'PRICE_DRY_RUN_REQUIRED',
        'PRICE_LEDGER_NOT_QUALIFIED',
        'PRICE_NOTHING_IMPORTED',
        'PRICE_RULE_SET_INVALID',
        'PRICE_RULE_SET_MISSING',
        'PRICE_STORE_CURRENCY',
        'SUPPLIER_RUN_ACTIVE',
        'SUPPLIER_RUN_LIMIT',
        'SUPPLIER_RUN_OPTIONS_INVALID',
        'SUPPLIER_SHAPES_UNVERIFIED',
      ]);
    });

    it('queues a price preview as kind REPRICE, never as an import, and executes nothing', async () => {
      const run = await service.start('user-1', STORE, PREVIEW);
      expect(run).toMatchObject({
        kind: 'REPRICE',
        mode: 'DRY_RUN',
        status: 'QUEUED',
        attempt: 0,
        has_report: false,
        started_at: null,
      });
      const stored = db.supplierSyncRun.rows.find((r) => r.id === run.id)!;
      expect(stored).toMatchObject({
        kind: 'REPRICE',
        mode: 'DRY_RUN',
        connection_id: conn,
        store_id: STORE,
        created_by: 'user-1',
      });
      // The price options and the queued record: no option of an import.
      expect(Object.keys(run.options as object).sort()).toEqual([
        'accept',
        'approve_held',
        'confirm_digest',
        'model_codes',
        'origin',
        'queued',
        'rule_set_version',
        'trigger',
      ]);
      expect(run.options).toEqual({
        ...planned({ model_codes: null }),
        queued: queuedOf(),
      });
      expect(storedRepriceQueued(run.options)).toEqual(queuedOf());
      // An import cannot be executed from this row.
      expect(storedQueuedSettings(run.options)).toBeNull();
      // Besides the supplier tables: the store row and the platform row.
      expect(priceShop.reads.map((r) => r.call)).toEqual([
        'platformConfig.findFirst',
      ]);
      expect(shop.reads).toEqual([]);
      expect(queuedRows()).toHaveLength(1);
      expectNoSecrets(run);
    });

    it('freezes the rule set the run references, once the run is certain', async () => {
      expect(draft.frozen_at).toBeNull();
      await service.start('u', STORE, PREVIEW);
      expect(draft.frozen_at).toBeInstanceOf(Date);
      expect(ruleSets.calls.filter((c) => c.startsWith('freeze'))).toEqual([
        `freeze:${conn}:${draft.version}`,
      ]);
      // A refused request freezes nothing.
      const other = ruleSets.seed(conn, { status: 'APPLIED' });
      expect(
        await failure(
          service.start(
            'u',
            STORE,
            previewWith({ rule_set_version: other.version }),
          ),
        ),
      ).toEqual({ status: 409, code: 'SUPPLIER_RUN_ACTIVE' });
      expect(other.frozen_at).toBeNull();
    });

    it('does not queue when the rules changed between the read and the freeze', async () => {
      ruleSets.afterFreeze = () => {
        draft.fingerprint = 'another-fingerprint';
      };
      expect(await failure(service.start('u', STORE, PREVIEW))).toEqual({
        status: 409,
        code: 'PRICE_RULE_SET_MISSING',
      });
      expect(queuedRows()).toHaveLength(0);
    });

    it('takes the named version, else the draft, else the applied set', async () => {
      const applied = ruleSets.seed(conn, { status: 'APPLIED' });
      const byDefault = await service.start('u', STORE, PREVIEW);
      expect(byDefault.options).toMatchObject({
        rule_set_version: draft.version,
        queued: { rule_set_fingerprint: draft.fingerprint },
      });
      runRow(byDefault.id).status = 'CANCELLED';
      const named = await service.start(
        'u',
        STORE,
        previewWith({ rule_set_version: applied.version }),
      );
      expect(named.options).toMatchObject({
        rule_set_version: applied.version,
        queued: {
          rule_set_version: applied.version,
          rule_set_fingerprint: applied.fingerprint,
        },
      });
      runRow(named.id).status = 'CANCELLED';
      draft.status = 'DISCARDED';
      const withoutDraft = await service.start('u', STORE, PREVIEW);
      expect(withoutDraft.options).toMatchObject({
        rule_set_version: applied.version,
      });
    });

    it('needs no login: a connection that must reconnect can still be repriced', async () => {
      const row = db.supplierConnection.rows.find((r) => r.id === conn)!;
      row.status = 'NEEDS_RECONNECT';
      row.verify_info = { environment: 'development', token_ttl_s: 60 };
      const run = await service.start('u', STORE, PREVIEW);
      expect(run).toMatchObject({ kind: 'REPRICE', status: 'QUEUED' });
      // An import of the same connection still needs the login.
      runRow(run.id).status = 'CANCELLED';
      expect(await failure(service.start('u', STORE, START))).toEqual({
        status: 409,
        code: 'SUPPLIER_NOT_VERIFIED',
      });
    });

    it('needs a connection, and an independent store before anything else', async () => {
      expect(await failure(service.start('u', OTHER, PREVIEW))).toEqual({
        status: 409,
        code: 'SUPPLIER_NOT_VERIFIED',
      });
      expect(
        await failure(service.start('u', 'store-creator', PREVIEW)),
      ).toEqual({ status: 403, code: 'SUPPLIER_SYNC_INDEPENDENT_ONLY' });
    });

    it('refuses every option of an import, by name and without the value', async () => {
      const sent: Record<string, unknown> = {
        outlet: 'include',
        langs: ['en-GB'],
        model_limit: 5,
        stock_check: false,
        source: 'ledger',
        image_mode: 'supplier_url',
        publish: 'when_ready',
        refresh_text: true,
      };
      for (const [field, value] of Object.entries(sent)) {
        const body = await refusal(
          service.start('u', STORE, previewWith({ [field]: value })),
        );
        expect(body).toEqual({
          code: 'SUPPLIER_RUN_OPTIONS_INVALID',
          message: `Invalid run option: ${field}`,
          field,
        });
      }
      expect(queuedRows()).toHaveLength(0);
    });

    it('refuses a price option on an import, so neither kind can pass for the other', async () => {
      const sent: Record<string, unknown> = {
        rule_set_version: 1,
        trigger: 'manual',
        approve_held: true,
        confirm_digest: DIGEST,
        accept: ['GUARD_EXTREME'],
      };
      for (const [field, value] of Object.entries(sent)) {
        expect(
          await refusal(
            service.start('u', STORE, {
              ...START,
              options: { [field]: value },
            } as StartRunDto),
          ),
        ).toMatchObject({ code: 'SUPPLIER_RUN_OPTIONS_INVALID', field });
      }
      // A kind outside the list is refused, not taken for an import.
      expect(
        await refusal(
          service.start('u', STORE, {
            kind: 'PRICES',
            mode: 'DRY_RUN',
          } as unknown as StartRunDto),
        ),
      ).toMatchObject({ code: 'SUPPLIER_RUN_OPTIONS_INVALID', field: 'kind' });
      expect(queuedRows()).toHaveLength(0);
    });

    it('refuses option values outside the lists, on a preview and on an apply', async () => {
      const invalid = { status: 400, code: 'SUPPLIER_RUN_OPTIONS_INVALID' };
      for (const options of [
        { trigger: 'nightly' },
        { origin: 'other' },
        { rule_set_version: 0 },
        { rule_set_version: 1.5 },
        { approve_held: 'yes' },
        { model_codes: [' '] },
        { model_codes: ['A\u0007B'] },
        // The digest and the accepted guards belong to an apply only.
        { confirm_digest: DIGEST },
        { accept: ['GUARD_EXTREME'] },
      ]) {
        expect(
          await failure(service.start('u', STORE, previewWith(options))),
        ).toEqual(invalid);
      }
      await addPreview();
      for (const options of [
        { confirm_digest: 'A'.repeat(64) },
        { confirm_digest: 'abc' },
        { accept: ['GUARD_PRICE_LOSS'] },
        { accept: ['REPRICE_PLAN_CHANGED'] },
        { accept: ['GUARD_EXTREME', 'GUARD_EXTREME'] },
        { accept: 'GUARD_EXTREME' },
      ]) {
        expect(
          await failure(service.start('u', STORE, applyWith(options))),
        ).toEqual(invalid);
      }
      // The refusal names the option, never what was sent.
      const body = await refusal(
        service.start('u', STORE, applyWith({ confirm_digest: 'zz-secret' })),
      );
      expect(JSON.stringify(body)).not.toContain('zz-secret');
      expect(queuedRows()).toHaveLength(0);
    });

    it('reads null as "none", like an absent option', async () => {
      const run = await service.start(
        'u',
        STORE,
        previewWith({
          rule_set_version: null,
          model_codes: null,
          origin: null,
          confirm_digest: null,
          accept: [],
          source: null,
          publish: null,
        }),
      );
      expect(run.options).toEqual({
        ...planned({ model_codes: null }),
        queued: queuedOf(),
      });
    });

    it('accepts every confirmable guard code and no other', async () => {
      await addPreview({
        needs_accept: [...CONFIRMABLE_PRICE_GUARD_CODES],
      });
      const run = await service.start(
        'u',
        STORE,
        applyWith({ accept: [...CONFIRMABLE_PRICE_GUARD_CODES].reverse() }),
      );
      expect((run.options as { accept: string[] }).accept).toEqual(
        [...CONFIRMABLE_PRICE_GUARD_CODES].sort(),
      );
    });

    describe('the rule set', () => {
      const missing = { status: 409, code: 'PRICE_RULE_SET_MISSING' };

      it('must exist', async () => {
        ruleSets.rows = [];
        expect(await failure(service.start('u', STORE, PREVIEW))).toEqual(
          missing,
        );
        expect(
          await failure(
            service.start('u', STORE, previewWith({ rule_set_version: 7 })),
          ),
        ).toEqual(missing);
      });

      it('must belong to the connection of the store', async () => {
        const foreign = ruleSets.seed('conn-of-another-store', {
          status: 'APPLIED',
          version: 9,
        });
        expect(
          await failure(
            service.start(
              'u',
              STORE,
              previewWith({ rule_set_version: foreign.version }),
            ),
          ),
        ).toEqual(missing);
      });

      it('must be the draft or the applied set: an earlier one is copied first', async () => {
        for (const status of ['SUPERSEDED', 'DISCARDED'] as const) {
          const old = ruleSets.seed(conn, { status });
          expect(
            await failure(
              service.start(
                'u',
                STORE,
                previewWith({ rule_set_version: old.version }),
              ),
            ),
          ).toEqual(missing);
          expect(old.frozen_at).toBeNull();
        }
      });

      it('must still validate: a broken stored set prices nothing', async () => {
        for (const broken of [
          null,
          'rules',
          {},
          { ...defaultRules(), v: 2 },
          { ...defaultRules(), rules: [{ currency: 'SEK' }] },
        ]) {
          draft.rules = broken;
          expect(await failure(service.start('u', STORE, PREVIEW))).toEqual({
            status: 409,
            code: 'PRICE_RULE_SET_INVALID',
          });
        }
        expect(queuedRows()).toHaveLength(0);
        expect(draft.frozen_at).toBeNull();
      });

      it("must hold a GLOBAL rule for the store's currency", async () => {
        const currency = { status: 409, code: 'PRICE_STORE_CURRENCY' };
        const rules = defaultRules();
        // Only the EUR rule is left: the store sells in SEK.
        draft.rules = {
          ...rules,
          rules: rules.rules.filter((r) => r.currency === 'EUR'),
        };
        expect(await failure(service.start('u', STORE, PREVIEW))).toEqual(
          currency,
        );
        // A store without a currency of its own sells in the platform's.
        db.stores.set(STORE, { store_type: 'INDEPENDENT' });
        const run = await service.start('u', STORE, PREVIEW);
        expect(run.options).toMatchObject({
          queued: { store_currency: 'EUR' },
        });
        runRow(run.id).status = 'CANCELLED';
        priceShop.platform_currency = 'SEK';
        expect(await failure(service.start('u', STORE, PREVIEW))).toEqual(
          currency,
        );
      });
    });

    describe('the ledger read it prices from', () => {
      const unqualified = { status: 409, code: 'PRICE_LEDGER_NOT_QUALIFIED' };

      it('must exist, and a price run is never that read', async () => {
        db.supplierSyncRun.rows = [];
        expect(await failure(service.start('u', STORE, PREVIEW))).toEqual(
          unqualified,
        );
        // A price run that claims supplier calls still read nothing.
        await addRun({ kind: 'REPRICE', mode: 'APPLY', stats: WHOLE_READ });
        expect(await failure(service.start('u', STORE, PREVIEW))).toEqual(
          unqualified,
        );
      });

      it('must be a whole, successful read of the last 48 hours', async () => {
        runRow(read).stats = { ...WHOLE_READ, missing_sweep: 'model_limit' };
        expect(await failure(service.start('u', STORE, PREVIEW))).toEqual(
          unqualified,
        );
        runRow(read).stats = WHOLE_READ;
        runRow(read).finished_at = new Date(Date.now() - 2 * DAY - 60_000);
        expect(await failure(service.start('u', STORE, PREVIEW))).toEqual(
          unqualified,
        );
        runRow(read).finished_at = new Date();
        // A later failed read moved the ledger rows.
        const later = await addRun({
          status: 'FAILED',
          stats: { calls: { total: 12 }, missing_sweep: 'pending' },
        });
        expect(await failure(service.start('u', STORE, PREVIEW))).toEqual(
          unqualified,
        );
        runRow(later).stats = { calls: { total: 0 } };
        await expect(service.start('u', STORE, PREVIEW)).resolves.toMatchObject(
          { options: { queued: { ledger_run_id: read } } },
        );
      });

      it("must come from the supplier's real system", async () => {
        runRow(read).stats = {
          ...WHOLE_READ,
          read: { environment: 'development' },
        };
        expect(await failure(service.start('u', STORE, PREVIEW))).toEqual(
          unqualified,
        );
        // No record of the environment at all: not qualified either.
        runRow(read).stats = { ...WHOLE_READ, read: {} };
        expect(await failure(service.start('u', STORE, PREVIEW))).toEqual(
          unqualified,
        );
      });

      it('is still found behind many price runs', async () => {
        // More price applies than the scan looks at, all newer than the read.
        for (let i = 0; i < 40; i++) {
          await addRun({ kind: 'REPRICE', mode: 'APPLY', stats: null });
        }
        await expect(service.start('u', STORE, PREVIEW)).resolves.toMatchObject(
          { options: { queued: { ledger_run_id: read } } },
        );
      });
    });

    it('prices a full catalogue only once the shapes are confirmed by the probe', async () => {
      const refused = { status: 409, code: 'SUPPLIER_SHAPES_UNVERIFIED' };
      const many = Array.from({ length: 51 }, (_, i) => `M${i}`);
      // A connector whose shapes are still 'documented' (the real Roly one
      // is 'probe' since 2026-12-10): the 50-model limit applies.
      const real = registry.find('roly')!;
      expect(real.capabilities().shapesSource).toBe('probe');
      const documented = {
        key: real.key,
        capabilities: () => ({
          ...real.capabilities(),
          shapesSource: 'documented',
        }),
      } as unknown as SupplierConnector;
      const documentedService = new SupplierRunsService(
        pricePrisma(ownerPrisma(db, shop), priceShop),
        connections,
        { find: () => documented } as unknown as ConnectorRegistry,
        ruleSets,
        new StoreCurrencyReader(pricePrisma(ownerPrisma(db, shop), priceShop)),
      );
      await addModel('M0');
      // A preview writes nothing: it is allowed for the whole catalogue.
      const all = await documentedService.start('u', STORE, PREVIEW);
      runRow(all.id).status = 'CANCELLED';
      expect(
        await failure(
          documentedService.start(
            'u',
            STORE,
            applyWith({ model_codes: undefined }),
          ),
        ),
      ).toEqual(refused);
      expect(
        await failure(
          documentedService.start('u', STORE, applyWith({ model_codes: many })),
        ),
      ).toEqual(refused);
      // A list of at most 50 models passes this check (and needs its preview).
      expect(
        await failure(
          documentedService.start(
            'u',
            STORE,
            applyWith({ model_codes: many.slice(0, 50) }),
          ),
        ),
      ).toEqual(required);

      // The same full apply with confirmed shapes (the real connector).
      await addPreview(
        { options: planned({ model_codes: null }) },
        { options: { ...planned({ model_codes: null }), queued: queuedOf() } },
      );
      const run = await service.start(
        'u',
        STORE,
        applyWith({ model_codes: undefined }),
      );
      expect(run.options).toMatchObject({
        model_codes: null,
        queued: { shapes_source: 'probe' },
      });
    });

    it('needs an imported model in the selection', async () => {
      const nothing = { status: 409, code: 'PRICE_NOTHING_IMPORTED' };
      expect(
        await failure(
          service.start('u', STORE, previewWith({ model_codes: ['ZZ0001'] })),
        ),
      ).toEqual(nothing);
      // A ledger model the import never wrote is not an imported model.
      for (const r of db.supplierModel.rows) r.product_id = null;
      expect(await failure(service.start('u', STORE, PREVIEW))).toEqual(
        nothing,
      );
      // Another store's or another connection's model does not count.
      await db.supplierModel.create({
        data: {
          connection_id: 'conn-other',
          store_id: OTHER,
          supplier_code: 'CA6554',
          product_id: 'prod-x',
        },
      });
      expect(await failure(service.start('u', STORE, PREVIEW))).toEqual(
        nothing,
      );
      // One brand: only its models count.
      db.supplierModel.rows[0].product_id = 'prod-CA6554';
      expect(
        await failure(
          service.start('u', STORE, previewWith({ origin: 'stamina' })),
        ),
      ).toEqual(nothing);
      await expect(
        service.start('u', STORE, previewWith({ origin: 'roly' })),
      ).resolves.toMatchObject({ options: { origin: 'roly' } });
    });

    it('allows one active run per connection, whatever its kind', async () => {
      const active = { status: 409, code: 'SUPPLIER_RUN_ACTIVE' };
      await service.start('u', STORE, PREVIEW);
      expect(await failure(service.start('u', STORE, PREVIEW))).toEqual(active);
      expect(await failure(service.start('u', STORE, START))).toEqual(active);
      // And the other way round: a queued import blocks a price run.
      db.supplierSyncRun.rows = db.supplierSyncRun.rows.filter(
        (r) => r.status !== 'QUEUED',
      );
      await service.start('u', STORE, START);
      expect(await failure(service.start('u', STORE, PREVIEW))).toEqual(active);
    });

    it('turns the unique-index race into the same 409', async () => {
      await service.start('u', STORE, START);
      // The check sees no active run, the insert meets the index.
      const count = jest.spyOn(db.supplierSyncRun, 'count');
      count.mockResolvedValue(0);
      expect(await failure(service.start('u', STORE, PREVIEW))).toEqual({
        status: 409,
        code: 'SUPPLIER_RUN_ACTIVE',
      });
      count.mockRestore();
      expect(queuedRows()).toHaveLength(1);
    });

    it(`allows at most ${MAX_DRY_RUNS_PER_DAY} price previews in 24 hours, apart from the supplier reads`, async () => {
      const limit = { status: 429, code: 'SUPPLIER_RUN_LIMIT' };
      for (let i = 0; i < MAX_DRY_RUNS_PER_DAY; i++) {
        const run = await service.start('u', STORE, PREVIEW);
        runRow(run.id).status = 'SUCCEEDED';
      }
      expect(await failure(service.start('u', STORE, PREVIEW))).toEqual(limit);
      // A price preview reads no supplier: the dry runs of the import have
      // their own allowance (one is already used by the read above).
      for (let i = 1; i < MAX_DRY_RUNS_PER_DAY; i++) {
        const run = await service.start('u', STORE, START);
        runRow(run.id).status = 'FAILED';
      }
      expect(await failure(service.start('u', STORE, START))).toEqual(limit);
      // A preview older than a day no longer counts. (The failed import
      // runs made no supplier call: the read still stands.)
      const first = db.supplierSyncRun.rows.find((r) => r.kind === 'REPRICE')!;
      first.created_at = new Date(Date.now() - DAY - 3600 * 1000);
      await expect(service.start('u', STORE, PREVIEW)).resolves.toMatchObject({
        kind: 'REPRICE',
      });
    });

    it(`counts a price apply with the ${MAX_APPLY_RUNS_PER_DAY} applies of 24 hours`, async () => {
      await addPreview();
      for (let i = 0; i < MAX_APPLY_RUNS_PER_DAY - 1; i++) {
        await addRun({
          mode: 'APPLY',
          options: { source: 'ledger' },
          stats: { calls: { total: 0 } },
        });
      }
      const run = await service.start('u', STORE, applyWith());
      runRow(run.id).status = 'SUCCEEDED';
      expect(await failure(service.start('u', STORE, applyWith()))).toEqual({
        status: 429,
        code: 'SUPPLIER_RUN_LIMIT',
      });
      // Previews are counted apart.
      await expect(service.start('u', STORE, PREVIEW)).resolves.toMatchObject({
        mode: 'DRY_RUN',
      });
    });

    describe('the preview that allows an apply', () => {
      it('queues the apply of a confirmed preview, and executes nothing', async () => {
        const dry = await addPreview();
        const run = await service.start('user-1', STORE, applyWith());
        expect(run).toMatchObject({
          kind: 'REPRICE',
          mode: 'APPLY',
          status: 'QUEUED',
        });
        expect(run.options).toEqual({
          ...planned({ confirm_digest: DIGEST }),
          queued: queuedOf({ dry_run_id: dry }),
        });
        expect(shop.reads).toEqual([]);
        expect(queuedRows()).toHaveLength(1);
      });

      it('must be named by its digest', async () => {
        await addPreview();
        expect(
          await failure(
            service.start('u', STORE, applyWith({ confirm_digest: undefined })),
          ),
        ).toEqual(required);
        expect(
          await failure(
            service.start(
              'u',
              STORE,
              applyWith({ confirm_digest: 'b'.repeat(64) }),
            ),
          ),
        ).toEqual(required);
      });

      it('must exist, have succeeded and be at most 24 hours old', async () => {
        expect(await failure(service.start('u', STORE, applyWith()))).toEqual(
          required,
        );
        const id = await addPreview({}, { status: 'FAILED' });
        expect(await failure(service.start('u', STORE, applyWith()))).toEqual(
          required,
        );
        Object.assign(runRow(id), {
          status: 'SUCCEEDED',
          finished_at: new Date(Date.now() - DAY - 60_000),
        });
        expect(await failure(service.start('u', STORE, applyWith()))).toEqual(
          required,
        );
        runRow(id).finished_at = new Date(Date.now() - DAY + 60_000);
        await expect(
          service.start('u', STORE, applyWith()),
        ).resolves.toMatchObject({ mode: 'APPLY' });
      });

      it('must be a price preview: the dry run of an import is none', async () => {
        await addRun({
          report: { v: 2, reprice_preview: previewBlock() },
          options: { ...planned(), queued: queuedOf() },
        });
        expect(await failure(service.start('u', STORE, applyWith()))).toEqual(
          required,
        );
      });

      it('must be the latest one: an older preview does not stand in', async () => {
        await addPreview();
        await addPreview({ digest: 'c'.repeat(64) });
        expect(await failure(service.start('u', STORE, applyWith()))).toEqual(
          required,
        );
      });

      it('must hold a readable preview without a blocking guard', async () => {
        const id = await addPreview();
        for (const report of [
          null,
          {},
          { reprice_preview: previewBlock({ v: 2 }) },
          { reprice_preview: previewBlock({ blocking: 'no' }) },
          { reprice_preview: previewBlock({ digest: 'short' }) },
          { reprice_preview: previewBlock({ needs_accept: 'none' }) },
          { reprice_preview: previewBlock({ needs_accept: [1] }) },
          { reprice_preview: previewBlock({ blocking: true }) },
          // The preview block of an import is not a price preview.
          { apply_preview: previewBlock() },
        ]) {
          runRow(id).report = report;
          expect(await failure(service.start('u', STORE, applyWith()))).toEqual(
            required,
          );
        }
        expect(queuedRows()).toHaveLength(0);
      });

      it('must be of the same rule set: version and content', async () => {
        const id = await addPreview();
        const block = () =>
          (runRow(id).report as { reprice_preview: Record<string, unknown> })
            .reprice_preview;
        block().rule_set = { version: 99, fingerprint: draft.fingerprint };
        expect(await failure(service.start('u', STORE, applyWith()))).toEqual(
          required,
        );
        block().rule_set = { version: draft.version, fingerprint: 'other' };
        expect(await failure(service.start('u', STORE, applyWith()))).toEqual(
          required,
        );
        // The set was edited after the preview (the draft was not frozen).
        block().rule_set = {
          version: draft.version,
          fingerprint: draft.fingerprint,
        };
        draft.fingerprint = 'edited-after-the-preview';
        expect(await failure(service.start('u', STORE, applyWith()))).toEqual(
          required,
        );
      });

      it('must have been planned with the same options', async () => {
        await addPreview();
        for (const options of [
          { model_codes: ['CA6554'] },
          { model_codes: [...CODES, 'CA7000'] },
          { origin: 'roly' },
          { trigger: 'rule_change' },
          { approve_held: true },
        ]) {
          expect(
            await failure(service.start('u', STORE, applyWith(options))),
          ).toEqual(required);
        }
        // The order of the list is not a difference.
        await expect(
          service.start(
            'u',
            STORE,
            applyWith({ model_codes: [...CODES].reverse() }),
          ),
        ).resolves.toMatchObject({ mode: 'APPLY' });
      });

      it('must have been planned from the same read, in the same currency, with the same outlet choice', async () => {
        const id = await addPreview();
        const block = () =>
          (runRow(id).report as { reprice_preview: Record<string, unknown> })
            .reprice_preview;
        block().ledger_run_id = 'an-earlier-read';
        expect(await failure(service.start('u', STORE, applyWith()))).toEqual(
          required,
        );
        block().ledger_run_id = read;
        block().currency = 'EUR';
        expect(await failure(service.start('u', STORE, applyWith()))).toEqual(
          required,
        );
        block().currency = 'SEK';
        runRow(id).options = {
          ...planned(),
          queued: queuedOf({ include_outlet: true }),
        };
        expect(await failure(service.start('u', STORE, applyWith()))).toEqual(
          required,
        );
        // Without the queued record the preview cannot be compared.
        runRow(id).options = planned();
        expect(await failure(service.start('u', STORE, applyWith()))).toEqual(
          required,
        );
      });

      it('must have every guard it raised accepted', async () => {
        await addPreview({
          needs_accept: ['GUARD_MEDIAN_JUMP', 'GUARD_EXTREME'],
        });
        expect(await failure(service.start('u', STORE, applyWith()))).toEqual(
          required,
        );
        expect(
          await failure(
            service.start('u', STORE, applyWith({ accept: ['GUARD_EXTREME'] })),
          ),
        ).toEqual(required);
        const run = await service.start(
          'u',
          STORE,
          applyWith({ accept: ['GUARD_MEDIAN_JUMP', 'GUARD_EXTREME'] }),
        );
        expect(run.options).toMatchObject({
          accept: ['GUARD_EXTREME', 'GUARD_MEDIAN_JUMP'],
          confirm_digest: DIGEST,
        });
      });
    });

    it('writes slowly when the change came from the supplier', async () => {
      const pause = async (options: object, config: object = {}) => {
        const row = db.supplierConnection.rows.find((r) => r.id === conn)!;
        row.config = { environment: 'production', ...config };
        const run = await service.start('u', STORE, previewWith(options));
        runRow(run.id).status = 'CANCELLED';
        return (run.options as { queued: { write_pause_ms: number } }).queued
          .write_pause_ms;
      };
      expect(await pause({})).toBe(50);
      expect(await pause({ trigger: 'rule_change' })).toBe(50);
      expect(await pause({ trigger: 'supplier_change' })).toBe(250);
      // A slower setting of the connection is kept.
      expect(
        await pause({ trigger: 'supplier_change' }, { write_pause_ms: 400 }),
      ).toBe(400);
      expect(await pause({}, { write_pause_ms: 400 })).toBe(400);
    });

    it('leaves the import alone: its preview and its read are found past price runs', async () => {
      const row = db.supplierConnection.rows.find((r) => r.id === conn)!;
      row.config = { environment: 'production', platform_category_id: 'cat-1' };
      row.verify_info = { environment: 'production', token_ttl_s: 86400 };
      shop.categories.set('cat-1', true);
      const importDry = await addRun({
        options: {
          model_codes: CODES,
          queued: {
            environment: 'production',
            brand: 'roly_stamina',
            price_base: 'confidential',
            price_tier: 'box',
            include_outlet: false,
            source_langs: ['en-GB'],
            platform_category_id: 'cat-1',
            write_pause_ms: 50,
            shapes_source: 'documented',
            ledger_run_id: null,
            dry_run_id: null,
          },
        },
        stats: WHOLE_READ,
        report: {
          v: 2,
          apply_preview: {
            v: 1,
            options: {
              source: 'fetch',
              model_codes: CODES,
              origin: null,
              image_mode: 'none',
              publish: 'never',
              refresh_text: false,
            },
            blocking: false,
            guards: [],
          },
        },
      });
      (
        runRow(importDry).report as { apply_preview: Record<string, unknown> }
      ).apply_preview.ledger_run_id = importDry;
      // A later price preview must not hide the import's dry run.
      await addPreview(
        { ledger_run_id: importDry },
        {
          options: {
            ...planned(),
            queued: queuedOf({ ledger_run_id: importDry }),
          },
        },
      );
      const run = await service.start('u', STORE, {
        kind: 'IMPORT',
        mode: 'APPLY',
        options: { model_codes: CODES, source: 'ledger' },
      } as StartRunDto);
      expect(run).toMatchObject({ kind: 'IMPORT', mode: 'APPLY' });
      expect(run.options).toMatchObject({
        queued: { ledger_run_id: importDry, dry_run_id: importDry },
      });
    });
  });

  describe('reading', () => {
    let mine: string;
    let theirs: string;

    beforeEach(async () => {
      await addConnection(STORE);
      await addConnection(OTHER);
      mine = (await service.start('u', STORE, START)).id;
      theirs = (await service.start('u', OTHER, START)).id;
    });

    it('lists the runs of the own store only, newest first, paged', async () => {
      db.supplierSyncRun.rows.find((r) => r.id === mine)!.status = 'FAILED';
      const second = (await service.start('u', STORE, START)).id;
      const all = await service.list(STORE, {});
      expect(all).toMatchObject({ total: 2, page: 1, limit: 20 });
      expect(all.items.map((r) => r.id)).toEqual([second, mine]);
      const page2 = await service.list(STORE, { page: 2, limit: 1 });
      expect(page2.items.map((r) => r.id)).toEqual([mine]);
      expect(all.items.some((r) => r.id === theirs)).toBe(false);
    });

    it('answers 404 for a run of another store on every route', async () => {
      const nf = { status: 404, code: 'SUPPLIER_RUN_NOT_FOUND' };
      expect(await failure(service.get(STORE, theirs))).toEqual(nf);
      expect(await failure(service.report(STORE, theirs))).toEqual(nf);
      expect(await failure(service.issues(STORE, theirs, {}))).toEqual(nf);
      expect(await failure(service.cancel(STORE, theirs))).toEqual(nf);
      expect(await failure(service.get(STORE, 'no-such-run'))).toEqual(nf);
      expect(db.supplierSyncRun.rows.find((r) => r.id === theirs)!.status).toBe(
        'QUEUED',
      );
    });

    it('gives the report only once the run has one', async () => {
      const row = db.supplierSyncRun.rows.find((r) => r.id === mine)!;
      expect(await failure(service.report(STORE, mine))).toEqual({
        status: 409,
        code: 'SUPPLIER_RUN_NOT_FINISHED',
      });
      row.status = 'RUNNING';
      row.report = { v: 1 };
      expect(await failure(service.report(STORE, mine))).toEqual({
        status: 409,
        code: 'SUPPLIER_RUN_NOT_FINISHED',
      });
      row.status = 'FAILED';
      row.report_bytes = 7;
      expect(await service.report(STORE, mine)).toEqual({ v: 1 });
      // The run view carries no report body.
      const view = await service.get(STORE, mine);
      expect(view.has_report).toBe(true);
      expect('report' in view).toBe(false);
    });

    it('pages and filters the issues of a run', async () => {
      for (let i = 0; i < 5; i++) {
        await db.supplierSyncIssue.create({
          data: {
            run_id: mine,
            store_id: STORE,
            level: i % 2 ? 'WARN' : 'INFO',
            code: i === 4 ? 'ZERO_PRICE' : 'EAN_MISSING',
            supplier_ref: `SKU-${i}`,
            message: 'm',
          },
        });
      }
      await db.supplierSyncIssue.create({
        data: {
          run_id: theirs,
          store_id: OTHER,
          level: 'WARN',
          code: 'X',
          message: 'm',
        },
      });
      const all = await service.issues(STORE, mine, {});
      expect(all).toMatchObject({ total: 5, page: 1, limit: 50 });
      expect(Object.keys(all.items[0]).sort()).toEqual([
        'code',
        'created_at',
        'id',
        'level',
        'message',
        'supplier_ref',
      ]);
      expect((await service.issues(STORE, mine, { level: 'WARN' })).total).toBe(
        2,
      );
      expect(
        (await service.issues(STORE, mine, { code: 'ZERO_PRICE' })).total,
      ).toBe(1);
      const paged = await service.issues(STORE, mine, { page: 2, limit: 2 });
      expect(paged.items.map((i) => i.supplier_ref)).toEqual([
        'SKU-2',
        'SKU-3',
      ]);
    });
  });

  describe('cancel', () => {
    let id: string;
    beforeEach(async () => {
      await addConnection(STORE);
      id = (await service.start('u', STORE, START)).id;
    });

    it('cancels a queued run at once', async () => {
      const run = await service.cancel(STORE, id);
      expect(run.status).toBe('CANCELLED');
      expect(run.finished_at).toBeInstanceOf(Date);
      // A new run can be queued right away.
      await expect(service.start('u', STORE, START)).resolves.toMatchObject({
        status: 'QUEUED',
      });
    });

    it('only asks a running run to stop', async () => {
      const row = db.supplierSyncRun.rows[0];
      row.status = 'RUNNING';
      row.heartbeat_at = new Date();
      const run = await service.cancel(STORE, id);
      expect(run.status).toBe('RUNNING');
      expect(run.cancel_requested).toBe(true);
      const asked = row.cancel_requested_at;
      expect(asked).toBeInstanceOf(Date);
      await service.cancel(STORE, id);
      expect(row.cancel_requested_at).toBe(asked);
    });

    it('ends a running run whose runner is gone, so the owner is not locked out', async () => {
      const row = db.supplierSyncRun.rows[0];
      row.status = 'RUNNING';
      row.claimed_by = 'dead-runner';
      // No heartbeat for longer than the stale window (90 s).
      row.heartbeat_at = new Date(Date.now() - 91_000);
      const run = await service.cancel(STORE, id);
      expect(run.status).toBe('CANCELLED');
      expect(run.finished_at).toBeInstanceOf(Date);
      expect(run.error).toMatch(/^RUN_ABANDONED/);
      expect(row.claimed_by).toBeNull();
      // The connection is free again: a new run can be queued.
      await expect(service.start('u', STORE, START)).resolves.toMatchObject({
        status: 'QUEUED',
      });
    });

    it('leaves a finished run as it is', async () => {
      const row = db.supplierSyncRun.rows[0];
      row.status = 'SUCCEEDED';
      const run = await service.cancel(STORE, id);
      expect(run.status).toBe('SUCCEEDED');
      expect(row.cancel_requested_at).toBeNull();
    });
  });
});
