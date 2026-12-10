import { RUN_KIND_CATALOG } from '../supplier-sync.constants';
import { catalogTryAllowed } from './next-due';
import {
  LOGIN_ERROR_CODES,
  MAX_TRIES_PER_SLOT,
  NOT_OURS_ERROR_CODES,
  SINGLE_TRY_FROM_STREAK,
  SLOT_TRY_WAITS_MS,
  STOP_ERROR_CODES,
  STOP_ERROR_PREFIX,
  THROTTLE_LEVEL_MAX,
  THROTTLE_RELIEF_RUNS,
  TRANSIENT_ERROR_CODES,
  type OutcomeClass,
  type ScheduleKind,
  type ScheduleState,
} from './schedule.types';

// What one finished scheduled run does to its schedule row
// (plans/namez-business/PHASE4-DESIGN.md, sections 5.4, 11.3, 12). Pure: the
// recorder reads the row, calls `decideOutcome`, and writes the patch with a
// conditional update.

/** A run error code: `CODE: text` -> `CODE`. Null when there is none. */
export function errorCodeOf(error: string | null | undefined): string | null {
  if (typeof error !== 'string') return null;
  const m = /^([A-Z][A-Z0-9_]{1,47})(?::|$)/.exec(error.trim());
  return m ? m[1] : null;
}

/**
 * Codes the planner meets before any run exists. A run that is still active
 * when the slot comes is not the owner's fault: the slot closes without a
 * mail. The daily budget waits inside the slot (planner), never here.
 */
const PLANNER_NOT_OURS = ['SUPPLIER_RUN_ACTIVE', 'SUPPLIER_SCHEDULE_CAP'];

/**
 * Class of an error code (section 5.4). Every code is in exactly one class;
 * a code no list names is a stop (no new try in this slot, the slot is lost,
 * the next regular slot tries again), the safe default.
 */
export function classifyError(code: string | null): OutcomeClass {
  if (code === null) return 'transient';
  if ((NOT_OURS_ERROR_CODES as readonly string[]).includes(code)) return 'not_ours';
  if (PLANNER_NOT_OURS.includes(code)) return 'not_ours';
  if ((LOGIN_ERROR_CODES as readonly string[]).includes(code)) return 'login';
  if ((TRANSIENT_ERROR_CODES as readonly string[]).includes(code)) return 'transient';
  if ((STOP_ERROR_CODES as readonly string[]).includes(code)) return 'stop';
  if (code.startsWith(STOP_ERROR_PREFIX)) return 'stop';
  return 'stop';
}

/** The schedule row fields the decision reads. */
export interface OutcomeRow {
  kind: ScheduleKind;
  slot_tries: number;
  fail_streak: number;
  down_since: Date | null;
  mail_count: number;
  throttle_level: number;
  due_at: Date | null;
  state: ScheduleState;
}

export interface OutcomeInput {
  row: OutcomeRow;
  status: 'SUCCEEDED' | 'FAILED' | 'CANCELLED';
  error_code: string | null;
  /** The run carried `options.trigger === 'schedule'`. */
  scheduled: boolean;
  /** stats.calls.rate_limited of the run was above zero. */
  rate_limited: boolean;
  timezone: string;
  now: Date;
}

/** Columns of the schedule row to write (absent = unchanged). */
export interface OutcomePatch {
  slot_tries?: number;
  fail_streak?: number;
  down_since?: Date | null;
  last_failed_at?: Date;
  last_error_code?: string | null;
  mail_count?: number;
  last_mail_code?: string | null;
  throttle_level?: number;
  due_at?: Date;
  /** Keys to merge into `state` (undefined value = remove the key). */
  state?: Partial<Record<string, unknown>>;
  last_ok?: boolean;
}

export interface OutcomeDecision {
  result: 'ok' | 'retry' | 'lost' | 'closed';
  outcome_class: OutcomeClass | null;
  patch: OutcomePatch;
  /** The throttle level rose with this run (admin mail). */
  throttle_rose: boolean;
  /** The streak ended with this success and a mail was sent for it. */
  recovered_after_mail: boolean;
  /** Tries the slot had when it ended (for the mail). */
  tries: number;
}

/** Throttle bookkeeping of a scheduled run (section 11.3). */
function throttle(
  row: OutcomeRow,
  rateLimited: boolean,
  succeeded: boolean,
): { level: number; clean: number; rose: boolean } {
  const clean = row.state.clean_runs ?? 0;
  if (rateLimited) {
    const level = Math.min(THROTTLE_LEVEL_MAX, row.throttle_level + 1);
    return { level, clean: 0, rose: level > row.throttle_level };
  }
  if (!succeeded) return { level: row.throttle_level, clean, rose: false };
  const next = clean + 1;
  if (row.throttle_level > 0 && next >= THROTTLE_RELIEF_RUNS) {
    return { level: row.throttle_level - 1, clean: 0, rose: false };
  }
  return { level: row.throttle_level, clean: next, rose: false };
}

/**
 * The decision for one finished run. A manual run only moves the success
 * stamp (STOCK / CATALOG, done by the caller with `last_ok`); it never
 * touches the slot, the streak or the mail throttle.
 */
export function decideOutcome(input: OutcomeInput): OutcomeDecision {
  const { row, now } = input;
  const tries = Math.max(1, row.slot_tries);
  if (!input.scheduled) {
    return {
      result: input.status === 'SUCCEEDED' ? 'ok' : 'closed',
      outcome_class: null,
      patch: input.status === 'SUCCEEDED' ? { last_ok: true } : {},
      throttle_rose: false,
      recovered_after_mail: false,
      tries,
    };
  }
  const t = throttle(row, input.rate_limited, input.status === 'SUCCEEDED');
  const throttlePatch: OutcomePatch = {
    throttle_level: t.level,
    state: { clean_runs: t.clean },
  };

  if (input.status === 'SUCCEEDED') {
    const streak = row.fail_streak > 0 || row.down_since !== null;
    return {
      result: 'ok',
      outcome_class: null,
      patch: {
        ...throttlePatch,
        last_ok: true,
        slot_tries: 0,
        fail_streak: 0,
        down_since: null,
        last_error_code: null,
        mail_count: 0,
        last_mail_code: null,
        state: { ...throttlePatch.state, next_regular_at: undefined },
      },
      throttle_rose: t.rose,
      recovered_after_mail: streak && row.mail_count > 0,
      tries,
    };
  }

  const code =
    input.status === 'CANCELLED' ? 'CANCELLED' : (input.error_code ?? 'INTERNAL_ERROR');
  const cls = classifyError(code);
  if (cls === 'not_ours') {
    return {
      result: 'closed',
      outcome_class: cls,
      patch: {
        ...throttlePatch,
        slot_tries: 0,
        last_failed_at: now,
        last_error_code: code,
        state: { ...throttlePatch.state, next_regular_at: undefined },
      },
      throttle_rose: t.rose,
      recovered_after_mail: false,
      tries,
    };
  }

  if (cls === 'transient') {
    const single =
      row.fail_streak >= SINGLE_TRY_FROM_STREAK || t.level > 0;
    if (!single && tries < MAX_TRIES_PER_SLOT) {
      const wait = SLOT_TRY_WAITS_MS[Math.min(tries - 1, SLOT_TRY_WAITS_MS.length - 1)];
      const retryAt = new Date(now.getTime() + wait);
      const late =
        row.kind === RUN_KIND_CATALOG && !catalogTryAllowed(retryAt, input.timezone);
      // The next regular slot is already on the row (the planner set it when
      // it took the slot). A retry that would come after it is no retry.
      const regular = row.due_at;
      if (!late && (!regular || retryAt.getTime() < regular.getTime())) {
        return {
          result: 'retry',
          outcome_class: cls,
          patch: {
            ...throttlePatch,
            due_at: retryAt,
            last_failed_at: now,
            last_error_code: code,
            state: {
              ...throttlePatch.state,
              next_regular_at: regular ? regular.toISOString() : undefined,
            },
          },
          throttle_rose: t.rose,
          recovered_after_mail: false,
          tries,
        };
      }
    }
  }

  // The slot is lost: login refusals and stops at once, transient failures
  // after their tries.
  return {
    result: 'lost',
    outcome_class: cls,
    patch: {
      ...throttlePatch,
      slot_tries: 0,
      fail_streak: row.fail_streak + 1,
      down_since: row.down_since ?? now,
      last_failed_at: now,
      last_error_code: code,
      state: {
        ...throttlePatch.state,
        next_regular_at: undefined,
        last_lost_tries: tries,
      },
    },
    throttle_rose: t.rose,
    recovered_after_mail: false,
    tries,
  };
}

/** `state` merged with a patch; a key set to undefined is removed. */
export function mergeState(
  current: unknown,
  patch: Partial<Record<string, unknown>> | undefined,
): Record<string, unknown> {
  const base =
    current && typeof current === 'object' && !Array.isArray(current)
      ? { ...(current as Record<string, unknown>) }
      : {};
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (v === undefined) delete base[k];
    else base[k] = v;
  }
  return base;
}
