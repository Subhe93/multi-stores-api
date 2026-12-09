import type { SupplierConnectionService } from '../connection/supplier-connection.service';
import { SupplierConnectionService as RealConnectionService } from '../connection/supplier-connection.service';
import { ConnectorRegistry } from '../connectors/connector-registry';
import type { StartRunDto } from '../dto/run.dto';
import { MAX_DRY_RUNS_PER_DAY } from '../supplier-sync.constants';
import { MemoryPrisma } from '../testing/memory-prisma.mockspec';
import { expectNoSecrets } from '../testing/supplier-harness.mockspec';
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
    const registry = new ConnectorRegistry();
    // The real connection service: only its two read helpers are used here.
    connections = new RealConnectionService(
      db.asService(),
      null as never,
      null as never,
      null as never,
      registry,
    );
    service = new SupplierRunsService(db.asService(), connections, registry);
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
      expect(Object.keys(run.options as object).sort()).toEqual([
        'langs',
        'model_limit',
        'outlet',
        'queued',
        'stock_check',
      ]);
      // The settings the run is queued under: which environment and brand
      // fill the ledger is on the run row, not only in its report.
      expect((run.options as { queued: unknown }).queued).toEqual({
        environment: 'development',
        brand: 'roly_stamina',
        price_base: 'confidential',
        price_tier: 'box',
      });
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
