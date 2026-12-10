/*
 * The schedule planner and the outcome recorder on a real database
 * (plans/namez-business/PHASE4-DESIGN.md, test T-D6, sections 5.3, 5.4).
 *
 * A due row queues exactly one run with two planners racing; the partial
 * unique index refusal (a run already active) gives the try back and waits
 * 15 minutes; the safety cap and a hold queue nothing; a late catalogue slot
 * is skipped; the recorder writes success, a retry, a lost slot and a login
 * refusal to the row.
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database. It writes only rows of its own namespace (store ids `nb-p4s-*`)
 * and removes them again. The planner reads every due row of the database;
 * the rows of this file are due in 2001 so they come first in its batch.
 * Assertions only look at this file's rows.
 */
import type { PrismaClient } from '@prisma/client';
import {
  listingDbSpecsEnabled,
  openGuardedPrisma,
} from '../listing-index/testing/loadtest-db.mockspec';
import { fixtureId } from '../apply/writer-db.mockspec';
import { ConnectorRegistry } from '../connectors/connector-registry';
import { SyncFailureMailer, type SyncMailSendResult } from '../mail/sync-mail.types';
import { SchedulePlanner } from './schedule-planner';
import { OutcomeRecorder } from './outcome-recorder';
import { SupplierScheduleStore } from './schedule.store';
import type { FinishedRunView, ScheduleKind } from './schedule.types';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(300_000);

const NS = 'nb-p4s';
const OLD_DUE = new Date('2001-01-01T01:00:00.000Z');
const MIN = 60_000;

type MailCall = Parameters<SyncFailureMailer['afterOutcome']>[0];

class FakeMailer extends SyncFailureMailer {
  calls: MailCall[] = [];
  afterOutcome(input: MailCall): Promise<SyncMailSendResult> {
    this.calls.push(input);
    return Promise.resolve('skipped');
  }
}

const TABLES = ['SupplierSyncIssue', 'SupplierSyncRun', 'SupplierSyncSchedule', 'SupplierConnection'];

describeDb('schedule planner and outcome recorder (T-D6)', () => {
  let prisma: PrismaClient;
  let store: SupplierScheduleStore;
  let mailer: FakeMailer;
  const storeIds = ['race', 'active', 'cap', 'hold', 'late', 'outcome'].map(
    (k) => `${NS}-${k}`,
  );
  const conn = (k: string) => fixtureId(NS, `connection-${k}`);
  const storeOf = (k: string) => `${NS}-${k}`;

  const planner = () =>
    new SchedulePlanner(store, new ConnectorRegistry(), mailer);
  const recorder = () => new OutcomeRecorder(store, mailer);

  const cleanup = async () => {
    for (const table of TABLES) {
      await prisma.$executeRawUnsafe(
        `DELETE FROM "${table}" WHERE "store_id" = ANY($1::text[])`,
        storeIds,
      );
    }
  };

  const seedConnection = async (
    k: string,
    extra: { hold_at?: Date; status?: string } = {},
  ) => {
    await prisma.supplierConnection.create({
      data: {
        id: conn(k),
        store_id: storeOf(k),
        connector_key: 'roly',
        status: extra.status ?? 'ACTIVE',
        // A write environment: scheduled runs never touch development.
        config: { environment: 'production' },
        hold_at: extra.hold_at ?? null,
      },
    });
  };

  const seedSchedule = async (
    k: string,
    kind: ScheduleKind,
    data: Record<string, unknown> = {},
  ) =>
    prisma.supplierSyncSchedule.create({
      data: {
        connection_id: conn(k),
        store_id: storeOf(k),
        kind,
        enabled: true,
        settings:
          kind === 'STOCK'
            ? { interval_h: 48, time: '04:30', timezone: 'Europe/Stockholm', jitter_min: 0 }
            : { time: '02:30', timezone: 'Europe/Stockholm', days: [1, 2, 3, 4, 5, 6, 7], jitter_min: 0, publish: 'never' },
        due_at: OLD_DUE,
        ...data,
      },
    });

  const rowOf = (k: string, kind: ScheduleKind) =>
    prisma.supplierSyncSchedule.findUniqueOrThrow({
      where: { connection_id_kind: { connection_id: conn(k), kind } },
    });

  const runsOf = (k: string) =>
    prisma.supplierSyncRun.findMany({
      where: { connection_id: conn(k) },
      orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
      select: { id: true, kind: true, mode: true, status: true, options: true, created_by: true },
    });

  beforeAll(async () => {
    ({ prisma } = await openGuardedPrisma());
    store = new SupplierScheduleStore(prisma as never);
    await cleanup();
  });

  afterAll(async () => {
    if (!prisma) return;
    await cleanup();
    await prisma.$disconnect();
  });

  beforeEach(() => {
    mailer = new FakeMailer();
  });

  it('two planners racing on one due row queue exactly one run', async () => {
    await seedConnection('race');
    await seedSchedule('race', 'STOCK');
    const now = new Date();
    const ctl = new AbortController();
    await Promise.all([
      planner().tick(now, ctl.signal),
      planner().tick(now, ctl.signal),
    ]);

    const runs = await runsOf('race');
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      kind: 'STOCK',
      mode: 'APPLY',
      status: 'QUEUED',
      created_by: null,
    });
    expect((runs[0].options as Record<string, unknown>).trigger).toBe('schedule');

    const row = await rowOf('race', 'STOCK');
    expect(row.slot_tries).toBe(1);
    expect(row.last_run_id).toBe(runs[0].id);
    expect(row.last_queued_at?.getTime()).toBe(now.getTime());
    expect(row.due_at!.getTime()).toBeGreaterThan(now.getTime());
    expect(mailer.calls).toEqual([]);
  });

  it('a run already active: the unique index refuses, the try is given back, 15 minutes wait', async () => {
    await seedConnection('active');
    await prisma.supplierSyncRun.create({
      data: {
        id: fixtureId(NS, 'active-running'),
        connection_id: conn('active'),
        store_id: storeOf('active'),
        kind: 'IMPORT',
        mode: 'DRY_RUN',
        status: 'RUNNING',
        claimed_by: `${NS}-runner#1`,
        heartbeat_at: new Date(),
        created_by: `${NS}-owner`,
      },
    });
    await seedSchedule('active', 'STOCK');
    const now = new Date();
    const res = await planner().tick(now, new AbortController().signal);
    expect(res.skipped.SUPPLIER_RUN_ACTIVE).toBeGreaterThanOrEqual(1);

    const runs = await runsOf('active');
    expect(runs.map((r) => r.status)).toEqual(['RUNNING']);
    const row = await rowOf('active', 'STOCK');
    expect(row.slot_tries).toBe(0);
    expect(row.due_at!.getTime()).toBe(now.getTime() + 15 * MIN);
    const state = row.state as Record<string, unknown>;
    expect(state.active_waits).toBe(1);
    expect(typeof state.next_regular_at).toBe('string');
    expect(row.fail_streak).toBe(0);
    expect(mailer.calls).toEqual([]);
  });

  it('the safety cap: no ninth scheduled stock run in 24 h, no mail', async () => {
    await seedConnection('cap');
    const recent = Date.now() - 60 * MIN;
    await prisma.supplierSyncRun.createMany({
      data: Array.from({ length: 8 }, (_x, i) => ({
        id: fixtureId(NS, `cap-run-${i}`),
        connection_id: conn('cap'),
        store_id: storeOf('cap'),
        kind: 'STOCK',
        mode: 'APPLY',
        status: 'SUCCEEDED',
        options: { trigger: 'schedule' },
        created_by: null,
        created_at: new Date(recent + i * MIN),
      })),
    });
    await seedSchedule('cap', 'STOCK');
    const now = new Date();
    const res = await planner().tick(now, new AbortController().signal);
    expect(res.skipped.SUPPLIER_SCHEDULE_CAP).toBeGreaterThanOrEqual(1);

    expect(await runsOf('cap')).toHaveLength(8);
    const row = await rowOf('cap', 'STOCK');
    expect(row.last_error_code).toBe('SUPPLIER_SCHEDULE_CAP');
    expect(row.fail_streak).toBe(0);
    expect(row.slot_tries).toBe(0);
    expect(row.due_at!.getTime()).toBeGreaterThan(now.getTime());
    expect(mailer.calls).toEqual([]);
  });

  it('a connection on hold queues nothing and mails nobody', async () => {
    await seedConnection('hold', { hold_at: new Date() });
    await seedSchedule('hold', 'STOCK');
    const now = new Date();
    const res = await planner().tick(now, new AbortController().signal);
    expect(res.skipped.SUPPLIER_ON_HOLD).toBeGreaterThanOrEqual(1);

    expect(await runsOf('hold')).toEqual([]);
    const row = await rowOf('hold', 'STOCK');
    expect(row.last_error_code).toBe('SUPPLIER_ON_HOLD');
    expect(row.fail_streak).toBe(0);
    expect(row.due_at!.getTime()).toBeGreaterThan(now.getTime());
    expect(mailer.calls).toEqual([]);
  });

  it('a catalogue slot more than 4 h late is skipped, not run', async () => {
    await seedConnection('late');
    await seedSchedule('late', 'CATALOG');
    const now = new Date();
    const res = await planner().tick(now, new AbortController().signal);
    expect(res.skipped.CATALOG_SLOT_SKIPPED).toBeGreaterThanOrEqual(1);

    expect(await runsOf('late')).toEqual([]);
    const row = await rowOf('late', 'CATALOG');
    expect(row.due_at!.getTime()).toBeGreaterThan(now.getTime());
    expect(row.slot_tries).toBe(0);
    expect(row.last_error_code).toBeNull();
  });

  describe('outcome recording', () => {
    const view = (
      label: string,
      status: FinishedRunView['status'],
      error: string | null,
    ): FinishedRunView => ({
      id: fixtureId(NS, `outcome-${label}`),
      connection_id: conn('outcome'),
      store_id: storeOf('outcome'),
      kind: 'STOCK',
      mode: 'APPLY',
      status,
      error,
      options: { trigger: 'schedule' },
      stats: { calls: { total: 2, rate_limited: 0 } },
    });

    beforeAll(async () => {
      await seedConnection('outcome');
      await seedSchedule('outcome', 'STOCK', {
        due_at: new Date(Date.now() + 24 * 60 * MIN),
      });
    });

    const setRow = (data: Record<string, unknown>) =>
      prisma.supplierSyncSchedule.update({
        where: { connection_id_kind: { connection_id: conn('outcome'), kind: 'STOCK' } },
        data,
      });

    it('a first transient failure is retried after 30 minutes', async () => {
      const regular = new Date(Date.now() + 24 * 60 * MIN);
      await setRow({ slot_tries: 1, fail_streak: 0, due_at: regular });
      const now = new Date();
      const rec = await recorder().record(view('retry', 'FAILED', 'SUPPLIER_UNAVAILABLE: 503'), now);
      expect(rec).toMatchObject({ result: 'retry', outcome_class: 'transient' });

      const row = await rowOf('outcome', 'STOCK');
      expect(row.due_at!.getTime()).toBe(now.getTime() + 30 * MIN);
      expect(row.last_error_code).toBe('SUPPLIER_UNAVAILABLE');
      expect(row.fail_streak).toBe(0);
      expect(row.last_run_id).toBe(view('retry', 'FAILED', null).id);
      expect((row.state as Record<string, unknown>).next_regular_at).toBe(regular.toISOString());
    });

    it('the third transient failure loses the slot and starts the streak', async () => {
      await setRow({ slot_tries: 3 });
      const now = new Date();
      const rec = await recorder().record(view('lost', 'FAILED', 'SUPPLIER_TIMEOUT'), now);
      expect(rec).toMatchObject({ result: 'lost', outcome_class: 'transient', fail_streak: 1 });

      const row = await rowOf('outcome', 'STOCK');
      expect(row.slot_tries).toBe(0);
      expect(row.fail_streak).toBe(1);
      expect(row.down_since?.getTime()).toBe(now.getTime());
      expect(row.last_error_code).toBe('SUPPLIER_TIMEOUT');
      const state = row.state as Record<string, unknown>;
      expect(state.next_regular_at).toBeUndefined();
      expect(state.last_lost_tries).toBe(3);
    });

    it('a refused login loses the slot at once, with no retry', async () => {
      await setRow({ slot_tries: 1 });
      const before = await rowOf('outcome', 'STOCK');
      const now = new Date();
      const rec = await recorder().record(view('login', 'FAILED', 'SUPPLIER_AUTH_REJECTED'), now);
      expect(rec).toMatchObject({ result: 'lost', outcome_class: 'login', fail_streak: 2 });

      const row = await rowOf('outcome', 'STOCK');
      expect(row.slot_tries).toBe(0);
      expect(row.fail_streak).toBe(2);
      // The streak keeps its start.
      expect(row.down_since?.getTime()).toBe(before.down_since?.getTime());
      expect(row.due_at?.getTime()).toBe(before.due_at?.getTime());
    });

    it('a success clears the streak and stamps last_ok', async () => {
      await setRow({ slot_tries: 1 });
      const now = new Date();
      const ok = view('ok', 'SUCCEEDED', null);
      const rec = await recorder().record(ok, now);
      expect(rec).toMatchObject({ result: 'ok', fail_streak: 0, down_since: null });

      const row = await rowOf('outcome', 'STOCK');
      expect(row).toMatchObject({
        slot_tries: 0,
        fail_streak: 0,
        down_since: null,
        last_error_code: null,
        mail_count: 0,
        last_run_id: ok.id,
        last_ok_run_id: ok.id,
      });
      expect(row.last_ok_at?.getTime()).toBe(now.getTime());
    });

    it('a manual stock apply moves only the success stamp', async () => {
      const before = await rowOf('outcome', 'STOCK');
      const now = new Date(Date.now() + MIN);
      const manual = { ...view('manual', 'SUCCEEDED', null), options: {} };
      const rec = await recorder().record(manual, now);
      expect(rec).toMatchObject({ result: 'ok' });

      const row = await rowOf('outcome', 'STOCK');
      expect(row.last_ok_run_id).toBe(manual.id);
      expect(row.last_ok_at?.getTime()).toBe(now.getTime());
      expect(row.last_run_id).toBe(before.last_run_id);
      expect(row.due_at?.getTime()).toBe(before.due_at?.getTime());
    });
  });
});
