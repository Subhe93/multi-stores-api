import type { SupplierConnectionService } from '../connection/supplier-connection.service';
import { SupplierConnectionService as RealConnectionService } from '../connection/supplier-connection.service';
import { ConnectorRegistry } from '../connectors/connector-registry';
import type { StartRunDto } from '../dto/run.dto';
import type { SupplierConnector } from '../connectors/supplier-connector';
import {
  APPLY_REFUSAL_CODES,
  MAX_APPLY_RUNS_PER_DAY,
  MAX_DRY_RUNS_PER_DAY,
  storedQueuedSettings,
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

describe('SupplierRunsService', () => {
  let db: MemoryPrisma;
  let shop: OwnerShop;
  let registry: ConnectorRegistry;
  let service: SupplierRunsService;
  let connections: SupplierConnectionService;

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
    service = new SupplierRunsService(
      ownerPrisma(db, shop),
      connections,
      registry,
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
        shapes_source: 'documented',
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
      shapes_source: 'documented',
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
      const many = Array.from({ length: 51 }, (_, i) => `M${i}`);
      const id = await addDryRun({
        options: { queued: QUEUED },
        report: previewOf({
          options: { ...PREVIEW_OPTIONS, model_codes: null },
        }),
      });
      const all = { kind: 'IMPORT', mode: 'APPLY' } as StartRunDto;
      expect(await failure(service.start('u', STORE, all))).toEqual(refusal);
      expect(
        await failure(
          service.start('u', STORE, applyWith({ model_codes: many })),
        ),
      ).toEqual(refusal);
      // A model limit is not an allowlist: an import never takes one.
      expect(
        await failure(
          service.start('u', STORE, {
            ...all,
            options: { model_limit: 10 },
          } as StartRunDto),
        ),
      ).toEqual({ status: 400, code: 'SUPPLIER_RUN_OPTIONS_INVALID' });

      // The same request with confirmed shapes.
      const real = registry.find('roly')!;
      const probed = {
        key: real.key,
        capabilities: () => ({ ...real.capabilities(), shapesSource: 'probe' }),
      } as unknown as SupplierConnector;
      const probedService = new SupplierRunsService(
        ownerPrisma(db, shop),
        connections,
        { find: () => probed } as unknown as ConnectorRegistry,
      );
      runRow(id).options = { queued: { ...QUEUED, shapes_source: 'probe' } };
      const run = await probedService.start('u', STORE, all);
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
