/*
 * T-U11 of PHASE4-DESIGN (and the runner part of PHASE5-DESIGN): the pass
 * of the sync process after phases 4 and 5.
 *
 *  - dispatch of the kind / mode pairs to the five executors;
 *  - a hold fails the run before the login is read;
 *  - the planner is asked at most once a minute, `runOnce` never plans;
 *  - maintenance only on an idle pass and not twice in 24 h;
 *  - after a run: the outcome recorder, then the mail on a lost slot;
 *  - `--maintain` is its own mode.
 *
 * Built by hand on small fakes: no database, no supplier, no mail.
 */
import {
  setJobTickSink,
  type JobTickRecord,
} from '../../../common/ops/job-log';
import type { PrismaService } from '../../../prisma/prisma.service';
import { packCredentials } from '../connection/credentials.util';
import type { SyncFailureMailer } from '../mail/sync-mail.types';
import type { SupplierMaintenancePort } from '../maintenance/maintenance.types';
import type { MediaRunExecutor } from '../media/media-run-executor';
import type { ApplyExecuteInput, ApplyExecutor } from '../runs/apply.executor';
import type { DryRunExecutor, ExecuteResult } from '../runs/dry-run.executor';
import type { RepriceExecutor } from '../runs/reprice.executor';
import type {
  ClaimedRun,
  FinishInput,
  RunClaimService,
} from '../runs/run-claim.service';
import { emptyRunStats } from '../runs/run-state';
import type {
  SupplierOutcomeRecorder,
  SupplierSchedulePlanner,
} from '../schedule/schedule.types';
import type { StockRunExecutor } from '../stock/stock-run-executor';
import { RUN_ERROR_ON_HOLD, SYNC_JOB_NAME } from '../supplier-sync.constants';
import { testCrypto } from '../testing/supplier-harness.mockspec';
import { parseRunnerArgs, RUNNER_USAGE } from './runner-args';
import { SupplierRunner } from './supplier-runner';

const crypto = testCrypto();
const ENC = packCredentials(crypto, { username: 'user', password: 'pass' });
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
// A real clock never reads 0 (the runner uses 0 as "never").
const START = 1_700_000_000_000;

const ok = (): ExecuteResult => ({
  status: 'SUCCEEDED',
  error: null,
  stats: emptyRunStats(),
  report: { v: 1 },
  reportBytes: 7,
});

function exec(name: string, log: string[]) {
  const calls: ApplyExecuteInput[] = [];
  return {
    calls,
    execute(input: ApplyExecuteInput): Promise<ExecuteResult> {
      calls.push(input);
      log.push(name);
      return Promise.resolve(ok());
    },
    preview: () => Promise.resolve(null),
    flushEndedRuns: () => Promise.resolve(0),
  };
}

function build(opts: { hold?: boolean } = {}) {
  const log: string[] = [];
  const queue: ClaimedRun[] = [];
  const finished: (FinishInput & { id: string })[] = [];
  const secretReads: unknown[] = [];
  const prisma = {
    supplierConnection: {
      findUnique: (args: { select: Record<string, boolean> }) => {
        if (args.select.credentials_enc) {
          secretReads.push(args);
          return Promise.resolve({ credentials_enc: ENC });
        }
        return Promise.resolve({
          id: 'conn-1',
          store_id: 'store-1',
          connector_key: 'roly',
          config: {},
          credentials_set_at: new Date(0),
          hold_at: opts.hold ? new Date(0) : null,
        });
      },
      findMany: () => Promise.resolve([]),
      updateMany: () => Promise.resolve({ count: 1 }),
    },
    supplierSyncRun: { updateMany: () => Promise.resolve({ count: 0 }) },
  } as unknown as PrismaService;
  const claims = {
    owner: () => 'runner#1',
    requeueStale: () => Promise.resolve({ requeued: 0, failed: 0 }),
    claimNext: () => Promise.resolve(queue.shift() ?? null),
    heartbeat: () => Promise.resolve(true),
    finish: (id: string, input: FinishInput) => {
      finished.push({ id, ...input });
      return Promise.resolve(true);
    },
    release: () => Promise.resolve(),
  } as unknown as RunClaimService;
  const dry = exec('dry_run', log);
  const apply = exec('apply', log);
  const reprice = exec('reprice', log);
  const stock = exec('stock', log);
  const media = exec('media', log);
  const ticks: Date[] = [];
  const planner = {
    ticks,
    tick(now: Date): Promise<unknown> {
      ticks.push(now);
      log.push('plan');
      return Promise.resolve({ queued: 0 });
    },
  };
  const records: unknown[] = [];
  const outcomes: {
    result: 'ok' | 'lost';
    records: unknown[];
    record(run: unknown): Promise<unknown>;
  } = {
    result: 'ok',
    records,
    record(run: unknown) {
      records.push(run);
      log.push('outcome');
      const result = outcomes.result;
      return Promise.resolve({
        kind: 'STOCK',
        result,
        outcome_class: null,
        error_code: result === 'lost' ? 'SUPPLIER_DOWN' : null,
        fail_streak: 0,
        down_since: null,
        recovered_after_mail: false,
      });
    },
  };
  const events: unknown[] = [];
  const mailer = {
    events,
    afterOutcome(input: unknown) {
      events.push(input);
      log.push('mail');
      return Promise.resolve();
    },
  };
  const maintenance: { runs: number; run(): Promise<unknown> } = {
    runs: 0,
    run() {
      maintenance.runs += 1;
      log.push('maintain');
      return Promise.resolve({});
    },
  };
  const runner = new SupplierRunner(
    prisma,
    crypto,
    claims,
    dry as unknown as DryRunExecutor,
    apply as unknown as ApplyExecutor,
    reprice as unknown as RepriceExecutor,
    stock as unknown as StockRunExecutor,
    media as unknown as MediaRunExecutor,
    planner as unknown as SupplierSchedulePlanner,
    outcomes as unknown as SupplierOutcomeRecorder,
    mailer as unknown as SyncFailureMailer,
    maintenance as unknown as SupplierMaintenancePort,
  );
  runner.storeGate = () => Promise.resolve('ok');
  runner.heartbeatMs = 60_000;
  const add = (over: Partial<ClaimedRun>) => {
    queue.push({
      id: `run-${queue.length + finished.length + 1}`,
      connection_id: 'conn-1',
      store_id: 'store-1',
      kind: 'IMPORT',
      mode: 'DRY_RUN',
      options: {},
      cursor: null,
      stats: null,
      attempt: 1,
      ...over,
    });
  };
  return {
    runner,
    log,
    add,
    finished,
    secretReads,
    planner,
    outcomes,
    mailer,
    maintenance,
    stock,
    media,
  };
}

describe('sync process after phases 4 and 5 (T-U11)', () => {
  const ticks: JobTickRecord[] = [];
  beforeEach(() => {
    ticks.length = 0;
    setJobTickSink((record) => ticks.push(record));
  });
  afterEach(() => setJobTickSink(null));

  describe('dispatch', () => {
    it.each([
      [{ kind: 'IMPORT', mode: 'DRY_RUN' }, 'dry_run', 1],
      [
        { kind: 'IMPORT', mode: 'APPLY', options: { source: 'ledger' } },
        'apply',
        0,
      ],
      [
        { kind: 'IMPORT', mode: 'APPLY', options: { source: 'fetch' } },
        'apply',
        1,
      ],
      [{ kind: 'CATALOG', mode: 'APPLY' }, 'apply', 1],
      [{ kind: 'REPRICE', mode: 'APPLY' }, 'reprice', 0],
      [{ kind: 'STOCK', mode: 'DRY_RUN' }, 'stock', 1],
      [{ kind: 'STOCK', mode: 'APPLY' }, 'stock', 1],
      [{ kind: 'MEDIA', mode: 'DRY_RUN' }, 'media', 0],
      [{ kind: 'MEDIA', mode: 'APPLY' }, 'media', 0],
    ] as [Partial<ClaimedRun>, string, number][])(
      '%j goes to %s (login reads: %d)',
      async (over, to, loginReads) => {
        const t = build();
        t.add(over);
        const out = await t.runner.runOnce();
        expect(out).toMatchObject({ outcome: 'finished', status: 'SUCCEEDED' });
        expect(t.log.filter((s) => s !== 'outcome')).toEqual([to]);
        expect(t.secretReads).toHaveLength(loginReads);
      },
    );

    it('a CATALOG dry run is not a thing: it fails as unsupported', async () => {
      const t = build();
      t.add({ kind: 'CATALOG', mode: 'DRY_RUN' });
      await t.runner.runOnce();
      expect(t.finished[0].error).toMatch(/^RUN_KIND_UNSUPPORTED/);
      expect(t.secretReads).toHaveLength(0);
    });

    it('a hold fails the run before the login is read and before any executor', async () => {
      const t = build({ hold: true });
      t.add({ kind: 'STOCK', mode: 'APPLY' });
      const out = await t.runner.runOnce();
      expect(out).toMatchObject({ outcome: 'finished', status: 'FAILED' });
      expect(t.finished[0].error?.startsWith(RUN_ERROR_ON_HOLD)).toBe(true);
      expect(t.secretReads).toHaveLength(0);
      expect(t.stock.calls).toHaveLength(0);
    });
  });

  describe('after a run', () => {
    it('records the outcome; no mail for a plain success', async () => {
      const t = build();
      t.add({ kind: 'STOCK', mode: 'APPLY' });
      await t.runner.runOnce();
      expect(t.log).toEqual(['stock', 'outcome']);
      expect(t.mailer.events).toEqual([]);
    });

    it('a lost slot sends one mail, after the outcome', async () => {
      const t = build();
      t.outcomes.result = 'lost';
      t.add({ kind: 'STOCK', mode: 'APPLY' });
      await t.runner.runOnce();
      expect(t.log).toEqual(['stock', 'outcome', 'mail']);
      expect(t.mailer.events[0]).toMatchObject({
        event: 'slot_lost',
        run_id: 'run-1',
        store_id: 'store-1',
      });
    });
  });

  describe('the loop', () => {
    it('asks the planner before the claim, at most once a minute', async () => {
      const t = build();
      let clock = START;
      const abort = new AbortController();
      let passes = 0;
      await t.runner.runLoop({
        signal: abort.signal,
        now: () => clock,
        sleep: () => {
          passes += 1;
          clock += 20_000; // three passes per minute
          if (passes === 6) abort.abort('shutdown');
          return Promise.resolve();
        },
      });
      // Passes at 0, 20, 40, 60, 80, 100 s: planned at 0 and 60 s.
      expect(t.planner.ticks.map((d) => d.getTime() - START)).toEqual([
        0,
        MINUTE,
      ]);
    });

    it('maintains on an idle pass only, and not twice in 24 h', async () => {
      const t = build();
      let clock = START;
      const abort = new AbortController();
      let passes = 0;
      t.add({ kind: 'STOCK', mode: 'APPLY' });
      await t.runner.runLoop({
        signal: abort.signal,
        now: () => clock,
        sleep: () => {
          passes += 1;
          clock += 10_000;
          if (passes === 4) abort.abort('shutdown');
          return Promise.resolve();
        },
      });
      // Pass 1 ran a run (no maintenance), pass 2 was idle (maintenance),
      // passes 3 and 4 were idle within 24 h (none).
      expect(t.maintenance.runs).toBe(1);
      expect(t.log.indexOf('maintain')).toBeGreaterThan(t.log.indexOf('stock'));
      expect(
        ticks.filter(
          (r) => r.job === SYNC_JOB_NAME && 'maintenance' in r.fields,
        ),
      ).toHaveLength(1);

      // A day later, the next idle pass maintains again.
      clock += DAY;
      const again = new AbortController();
      await t.runner.runLoop({
        signal: again.signal,
        now: () => clock,
        sleep: () => {
          again.abort('shutdown');
          return Promise.resolve();
        },
      });
      expect(t.maintenance.runs).toBe(2);
    });

    it('a failing planner or maintenance never stops the loop', async () => {
      const t = build();
      t.planner.tick = () => Promise.reject(new Error('db down'));
      t.maintenance.run = () => Promise.reject(new Error('db down'));
      const abort = new AbortController();
      const { passes } = await t.runner.runLoop({
        signal: abort.signal,
        sleep: () => {
          abort.abort('shutdown');
          return Promise.resolve();
        },
      });
      expect(passes).toBe(1);
    });
  });

  describe('a hand run', () => {
    it('`runOnce` never plans and never maintains', async () => {
      const t = build();
      await t.runner.runOnce();
      t.add({ kind: 'STOCK', mode: 'DRY_RUN' });
      await t.runner.runOnce();
      expect(t.planner.ticks).toEqual([]);
      expect(t.maintenance.runs).toBe(0);
    });
  });

  describe('--maintain', () => {
    it('is its own mode and mixes with nothing', () => {
      expect(parseRunnerArgs(['--maintain'])).toEqual({
        ok: true,
        mode: 'maintain',
      });
      for (const bad of [
        ['--maintain', '--loop'],
        ['--maintain', '--once'],
        ['--maintain', '--run=abc'],
        ['--loop', '--maintain'],
      ]) {
        expect(parseRunnerArgs(bad)).toEqual({ ok: false });
      }
      expect(RUNNER_USAGE).toMatch(/--maintain/);
    });
  });
});
