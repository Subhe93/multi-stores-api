import {
  HOLLOW_MIN_BATCHES,
  HOLLOW_SHARE,
  LIST_STOP_MIN_BASELINE,
  LIST_STOP_SHARE,
  type ListStopCode,
} from '../schedule/schedule.types';

// The fetch-side stops of a catalogue read (plans/namez-business/
// PHASE4-DESIGN.md, 9): a model id list that is empty, or under half of the
// last whole read, stops the run right after the list call, before the price
// list and the first catalogue call, before any ledger row of the list is
// written. A second, smaller stop in the catalogue stage catches a list that
// is plausible while the catalogue call answers nothing. Pure.

export interface ListStopInput {
  /** Distinct model ids of the list. */
  listed: number;
  /** The run reads a part of the list by choice (model limit). */
  model_limit: number | null;
  /** The run writes an allowlist of models only. */
  allowlist: boolean;
  /** The owner confirmed a really shorter catalogue (manual runs only). */
  accept_short_list: boolean;
  /** What this run reads. */
  current: { environment: string; brand: string; outlet: string };
  /** The last whole successful read of the connection; null when none. */
  previous: {
    environment: string | null;
    brand: string | null;
    outlet: string | null;
    listed: number;
  } | null;
}

export type ListStopDecision =
  | { stop: false; reason: string }
  | { stop: true; code: ListStopCode; listed: number; baseline: number | null };

export function decideListStop(input: ListStopInput): ListStopDecision {
  if (input.model_limit !== null) return { stop: false, reason: 'model_limit' };
  if (input.allowlist) return { stop: false, reason: 'allowlist' };
  if (input.listed <= 0) {
    // An empty list is never a real catalogue, confirmed or not.
    return { stop: true, code: 'SUPPLIER_LIST_EMPTY', listed: 0, baseline: null };
  }
  if (input.accept_short_list) return { stop: false, reason: 'accepted' };
  const prev = input.previous;
  if (!prev) return { stop: false, reason: 'no_baseline' };
  if (
    prev.environment !== input.current.environment ||
    prev.brand !== input.current.brand ||
    prev.outlet !== input.current.outlet
  ) {
    return { stop: false, reason: 'settings_changed' };
  }
  if (prev.listed < LIST_STOP_MIN_BASELINE) {
    return { stop: false, reason: 'small_baseline' };
  }
  if (input.listed < prev.listed * LIST_STOP_SHARE) {
    return {
      stop: true,
      code: 'SUPPLIER_LIST_SHORT',
      listed: input.listed,
      baseline: prev.listed,
    };
  }
  return { stop: false, reason: 'ok' };
}

/**
 * The hollow-catalogue stop: after at least four catalogue batches, more
 * than half of the ids asked so far came back without a row.
 */
export function isHollowCatalog(input: {
  batches_done: number;
  asked: number;
  not_returned: number;
}): boolean {
  if (input.batches_done < HOLLOW_MIN_BATCHES || input.asked <= 0) return false;
  return input.not_returned > input.asked * HOLLOW_SHARE;
}

/** Ends a read with a fetch-side stop code (the run ends FAILED with it). */
export class ListStopError extends Error {
  constructor(
    readonly code: ListStopCode,
    /** Counts only: never a supplier value. */
    readonly safeMessage: string,
  ) {
    super(`${code}: ${safeMessage}`);
    this.name = 'ListStopError';
  }
}

/** The safe text of a stop: the two counts, nothing else. */
export function listStopMessage(d: Extract<ListStopDecision, { stop: true }>): string {
  if (d.code === 'SUPPLIER_LIST_EMPTY') {
    return 'the supplier answered an empty model id list; nothing was written';
  }
  return `the model id list holds ${d.listed} models, under half of the ${d.baseline ?? 0} of the last whole read; nothing was written`;
}
