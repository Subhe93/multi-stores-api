import { APPLY_BATCH_MODELS } from '../apply/apply.constants';
import {
  DRY_RUN_MAX_AGE_MS,
  type IssueLevel,
} from '../supplier-sync.constants';
import type { RuleSet } from './pricing.types';

// Constants of the sale prices and of the REPRICE run
// (plans/namez-business/PHASE3-DESIGN.md). Money code: every threshold a
// rule, a guard or a validator compares with is named here, once.
//
// Privacy: no file of this folder except the price resolver names a private
// ledger column (the supplier's base, the account's cost, the price detail).
// The types and constants call those values `base`, `sale_base` and `cost`.

// -- States (section 11) ------------------------------------------------------

/** SupplierVariant.sale_state: the outcome of the last pricing of a variant. */
export const SALE_STATES = ['PRICED', 'HELD', 'UNPRICED', 'MANUAL'] as const;
export type SaleState = (typeof SALE_STATES)[number];

/** What a plan decides for a whole model (section 7.5, `counts.models`). */
export const MODEL_PRICE_ACTIONS = [
  /** The plan has at least one write. */
  'PRICE',
  /** Every stored row already equals the plan: zero writes. */
  'UNCHANGED',
  /** The owner typed a price and the policy keeps it. */
  'MANUAL',
  /** No variant of the model has a usable base. */
  'UNPRICED',
  /** The model has no product, or its product row is gone. */
  'SKIP',
] as const;
export type ModelPriceAction = (typeof MODEL_PRICE_ACTIONS)[number];

/** SupplierModel.price_action: a plan action, or 'ERROR' for a failed write. */
export const PRICE_ACTIONS = [...MODEL_PRICE_ACTIONS, 'ERROR'] as const;
export type PriceAction = (typeof PRICE_ACTIONS)[number];

/** SupplierPriceRuleSet.status (section 4.4). */
export const RULE_SET_STATUSES = [
  'DRAFT',
  'APPLIED',
  'SUPERSEDED',
  'DISCARDED',
] as const;
export type RuleSetStatus = (typeof RULE_SET_STATUSES)[number];

/** SupplierPendingPrice.status (section 8.3). */
export const PENDING_STATUSES = [
  'PENDING',
  'APPROVED',
  'REJECTED',
  'APPLIED',
  'SUPERSEDED',
] as const;
export type PendingStatus = (typeof PENDING_STATUSES)[number];
/** What the owner may answer on the pending list. */
export const PENDING_DECISIONS = ['approve', 'reject'] as const;
export type PendingDecision = (typeof PENDING_DECISIONS)[number];

/** The words of SupplierVariant.raw.price_state (connectors/price-pick.ts). */
export const SUPPLIER_PRICE_STATES = [
  'ok',
  'zero',
  'unparsed',
  'empty',
  'currency',
] as const;
export type SupplierPriceState = (typeof SUPPLIER_PRICE_STATES)[number];

// -- Rule set (section 4.2) ---------------------------------------------------

export const RULE_SET_VERSION = 1 as const;
export const RULE_SCOPES = ['GLOBAL', 'ORIGIN'] as const;
export type RuleScope = (typeof RULE_SCOPES)[number];
export const ROUND_MODES = ['up', 'nearest'] as const;
/** The only zero-price behaviour built in version 1. */
export const ZERO_PRICE_MODES = ['hide'] as const;
export type ZeroPriceMode = (typeof ZERO_PRICE_MODES)[number];
export const MANUAL_PRICE_MODES = ['keep', 'overwrite'] as const;
export type ManualPriceMode = (typeof MANUAL_PRICE_MODES)[number];
/** 'auto' is read by phase 4 only. */
export const UPDATE_MODES = ['manual', 'auto'] as const;
export type UpdateMode = (typeof UPDATE_MODES)[number];

/** The currency the ledger base is expected in. */
export const PRICE_BASE_CURRENCY = 'EUR';
/** Most rules one set may hold (currencies x (GLOBAL + two origins), with room). */
export const MAX_RULES_PER_SET = 12;
export const RULE_NOTE_MAX = 200;
/** Longest decimal text a rule field or an amount of a body may be. */
export const DECIMAL_TEXT_MAX = 16;

export const HOLD_PCT_DEFAULT = 15;
export const HOLD_PCT_MIN = 1;
export const HOLD_PCT_MAX = 100;
export const FX_REMINDER_DAYS_DEFAULT = 90;
export const FX_REMINDER_DAYS_MIN = 7;
export const FX_REMINDER_DAYS_MAX = 730;

/**
 * Largest sale price the shared price function answers; above it there is no
 * price. The shop columns are Decimal(10,2).
 */
export const SALE_PRICE_LIMIT = '9999999.99';

const DEFAULT_RULE_SET_VALUE: RuleSet = {
  v: RULE_SET_VERSION,
  base_currency: PRICE_BASE_CURRENCY,
  rules: [
    {
      currency: 'SEK',
      scope: 'GLOBAL',
      scope_ref: null,
      multiplier: '2',
      fx_rate: '11.05',
      round_step: '1',
      round_mode: 'up',
      fx_set_at: null,
    },
    {
      currency: 'EUR',
      scope: 'GLOBAL',
      scope_ref: null,
      multiplier: '2.5',
      fx_rate: '1',
      round_step: '0.05',
      round_mode: 'up',
      fx_set_at: null,
    },
  ],
  policy: {
    zero_price: 'hide',
    manual_prices: 'keep',
    update_mode: 'manual',
    hold_pct: HOLD_PCT_DEFAULT,
    allow_below_cost: false,
    fx_reminder_days: FX_REMINDER_DAYS_DEFAULT,
  },
};
/** Frozen at every level: a caller that wants to change it copies it first. */
function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}
/**
 * The defaults of the rules screen (owner rule: SEK = base x 2 x 11.05 up to
 * 1 kr; EUR = base x 2.5 up to 0.05). Nothing is priced from this constant:
 * a store has prices only after the owner saved a set and applied it.
 * `fx_set_at` is null here; the save stamps the day a rate was set.
 */
export const DEFAULT_RULE_SET: Readonly<RuleSet> = deepFreeze(
  DEFAULT_RULE_SET_VALUE,
);

/**
 * Why a save of a rule set is refused (section 4.3). The first four are the
 * codes of the shared rule validator; the rest are checks of the whole set.
 * Each is answered with the path of the field, never with the value sent.
 */
export const RULE_SET_ISSUE_CODES = [
  'MULTIPLIER',
  'FX_RATE',
  'ROUND_STEP',
  'ROUND_MODE',
  /** The body is not an object of the documented shape. */
  'RULE_SET_SHAPE',
  'RULE_SET_TOO_MANY',
  /** `base_currency` is not the currency the ledger base is in. */
  'BASE_CURRENCY',
  /** A rule's currency is not a three-letter code. */
  'RULE_CURRENCY',
  /** `scope` is not GLOBAL or ORIGIN. */
  'RULE_SCOPE',
  /** `scope_ref` is not a known origin (ORIGIN), or is set on a GLOBAL rule. */
  'RULE_SCOPE_REF',
  /** Two rules share (currency, scope, scope_ref). */
  'RULE_DUPLICATE',
  /** A currency has an ORIGIN rule but no GLOBAL rule. */
  'RULE_GLOBAL_MISSING',
  /** The store's currency has no GLOBAL rule. */
  'RULE_STORE_CURRENCY',
  /** A rule in the base currency has an exchange rate other than 1. */
  'RULE_BASE_FX',
  /** `round_step` is not a whole multiple of the band step of its currency. */
  'ROUND_STEP_BAND',
  /** `fx_set_at` is not a calendar day (YYYY-MM-DD) or null. */
  'FX_SET_AT',
  'ZERO_PRICE',
  'MANUAL_PRICES',
  'UPDATE_MODE',
  'HOLD_PCT',
  'ALLOW_BELOW_COST',
  'FX_REMINDER_DAYS',
] as const;
export type RuleSetIssueCode = (typeof RULE_SET_ISSUE_CODES)[number];

/** Warnings of a save that need `confirm: [code]` in the body (section 4.3). */
export const RULE_SET_WARNING_CODES = [
  /** A multiplier under 1: selling below the base. */
  'BELOW_ONE',
  /** multiplier x rate moved more than RULE_FACTOR_JUMP_PCT against the applied set. */
  'FACTOR_JUMP',
  /** The SEK rate is outside SEK_FX_MIN .. SEK_FX_MAX. */
  'FX_RANGE',
] as const;
export type RuleSetWarningCode = (typeof RULE_SET_WARNING_CODES)[number];

export const RULE_FACTOR_JUMP_PCT = 25;
export const SEK_FX_MIN = '8';
export const SEK_FX_MAX = '16';

// -- The REPRICE run (section 7) ----------------------------------------------

export const REPRICE_STAGES = ['plan', 'prices', 'finalize', 'report'] as const;
export type RepriceStage = (typeof REPRICE_STAGES)[number];

/** Models per batch: the import's batch (25). */
export const REPRICE_BATCH_MODELS = APPLY_BATCH_MODELS;
/** Statements of one written model with up to REPRICE_LEVELS_IN_BUDGET levels. */
export const REPRICE_STATEMENT_BUDGET = 12;
export const REPRICE_LEVELS_IN_BUDGET = 8;
/** Hard cap of statements in one model transaction (more levels are chunked). */
export const REPRICE_STATEMENT_CAP = 40;
/** Pause between two model transactions of a `supplier_change` run, in ms. */
export const SUPPLIER_CHANGE_PAUSE_MS = 250;
/** An apply needs a succeeded dry run of the same set not older than this. */
export const REPRICE_DRY_RUN_MAX_AGE_MS = DRY_RUN_MAX_AGE_MS;
/** Length of the plan digest (sha256, hex). */
export const DIGEST_HEX_LENGTH = 64;

/** Keys of the two blocks in SupplierSyncRun.report. */
export const REPORT_KEY_REPRICE_PREVIEW = 'reprice_preview';
export const REPORT_KEY_REPRICE = 'reprice';

/** Preview samples: largest increases, largest decreases, evenly picked. */
export const PREVIEW_SAMPLES_UP = 10;
export const PREVIEW_SAMPLES_DOWN = 10;
export const PREVIEW_SAMPLES_EVEN = 10;
/** Samples per other currency of the set. */
export const PREVIEW_SAMPLES_ALT = 10;
/** Model codes the margin block may list (codes only). */
export const MARGIN_MODEL_CODES_MAX = 50;
/**
 * Upper bounds, in percent, of the change histogram: 0-1, 1-5, 5-15, 15-30
 * and above. A change equal to a bound falls in the lower bucket.
 */
export const CHANGE_BUCKET_BOUNDS_PCT: readonly number[] = [1, 5, 15, 30];

// -- Guards (section 8) -------------------------------------------------------

/** The confirmable guards judge only a selection of at least this many priced variants. */
export const GUARD_MIN_PRICED_VARIANTS = 100;
/** Share of priced variants losing their price that fails the run outright. */
export const GUARD_PRICE_LOSS_SHARE = 0.5;
/** Share of priced variants that would be hidden (confirmable). */
export const GUARD_UNPRICED_SHARE_LIMIT = 0.1;
/** Median change, in percent, either direction (confirmable). */
export const GUARD_MEDIAN_JUMP_PCT = 25;
/** A variant changing by more than this factor, up or down (confirmable). */
export const GUARD_EXTREME_FACTOR = 3;
/** Points the median may differ from what two rule sets predict. */
export const GUARD_RULE_EXPLAIN_POINTS = 2;
/** "Thin margin" of the margin check, in percent over cost. */
export const MARGIN_THIN_PCT = 10;

/** Guards the owner cannot accept: the run fails before its first write. */
export const HARD_PRICE_GUARD_CODES = [
  'GUARD_APP_OFF',
  'GUARD_STORE_UNREADABLE',
  /** The stored rule set no longer validates. */
  'PRICE_RULE_INVALID',
  /** The plan digest differs from the one the owner confirmed. */
  'REPRICE_PLAN_CHANGED',
  /** More than GUARD_PRICE_LOSS_SHARE of the priced variants lose their price. */
  'GUARD_PRICE_LOSS',
] as const;
export type HardPriceGuardCode = (typeof HARD_PRICE_GUARD_CODES)[number];

/** Guards that block unless the request lists them in `accept` (8.2). */
export const CONFIRMABLE_PRICE_GUARD_CODES = [
  'GUARD_UNPRICED_SHARE',
  'GUARD_MEDIAN_JUMP',
  'GUARD_EXTREME',
  /** Also needs `allow_below_cost` in the rule set. */
  'GUARD_BELOW_COST',
  'GUARD_RULE_NOT_EXPLAINING',
] as const;
export type ConfirmablePriceGuardCode =
  (typeof CONFIRMABLE_PRICE_GUARD_CODES)[number];

export const PRICE_GUARD_CODES = [
  ...HARD_PRICE_GUARD_CODES,
  ...CONFIRMABLE_PRICE_GUARD_CODES,
] as const;
export type PriceGuardCode = (typeof PRICE_GUARD_CODES)[number];

// -- Issues (section 13) ------------------------------------------------------

/**
 * Issue codes of the price side. An issue names a code, a model or item code
 * and a state word: NEVER an amount, not even a sale price.
 */
export const PRICE_ISSUE_CODES = [
  /** A variant has no usable base and was hidden (ref: item code). */
  'PRICE_MISSING',
  /** The owner typed a price; the model is left alone (ref: model code). */
  'PRICE_MANUAL',
  /** A supplier-side change waits for approval (ref: item code). */
  'PRICE_HELD',
  /** A published product without a price was taken back to draft. */
  'PRICE_ZERO_UNPUBLISHED',
  /** The owner saved the product between the read and the write. */
  'PRICE_ROWS_MOVED',
  /** The ledger variant has no shop row; the next import relinks it. */
  'PRICE_VARIANT_UNLINKED',
  /** A computed price does not fit the shop column. */
  'PRICE_OUT_OF_RANGE',
  'WRITE_LOCK_TIMEOUT',
  'WRITE_FAILED',
  // The guards, hard ones first (the same words as PRICE_GUARD_CODES).
  'GUARD_APP_OFF',
  'GUARD_STORE_UNREADABLE',
  'PRICE_RULE_INVALID',
  'REPRICE_PLAN_CHANGED',
  'GUARD_PRICE_LOSS',
  'GUARD_UNPRICED_SHARE',
  'GUARD_MEDIAN_JUMP',
  'GUARD_EXTREME',
  'GUARD_BELOW_COST',
  'GUARD_RULE_NOT_EXPLAINING',
] as const;
export type PriceIssueCode = (typeof PRICE_ISSUE_CODES)[number];
/** Compile-time proof that every guard code is an issue code. */
export const PRICE_GUARD_ISSUE_CODES: readonly PriceIssueCode[] =
  PRICE_GUARD_CODES;

/** The level an issue of each code is stored with. */
export const PRICE_ISSUE_LEVEL: Readonly<Record<PriceIssueCode, IssueLevel>> = {
  PRICE_MISSING: 'INFO',
  PRICE_MANUAL: 'INFO',
  PRICE_HELD: 'WARN',
  PRICE_ZERO_UNPUBLISHED: 'WARN',
  PRICE_ROWS_MOVED: 'WARN',
  PRICE_VARIANT_UNLINKED: 'WARN',
  PRICE_RULE_INVALID: 'ERROR',
  PRICE_OUT_OF_RANGE: 'WARN',
  WRITE_LOCK_TIMEOUT: 'WARN',
  WRITE_FAILED: 'ERROR',
  GUARD_APP_OFF: 'ERROR',
  GUARD_STORE_UNREADABLE: 'ERROR',
  REPRICE_PLAN_CHANGED: 'ERROR',
  GUARD_PRICE_LOSS: 'ERROR',
  GUARD_UNPRICED_SHARE: 'ERROR',
  GUARD_MEDIAN_JUMP: 'ERROR',
  GUARD_EXTREME: 'ERROR',
  GUARD_BELOW_COST: 'ERROR',
  GUARD_RULE_NOT_EXPLAINING: 'ERROR',
};

// -- Coded refusals of the owner routes (sections 7.9, 12) --------------------

/** Why the API does not queue a REPRICE run. Answered as `{ code, message }`. */
export const REPRICE_REFUSAL_CODES = [
  'SUPPLIER_RUN_ACTIVE',
  'SUPPLIER_RUN_LIMIT',
  'SUPPLIER_RUN_OPTIONS_INVALID',
  /** No such version for the connection (or no set at all). */
  'PRICE_RULE_SET_MISSING',
  /** The stored set does not validate. */
  'PRICE_RULE_SET_INVALID',
  /** The store's currency has no GLOBAL rule in the set. */
  'PRICE_STORE_CURRENCY',
  /** No complete production read of the ledger. */
  'PRICE_LEDGER_NOT_QUALIFIED',
  /** APPLY without a fresh dry run of the same set, options and digest. */
  'PRICE_DRY_RUN_REQUIRED',
  'SUPPLIER_SHAPES_UNVERIFIED',
  /** No ledger model of the selection has a product. */
  'PRICE_NOTHING_IMPORTED',
] as const;
export type RepriceRefusalCode = (typeof REPRICE_REFUSAL_CODES)[number];

/** Coded refusals of the price routes (rules, pending list, model look-up). */
export const PRICE_ROUTE_ERROR_CODES = [
  /** The body fails the validator; `issues` lists `{ code, path }`. */
  'PRICE_RULES_INVALID',
  /** A warning of the save was not confirmed; `warnings` lists the codes. */
  'PRICE_RULES_CONFIRM_REQUIRED',
  /** Discard without a draft. */
  'PRICE_DRAFT_MISSING',
  'PRICE_RULE_SET_MISSING',
  /** A rule route while a run of the connection is queued or running. */
  'SUPPLIER_RUN_ACTIVE',
  'SUPPLIER_NOT_VERIFIED',
  'SUPPLIER_MODEL_NOT_FOUND',
  /** No pending row matched the decision. */
  'PRICE_PENDING_NOT_FOUND',
  /** `status`, `decision` or `skus` of a pending request is not a known value. */
  'PRICE_PENDING_INVALID',
  /** Release of a model that carries no MANUAL mark. */
  'PRICE_MODEL_NOT_MANUAL',
] as const;
export type PriceRouteErrorCode = (typeof PRICE_ROUTE_ERROR_CODES)[number];

// -- Routes: paging and limits (section 12) -----------------------------------

export const PENDING_PAGE_LIMIT_DEFAULT = 50;
export const PENDING_PAGE_LIMIT_MAX = 100;
export const PENDING_PAGE_MAX = 100_000;
/** Most item codes one decide request may name. */
export const PENDING_DECIDE_MAX_SKUS = 500;
export const SUPPLIER_SKU_MAX = 64;
/** Rule set versions the history answers. */
export const RULE_HISTORY_LIMIT = 30;
