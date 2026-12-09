/*
 * T-U9: a pass of the runner dispatches a REPRICE run to the reprice
 * executor (PHASE3-DESIGN 7.1, 18).
 *
 *  - REPRICE in either mode reaches the reprice executor, never another one;
 *  - the stored supplier login is never read for it;
 *  - the store is checked before the executor is entered;
 *  - a shutdown hands the run back, a lost claim writes nothing;
 *  - the late flush of ended price runs rides on the slow sweep;
 *  - an import run is dispatched as before.
 *
 * The runner is built by hand on small fakes: no database, no supplier.
 */
import type { PrismaService } from '../../../prisma/prisma.service';
import { packCredentials } from '../connection/credentials.util';
import { SupplierError } from '../connectors/supplier-errors';
import type { ApplyExecuteInput, ApplyExecutor } from '../runs/apply.executor';
import {
  RunLostError,
  type DryRunExecutor,
  type ExecuteInput,
  type ExecuteResult,
} from '../runs/dry-run.executor';
import type { RepriceExecutor } from '../runs/reprice.executor';
import type {
  ClaimedRun,
  FinishInput,
  RunClaimService,
} from '../runs/run-claim.service';
import { emptyRunStats } from '../runs/run-state';
import { testCrypto } from '../testing/supplier-harness.mockspec';
import { SupplierRunner, type StoreGate } from './supplier-runner';

const crypto = testCrypto();
const ENC = packCredentials(crypto, { username: 'user', password: 'pass' });

const succeeded = (over: Partial<ExecuteResult> = {}): ExecuteResult => ({
  status: 'SUCCEEDED',
  error: null,
  stats: emptyRunStats(),
  report: { v: 1, kind: 'REPRICE' },
  reportBytes: 25,
  ...over,
});

function build(opts: { withReprice?: boolean; withApply?: boolean } = {}) {
  const queue: ClaimedRun[] = [];
  const finished: (FinishInput & { id: string })[] = [];
  const released: string[] = [];
  const secretReads: unknown[] = [];
  const connectionWrites: unknown[] = [];
  const order: string[] = [];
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
      findMany: () => Promise.resolve([]),
      updateMany: (args: unknown) => {
        connectionWrites.push(args);
        return Promise.resolve({ count: 1 });
      },
    },
    supplierSyncRun: { updateMany: () => Promise.resolve({ count: 0 }) },
  } as unknown as PrismaService;
  const claimsState = { finishAnswer: true };
  const claims = {
    owner: () => 'runner#1',
    requeueStale: () => Promise.resolve({ requeued: 0, failed: 0 }),
    claimNext: () => Promise.resolve(queue.shift() ?? null),
    heartbeat: () => Promise.resolve(true),
    finish: (id: string, input: FinishInput) => {
      finished.push({ id, ...input });
      return Promise.resolve(claimsState.finishAnswer);
    },
    release: (id: string) => {
      released.push(id);
      return Promise.resolve();
    },
  } as unknown as RunClaimService;
  const dry = {
    calls: [] as ExecuteInput[],
    execute: (input: ExecuteInput): Promise<ExecuteResult> => {
      dry.calls.push(input);
      return Promise.resolve(succeeded({ report: { v: 2 } }));
    },
  };
  const apply = {
    calls: [] as ApplyExecuteInput[],
    previews: 0,
    flushes: 0,
    execute: (input: ApplyExecuteInput): Promise<ExecuteResult> => {
      apply.calls.push(input);
      return Promise.resolve(succeeded({ report: { v: 2, mode: 'APPLY' } }));
    },
    preview: () => {
      apply.previews += 1;
      return Promise.resolve(null);
    },
    flushAnswer: (): Promise<number> => Promise.resolve(0),
    flushEndedRuns: (): Promise<number> => {
      order.push('apply-flush');
      apply.flushes += 1;
      return apply.flushAnswer();
    },
  };
  const reprice = {
    calls: [] as ApplyExecuteInput[],
    flushes: 0,
    answer: (_i: ApplyExecuteInput): Promise<ExecuteResult> =>
      Promise.resolve(succeeded()),
    execute: (input: ApplyExecuteInput): Promise<ExecuteResult> => {
      order.push('reprice-execute');
      reprice.calls.push(input);
      return reprice.answer(input);
    },
    flushAnswer: (): Promise<number> => Promise.resolve(0),
    flushEndedRuns: (): Promise<number> => {
      order.push('reprice-flush');
      reprice.flushes += 1;
      return reprice.flushAnswer();
    },
  };
  const runner = new SupplierRunner(
    prisma,
    crypto,
    claims,
    dry as unknown as DryRunExecutor,
    opts.withApply === false ? undefined : (apply as unknown as ApplyExecutor),
    opts.withReprice === false
      ? undefined
      : (reprice as unknown as RepriceExecutor),
  );
  const gate = { answer: 'ok' as StoreGate, calls: 0 };
  runner.storeGate = () => {
    gate.calls += 1;
    order.push('gate');
    return Promise.resolve(gate.answer);
  };
  runner.heartbeatMs = 60_000;
  const add = (over: Partial<ClaimedRun> = {}) => {
    const run: ClaimedRun = {
      id: `run-${queue.length + finished.length + released.length + 1}`,
      connection_id: 'conn-1',
      store_id: 'store-1',
      kind: 'REPRICE',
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
    reprice,
    add,
    gate,
    order,
    finished,
    released,
    secretReads,
    connectionWrites,
    claimsState,
  };
}

describe('runner dispatch of a price run', () => {
  for (const mode of ['DRY_RUN', 'APPLY'] as const) {
    it(`REPRICE + ${mode} reaches the reprice executor and no other`, async () => {
      const t = build();
      const run = t.add({ mode, options: { queued: { rule_set_version: 2 } } });

      const out = await t.runner.runOnce({ orphanSweep: false });

      expect(out).toEqual({
        outcome: 'finished',
        runId: run.id,
        status: 'SUCCEEDED',
      });
      expect(t.reprice.calls).toHaveLength(1);
      expect(t.dry.calls).toHaveLength(0);
      expect(t.apply.calls).toHaveLength(0);
      // A price dry run gets no import preview.
      expect(t.apply.previews).toBe(0);
      const input = t.reprice.calls[0];
      expect(input.run).toBe(run);
      expect(input.connection).toEqual({
        id: 'conn-1',
        store_id: 'store-1',
        connector_key: 'roly',
        config: {},
      });
      expect(input.owner).toBe('runner#1');
      expect(input.signal).toBeInstanceOf(AbortSignal);
      // The end state is the executor's result, unchanged.
      expect(t.finished).toEqual([
        {
          id: run.id,
          status: 'SUCCEEDED',
          error: null,
          stats: emptyRunStats(),
          report: { v: 1, kind: 'REPRICE' },
          reportBytes: 25,
        },
      ]);
    });

    it(`REPRICE + ${mode} never reads the stored supplier login`, async () => {
      const t = build();
      t.add({ mode });

      await t.runner.runOnce({ orphanSweep: false });

      expect(t.secretReads).toHaveLength(0);
      expect(t.reprice.calls[0].creds).toBeNull();
    });
  }

  it('an apply option of an import run does not make a price run read the login', async () => {
    const t = build();
    // `source: fetch` is what makes an IMPORT apply read the login.
    t.add({ mode: 'APPLY', options: { source: 'fetch' } });

    await t.runner.runOnce({ orphanSweep: false });

    expect(t.secretReads).toHaveLength(0);
    expect(t.reprice.calls).toHaveLength(1);
  });

  it('hands the executor a store check of the same store', async () => {
    const t = build();
    t.add({ mode: 'APPLY' });

    await t.runner.runOnce({ orphanSweep: false });

    const before = t.gate.calls;
    expect(before).toBe(1);
    t.gate.answer = 'app_off';
    await expect(t.reprice.calls[0].storeGate?.()).resolves.toBe('app_off');
    expect(t.gate.calls).toBe(before + 1);
  });

  it('without a reprice executor a price run fails as an unsupported kind', async () => {
    for (const mode of ['DRY_RUN', 'APPLY']) {
      const t = build({ withReprice: false });
      const run = t.add({ mode });

      const out = await t.runner.runOnce({ orphanSweep: false });

      expect(out).toEqual({
        outcome: 'finished',
        runId: run.id,
        status: 'FAILED',
      });
      expect(t.finished).toHaveLength(1);
      expect(t.finished[0].error).toMatch(/^RUN_KIND_UNSUPPORTED: /);
      expect(t.dry.calls).toHaveLength(0);
      expect(t.apply.calls).toHaveLength(0);
      // Refused before the store or the connection is read.
      expect(t.gate.calls).toBe(0);
      expect(t.secretReads).toHaveLength(0);
    }
  });

  it('an unknown mode or kind is refused before the executor', async () => {
    for (const over of [
      { kind: 'REPRICE', mode: 'PREVIEW' },
      { kind: 'REPRICE', mode: '' },
      { kind: 'reprice', mode: 'APPLY' },
      { kind: 'REPRICE_ALL', mode: 'APPLY' },
    ]) {
      const t = build();
      t.add(over);

      const out = await t.runner.runOnce({ orphanSweep: false });

      expect(out).toMatchObject({ outcome: 'finished', status: 'FAILED' });
      expect(t.finished[0].error).toMatch(/^RUN_KIND_UNSUPPORTED: /);
      expect(t.reprice.calls).toHaveLength(0);
      expect(t.dry.calls).toHaveLength(0);
      expect(t.apply.calls).toHaveLength(0);
    }
  });

  it('with the app off the run fails before the executor is entered', async () => {
    const t = build();
    t.gate.answer = 'app_off';
    const run = t.add({ mode: 'APPLY' });

    const out = await t.runner.runOnce({ orphanSweep: false });

    expect(out).toEqual({
      outcome: 'finished',
      runId: run.id,
      status: 'FAILED',
    });
    expect(t.finished[0].error).toMatch(/^SUPPLIER_APP_OFF: /);
    expect(t.reprice.calls).toHaveLength(0);
    expect(t.secretReads).toHaveLength(0);
    // The login of a store that is only switched off stays.
    expect(t.connectionWrites).toHaveLength(0);
  });

  it('with the store gone the run fails and the executor is not entered', async () => {
    const t = build();
    t.gate.answer = 'store_gone';
    t.add({ mode: 'APPLY' });

    const out = await t.runner.runOnce({ orphanSweep: false });

    expect(out).toMatchObject({ outcome: 'finished', status: 'FAILED' });
    expect(t.finished[0].error).toMatch(/^SUPPLIER_APP_OFF: /);
    expect(t.reprice.calls).toHaveLength(0);
  });

  it('a shutdown hands the run back and writes no end state', async () => {
    const t = build();
    const run = t.add({ mode: 'APPLY' });
    t.reprice.answer = () =>
      Promise.reject(
        new SupplierError('SUPPLIER_CANCELLED', 'The runner is stopping', {
          shutdown: true,
        }),
      );

    const out = await t.runner.runOnce({ orphanSweep: false });

    expect(out).toEqual({ outcome: 'released', runId: run.id });
    expect(t.released).toEqual([run.id]);
    expect(t.finished).toHaveLength(0);
  });

  it('a lost claim writes nothing', async () => {
    const t = build();
    const run = t.add({ mode: 'APPLY' });
    t.reprice.answer = () => Promise.reject(new RunLostError());

    const out = await t.runner.runOnce({ orphanSweep: false });

    expect(out).toEqual({ outcome: 'lost', runId: run.id });
    expect(t.finished).toHaveLength(0);
    expect(t.released).toHaveLength(0);
  });

  it('an end state another runner already wrote is reported as lost', async () => {
    const t = build();
    const run = t.add({ mode: 'APPLY' });
    t.claimsState.finishAnswer = false;

    const out = await t.runner.runOnce({ orphanSweep: false });

    expect(out).toEqual({ outcome: 'lost', runId: run.id });
  });

  it('an unexpected error ends the run with the error class only', async () => {
    const t = build();
    t.add({ mode: 'APPLY' });
    t.reprice.answer = () =>
      Promise.reject(new TypeError('row 4711 amount 12.34'));

    const out = await t.runner.runOnce({ orphanSweep: false });

    expect(out).toMatchObject({ outcome: 'finished', status: 'FAILED' });
    expect(t.finished[0].error).toBe('INTERNAL_ERROR: TypeError');
  });

  it('a failed price run is written as the executor reported it', async () => {
    const t = build();
    t.add({ mode: 'APPLY' });
    t.reprice.answer = () =>
      Promise.resolve(
        succeeded({
          status: 'FAILED',
          error: 'REPRICE_PLAN_CHANGED: the plan differs from the preview',
          report: null,
          reportBytes: null,
        }),
      );

    const out = await t.runner.runOnce({ orphanSweep: false });

    expect(out).toMatchObject({ outcome: 'finished', status: 'FAILED' });
    expect(t.finished[0]).toMatchObject({
      status: 'FAILED',
      error: 'REPRICE_PLAN_CHANGED: the plan differs from the preview',
      report: null,
    });
    // Only a rejected supplier login marks the connection.
    expect(t.connectionWrites).toHaveLength(0);
  });

  describe('the late flush of ended price runs', () => {
    it('rides on the sweep, after the one of import runs and before the claim', async () => {
      const t = build();
      t.add({ mode: 'APPLY' });

      await t.runner.runOnce();

      expect(t.apply.flushes).toBe(1);
      expect(t.reprice.flushes).toBe(1);
      expect(t.order.slice(0, 2)).toEqual(['apply-flush', 'reprice-flush']);
      expect(t.order.indexOf('reprice-flush')).toBeLessThan(
        t.order.indexOf('reprice-execute'),
      );
    });

    it('is skipped on a pass without the sweep', async () => {
      const t = build();

      await t.runner.runOnce({ orphanSweep: false });

      expect(t.apply.flushes).toBe(0);
      expect(t.reprice.flushes).toBe(0);
    });

    it('a flush that fails does not stop the pass', async () => {
      const t = build();
      const run = t.add({ mode: 'DRY_RUN' });
      t.reprice.flushAnswer = () => Promise.reject(new Error('index down'));

      const out = await t.runner.runOnce();

      expect(out).toEqual({
        outcome: 'finished',
        runId: run.id,
        status: 'SUCCEEDED',
      });
    });

    it('runs without an apply executor too', async () => {
      const t = build({ withApply: false });

      const out = await t.runner.runOnce();

      expect(out).toEqual({ outcome: 'idle' });
      expect(t.reprice.flushes).toBe(1);
    });
  });

  describe('an import run next to the reprice executor', () => {
    it('IMPORT + DRY_RUN still goes to the dry run executor, with the login', async () => {
      const t = build();
      t.add({ kind: 'IMPORT', mode: 'DRY_RUN' });

      await t.runner.runOnce({ orphanSweep: false });

      expect(t.dry.calls).toHaveLength(1);
      expect(t.dry.calls[0].creds).toEqual({
        username: 'user',
        password: 'pass',
      });
      expect(t.secretReads).toHaveLength(1);
      expect(t.reprice.calls).toHaveLength(0);
    });

    it('IMPORT + APPLY still goes to the apply executor', async () => {
      const t = build();
      t.add({ kind: 'IMPORT', mode: 'APPLY' });

      await t.runner.runOnce({ orphanSweep: false });

      expect(t.apply.calls).toHaveLength(1);
      expect(t.reprice.calls).toHaveLength(0);
      expect(t.dry.calls).toHaveLength(0);
    });
  });
});
