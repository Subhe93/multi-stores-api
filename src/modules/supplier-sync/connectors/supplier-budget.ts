import {
  DEFAULT_PAUSE_MS,
  MAX_CALLS_PER_RUN,
  MAX_FAILURE_STREAK,
  MAX_PAUSE_MS,
  MAX_RETRY_AFTER_MS,
  MIN_PAUSE_MS,
  RETRY_WAITS_MS,
} from '../supplier-sync.constants';
import { SupplierError } from './supplier-errors';

/**
 * Call budget toward the supplier (plan 3.4, design 2.2), enforced in one
 * place and owned by one run:
 *  - one call at a time (calls are awaited in sequence by the runner);
 *  - a pause between calls (1 s default, 250 ms to 10 s);
 *  - at most 3 retries per call (waits 2 s, 8 s, 30 s), only for errors
 *    marked retryable (network errors, 408, 429, 5xx, a non-JSON body once);
 *    an error may lower the number of retries and raise the wait (a 500 the
 *    supplier documents as "wrong request" is retried once, after 8 s);
 *  - Retry-After obeyed; longer than 120 s fails the run;
 *  - 5 failed calls in a row fail the run;
 *  - a hard cap of calls per run (every attempt counts).
 * A rejected login (400 / 401 of the token call) is not retryable, so it is
 * never tried twice. A 429 / 5xx of the token call is retried like any call.
 */

export interface EndpointStats {
  n: number;
  ms_max: number;
  bytes_max: number;
}

export interface CallStats {
  total: number;
  retries: number;
  failed: number;
  bytes: number;
  ms_total: number;
  by_endpoint: Record<string, EndpointStats>;
  /**
   * Answers that signalled a rate limit (429, SUPPLIER_RATE_LIMITED or a
   * Retry-After header) (PHASE4-DESIGN 11.3). Stats stored before phase 4
   * do not have it: read it with `?? 0`.
   */
  rate_limited: number;
  /**
   * Names and numeric values of limit-like answer headers the run saw
   * (`retry-after`, `ratelimit-*`, `x-ratelimit-*`, `x-rate-limit-*`), the
   * largest value per name. Report facts only; absent until one is seen.
   */
  limit_headers?: Record<string, number>;
}

export function emptyCallStats(): CallStats {
  return {
    total: 0,
    retries: 0,
    failed: 0,
    bytes: 0,
    ms_total: 0,
    by_endpoint: {},
    rate_limited: 0,
  };
}

/** True when a supplier error is a rate-limit signal. */
export function isRateLimitSignal(e: SupplierError): boolean {
  return (
    e.code === 'SUPPLIER_RATE_LIMITED' ||
    e.status === 429 ||
    e.retryAfterMs !== null
  );
}

/**
 * The pause of a scheduled run at a throttle level (PHASE4-DESIGN 11.3):
 * `pause_ms x 2^level`, capped at the largest pause (10 s). Level 0 and
 * manual runs keep the setting.
 */
export function throttledPause(pauseMs: number | undefined, level: number): number {
  const base = clampPause(pauseMs);
  const l = Number.isFinite(level) ? Math.max(0, Math.min(3, Math.floor(level))) : 0;
  return clampPause(base * 2 ** l);
}

export interface BudgetOptions {
  pauseMs?: number;
  maxCalls?: number;
  maxRetries?: number;
  retryWaitsMs?: readonly number[];
  maxFailureStreak?: number;
  maxRetryAfterMs?: number;
  /** Counters of an earlier attempt of the same run (resume). */
  stats?: CallStats;
  /** Cancel / shutdown: checked before every attempt and during waits. */
  signal?: AbortSignal;
  /** Injected in specs. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface BudgetedResult<T> {
  value: T;
  bytes: number;
}

const realSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

export function clampPause(ms: number | undefined): number {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return DEFAULT_PAUSE_MS;
  return Math.min(MAX_PAUSE_MS, Math.max(MIN_PAUSE_MS, Math.round(ms)));
}

export class SupplierBudget {
  readonly stats: CallStats;
  private readonly pauseMs: number;
  private readonly maxCalls: number;
  private readonly maxRetries: number;
  private readonly retryWaitsMs: readonly number[];
  private readonly maxFailureStreak: number;
  private readonly maxRetryAfterMs: number;
  private readonly signal?: AbortSignal;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private failureStreak = 0;
  private lastCallEnd: number | null = null;
  private busy = false;

  constructor(opts: BudgetOptions = {}) {
    this.pauseMs = clampPause(opts.pauseMs);
    this.maxCalls = opts.maxCalls ?? MAX_CALLS_PER_RUN;
    this.maxRetries = opts.maxRetries ?? RETRY_WAITS_MS.length;
    this.retryWaitsMs = opts.retryWaitsMs ?? RETRY_WAITS_MS;
    this.maxFailureStreak = opts.maxFailureStreak ?? MAX_FAILURE_STREAK;
    this.maxRetryAfterMs = opts.maxRetryAfterMs ?? MAX_RETRY_AFTER_MS;
    this.stats = opts.stats ?? emptyCallStats();
    this.signal = opts.signal;
    this.sleep = opts.sleep ?? realSleep;
    this.now = opts.now ?? Date.now;
  }

  private assertNotStopped(): void {
    if (this.signal?.aborted) {
      throw new SupplierError('SUPPLIER_CANCELLED', 'the run was stopped', {
        shutdown: this.signal.reason === 'shutdown',
      });
    }
  }

  /**
   * Waits, but returns at once on a cancel / shutdown: a long Retry-After
   * (up to 120 s) must not outlive the stop signal.
   */
  private async wait(ms: number): Promise<void> {
    const signal = this.signal;
    if (ms > 0 && !signal?.aborted) {
      if (!signal) {
        await this.sleep(ms);
      } else {
        let onAbort: (() => void) | undefined;
        const aborted = new Promise<void>((resolve) => {
          onAbort = resolve;
          signal.addEventListener('abort', onAbort, { once: true });
        });
        try {
          await Promise.race([this.sleep(ms), aborted]);
        } finally {
          if (onAbort) signal.removeEventListener('abort', onAbort);
        }
      }
    }
    this.assertNotStopped();
  }

  /**
   * One logical call: `attempt` is run up to 1 + retries times. It throws a
   * SupplierError on failure; `retryable` decides whether another attempt
   * is made.
   */
  async run<T>(
    endpoint: string,
    attempt: () => Promise<BudgetedResult<T>>,
  ): Promise<T> {
    if (this.busy) {
      // One call at a time per connection: a programming error otherwise.
      throw new SupplierError(
        'SUPPLIER_BUDGET_EXCEEDED',
        'a second supplier call was started in parallel',
      );
    }
    this.busy = true;
    try {
      let extraWait = 0;
      for (let tries = 0; ; tries++) {
        this.assertNotStopped();
        if (this.stats.total >= this.maxCalls) {
          throw new SupplierError(
            'SUPPLIER_BUDGET_EXCEEDED',
            `call cap of ${this.maxCalls} per run reached`,
          );
        }
        if (this.lastCallEnd !== null) {
          const since = this.now() - this.lastCallEnd;
          await this.wait(Math.max(this.pauseMs - since, extraWait));
        }
        const ep = (this.stats.by_endpoint[endpoint] ??= {
          n: 0,
          ms_max: 0,
          bytes_max: 0,
        });
        this.stats.total += 1;
        ep.n += 1;
        const t0 = this.now();
        try {
          const out = await attempt();
          const ms = this.now() - t0;
          this.lastCallEnd = this.now();
          this.stats.ms_total += ms;
          this.stats.bytes += out.bytes;
          ep.ms_max = Math.max(ep.ms_max, ms);
          ep.bytes_max = Math.max(ep.bytes_max, out.bytes);
          this.failureStreak = 0;
          return out.value;
        } catch (e) {
          const ms = this.now() - t0;
          this.lastCallEnd = this.now();
          this.stats.ms_total += ms;
          ep.ms_max = Math.max(ep.ms_max, ms);
          if (!(e instanceof SupplierError)) throw e;
          if (e.code === 'SUPPLIER_CANCELLED') throw e;
          this.stats.failed += 1;
          if (isRateLimitSignal(e)) {
            this.stats.rate_limited = (this.stats.rate_limited ?? 0) + 1;
          }
          this.failureStreak += 1;
          if (this.failureStreak >= this.maxFailureStreak) {
            throw new SupplierError(
              'SUPPLIER_BUDGET_EXCEEDED',
              `${this.maxFailureStreak} failed supplier calls in a row (last: ${e.code})`,
            );
          }
          const limit = Math.min(
            this.maxRetries,
            e.maxRetries ?? this.maxRetries,
          );
          if (!e.retryable || tries >= limit) throw e;
          if (
            e.retryAfterMs !== null &&
            e.retryAfterMs > this.maxRetryAfterMs
          ) {
            throw new SupplierError(
              'SUPPLIER_RATE_LIMITED',
              `${endpoint}: Retry-After of ${Math.round(e.retryAfterMs / 1000)} s is too long`,
              { status: e.status },
            );
          }
          const step =
            this.retryWaitsMs[Math.min(tries, this.retryWaitsMs.length - 1)] ??
            0;
          extraWait = Math.max(step, e.retryWaitMs, e.retryAfterMs ?? 0);
          this.stats.retries += 1;
        }
      }
    } finally {
      this.busy = false;
    }
  }
}
