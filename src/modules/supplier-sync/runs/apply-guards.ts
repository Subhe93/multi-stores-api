import {
  APPLY_ISSUE_LEVEL,
  GUARD_DEACTIVATION_SHARE,
  GUARD_MIN_IMPORTED,
  GUARD_SHORT_LIST_SHARE,
  type ApplyGuardCode,
} from '../apply/apply.constants';
import type { GuardInput, GuardResult, PlanIssue } from '../apply/apply.types';

// Guards of an apply (PHASE2-DESIGN 9.3 and section 21, R1 / R2). Pure: no
// database, no clock. A blocking guard stops an apply before its first shop
// write and makes the API refuse an apply on a dry run's preview.
//
// Two moments:
//   'before_plan'  what can be judged without planning a model (the store,
//                  the app, the read the run writes from);
//   'after_plan'   the same, plus the guards over the counts of the plan.

export type GuardPhase = 'before_plan' | 'after_plan';

/** Sweep results of a read that is whole and may feed shop tables. */
export const QUALIFYING_SWEEPS: readonly string[] = [
  'done',
  'settings_changed',
];

/** What is known about the read (the run) a ledger was last filled by. */
export interface ReadFacts {
  /** The run ended SUCCEEDED (or is the run that is executing, after its fetch). */
  succeeded: boolean;
  /** No model limit: the whole model id list was read. */
  whole: boolean;
  /** stats.missing_sweep of the read. */
  sweep: string;
  /** Distinct model ids of its list. */
  listed: number;
  /** Environment the read was made in. */
  environment: string | null;
}

/**
 * A read stage B may write from (R2): a finished whole read with a model
 * list, whose MISSING sweep either ran or was left out only because the
 * settings differ from the read before it (the first read after a change is
 * whole and valid; it marks nothing missing). A short list, an empty list,
 * too many models without a row and a read with a model limit never qualify.
 */
export function readQualifies(read: ReadFacts | null): boolean {
  return (
    read !== null &&
    read.succeeded &&
    read.whole &&
    read.listed > 0 &&
    QUALIFYING_SWEEPS.includes(read.sweep)
  );
}

/**
 * Whether the run may archive products of models the supplier no longer
 * lists (R1). Everything must hold: the read qualifies and finished its
 * MISSING sweep, the whole read before it finished its sweep too (so a
 * counter of two was reached by two swept reads), both are production data,
 * and the list is not under half of the one before.
 */
export function archiveAllowed(input: {
  read: ReadFacts | null;
  previous: ReadFacts | null;
  writeEnvironments: string[];
}): boolean {
  const { read, previous } = input;
  if (!readQualifies(read) || read === null || read.sweep !== 'done') {
    return false;
  }
  if (previous === null || !previous.whole || previous.sweep !== 'done') {
    return false;
  }
  const production = (env: string | null) =>
    env !== null && input.writeEnvironments.includes(env);
  if (!production(read.environment) || !production(previous.environment)) {
    return false;
  }
  return !isShortList(read.listed, previous.listed);
}

/** The list is under half of the list of the whole read before it. */
export function isShortList(
  listed: number | null,
  listedBefore: number | null,
): boolean {
  return (
    listed !== null &&
    listedBefore !== null &&
    listedBefore > 0 &&
    listed < listedBefore * GUARD_SHORT_LIST_SHARE
  );
}

/** Exact share; zero when there is nothing to compare with. */
const share = (part: number, whole: number): number =>
  whole > 0 ? part / whole : 0;
/** A share as shown in a report (four places). */
const shown = (value: number): number => Math.round(value * 10_000) / 10_000;

/**
 * Every guard of the phase, in a fixed order, blocking or not: a preview
 * shows them all. Counts and shares only, never a price.
 */
export function evaluateGuards(
  input: GuardInput,
  phase: GuardPhase,
): GuardResult[] {
  const out: GuardResult[] = [
    {
      code: 'GUARD_STORE_UNREADABLE',
      blocking: !input.store_readable,
      detail: { store_readable: input.store_readable },
    },
    {
      code: 'GUARD_APP_OFF',
      blocking: !input.app_on,
      detail: { app_on: input.app_on },
    },
    {
      code: 'GUARD_ENV_DEVELOPMENT',
      blocking: !input.write_environments.includes(input.environment),
      detail: { environment: input.environment },
    },
    {
      code: 'GUARD_LEDGER_UNQUALIFIED',
      blocking: !input.ledger_qualified,
      detail: { ledger_qualified: input.ledger_qualified },
    },
    {
      code: 'GUARD_SHORT_LIST',
      blocking: isShortList(input.listed, input.listed_before),
      detail: {
        listed: input.listed,
        listed_before: input.listed_before,
        min_share: GUARD_SHORT_LIST_SHARE,
      },
    },
  ];
  if (phase === 'before_plan') return out;

  const { counts } = input;
  const judged = input.imported_models >= GUARD_MIN_IMPORTED;
  const modelShare = share(counts.models.ARCHIVE, input.imported_models);
  const variantShare = share(
    counts.variants.deactivate,
    input.imported_active_variants,
  );
  out.push({
    code: 'GUARD_DEACTIVATION_SHARE',
    blocking:
      judged &&
      (modelShare > GUARD_DEACTIVATION_SHARE ||
        variantShare > GUARD_DEACTIVATION_SHARE),
    detail: {
      judged,
      imported_models: input.imported_models,
      archive: counts.models.ARCHIVE,
      model_share: shown(modelShare),
      imported_active_variants: input.imported_active_variants,
      deactivate: counts.variants.deactivate,
      variant_share: shown(variantShare),
      max_share: GUARD_DEACTIVATION_SHARE,
    },
  });
  out.push({
    code: 'GUARD_EMPTY_LEDGER',
    blocking: input.ledger_models === 0 && counts.models.CREATE === 0,
    detail: {
      ledger_models: input.ledger_models,
      create: counts.models.CREATE,
    },
  });
  return out;
}

export const blockingGuards = (guards: GuardResult[]): GuardResult[] =>
  guards.filter((g) => g.blocking);

/** Fixed texts: what stopped the run. No value of a row, no amount. */
const GUARD_TEXT: Readonly<Record<ApplyGuardCode, string>> = {
  GUARD_DEACTIVATION_SHARE:
    'the run would archive or switch off more than a tenth of what is imported; nothing was written',
  GUARD_EMPTY_LEDGER:
    'the ledger holds no model this run may write from; nothing was written',
  GUARD_STORE_UNREADABLE:
    "the store's creator, primary language or the platform category of the import could not be read; nothing was written",
  GUARD_APP_OFF:
    'the supplier sync app is not in effect for this store; nothing was written',
  GUARD_SHORT_LIST:
    "the supplier's model list is under half of the list of the read before it; nothing was written",
  GUARD_ENV_DEVELOPMENT:
    "the ledger was filled from the supplier's test system; it never feeds shop products",
  GUARD_LEDGER_UNQUALIFIED:
    'the ledger was not filled by one whole, finished read of the supplier; nothing was written',
};

export const guardText = (code: ApplyGuardCode): string => GUARD_TEXT[code];

/** The issue row of a blocking guard. */
export function guardIssue(guard: GuardResult): PlanIssue {
  return {
    level: APPLY_ISSUE_LEVEL[guard.code],
    code: guard.code,
    ref: null,
    message: GUARD_TEXT[guard.code],
  };
}

/** `error` of a run a guard stopped: the code, then the fixed text. */
export const guardError = (guard: GuardResult): string =>
  `${guard.code}: ${GUARD_TEXT[guard.code]}`;
