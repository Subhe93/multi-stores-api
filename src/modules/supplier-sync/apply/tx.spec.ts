/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument -- recorded statements are untyped */
/*
 * The writing transaction without a database: order of its statements, the
 * claim check, and how a failure is classified (PHASE2-DESIGN.md, sections
 * 5.5 and 6). The real timeouts are proven by apply.locks.db.spec.ts.
 */
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import {
  TX_LOCK_TIMEOUT,
  TX_MAX_WAIT_MS,
  TX_STATEMENT_TIMEOUT,
  TX_TIMEOUT_MS,
} from './apply.constants';
import {
  ApplyLockTimeoutError,
  ApplyOwnershipError,
  ApplyRunLostError,
} from './apply.types';
import {
  ApplyTx,
  assertOwned,
  isLockWaitError,
  TX_PREAMBLE_STATEMENTS,
} from './tx';
import { fakeClient, SCOPE, type Handlers } from './writer-fakes.mockspec';

function setup(handlers: Handlers = {}) {
  const db = fakeClient(handlers);
  const options: unknown[] = [];
  const prisma = {
    $transaction: async (fn: (tx: unknown) => Promise<unknown>, o: unknown) => {
      options.push(o);
      return fn(db.tx);
    },
  };
  return { db, options, tx: new ApplyTx(prisma as unknown as PrismaService) };
}

const unknownError = (message: string) =>
  new Prisma.PrismaClientUnknownRequestError(message, { clientVersion: 'x' });
const knownError = (code: string, meta?: Record<string, unknown>) =>
  new Prisma.PrismaClientKnownRequestError('failed', {
    code,
    clientVersion: 'x',
    meta,
  });

describe('ApplyTx.run', () => {
  it('sets the local timeouts, checks the claim, then runs the caller', async () => {
    const { db, options, tx } = setup();
    const out = await tx.run(SCOPE, async (client) => {
      await client.product.findMany({});
      return 'done';
    });
    expect(out).toBe('done');
    expect(options).toEqual([
      { timeout: TX_TIMEOUT_MS, maxWait: TX_MAX_WAIT_MS },
    ]);
    expect(db.calls.map((c) => `${c.model}.${c.method}`)).toEqual([
      '$raw.$queryRaw',
      'supplierSyncRun.updateMany',
      'product.findMany',
    ]);
    expect(TX_PREAMBLE_STATEMENTS).toBe(2);

    const [strings, ...values] = db.calls[0].args as [string[], ...unknown[]];
    const sqlText = strings.join('?');
    // Local to the transaction (third argument true), never a session setting.
    expect(sqlText).toBe(
      "SELECT set_config('lock_timeout', ?, true) AS lock_timeout, set_config('statement_timeout', ?, true) AS statement_timeout",
    );
    expect(values).toEqual([TX_LOCK_TIMEOUT, TX_STATEMENT_TIMEOUT]);
    expect(values).toEqual(['3s', '15s']);

    const claim = db.calls[1].args;
    expect(claim.where).toEqual({
      id: SCOPE.run_id,
      status: 'RUNNING',
      claimed_by: SCOPE.owner,
    });
    expect(Object.keys(claim.data)).toEqual(['heartbeat_at']);
  });

  it('runs nothing of the caller when the claim is gone', async () => {
    const { tx } = setup({
      'supplierSyncRun.updateMany': () => ({ count: 0 }),
    });
    const fn = jest.fn();
    await expect(tx.run(SCOPE, fn)).rejects.toThrow(ApplyRunLostError);
    expect(fn).not.toHaveBeenCalled();
  });

  it('turns a lock failure of any statement into ApplyLockTimeoutError', async () => {
    const { tx } = setup();
    await expect(
      tx.run(SCOPE, () =>
        Promise.reject(
          unknownError(
            'ConnectorError(PostgresError { code: "55P03", message: "canceling statement due to lock timeout" })',
          ),
        ),
      ),
    ).rejects.toThrow(ApplyLockTimeoutError);
  });

  it('lets any other error through unchanged, and never runs the caller twice', async () => {
    const { tx } = setup();
    const boom = knownError('P2002');
    const fn = jest.fn(() => Promise.reject(boom));
    await expect(tx.run(SCOPE, fn)).rejects.toBe(boom);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe('isLockWaitError', () => {
  it.each([
    ['lock timeout by code', unknownError('PostgresError { code: "55P03" }')],
    [
      'statement timeout by text',
      unknownError('canceling statement due to statement timeout'),
    ],
    ['statement timeout by code', unknownError('code: "57014"')],
    ['serialisation failure', unknownError('code: "40001"')],
    ['deadlock', unknownError('deadlock detected')],
    [
      'a raw query carrying the database code',
      knownError('P2010', { code: '55P03' }),
    ],
    ['a write conflict', knownError('P2034')],
    ['a transaction out of time', knownError('P2028')],
    ['no connection in time', knownError('P2024')],
    ['the runner’s own error', new ApplyLockTimeoutError()],
  ])('is true for %s', (_name, err) => {
    expect(isLockWaitError(err)).toBe(true);
  });

  it.each([
    ['a unique violation', knownError('P2002')],
    ['a foreign key violation', knownError('P2003')],
    [
      'a plain error that only talks about a lock timeout',
      new Error('lock timeout'),
    ],
    ['a lost run', new ApplyRunLostError()],
    ['nothing', null],
    ['a string', '55P03'],
  ])('is false for %s', (_name, err) => {
    expect(isLockWaitError(err)).toBe(false);
  });
});

describe('assertOwned', () => {
  it('passes ids that were read, as a set or a list', () => {
    expect(() =>
      assertOwned('product', new Set(['a', 'b']), ['a']),
    ).not.toThrow();
    expect(() => assertOwned('product', ['a', 'b'], ['b', 'a'])).not.toThrow();
    expect(() => assertOwned('product', [], [])).not.toThrow();
  });

  it.each([[['c']], [['a', 'c']], [[null]], [[undefined]], [['']]])(
    'refuses %j',
    (ids) => {
      expect(() => assertOwned('product variant', ['a', 'b'], ids)).toThrow(
        ApplyOwnershipError,
      );
    },
  );

  it('names the kind of row and never the id', () => {
    let message = '';
    try {
      assertOwned('product variant', ['a'], ['secret-id-of-another-store']);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('product variant');
    expect(message).not.toContain('secret-id');
  });
});
