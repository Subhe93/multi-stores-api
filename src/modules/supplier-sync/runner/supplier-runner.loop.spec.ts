/*
 * T-U8: the sync process (PHASE2-DESIGN 13; section 21, R10).
 *
 *  - `--loop` starts only when SUPPLIER_SYNC_WORKER is exactly `on`;
 *  - the loop makes one pass after the other and leaves a beacon tick each;
 *  - a shutdown hands the run in hand back and ends the loop;
 *  - a pass dispatches on kind and mode;
 *  - the orphan-login sweep runs every few minutes, not every pass.
 *
 * The runner is built by hand on small fakes: no database, no supplier.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  logJobTick,
  setJobTickSink,
  type JobTickRecord,
} from '../../../common/ops/job-log';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { ApplyPreviewBlock } from '../apply/apply.types';
import { packCredentials } from '../connection/credentials.util';
import { SupplierError } from '../connectors/supplier-errors';
import type { ApplyExecuteInput, ApplyExecutor } from '../runs/apply.executor';
import {
  RunLostError,
  type DryRunExecutor,
  type ExecuteInput,
  type ExecuteResult,
} from '../runs/dry-run.executor';
import type {
  ClaimedRun,
  FinishInput,
  RunClaimService,
} from '../runs/run-claim.service';
import { emptyRunStats } from '../runs/run-state';
import {
  SYNC_JOB_NAME,
  SYNC_LOOP_WAIT_MS,
  SYNC_ORPHAN_SWEEP_MS,
  SYNC_WORKER_ENV,
} from '../supplier-sync.constants';
import { testCrypto } from '../testing/supplier-harness.mockspec';
import {
  SYNC_TICK_WRITE_MIN_MS,
  buildSyncTickSink,
  registerSyncTickSink,
} from './job-tick.sink';
import { parseRunnerArgs, syncWorkerOn } from './runner-args';
import { SupplierRunner } from './supplier-runner';

const crypto = testCrypto();
const ENC = packCredentials(crypto, { username: 'user', password: 'pass' });

const succeeded = (over: Partial<ExecuteResult> = {}): ExecuteResult => ({
  status: 'SUCCEEDED',
  error: null,
  stats: emptyRunStats(),
  report: { v: 2 },
  reportBytes: 7,
  ...over,
});

function build(opts: { withApply?: boolean } = {}) {
  const queue: ClaimedRun[] = [];
  const finished: (FinishInput & { id: string })[] = [];
  const released: string[] = [];
  const secretReads: unknown[] = [];
  const orphanReads: unknown[] = [];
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
        });
      },
      findMany: (args: unknown) => {
        orphanReads.push(args);
        return Promise.resolve([]);
      },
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
    release: (id: string) => {
      released.push(id);
      return Promise.resolve();
    },
  } as unknown as RunClaimService;
  const dry = {
    calls: [] as ExecuteInput[],
    answer: (_i: ExecuteInput): Promise<ExecuteResult> =>
      Promise.resolve(succeeded()),
    execute: (input: ExecuteInput): Promise<ExecuteResult> => {
      dry.calls.push(input);
      return dry.answer(input);
    },
  };
  const apply = {
    calls: [] as ApplyExecuteInput[],
    previews: [] as ApplyExecuteInput[],
    answer: (_i: ApplyExecuteInput): Promise<ExecuteResult> =>
      Promise.resolve(succeeded({ report: { v: 2, mode: 'APPLY' } })),
    previewAnswer: (): Promise<ApplyPreviewBlock | null> =>
      Promise.resolve({ v: 1, blocking: false } as ApplyPreviewBlock),
    execute: (input: ApplyExecuteInput): Promise<ExecuteResult> => {
      apply.calls.push(input);
      return apply.answer(input);
    },
    preview: (input: ApplyExecuteInput): Promise<ApplyPreviewBlock | null> => {
      apply.previews.push(input);
      return apply.previewAnswer();
    },
    /** Late storefront flushes of ended runs asked for. */
    flushes: 0,
    flushAnswer: (): Promise<number> => Promise.resolve(0),
    flushEndedRuns: (): Promise<number> => {
      apply.flushes += 1;
      return apply.flushAnswer();
    },
  };
  const runner = new SupplierRunner(
    prisma,
    crypto,
    claims,
    dry as unknown as DryRunExecutor,
    opts.withApply === false ? undefined : (apply as unknown as ApplyExecutor),
  );
  runner.storeGate = () => Promise.resolve('ok');
  runner.heartbeatMs = 60_000;
  const add = (over: Partial<ClaimedRun> = {}) => {
    const run: ClaimedRun = {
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
    };
    queue.push(run);
    return run;
  };
  return {
    runner,
    dry,
    apply,
    add,
    queue,
    finished,
    released,
    secretReads,
    orphanReads,
  };
}

describe('sync process', () => {
  const ticks: JobTickRecord[] = [];
  beforeEach(() => {
    ticks.length = 0;
    setJobTickSink((record) => ticks.push(record));
  });
  afterEach(() => setJobTickSink(null));

  describe('the flag of the loop mode', () => {
    it('is on only for the exact word', () => {
      expect(syncWorkerOn({ [SYNC_WORKER_ENV]: 'on' })).toBe(true);
      for (const value of [
        undefined,
        '',
        'ON',
        'On',
        ' on',
        'on ',
        'true',
        '1',
        'off',
        'yes',
      ]) {
        expect(syncWorkerOn({ [SYNC_WORKER_ENV]: value })).toBe(false);
      }
      expect(syncWorkerOn({})).toBe(false);
      // No other variable turns it on.
      expect(syncWorkerOn({ WORKERS: 'supplier', SUPPLIER_SYNC: 'on' })).toBe(
        false,
      );
    });

    it('parses the three modes and refuses mixtures', () => {
      expect(parseRunnerArgs([])).toEqual({ ok: true, mode: 'once' });
      expect(parseRunnerArgs(['--once'])).toEqual({ ok: true, mode: 'once' });
      expect(parseRunnerArgs(['--run=abc'])).toEqual({
        ok: true,
        mode: 'once',
        runId: 'abc',
      });
      expect(parseRunnerArgs(['--loop'])).toEqual({ ok: true, mode: 'loop' });
      for (const bad of [
        ['--loop', '--once'],
        ['--loop', '--run=abc'],
        ['--run='],
        ['--forever'],
        ['loop'],
      ]) {
        expect(parseRunnerArgs(bad)).toEqual({ ok: false });
      }
    });

    it('the entry file asks the flag before anything is loaded, and only for --loop', () => {
      const main = readFileSync(
        join(__dirname, 'supplier-runner.main.ts'),
        'utf8',
      );
      const gate = main.indexOf(
        "if (args.mode === 'loop' && !syncWorkerOn(process.env))",
      );
      const context = main.indexOf('createApplicationContext(');
      expect(gate).toBeGreaterThan(-1);
      expect(context).toBeGreaterThan(gate);
      // The refusal is exit code 0 with one log line.
      const refusal = main.slice(gate, context);
      expect(refusal).toMatch(/logger\.log\(/);
      expect(refusal).toMatch(/return 0;/);
      // The loop is the runner's method: the entry file has no timer and
      // no endless loop of its own, and never loads the application module.
      expect(main).not.toMatch(/setInterval|setTimeout|while\s*\(/);
      expect(main).not.toMatch(/app\.module|NestFactory\.create\(|\.listen\(/);
      expect(main).toMatch(/createApplicationContext\(SupplierRunnerModule/);
      // The beacon sink is registered in loop mode only.
      const loopBranch = main.indexOf("if (args.mode === 'loop') {", context);
      expect(main.indexOf('registerSyncTickSink(')).toBeGreaterThan(loopBranch);
    });

    it('the npm script of the sync process is the runner with --loop', () => {
      const pkg = JSON.parse(
        readFileSync(join(__dirname, '../../../../package.json'), 'utf8'),
      ) as { scripts: Record<string, string> };
      expect(pkg.scripts['supplier:sync']).toBe(
        `${pkg.scripts['supplier:runner']} --loop`,
      );
      // The hand-run retention pass of phase 4 (PHASE4-DESIGN 8.1).
      expect(pkg.scripts['supplier:maintain']).toBe(
        `${pkg.scripts['supplier:runner']} --maintain`,
      );
      // Not part of start, build or any other script.
      const others = Object.entries(pkg.scripts).filter(
        ([name, cmd]) =>
          !['supplier:runner', 'supplier:sync', 'supplier:maintain'].includes(
            name,
          ) && /supplier-runner|supplier:(runner|sync)/.test(cmd),
      );
      expect(others).toEqual([]);
    });
  });

  describe('the loop', () => {
    it('makes one pass after the other, waits 10 s between them and ticks each time', async () => {
      const t = build();
      t.add();
      const abort = new AbortController();
      const waits: number[] = [];
      const { passes } = await t.runner.runLoop({
        signal: abort.signal,
        sleep: (ms) => {
          waits.push(ms);
          if (waits.length === 3) abort.abort('shutdown');
          return Promise.resolve();
        },
      });
      expect(passes).toBe(3);
      expect(waits).toEqual(Array(3).fill(SYNC_LOOP_WAIT_MS));
      expect(t.dry.calls).toHaveLength(1);
      expect(ticks.map((r) => [r.job, r.fields.outcome])).toEqual([
        [SYNC_JOB_NAME, 'ran'],
        [SYNC_JOB_NAME, 'idle'],
        [SYNC_JOB_NAME, 'idle'],
      ]);
      expect(ticks[0].fields).toEqual({
        outcome: 'ran',
        run: 'run-1',
        result: 'finished',
        status: 'SUCCEEDED',
      });
    });

    it('executes one run at a time', async () => {
      const t = build();
      t.add();
      t.add();
      let active = 0;
      let most = 0;
      t.dry.answer = async () => {
        active += 1;
        most = Math.max(most, active);
        await new Promise((resolve) => setImmediate(resolve));
        active -= 1;
        return succeeded();
      };
      const abort = new AbortController();
      let waits = 0;
      await t.runner.runLoop({
        signal: abort.signal,
        sleep: () => {
          waits += 1;
          if (waits === 2) abort.abort('shutdown');
          return Promise.resolve();
        },
      });
      expect(t.dry.calls).toHaveLength(2);
      expect(most).toBe(1);
    });

    it('does not start a pass after the signal', async () => {
      const t = build();
      t.add();
      const abort = new AbortController();
      abort.abort('shutdown');
      const { passes } = await t.runner.runLoop({ signal: abort.signal });
      expect(passes).toBe(0);
      expect(t.dry.calls).toHaveLength(0);
      expect(ticks).toEqual([]);
    });

    it('goes on after a pass that threw, and ticks the error class only', async () => {
      const t = build();
      const abort = new AbortController();
      let calls = 0;
      t.runner.runOnce = () => {
        calls += 1;
        if (calls === 1) return Promise.reject(new TypeError('row: secret'));
        abort.abort('shutdown');
        return Promise.resolve({ outcome: 'idle' });
      };
      const { passes } = await t.runner.runLoop({
        signal: abort.signal,
        sleep: () => Promise.resolve(),
      });
      expect(passes).toBe(2);
      expect(ticks[0].fields).toEqual({ outcome: 'error', error: 'TypeError' });
    });

    it('hands the run in hand back on a shutdown and ends', async () => {
      const t = build();
      const run = t.add({ mode: 'APPLY', options: { source: 'ledger' } });
      const abort = new AbortController();
      t.apply.answer = (input) => {
        // SIGTERM arrives while the run executes: the executor stops at its
        // next check and throws what a shutdown is.
        abort.abort('shutdown');
        expect(input.signal.aborted).toBe(true);
        return Promise.reject(
          new SupplierError('SUPPLIER_CANCELLED', 'the run was stopped', {
            shutdown: true,
          }),
        );
      };
      const { passes } = await t.runner.runLoop({
        signal: abort.signal,
        sleep: () => Promise.reject(new Error('no wait after a shutdown')),
      });
      expect(passes).toBe(1);
      expect(t.released).toEqual([run.id]);
      expect(t.finished).toEqual([]);
      expect(ticks[0].fields).toMatchObject({
        outcome: 'ran',
        result: 'released',
      });
    });

    it('the real wait ends at once when the signal aborts', async () => {
      const t = build();
      const abort = new AbortController();
      const started = Date.now();
      const loop = t.runner.runLoop({ signal: abort.signal, waitMs: 60_000 });
      await new Promise((resolve) => setTimeout(resolve, 20));
      abort.abort('shutdown');
      await expect(loop).resolves.toEqual({ passes: 1 });
      expect(Date.now() - started).toBeLessThan(5_000);
    });

    it('sweeps orphan logins every few minutes, not every pass (R10)', async () => {
      const t = build();
      const abort = new AbortController();
      let clock = 1_000_000;
      let waits = 0;
      await t.runner.runLoop({
        signal: abort.signal,
        now: () => clock,
        sleep: (ms) => {
          clock += ms;
          waits += 1;
          // 61 passes of 10 s: a little over two sweep windows.
          if (waits === 61) abort.abort('shutdown');
          return Promise.resolve();
        },
      });
      const expected =
        1 + Math.floor((60 * SYNC_LOOP_WAIT_MS) / SYNC_ORPHAN_SWEEP_MS);
      expect(expected).toBe(3);
      expect(t.orphanReads).toHaveLength(expected);
      // The late storefront flush of ended runs goes on the same slow beat.
      expect(t.apply.flushes).toBe(expected);
    });

    it('goes on when the late storefront flush fails', async () => {
      const t = build();
      t.apply.flushAnswer = () => Promise.reject(new TypeError('x'));
      await expect(t.runner.runOnce()).resolves.toEqual({ outcome: 'idle' });
      expect(t.apply.flushes).toBe(1);
    });

    it('a hand run still sweeps every time', async () => {
      const t = build();
      await t.runner.runOnce();
      await t.runner.runOnce();
      expect(t.orphanReads).toHaveLength(2);
    });
  });

  describe('dispatch on kind and mode', () => {
    it('IMPORT + DRY_RUN goes to the dry run executor and gets the import preview', async () => {
      const t = build();
      const run = t.add();
      const out = await t.runner.runOnce();
      expect(out).toEqual({
        outcome: 'finished',
        runId: run.id,
        status: 'SUCCEEDED',
      });
      expect(t.dry.calls).toHaveLength(1);
      expect(t.apply.calls).toHaveLength(0);
      expect(t.apply.previews).toHaveLength(1);
      expect(t.finished[0].report).toEqual({
        v: 2,
        apply_preview: { v: 1, blocking: false },
      });
      expect(t.finished[0].reportBytes).toBe(
        Buffer.byteLength(JSON.stringify(t.finished[0].report)),
      );
    });

    it('a dry run keeps its report when the preview cannot be built', async () => {
      const t = build();
      t.add();
      t.apply.previewAnswer = () => Promise.reject(new TypeError('boom'));
      await t.runner.runOnce();
      expect(t.finished[0]).toMatchObject({
        status: 'SUCCEEDED',
        report: { v: 2 },
        reportBytes: 7,
      });

      const none = build();
      none.add();
      none.apply.previewAnswer = () => Promise.resolve(null);
      await none.runner.runOnce();
      expect(none.finished[0].report).toEqual({ v: 2 });
    });

    it('a failed dry run gets no preview', async () => {
      const t = build();
      t.add();
      t.dry.answer = () =>
        Promise.resolve(
          succeeded({ status: 'FAILED', error: 'SUPPLIER_UNAVAILABLE: x' }),
        );
      await t.runner.runOnce();
      expect(t.apply.previews).toHaveLength(0);
      expect(t.finished[0].status).toBe('FAILED');
    });

    it('a cancel during the preview ends the dry run as cancelled; a lost run stays lost', async () => {
      const t = build();
      t.add();
      t.apply.previewAnswer = () =>
        Promise.reject(new SupplierError('SUPPLIER_CANCELLED', 'cancelled'));
      await t.runner.runOnce();
      expect(t.finished[0]).toMatchObject({ status: 'CANCELLED', error: null });

      const lost = build();
      const run = lost.add();
      lost.apply.previewAnswer = () => Promise.reject(new RunLostError());
      expect(await lost.runner.runOnce()).toEqual({
        outcome: 'lost',
        runId: run.id,
      });
      expect(lost.finished).toEqual([]);
    });

    it('IMPORT + APPLY goes to the apply executor', async () => {
      const t = build();
      t.add({ mode: 'APPLY', options: { source: 'fetch' } });
      await t.runner.runOnce();
      expect(t.apply.calls).toHaveLength(1);
      expect(t.dry.calls).toHaveLength(0);
      expect(t.apply.previews).toHaveLength(0);
      expect(t.apply.calls[0].creds).toEqual({
        username: 'user',
        password: 'pass',
      });
      expect(await t.apply.calls[0].storeGate()).toBe('ok');
      expect(t.finished[0].report).toEqual({ v: 2, mode: 'APPLY' });
    });

    it('an apply from the ledger never reads the stored login', async () => {
      const t = build();
      t.add({ mode: 'APPLY', options: { source: 'ledger' } });
      await t.runner.runOnce();
      expect(t.secretReads).toHaveLength(0);
      expect(t.apply.calls[0].creds).toBeNull();

      const fetch = build();
      fetch.add({ mode: 'APPLY', options: { source: 'fetch' } });
      await fetch.runner.runOnce();
      expect(fetch.secretReads).toHaveLength(1);
    });

    it('stops before anything when the app is no longer in effect', async () => {
      const t = build();
      t.add({ mode: 'APPLY', options: { source: 'ledger' } });
      t.runner.storeGate = () => Promise.resolve('app_off');
      await t.runner.runOnce();
      expect(t.apply.calls).toHaveLength(0);
      expect(t.finished[0].error).toMatch(/^SUPPLIER_APP_OFF/);
    });

    it.each([
      ['another kind', { kind: 'REPRICE', mode: 'APPLY' }],
      ['another mode', { kind: 'IMPORT', mode: 'PREVIEW' }],
      ['a stock run', { kind: 'STOCK', mode: 'DRY_RUN' }],
    ])('fails %s as unsupported', async (_n, over) => {
      const t = build();
      t.add(over);
      const out = await t.runner.runOnce();
      expect(out).toMatchObject({ outcome: 'finished', status: 'FAILED' });
      expect(t.finished[0].error).toMatch(/^RUN_KIND_UNSUPPORTED/);
      expect(t.dry.calls).toHaveLength(0);
      expect(t.apply.calls).toHaveLength(0);
      expect(t.secretReads).toHaveLength(0);
    });

    it('a runner built without the apply executor executes dry runs only', async () => {
      const t = build({ withApply: false });
      t.add({ mode: 'APPLY', options: { source: 'ledger' } });
      t.add();
      await t.runner.runOnce();
      expect(t.finished[0].error).toMatch(/^RUN_KIND_UNSUPPORTED/);
      await t.runner.runOnce();
      expect(t.finished[1]).toMatchObject({
        status: 'SUCCEEDED',
        report: { v: 2 },
      });
    });
  });

  describe('the beacon row', () => {
    const sinkOn = () => {
      const writes: {
        where: unknown;
        create: Record<string, unknown>;
        update: Record<string, unknown>;
      }[] = [];
      const prisma = {
        opsJobTick: {
          upsert: (args: (typeof writes)[number]) => {
            writes.push(args);
            return Promise.resolve({});
          },
        },
      } as unknown as PrismaService;
      const remove = registerSyncTickSink(prisma);
      return { writes, remove };
    };
    const tick = (
      outcome: 'ran' | 'idle' | 'error',
      at: number,
      job = SYNC_JOB_NAME,
    ): JobTickRecord => ({
      job,
      instance: 'sync-1',
      at: new Date(at),
      fields: { outcome },
    });

    it('upserts the row of this job and instance, and of no other job', () => {
      const { writes, remove } = sinkOn();
      logJobTick(SYNC_JOB_NAME, { outcome: 'ran', run: 'run-1' });
      logJobTick('importer', { outcome: 'ran' });
      expect(writes).toHaveLength(1);
      expect(writes[0].where).toMatchObject({
        job_instance: { job: SYNC_JOB_NAME },
      });
      expect(writes[0].create).toMatchObject({
        job: SYNC_JOB_NAME,
        outcome: 'ran',
        payload: { outcome: 'ran', run: 'run-1' },
      });
      expect(writes[0].create.ran_at).toBeInstanceOf(Date);
      remove();
      logJobTick(SYNC_JOB_NAME, { outcome: 'ran' });
      expect(writes).toHaveLength(1);
    });

    it('writes idle ticks at most every 30 s and keeps the last run', () => {
      const writes: {
        create: Record<string, unknown>;
        update: Record<string, unknown>;
      }[] = [];
      const send = buildSyncTickSink({
        opsJobTick: {
          upsert: (args: (typeof writes)[number]) => {
            writes.push(args);
            return Promise.resolve({});
          },
        },
      } as unknown as PrismaService);
      send(tick('ran', 0));
      send(tick('idle', 10_000));
      send(tick('idle', 20_000));
      send(tick('idle', 10_000 + SYNC_TICK_WRITE_MIN_MS));
      send(tick('error', 45_000));
      send(tick('ran', 46_000, 'importer'));
      expect(writes.map((w) => w.create.outcome)).toEqual([
        'ran',
        'idle',
        'idle',
        'error',
      ]);
      // A quiet tick does not overwrite when the process last ran something.
      expect(writes[0].update).toHaveProperty('ran_at');
      expect(writes[1].update).not.toHaveProperty('ran_at');
      expect(writes[1].update).not.toHaveProperty('ran_payload');
    });

    it('a failing write never throws', async () => {
      const prisma = {
        opsJobTick: { upsert: () => Promise.reject(new Error('db down')) },
      } as unknown as PrismaService;
      const remove = registerSyncTickSink(prisma);
      expect(() => logJobTick(SYNC_JOB_NAME, { outcome: 'ran' })).not.toThrow();
      await new Promise((resolve) => setImmediate(resolve));
      remove();
    });
  });
});
