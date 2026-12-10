import { SupplierBudget, clampPause } from './supplier-budget';
import {
  errorForStatus,
  parseRetryAfter,
  SupplierError,
} from './supplier-errors';

/** A budget on a fake clock: `sleep` advances time and records the wait. */
function setup(opts: ConstructorParameters<typeof SupplierBudget>[0] = {}) {
  let now = 1_000_000;
  const waits: number[] = [];
  const budget = new SupplierBudget({
    now: () => now,
    sleep: (ms) => {
      waits.push(ms);
      now += ms;
      return Promise.resolve();
    },
    ...opts,
  });
  /** An attempt function answering the scripted outcomes in order. */
  const attempts = (...outcomes: (SupplierError | string)[]) => {
    let i = 0;
    const fn = jest.fn(() => {
      now += 10; // every call takes 10 ms
      const o = outcomes[Math.min(i++, outcomes.length - 1)];
      if (o instanceof SupplierError) return Promise.reject(o);
      return Promise.resolve({ value: o, bytes: 100 });
    });
    return fn;
  };
  return { budget, waits, attempts };
}

const unavailable = (retryAfterMs: number | null = null) =>
  new SupplierError('SUPPLIER_UNAVAILABLE', 'x answered 503', {
    status: 503,
    retryable: true,
    retryAfterMs,
  });

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof SupplierError) return e.code;
    throw e;
  }
  return 'NO_ERROR';
}

describe('SupplierBudget', () => {
  it('pauses between calls (1 s default), not before the first', async () => {
    const { budget, waits, attempts } = setup();
    await budget.run('GET model', attempts('a'));
    await budget.run('POST model', attempts('b'));
    await budget.run('POST model', attempts('c'));
    expect(waits).toEqual([1000, 1000]);
    expect(budget.stats.total).toBe(3);
    expect(budget.stats.by_endpoint['POST model'].n).toBe(2);
    expect(budget.stats.bytes).toBe(300);
    expect(budget.stats.by_endpoint['GET model'].ms_max).toBe(10);
  });

  it('waits only for what is left of the pause', async () => {
    let now = 0;
    const waits: number[] = [];
    const budget = new SupplierBudget({
      pauseMs: 1000,
      now: () => now,
      sleep: (ms) => {
        waits.push(ms);
        now += ms;
        return Promise.resolve();
      },
    });
    const ok = () => Promise.resolve({ value: 1, bytes: 0 });
    await budget.run('a', ok);
    now += 400;
    await budget.run('a', ok);
    now += 5000;
    await budget.run('a', ok);
    expect(waits).toEqual([600]);
  });

  it('clamps the pause setting to 250 ms .. 10 s', () => {
    expect(clampPause(undefined)).toBe(1000);
    expect(clampPause(10)).toBe(250);
    expect(clampPause(60_000)).toBe(10_000);
    expect(clampPause(1500)).toBe(1500);
  });

  it('retries a retryable failure up to 3 times with waits 2 s, 8 s, 30 s', async () => {
    const { budget, waits, attempts } = setup();
    const fn = attempts(unavailable(), unavailable(), unavailable(), 'ok');
    await expect(budget.run('POST model', fn)).resolves.toBe('ok');
    expect(fn).toHaveBeenCalledTimes(4);
    expect(waits).toEqual([2000, 8000, 30000]);
    expect(budget.stats).toMatchObject({ total: 4, retries: 3, failed: 3 });
  });

  it('gives up after the third retry with the last error', async () => {
    const { budget, attempts } = setup();
    const fn = attempts(unavailable());
    expect(await codeOf(budget.run('POST model', fn))).toBe(
      'SUPPLIER_UNAVAILABLE',
    );
    expect(fn).toHaveBeenCalledTimes(4);
  });

  it('never retries a rejected login', async () => {
    const { budget, attempts, waits } = setup();
    const rejected = errorForStatus('POST token', 400, {}, true);
    expect(rejected.code).toBe('SUPPLIER_AUTH_REJECTED');
    expect(rejected.retryable).toBe(false);
    expect(errorForStatus('POST token', 401, {}, true).retryable).toBe(false);
    const fn = attempts(rejected, 'never');
    expect(await codeOf(budget.run('POST token', fn))).toBe(
      'SUPPLIER_AUTH_REJECTED',
    );
    expect(fn).toHaveBeenCalledTimes(1);
    expect(waits).toEqual([]);
  });

  it('does not retry 403 or a data-call 401 (the connector asks for one new token)', async () => {
    const { budget, attempts } = setup();
    const forbidden = attempts(errorForStatus('GET model', 403, {}, false));
    expect(await codeOf(budget.run('GET model', forbidden))).toBe(
      'SUPPLIER_FORBIDDEN',
    );
    expect(forbidden).toHaveBeenCalledTimes(1);
    const expired = errorForStatus('GET model', 401, {}, false);
    expect(expired.unauthorized).toBe(true);
    const fn = attempts(expired);
    expect(await codeOf(budget.run('GET model', fn))).toBe(
      'SUPPLIER_AUTH_EXPIRED',
    );
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('obeys Retry-After when it is longer than the step', async () => {
    const { budget, waits, attempts } = setup();
    const limited = errorForStatus(
      'POST model',
      429,
      { 'retry-after': '45' },
      false,
    );
    expect(limited.code).toBe('SUPPLIER_RATE_LIMITED');
    await budget.run('POST model', attempts(limited, 'ok'));
    expect(waits).toEqual([45_000]);
  });

  it('fails with SUPPLIER_RATE_LIMITED when Retry-After is longer than 120 s', async () => {
    const { budget, attempts } = setup();
    const fn = attempts(
      errorForStatus('POST model', 429, { 'retry-after': '121' }, false),
    );
    expect(await codeOf(budget.run('POST model', fn))).toBe(
      'SUPPLIER_RATE_LIMITED',
    );
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('parses Retry-After as seconds or as a date', () => {
    expect(parseRetryAfter('30')).toBe(30_000);
    expect(parseRetryAfter(undefined)).toBeNull();
    expect(parseRetryAfter('soon')).toBeNull();
    const now = Date.parse('2026-12-09T10:00:00Z');
    expect(parseRetryAfter('Wed, 09 Dec 2026 10:01:00 GMT', now)).toBe(60_000);
    expect(parseRetryAfter('Wed, 09 Dec 2026 09:00:00 GMT', now)).toBe(0);
  });

  it('retries a non-JSON answer once only', async () => {
    const { budget, attempts } = setup();
    const notJson = () =>
      new SupplierError('SUPPLIER_NOT_JSON', 'not JSON', {
        retryable: true,
        maxRetries: 1,
      });
    const fn = attempts(notJson(), notJson(), 'never');
    expect(await codeOf(budget.run('POST model', fn))).toBe(
      'SUPPLIER_NOT_JSON',
    );
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('stops the run after 5 failed calls in a row', async () => {
    const { budget, attempts } = setup();
    const forbidden = () => errorForStatus('GET model', 403, {}, false);
    for (let i = 0; i < 4; i++) {
      expect(await codeOf(budget.run('GET model', attempts(forbidden())))).toBe(
        'SUPPLIER_FORBIDDEN',
      );
    }
    expect(await codeOf(budget.run('GET model', attempts(forbidden())))).toBe(
      'SUPPLIER_BUDGET_EXCEEDED',
    );
  });

  it('resets the failure streak on a success', async () => {
    const { budget, attempts } = setup();
    const forbidden = () => errorForStatus('GET model', 403, {}, false);
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 4; i++) {
        await codeOf(budget.run('GET model', attempts(forbidden())));
      }
      await budget.run('GET model', attempts('ok'));
    }
    expect(budget.stats.failed).toBe(12);
  });

  it('enforces the hard cap of calls per run, counting every attempt', async () => {
    const { budget, attempts } = setup({ maxCalls: 5 });
    await budget.run('a', attempts(unavailable(), 'ok')); // 2 calls
    await budget.run('a', attempts('ok')); // 3
    await budget.run('a', attempts(unavailable(), 'ok')); // 5
    const fn = attempts('never');
    expect(await codeOf(budget.run('a', fn))).toBe('SUPPLIER_BUDGET_EXCEEDED');
    expect(fn).not.toHaveBeenCalled();
    expect(budget.stats.total).toBe(5);
  });

  it('defaults to 400 calls per run', async () => {
    const { budget, attempts } = setup({
      stats: {
        total: 400,
        retries: 0,
        failed: 0,
        rate_limited: 0,
        bytes: 0,
        ms_total: 0,
        by_endpoint: {},
      },
    });
    expect(await codeOf(budget.run('a', attempts('x')))).toBe(
      'SUPPLIER_BUDGET_EXCEEDED',
    );
  });

  it('continues the counters of an earlier attempt of the run', async () => {
    const stats = {
      total: 7,
      retries: 1,
      failed: 1,
      rate_limited: 0,
      bytes: 10,
      ms_total: 5,
      by_endpoint: { a: { n: 7, ms_max: 3, bytes_max: 2 } },
    };
    const { budget, attempts } = setup({ stats });
    await budget.run('a', attempts('ok'));
    expect(stats.total).toBe(8);
    expect(stats.by_endpoint.a.n).toBe(8);
  });

  it('refuses a second call started in parallel', async () => {
    const { budget } = setup();
    let release: () => void = () => undefined;
    const first = budget.run(
      'a',
      () =>
        new Promise<{ value: number; bytes: number }>((resolve) => {
          release = () => resolve({ value: 1, bytes: 0 });
        }),
    );
    expect(
      await codeOf(
        budget.run('a', () => Promise.resolve({ value: 2, bytes: 0 })),
      ),
    ).toBe('SUPPLIER_BUDGET_EXCEEDED');
    release();
    await expect(first).resolves.toBe(1);
  });

  it('stops before a call and during a wait when the run is cancelled', async () => {
    const abort = new AbortController();
    const { budget, attempts } = setup({ signal: abort.signal });
    await budget.run('a', attempts('ok'));
    abort.abort('shutdown');
    const fn = attempts('never');
    try {
      await budget.run('a', fn);
      throw new Error('expected a cancel');
    } catch (e) {
      expect((e as SupplierError).code).toBe('SUPPLIER_CANCELLED');
      expect((e as SupplierError).shutdown).toBe(true);
    }
    expect(fn).not.toHaveBeenCalled();
  });

  it('lets an unexpected (non-supplier) error through untouched', async () => {
    const { budget } = setup();
    await expect(
      budget.run('a', () => Promise.reject(new TypeError('bug'))),
    ).rejects.toBeInstanceOf(TypeError);
  });

  describe('a 500 the supplier documents as "wrong request"', () => {
    const wrongRequest = () =>
      errorForStatus('GET catalog', 500, {}, false, 8_000);

    it('is retried once only, after 8 s', async () => {
      const { budget, waits, attempts } = setup();
      const fn = attempts(wrongRequest());
      expect(await codeOf(budget.run('GET catalog', fn))).toBe(
        'SUPPLIER_UNAVAILABLE',
      );
      expect(fn).toHaveBeenCalledTimes(2);
      expect(waits).toEqual([8000]);
      expect(budget.stats).toMatchObject({ total: 2, retries: 1, failed: 2 });
    });

    it('succeeds when the single retry answers', async () => {
      const { budget, waits, attempts } = setup();
      const fn = attempts(wrongRequest(), 'ok');
      await expect(budget.run('GET catalog', fn)).resolves.toBe('ok');
      expect(fn).toHaveBeenCalledTimes(2);
      expect(waits).toEqual([8000]);
    });

    it('still obeys a longer Retry-After', async () => {
      const { budget, waits, attempts } = setup();
      const fn = attempts(
        errorForStatus(
          'GET catalog',
          500,
          { 'retry-after': '20' },
          false,
          8_000,
        ),
        'ok',
      );
      await budget.run('GET catalog', fn);
      expect(waits).toEqual([20000]);
    });

    it('does not change a 500 without the rule, nor 502 / 503 / 504 with it', () => {
      const plain = errorForStatus('x', 500, {}, false);
      expect(plain.retryable).toBe(true);
      expect(plain.maxRetries).toBeUndefined();
      expect(plain.retryWaitMs).toBe(0);
      const marked = wrongRequest();
      expect(marked).toMatchObject({
        code: 'SUPPLIER_UNAVAILABLE',
        retryable: true,
        maxRetries: 1,
        retryWaitMs: 8000,
      });
      for (const status of [502, 503, 504, 408]) {
        const e = errorForStatus('x', status, {}, false, 8_000);
        expect(e.retryable).toBe(true);
        expect(e.maxRetries).toBeUndefined();
        expect(e.retryWaitMs).toBe(0);
      }
      // A 400 is never retried, on a data call or on the login.
      expect(errorForStatus('x', 400, {}, false, 8_000).retryable).toBe(false);
      const login = errorForStatus('POST login', 400, {}, true, 8_000);
      expect(login.code).toBe('SUPPLIER_AUTH_REJECTED');
      expect(login.retryable).toBe(false);
      // A 500 on the login call follows the same once-only rule.
      expect(
        errorForStatus('POST login', 500, {}, true, 8_000).maxRetries,
      ).toBe(1);
    });
  });
});
