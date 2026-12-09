// Whether a finished read may mark the ledger rows it did not see as
// MISSING. Pure. A MISSING mark is what later phases archive products on,
// so one short or odd supplier answer must never produce it: the sweep runs
// only after a read that is whole and comparable with the read before it.

/** The settings a run was queued with (kept in its options). */
export interface RunSettings {
  environment: string;
  brand: string;
  price_base: string;
  price_tier: string;
}

export type SweepSkipReason =
  /** The run read a part of the list only. */
  | 'model_limit'
  /** The supplier's model id list was empty. */
  | 'empty_list'
  /** Too many listed models came back without a catalogue row. */
  | 'not_returned'
  /** Environment, brand or outlet choice differ from the last whole read. */
  | 'settings_changed'
  /** The list is much shorter than at the last whole read. */
  | 'short_list';

export type SweepDecision =
  | { sweep: true; reason: null }
  | { sweep: false; reason: SweepSkipReason };

export interface SweepInput {
  modelLimit: number | null;
  listed: number;
  notReturned: number;
  current: { environment: string; brand: string; outlet: string };
  /**
   * The last SUCCEEDED run of the connection without a model limit; null
   * when there is none. A field is null when that run did not record it.
   */
  previous: {
    environment: string | null;
    brand: string | null;
    outlet: string | null;
    listed: number;
  } | null;
}

/**
 * Listed models without a row tolerated before the sweep is skipped: a
 * share of the list, and never fewer than a handful (a small list with one
 * dead id must not block the sweep for good).
 */
export const SWEEP_NOT_RETURNED_MAX_SHARE = 0.02;
export const SWEEP_NOT_RETURNED_MIN = 3;
/** Share of the last whole read's list below which a list is "short". */
export const SWEEP_MIN_LIST_SHARE = 0.8;

export function decideMissingSweep(input: SweepInput): SweepDecision {
  const skip = (reason: SweepSkipReason): SweepDecision => ({
    sweep: false,
    reason,
  });
  if (input.modelLimit !== null) return skip('model_limit');
  if (input.listed <= 0) return skip('empty_list');
  if (
    input.notReturned >
    Math.max(
      SWEEP_NOT_RETURNED_MIN,
      input.listed * SWEEP_NOT_RETURNED_MAX_SHARE,
    )
  ) {
    return skip('not_returned');
  }
  const prev = input.previous;
  if (prev === null) return { sweep: true, reason: null };
  if (
    prev.environment !== input.current.environment ||
    prev.brand !== input.current.brand ||
    prev.outlet !== input.current.outlet
  ) {
    // The first whole read after a change only records the new state; the
    // next one, comparable with it, sweeps.
    return skip('settings_changed');
  }
  if (input.listed < prev.listed * SWEEP_MIN_LIST_SHARE) {
    return skip('short_list');
  }
  return { sweep: true, reason: null };
}

/** The settings stored in a run's options, null when it recorded none. */
export function storedRunSettings(rawOptions: unknown): RunSettings | null {
  if (!rawOptions || typeof rawOptions !== 'object') return null;
  const q = (rawOptions as Record<string, unknown>).queued;
  if (!q || typeof q !== 'object' || Array.isArray(q)) return null;
  const o = q as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === 'string' ? v : null);
  const environment = text(o.environment);
  const brand = text(o.brand);
  if (environment === null || brand === null) return null;
  return {
    environment,
    brand,
    price_base: text(o.price_base) ?? '',
    price_tier: text(o.price_tier) ?? '',
  };
}
