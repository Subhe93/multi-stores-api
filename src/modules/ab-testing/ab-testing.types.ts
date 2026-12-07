import type { AbCodeWarning, AbVariant } from '@multi-stores/core/ab-testing';

export type AbStatus = 'DRAFT' | 'RUNNING' | 'PAUSED' | 'ENDED';
export type AbGoal = 'add_to_cart';

/** Who acts (audit log). */
export interface AbActor {
  id: string;
  email: string;
  role: 'ADMIN' | 'CREATOR';
}

/** The step-up moments of an owner's authoring call (M181b). */
export type AbConfirmPurpose = 'js' | 'start';

/**
 * Narrows an authoring call to a store owner (M181b): only experiments of
 * `storeId` exist for the caller, and `confirm` (the owner's step-up) runs
 * after every check passed and right before the write that saves new JS or
 * starts the experiment. An admin call carries no scope.
 */
export interface AbOwnerScope {
  storeId: string;
  confirm?: (purpose: AbConfirmPurpose) => Promise<void>;
}

/** The owner's store and what they may do there. */
export interface AbOwnerAccess {
  storeId: string;
  storeType: string;
  /** True on an INDEPENDENT store: the owner authors experiments. */
  canManage: boolean;
  app: { available: boolean; enabled: boolean };
}

/** A product of an experiment by the id cart lines use. */
export interface AbProductTarget {
  kind: 'product' | 'custom_product';
  id: string;
}

export interface AbProductRef extends AbProductTarget {
  title: string;
  slug: string | null;
  image_url: string | null;
  status: string;
}

export interface AbExperimentSummary {
  id: string;
  store_id: string;
  store_name: string;
  store_slug: string;
  name: string;
  status: AbStatus;
  split_b: number;
  goal: AbGoal;
  products_count: number;
  started_at: Date | null;
  paused_at: Date | null;
  ended_at: Date | null;
  days_running: number;
  visitors: { A: number; B: number };
  created_at: Date;
  updated_at: Date;
}

export interface AbExperimentDetail extends AbExperimentSummary {
  /** Real public host (no scheme) or null = platform subdomain. */
  store_public_host: string | null;
  notes: string | null;
  css: string;
  js: string;
  css_bytes: number;
  js_bytes: number;
  targets: string[];
  code_warnings: AbCodeWarning[];
  code_changed_at: Date | null;
  products: AbProductRef[];
  ended_by_role: 'ADMIN' | 'CREATOR' | null;
  app: { available: boolean; enabled: boolean };
  settings: { require_consent: boolean };
  /**
   * Admin answers, and the answers to an owner who authors (INDEPENDENT
   * store, M181b). Absent for the owner of a MARKETPLACE store.
   */
  preview_token?: string;
}

export interface AbExperimentsPage {
  items: AbExperimentSummary[];
  total: number;
  page: number;
  limit: number;
}

/** The public experiment payload of one product page. */
export interface AbStorefrontPayload {
  v: 1;
  id: string;
  product_id: string;
  split_b: number;
  css: string;
  js: string;
  targets: string[];
  consent: 'none' | 'analytics';
  consent_pv: number;
  preview?: true;
}

export interface AbVariantTotals {
  visitors: number;
  add_to_cart: number;
  checkout_started: number;
  orders: number;
  revenue: number;
  add_to_cart_rate: number | null;
}

export type AbResultWarning =
  | { code: 'target_missing'; variant: AbVariant; count: number }
  | { code: 'js_errors'; count: number }
  | { code: 'template_changed'; at: Date }
  | { code: 'code_changed'; at: Date }
  | { code: 'app_off' }
  | { code: 'capped'; day: string }
  | { code: 'no_template' };

export interface AbResults {
  experiment: AbExperimentSummary;
  currency: string;
  goal: AbGoal;
  thresholds: { min_days: number; min_visitors_per_variant: number };
  days_running: number;
  variants: { A: AbVariantTotals; B: AbVariantTotals };
  enough_data: boolean;
  not_enough_reasons: Array<'days' | 'sample'>;
  probability_b_beats_a: number | null;
  daily: Array<{
    day: string;
    variant: AbVariant;
    visitors: number;
    add_to_cart: number;
    checkout_started: number;
    orders: number;
    revenue: number;
  }>;
  warnings: AbResultWarning[];
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whole days from the first start to the end (or now); 0 before a start. */
export function abDaysRunning(
  startedAt: Date | null,
  endedAt: Date | null,
  now: Date,
): number {
  if (!startedAt) return 0;
  const end = endedAt ?? now;
  return Math.max(
    0,
    Math.floor((end.getTime() - startedAt.getTime()) / DAY_MS),
  );
}

/** The UTC day of a moment as the `@db.Date` value Prisma stores. */
export function abUtcDay(at: Date): Date {
  return new Date(
    Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()),
  );
}

/**
 * Runs `fn`, and once more when it fails on a unique violation (P2002). For
 * a transaction that creates a counter row on demand: two first events of
 * one (experiment, variant, day) can both try the insert; the loser rolls
 * back as a whole and finds the row on its second run.
 */
export async function abRetryUnique<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code !== 'P2002') throw err;
    return fn();
  }
}

/** `YYYY-MM-DD` of a stored day. */
export function abDayKey(day: Date): string {
  return day.toISOString().slice(0, 10);
}
