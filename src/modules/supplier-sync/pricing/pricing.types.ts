import type { Prisma } from '@prisma/client';
import type { QuoteTier } from '@multi-stores/core/quote-bands';
import {
  SHOP_PRODUCT_STATUSES,
  type ShopProductStatus,
} from '../apply/apply.constants';
import type { DurationStats, WriteScope } from '../apply/apply.types';
import type {
  RepriceOptions,
  RepriceTrigger,
  SupplierOrigin,
} from '../supplier-sync.constants';
import type {
  ManualPriceMode,
  ModelPriceAction,
  PendingDecision,
  PendingStatus,
  PriceAction,
  PriceGuardCode,
  PriceIssueCode,
  RepriceStage,
  RuleScope,
  RuleSetIssueCode,
  RuleSetStatus,
  RuleSetWarningCode,
  SaleState,
  SupplierPriceState,
  UpdateMode,
  ZeroPriceMode,
} from './pricing.constants';

// Contracts of the sale prices and of the REPRICE run
// (plans/namez-business/PHASE3-DESIGN.md; the split is its section 18).
// Types, ports and the signatures of the pure functions. Every part of
// phase 3 codes against this file.
//
// Money: every amount is decimal TEXT ("76.00"), never a number. Sale
// prices have two places, a supplier base has at most four.
//
// Privacy: the values called `base`, `sale_base` and `cost` below, and the
// `detail` of the margin input, are the account's confidential supplier
// prices. They live in memory during one batch, in the resolver class and in
// what it hands to the pure functions. They never reach a view, a report, an
// issue, a log line or an error text. This file does not name the ledger
// columns they are stored in: only the resolver file does.
//
// Sections:
//   1. Rule set              5. Guards
//   2. Model pricing         6. Preview and report blocks
//   3. Stored model state    7. Cursor and progress
//   4. Ports                 8. Signatures of the pure functions

// =============================================================================
// 1. Rule set (sections 4.2, 4.3)
// =============================================================================

/**
 * One price rule. Structurally the `PriceRule` of the shared module
 * `@multi-stores/core/supplier-price` (declared here too, so this file does
 * not depend on the build state of the shared package): a value of either
 * type is accepted where the other is asked for.
 */
export type RoundMode = 'up' | 'nearest';
export interface PriceRule {
  /** Decimal text, 0.0001 .. 1000, at most 4 places. */
  multiplier: string;
  /** Decimal text, 0.000001 .. 100000, at most 6 places. */
  fx_rate: string;
  /** Decimal text, 0.01 .. 1000, at most 2 places. */
  round_step: string;
  round_mode: RoundMode;
}

/** One rule of a set: the price rule of one currency and scope. */
export interface RuleSetRule extends PriceRule {
  /** Upper-case three-letter code: the currency of the sale price. */
  currency: string;
  scope: RuleScope;
  /** ORIGIN: 'roly' | 'stamina'. GLOBAL: null. */
  scope_ref: SupplierOrigin | null;
  /** The day the rate was set (YYYY-MM-DD); null when it never was. */
  fx_set_at: string | null;
}

export interface PricePolicy {
  zero_price: ZeroPriceMode;
  manual_prices: ManualPriceMode;
  /** Read by phase 4 only. */
  update_mode: UpdateMode;
  /** Whole percent, HOLD_PCT_MIN .. HOLD_PCT_MAX. */
  hold_pct: number;
  allow_below_cost: boolean;
  /** Whole days, FX_REMINDER_DAYS_MIN .. FX_REMINDER_DAYS_MAX. */
  fx_reminder_days: number;
}

/** SupplierPriceRuleSet.rules. */
export interface RuleSet {
  v: 1;
  /** What the ledger base is expected to be ('EUR'). */
  base_currency: string;
  rules: RuleSetRule[];
  policy: PricePolicy;
}

/** One refusal of a save: the code and the field, never the value sent. */
export interface RuleSetIssue {
  code: RuleSetIssueCode;
  /** 'rules.0.multiplier', 'policy.hold_pct', 'base_currency', 'rules'. */
  path: string;
}

/** What the strict validator compares a new set with. */
export interface RuleSetContext {
  /** The store's currency, upper case. */
  store_currency: string;
  /** The applied set of the connection; null before the first apply. */
  applied: RuleSet | null;
}

export type RuleSetValidation =
  | {
      ok: true;
      /** The normalized set: upper-case currencies, rules in canonical order. */
      rule_set: RuleSet;
      /** Warnings the save must confirm (distinct, in list order). */
      warnings: RuleSetWarningCode[];
    }
  | { ok: false; issues: RuleSetIssue[] };

/** The rules of one model: the store currency's and every other currency's. */
export interface ModelRules {
  /** Rule of the store currency (ORIGIN rule of the model's origin, else GLOBAL). */
  rule: PriceRule;
  /** Rules of the other currencies of the set, by currency. */
  alt: { currency: string; rule: PriceRule }[];
}

// =============================================================================
// 2. Model pricing (sections 3.3, 5, 6, 8.3)
// =============================================================================

/** The pending row of a variant, as the planner needs it. */
export interface PendingMark {
  status: PendingStatus;
  /**
   * The supplier base the proposal (and so an approval or a rejection) was
   * made for. PRIVATE. A decision holds only while the base still equals it.
   */
  base: string | null;
}

/** What REPRICE last recorded for a ledger variant. */
export interface LastSale {
  /** Absolute sale price last written, two places; null = never priced. */
  sale_amount: string | null;
  /** The base that price was computed from. PRIVATE. */
  sale_base: string | null;
  sale_state: SaleState | null;
  sale_rule_version: number | null;
  pending: PendingMark | null;
}

/** One ledger variant of a model, as the planner sees it. */
export interface PricedVariantInput {
  /** Item code: the key. */
  supplier_sku: string;
  /** The shop variant of the row; null = no shop row (unlinked). */
  variant_id: string | null;
  /** The supplier base, at most four places; null when there is none. PRIVATE. */
  base: string | null;
  /** The account's cost at the same tier; null when unknown. PRIVATE. */
  cost: string | null;
  /** The connector's verdict on the price row; null on a row without one. */
  price_state: SupplierPriceState | null;
  /**
   * The active flag the import wants BEFORE any price rule: the row was seen
   * by the read the run prices from, is 'ACTIVE' in the ledger and is not a
   * left-out outlet item. False: REPRICE never activates the variant.
   */
  wants_active: boolean;
  /** The import or REPRICE, not the owner, set the shop variant inactive. */
  sync_deactivated: boolean;
  last: LastSale;
}

/** One shop variant of the product. Absolute price = base_price + price_adjustment. */
export interface ShopVariantPrice {
  id: string;
  /** Decimal text, two places, may be negative. */
  price_adjustment: string;
  is_active: boolean;
}

/** The price state of the shop product of a model, read under the run's creator. */
export interface ShopPriceState {
  product_id: string;
  /** Decimal text, two places. */
  base_price: string;
  status: ShopProductStatus;
  variants: ShopVariantPrice[];
}

export interface PriceModelInput {
  /** Model code. */
  supplier_code: string;
  variants: PricedVariantInput[];
  /** Null: the model has no product yet (first import), or its row is gone. */
  shop: ShopPriceState | null;
  /** Already chosen for the model's origin (ChooseRulesFn). */
  rules: ModelRules;
  policy: PricePolicy;
  /** SupplierPriceRuleSet.version the plan is made with. */
  rule_version: number;
  /** SupplierModel.price_state as stored (readModelPriceState). */
  state: ModelPriceState | null;
  /** The status the import last wrote (AppliedProduct.status); null = unknown. */
  applied_status: ShopProductStatus | null;
  /** RepriceOptions.approve_held: a large supplier change is not held. */
  approve_held: boolean;
}

/** How the sale price of one variant moves in a plan (one word per variant). */
export const VARIANT_CHANGES = [
  /** Priced for the first time (no stored sale price before). */
  'first_price',
  'up',
  'down',
  /** Priced, and the stored price already equals the target. */
  'same',
  /** A large supplier-side change waits; the stored price stays. */
  'held',
  /** No usable base: the variant is set inactive. */
  'hidden',
  /** A base came back: the variant is set active again and priced. */
  'unhidden',
  /** The ledger variant has no shop row: nothing can be written. */
  'unlinked',
  /** Nothing to do: a manual model, or an unpriced variant already inactive. */
  'none',
] as const;
export type VariantChange = (typeof VARIANT_CHANGES)[number];
export type VariantChangeCounts = Record<VariantChange, number>;

/** A proposal for the pending list. Sale prices only. */
export interface HeldProposal {
  /** The stored absolute sale price (it stays). */
  old_amount: string;
  /** The price the rule gives for the new base. */
  new_amount: string;
  /** (new - old) / old in percent, two places. */
  change_pct: string;
}

/** What the plan records on the ledger row of a variant (own table). */
export interface LedgerSaleWrite {
  supplier_sku: string;
  /** Absolute sale price; null = never priced (the column stays null). */
  sale_amount: string | null;
  /** The base `sale_amount` was computed from. PRIVATE. Null with no price. */
  sale_base: string | null;
  sale_rule_version: number | null;
  sale_state: SaleState;
  /** Other currencies: {"EUR": "8.50"}; null when none was computed. */
  sale_alt: Record<string, string> | null;
  /** The next value of SupplierVariant.sync_deactivated; null = leave. */
  sync_deactivated: boolean | null;
}

export interface VariantPricePlan {
  supplier_sku: string;
  variant_id: string | null;
  state: SaleState;
  change: VariantChange;
  /**
   * The absolute sale price the variant has after the plan, two places:
   * PRICED = the rule price, HELD = the stored price. Null for UNPRICED and
   * MANUAL. Never zero or below.
   */
  target: string | null;
  /** The stored absolute price before the plan; null without a shop row. */
  old_amount: string | null;
  /**
   * ProductVariant.price_adjustment as the plan read it, two places; null
   * without a shop row. The writer changes the column only on a row that
   * still holds this value, so an owner's save between the read and the
   * write is never overwritten.
   */
  adjustment_before: string | null;
  /** ProductVariant.is_active as the plan read it; null without a shop row. */
  active_before: boolean | null;
  /** Signed change of the sale price in percent, two places; null without both. */
  change_pct: string | null;
  /**
   * The value ProductVariant.price_adjustment must hold after the plan; null
   * = the column is not written (no shop row, a manual model, nothing to
   * change). When set, `base_price + price_adjustment` equals `target` for a
   * PRICED or HELD variant, and the stored absolute price of an UNPRICED one.
   */
  price_adjustment: string | null;
  /** ProductVariant.is_active to write: true / false; null = leave it. */
  set_active: boolean | null;
  /**
   * The import's answer for this variant (VariantPrice.hide): it has no
   * usable price and the policy hides it. Never true for HELD or MANUAL.
   */
  hide: boolean;
  /** Sale prices in the other currencies of the set. Written to no shop table. */
  alt: Record<string, string>;
  /** The target is below cost x rate. A flag only: no amount leaves the planner. */
  below_cost: boolean;
  /** Set for a HELD variant: the row of the pending list. */
  held: HeldProposal | null;
  /** The ledger row after the plan; null = the row is not written. */
  ledger: LedgerSaleWrite | null;
}

/** An issue a plan raises. Code, reference and a state word: never an amount. */
export interface PricePlanIssue {
  code: PriceIssueCode;
  /** Item code or model code. */
  ref: string;
  /** A state word ('zero', 'empty', 'currency', 'unparsed', ...) or null. */
  word: string | null;
}

/** A shop variant outside the ledger whose adjustment follows a base move. */
export interface RebasedShopVariant {
  variant_id: string;
  /** The adjustment as read, two places. */
  adjustment_before: string;
  /** The adjustment that keeps the absolute price, two places. */
  price_adjustment: string;
}

/** The whole decision for one model. Pure data; executing it is the writer's job. */
export interface ModelPricePlan {
  supplier_code: string;
  product_id: string | null;
  action: ModelPriceAction;
  /** At least one variant is PRICED or HELD (ModelPrice.priced of the seam). */
  priced: boolean;
  /**
   * Product.base_price after the plan, two places: the lowest target among
   * the variants that will be active, else the lowest target of all. Null:
   * the model has no target, no price is written (the stored one stays).
   */
  base_price: string | null;
  /** The stored base_price differs from `base_price` (a product write). */
  base_price_changed: boolean;
  /**
   * Product.base_price as the plan read it, two places; null without a shop
   * row. Every shop write of the plan is bound to a product that still holds
   * it (an owner's save in between is detected, not overwritten).
   */
  base_price_before: string | null;
  variants: VariantPricePlan[];
  /**
   * Shop variants no ledger row points at (one the owner added by hand),
   * re-based when `base_price` moves so their absolute price stays what it
   * was. Empty when the base price does not move.
   */
  rebased: RebasedShopVariant[];
  /**
   * Zero guard: the product is PUBLISHED and no active variant has a price
   * above zero after the plan. The writer sets it to DRAFT and records the
   * status in the import's applied state.
   */
  zero_guard: boolean;
  /** The plan writes at least one shop or ledger row. False = UNCHANGED et al. */
  writes: boolean;
  /** A shop row of a PUBLISHED product changes (index and cache must follow). */
  public_change: boolean;
  /** Active variants or the status of a PUBLISHED product change (rebuildProducts). */
  index_change: boolean;
  /** SupplierModel.price_state after the plan. */
  next_state: ModelPriceState;
  counts: VariantChangeCounts;
  issues: PricePlanIssue[];
}

// =============================================================================
// 3. Stored model state: SupplierModel.price_state (section 11)
// =============================================================================

export interface ManualMark {
  /** ISO time the manual price was first seen. */
  at: string;
  run_id: string | null;
}

export interface ZeroGuardMark {
  at: string;
  run_id: string;
  /** The status the product had before the guard took it back to draft. */
  status_before: ShopProductStatus;
}

/** SupplierModel.price_state. Sale prices only: no supplier amount. */
export interface ModelPriceState {
  v: 1;
  /** The rule set version the model was last priced with; null = never. */
  rule_version: number | null;
  /** Product.base_price REPRICE last wrote, two places; null = never. */
  base_price: string | null;
  /** The model is MANUAL (the owner typed a price); cleared by "release". */
  manual: ManualMark | null;
  zero_guard: ZeroGuardMark | null;
}

export const EMPTY_MODEL_PRICE_STATE: Readonly<ModelPriceState> = Object.freeze(
  {
    v: 1,
    rule_version: null,
    base_price: null,
    manual: null,
    zero_guard: null,
  },
);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): string | null =>
  typeof v === 'string' && v ? v : null;
const MONEY_TEXT = /^\d{1,8}\.\d{2}$/;

/**
 * SupplierModel.price_state as stored -> the typed state. Lenient, never
 * throws: anything unreadable is null ("never priced, not manual"), and an
 * unreadable part is dropped on its own.
 */
export function readModelPriceState(raw: unknown): ModelPriceState | null {
  if (!isRecord(raw) || raw.v !== 1) return null;
  const version = raw.rule_version;
  const manual = isRecord(raw.manual) ? raw.manual : null;
  const manualAt = manual ? nonEmpty(manual.at) : null;
  const guard = isRecord(raw.zero_guard) ? raw.zero_guard : null;
  const guardAt = guard ? nonEmpty(guard.at) : null;
  const guardRun = guard ? nonEmpty(guard.run_id) : null;
  const before =
    guard &&
    typeof guard.status_before === 'string' &&
    (SHOP_PRODUCT_STATUSES as readonly string[]).includes(guard.status_before)
      ? (guard.status_before as ShopProductStatus)
      : null;
  return {
    v: 1,
    rule_version:
      typeof version === 'number' &&
      Number.isSafeInteger(version) &&
      version > 0
        ? version
        : null,
    base_price:
      typeof raw.base_price === 'string' && MONEY_TEXT.test(raw.base_price)
        ? raw.base_price
        : null,
    manual:
      manual && manualAt
        ? { at: manualAt, run_id: nonEmpty(manual.run_id) }
        : null,
    zero_guard:
      guardAt && guardRun && before
        ? { at: guardAt, run_id: guardRun, status_before: before }
        : null,
  };
}

// =============================================================================
// 4. Ports
// =============================================================================

/** Which ledger models a REPRICE run looks at. */
export interface RepriceFilter {
  connection_id: string;
  store_id: string;
  /** The whole production read the run prices from. */
  ledger_run_id: string;
  model_codes: string[] | null;
  origin: SupplierOrigin | null;
  /** The connection leaves outlet items out. */
  exclude_outlet: boolean;
}

/** One ledger model of a batch with everything the planner needs of the ledger. */
export interface LedgerPricedModel {
  supplier_code: string;
  origin: string | null;
  /** SupplierModel.product_id; its row may be gone. */
  product_id: string | null;
  state: ModelPriceState | null;
  /** AppliedProduct.status of the import; null without an applied product. */
  applied_status: ShopProductStatus | null;
  variants: PricedVariantInput[];
  /** One entry per variant that has a cost; feeds the margin check only. */
  margin: MarginVariantFacts[];
}

/** What the margin check needs of one variant besides its listed price. PRIVATE. */
export interface MarginVariantFacts {
  supplier_sku: string;
  /** The account's cost at the chosen tier. */
  cost: string | null;
  /** Every tier and range of the price row, as stored (untrusted JSON). */
  detail: unknown;
  pack_units: number | null;
  box_units: number | null;
}

/**
 * The private side of the ledger (section 3.4). Implemented in the resolver
 * file (`pricing/ledger-price.resolver.ts`), the ONLY file that names the
 * private price columns. Reads own tables only.
 */
export abstract class PriceLedgerReader {
  /**
   * The next models of the selection in key order (`supplier_code` above
   * `afterCode`, ascending, at most `limit`), each with its variants. Only
   * models that have a product id are returned (a model the import never
   * wrote has nothing to reprice).
   */
  abstract nextBatch(
    filter: RepriceFilter,
    afterCode: string | null,
    limit: number,
  ): Promise<LedgerPricedModel[]>;

  /** Models of the selection that have a product id (the progress total). */
  abstract countModels(filter: RepriceFilter): Promise<number>;

  /** The named models with their variants, whether or not they have a product. */
  abstract readModels(
    filter: RepriceFilter,
    supplierCodes: string[],
  ): Promise<LedgerPricedModel[]>;
}

/** A proposal row of the pending list, with the base it was computed from. */
export interface PendingWrite {
  supplier_sku: string;
  model_code: string;
  currency: string;
  proposal: HeldProposal;
  /** PRIVATE. */
  base: string;
}

/**
 * Writes of the private ledger columns, inside the transaction of one model.
 * Implemented in the resolver file too, so that no other file names those
 * columns. Own tables only.
 */
export abstract class PriceLedgerWriter {
  /**
   * One set-based update of the SupplierVariant rows of a model (the sale
   * columns and `sync_deactivated`). Returns the rows touched.
   */
  abstract recordSales(
    tx: Prisma.TransactionClient,
    scope: WriteScope,
    rows: LedgerSaleWrite[],
  ): Promise<number>;

  /**
   * Upserts the PENDING rows of held variants (one row per variant and
   * currency, updated in place; an APPROVED or REJECTED row whose base still
   * equals the proposal's is left as it is).
   */
  abstract upsertPending(
    tx: Prisma.TransactionClient,
    scope: WriteScope,
    rows: PendingWrite[],
  ): Promise<number>;

  /**
   * Closes the rows of variants that are no longer held: an APPROVED row
   * whose price was written becomes APPLIED, a PENDING row whose change went
   * away becomes SUPERSEDED.
   */
  abstract settlePending(
    tx: Prisma.TransactionClient,
    scope: WriteScope,
    currency: string,
    applied: string[],
    superseded: string[],
  ): Promise<number>;
}

/** Shop price rows of one batch, read under the scope's creator. */
export interface ShopPriceBatch {
  /** By supplier code. No entry = the product row is gone (or not this creator's). */
  by_code: Map<string, ShopPriceState>;
  /** Statements the read took (two per batch). */
  statements: number;
}

/** Reads `Product` and `ProductVariant` price columns. Never writes. */
export abstract class ShopPriceReader {
  abstract read(
    scope: WriteScope,
    keys: { supplier_code: string; product_id: string | null }[],
  ): Promise<ShopPriceBatch>;
}

/** What the executor tells the writer about the run. */
export interface PriceWriteContext {
  /** The store currency the prices are in. */
  currency: string;
  rule_version: number;
}

export type PriceWriteResult =
  | {
      outcome: 'written';
      /** Statements inside the transaction, without the preamble. */
      statements: number;
      ms: number;
      public_change: boolean;
      index_change: boolean;
      zero_guard: boolean;
    }
  /** A count check failed: the owner saved the product in between. Rolled back. */
  | { outcome: 'rows_moved' }
  /** ApplyLockTimeoutError: nothing was written. */
  | { outcome: 'lock_timeout' }
  /** Any other error: nothing was written. `code` is an error class name. */
  | { outcome: 'failed'; code: string };

/** The only writer of sale prices. Bound in the runner process only. */
export abstract class PriceWriter {
  /**
   * Executes a plan that has writes, in ONE transaction (ApplyTx): the claim
   * check, `Product.base_price`, `ProductVariant.price_adjustment` (one
   * statement per distinct value), `is_active`, the zero guard, the ledger
   * rows, the pending rows and the model's `price_run_id` / `price_action` /
   * `price_state`. Every count is checked. Throws ApplyRunLostError when the
   * claim is gone; every other failure is an outcome.
   */
  abstract execute(
    scope: WriteScope,
    plan: ModelPricePlan,
    ctx: PriceWriteContext,
  ): Promise<PriceWriteResult>;

  /**
   * Records the outcome of models whose plan has no write (UNCHANGED,
   * MANUAL, UNPRICED, SKIP) or whose write failed (ERROR): `price_run_id`
   * and `price_action` only, own table, one statement per action.
   */
  abstract markOutcomes(
    scope: WriteScope,
    outcomes: { supplier_code: string; action: PriceAction }[],
  ): Promise<void>;
}

/**
 * The listing index of the store, as REPRICE uses it (section 7.8). Bound in
 * the runner to an adapter over the same ListingIndexRebuildService instance
 * the import uses (`pricing/reprice-index.adapter.ts`).
 */
export abstract class RepriceListingIndex {
  /** Published products whose active variants or status changed in a batch. */
  abstract rebuildProducts(
    storeId: string,
    productIds: string[],
  ): Promise<void>;
  /** Price rows of the store, once in finalize. */
  abstract rebuildPrices(storeId: string): Promise<void>;
  /** Name ranks, only when `rebuildProducts` ran. */
  abstract refreshRanks(storeId: string): Promise<void>;
  /** The whole index (a store whose index was never built, or a failed batch). */
  abstract rebuildStore(storeId: string): Promise<void>;
}

/** The prices of one model in another currency (phase 11). */
export interface MarketPriceWrite {
  product_id: string;
  currency: string;
  /** The "from" price of the product in that currency, two places. */
  product_amount: string;
  /** By shop variant id: the absolute price in that currency. */
  variants: { variant_id: string; amount: string }[];
}

/**
 * Phase 11 writes market prices here. Phase 3 binds NoMarketPriceWriter:
 * the other currencies stay in the ledger (`sale_alt`).
 */
export abstract class MarketPriceWriter {
  /** Returns the rows written. */
  abstract write(
    tx: Prisma.TransactionClient,
    scope: WriteScope,
    prices: MarketPriceWrite[],
  ): Promise<number>;
}

/** Writes nothing. */
export class NoMarketPriceWriter extends MarketPriceWriter {
  write(): Promise<number> {
    return Promise.resolve(0);
  }
}

/** One SupplierPriceRuleSet row. `rules` is the stored JSON, not yet parsed. */
export interface RuleSetRow {
  id: string;
  connection_id: string;
  store_id: string;
  version: number;
  status: RuleSetStatus;
  rules: unknown;
  fingerprint: string;
  note: string | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
  frozen_at: Date | null;
  applied_at: Date | null;
  applied_run_id: string | null;
}

/** The rule sets of a connection (own table). */
export abstract class RuleSetStore {
  /** The APPLIED set; null before the first successful apply. */
  abstract applied(connectionId: string): Promise<RuleSetRow | null>;
  abstract draft(connectionId: string): Promise<RuleSetRow | null>;
  abstract byVersion(
    connectionId: string,
    version: number,
  ): Promise<RuleSetRow | null>;
  /** Newest first, at most `limit`. */
  abstract history(connectionId: string, limit: number): Promise<RuleSetRow[]>;
  /**
   * Saves a validated set as the draft: replaces an unfrozen draft in place;
   * otherwise a frozen draft becomes DISCARDED and version N+1 is created.
   */
  abstract saveDraft(input: {
    connection_id: string;
    store_id: string;
    rule_set: RuleSet;
    fingerprint: string;
    note: string | null;
    user_id: string | null;
  }): Promise<RuleSetRow>;
  /** DRAFT -> DISCARDED. False when there is no draft. */
  abstract discardDraft(connectionId: string): Promise<boolean>;
  /** Sets `frozen_at` once (the first run that references the set). */
  abstract freeze(connectionId: string, version: number): Promise<void>;
  /**
   * Finalize of an apply that reached the end: `version` becomes APPLIED,
   * the set applied before becomes SUPERSEDED. One transaction; a no-op when
   * `version` is already APPLIED.
   */
  abstract markApplied(scope: WriteScope, version: number): Promise<void>;
  /**
   * "Apply not finished": the newest version that is not APPLIED although
   * ledger variants of the connection were already priced with it (an apply
   * of it failed halfway). Null when there is none.
   */
  abstract unfinishedVersion(connectionId: string): Promise<number | null>;
}

/** One SupplierPendingPrice row without its private base. */
export interface PendingRow {
  id: string;
  supplier_sku: string;
  model_code: string;
  currency: string;
  old_amount: string;
  new_amount: string;
  change_pct: string;
  status: PendingStatus;
  run_id: string | null;
  decided_by: string | null;
  decided_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

/** The owner side of the pending list (own table, never the private base). */
export abstract class PendingPriceStore {
  /** Newest change first, then item code: a stable order for paging. */
  abstract list(input: {
    connection_id: string;
    status: PendingStatus | null;
    page: number;
    limit: number;
  }): Promise<{ rows: PendingRow[]; total: number }>;
  /** Rows by status (the badge of the tab). */
  abstract counts(
    connectionId: string,
  ): Promise<Partial<Record<PendingStatus, number>>>;
  /**
   * PENDING -> APPROVED / REJECTED for the named item codes, or for every
   * PENDING row. Returns the rows changed.
   */
  abstract decide(input: {
    connection_id: string;
    skus: string[] | 'all';
    decision: PendingDecision;
    user_id: string | null;
  }): Promise<number>;
}

/** What the per-model look-up of the price screen asks for. */
export interface ModelPreviewRequest {
  connection_id: string;
  store_id: string;
  /** Creator of the store: the shop rows are read under it. */
  creator_id: string;
  supplier_code: string;
  /** The parsed rule set to preview and its version. */
  rule_set: RuleSet;
  rule_version: number;
  store_currency: string;
  ledger_run_id: string;
  exclude_outlet: boolean;
}

/**
 * Before / after of one model, computed on demand (GET /prices/models/:code).
 * A read: implemented by the resolver class, callable in the API process.
 * Null: no such model in the ledger.
 */
export abstract class ModelPricePreviewer {
  abstract previewModel(
    request: ModelPreviewRequest,
  ): Promise<ModelPricePlan | null>;
}

// =============================================================================
// 5. Guards (section 8)
// =============================================================================

/** One direction of the change distribution. Percent as text, two places. */
export interface DirectionStats {
  n: number;
  min_pct: string;
  median_pct: string;
  p95_pct: string;
  max_pct: string;
}

/** Distribution of the sale price changes of a run. No amount. */
export interface ChangeStats {
  up: DirectionStats | null;
  down: DirectionStats | null;
  /** Signed median over every variant that has an old and a new price. */
  median_pct: string | null;
  /** Largest new / old (or old / new) ratio seen, two places; null without one. */
  max_factor: string | null;
  /** Variants per bucket of CHANGE_BUCKET_BOUNDS_PCT (five numbers). */
  histogram: number[];
}

export interface RepriceCounts {
  models: Record<ModelPriceAction, number>;
  variants: VariantChangeCounts;
  /**
   * Variants a visitor can buy at a price today (the base of the shares):
   * linked to a shop row that is active with a stored absolute price above
   * zero. Counted from the shop side, so a price the import or the owner set
   * counts as well as one REPRICE wrote.
   */
  priced_before: number;
  /** Variants PRICED or HELD after the plan. */
  priced_after: number;
  /**
   * Variants counted in `priced_before` that the plan hides. What the two
   * "loses its price" guards judge: a variant that never had a price and is
   * hidden now is not a loss, and a variant of a manual model keeps its price.
   */
  price_lost: number;
  /** Variants whose target is below cost (a count; never listed with amounts). */
  below_cost: number;
  /** Products the zero guard takes back to draft. */
  zero_guard: number;
}

/** What the guards judge. Counts and percentages only. */
export interface PriceGuardInput {
  counts: RepriceCounts;
  change: ChangeStats;
  policy: PricePolicy;
  trigger: RepriceTrigger;
  /**
   * `trigger: rule_change`: the change in percent the two rule sets predict
   * for the store currency (new multiplier x rate / applied multiplier x
   * rate - 1), two places; null when there is no applied set to compare.
   */
  predicted_pct: string | null;
  /** The app is still in effect for the store. */
  app_on: boolean;
  /** The store's creator and currency were read. */
  store_readable: boolean;
  /** The stored rule set validates and has a rule for the store currency. */
  rule_set_valid: boolean;
  /** The digest of this plan. */
  digest: string;
  /** APPLY: the digest the owner confirmed; null on a dry run. */
  confirm_digest: string | null;
  /** RepriceOptions.accept. */
  accept: string[];
}

export interface PriceGuardResult {
  code: PriceGuardCode;
  /** True: an apply stops before its first shop write. */
  blocking: boolean;
  /** The owner may accept it (a hard guard never is). */
  confirmable: boolean;
  /** Numbers behind the verdict: counts, shares, percentages. Never an amount. */
  detail: Record<string, number | string | boolean | null>;
}

// =============================================================================
// 6. Preview and report blocks (sections 7.5, 7.7, 9.3)
// =============================================================================

/** One sample row. SALE prices in the store currency: public once applied. */
export interface PriceSample {
  model_code: string;
  supplier_sku: string;
  /** Null for a first price. */
  old_amount: string | null;
  new_amount: string;
  change_pct: string | null;
}

/** Prices computed in another currency of the set (not written to a shop table). */
export interface AltCurrencyBlock {
  currency: string;
  /** Variants a price was computed for. */
  priced: number;
  samples: { model_code: string; supplier_sku: string; amount: string }[];
}

/** Margin check: counts and model codes only, never an amount or a percentage. */
export interface MarginBlock {
  /** False: skipped (the quote app is off, or its band table is unreadable). */
  ran: boolean;
  checked: number;
  below_cost: number;
  /** Variants whose band price is less than MARGIN_THIN_PCT over cost. */
  thin: number;
  by_band: {
    min_qty: number;
    pct: number;
    checked: number;
    below_cost: number;
    thin: number;
  }[];
  /** Model codes concerned (at most MARGIN_MODEL_CODES_MAX, sorted). */
  model_codes: string[];
}

/** Block `reprice_preview` of a REPRICE run's report (dry run and apply). */
export interface RepricePreviewBlock {
  v: 1;
  options: RepriceOptions;
  rule_set: {
    version: number;
    fingerprint: string;
    /** The rules as saved: the owner's own settings. */
    rules: RuleSet;
  };
  /** The store currency of the prices. */
  currency: string;
  /** The read the preview was planned from. */
  ledger_run_id: string;
  counts: RepriceCounts;
  change: ChangeStats;
  samples: {
    up: PriceSample[];
    down: PriceSample[];
    even: PriceSample[];
  };
  alt: AltCurrencyBlock[];
  margin: MarginBlock;
  /** Issues the plans raised, by code. */
  issues: Partial<Record<PriceIssueCode, number>>;
  guards: PriceGuardResult[];
  /** A guard blocks that the owner cannot accept: no apply on this preview. */
  blocking: boolean;
  /** Confirmable guards that block until accepted. */
  needs_accept: PriceGuardCode[];
  /** sha256 hex of the plan (section 7.5). */
  digest: string;
}

/** Block `reprice` of an apply run's report. Counts and timings only. */
export interface RepriceReportBlock {
  v: 1;
  options: RepriceOptions;
  rule_set_version: number;
  currency: string;
  ledger_run_id: string;
  /** As executed: models by SupplierModel.price_action of this run. */
  models: Record<PriceAction, number>;
  /** As executed: variants of those models by SupplierVariant.sale_state. */
  variants: Record<SaleState, number>;
  /**
   * Summed over the plans of the prices stage of every attempt, written or
   * not, each model once (so it equals the preview's counts when nothing
   * moved in between); a model whose write failed is not counted.
   */
  changes: VariantChangeCounts;
  zero_guard: number;
  /** Rows on the pending list after the run, status PENDING. */
  pending: number;
  guards: PriceGuardResult[];
  /** Model transactions, in ms. */
  tx_ms: DurationStats;
  lock_timeouts: number;
  /** Models written on their second try. */
  retries: number;
  rows_moved: number;
  index: {
    rebuild_calls: number;
    price_rebuilds: number;
    rank_refreshes: number;
    store_rebuilds: number;
  };
  revalidations: number;
  /** Duration per stage, in ms. */
  stage_ms: Partial<Record<RepriceStage, number>>;
  /** The run reached the end and the rule set was marked APPLIED. */
  finished: boolean;
}

// =============================================================================
// 7. Cursor and progress (section 7.6)
// =============================================================================

/**
 * SupplierSyncRun.cursor of a REPRICE run. A keyset on the model code, so a
 * resume is stable when rows appear. `plan` is always run again from the
 * start (the digest is recomputed whole); `prices` resumes after `after_code`.
 */
export interface RepriceCursor {
  stage: RepriceStage;
  /** The last model code of the last finished batch; null = from the start. */
  after_code: string | null;
  done: number;
  total: number;
}

/** SupplierSyncRun.progress, for the dashboard's bar. */
export interface RepriceProgress {
  stage: RepriceStage;
  done: number;
  total: number;
}

// =============================================================================
// 8. Signatures of the pure functions (part A implements, the others call)
// =============================================================================
// Each is exported by the named file under the named identifier, typed with
// the alias, e.g. `export const priceModel: PriceModelFn = (input) => ...`.

/** `pricing/rule-set.ts` -> `validateRuleSet`. Strict; for a save. Never throws. */
export type ValidateRuleSetFn = (
  raw: unknown,
  context: RuleSetContext,
) => RuleSetValidation;

/**
 * `pricing/rule-set.ts` -> `parseRuleSet`. Lenient reader of a STORED set:
 * the set when every rule and the policy still validate, else null (a broken
 * set prices nothing). Never throws.
 */
export type ParseRuleSetFn = (raw: unknown) => RuleSet | null;

/**
 * `pricing/rule-set.ts` -> `chooseRules`. The rules of one model: per
 * currency the ORIGIN rule of `origin`, else the GLOBAL rule. Null when the
 * store currency has no rule.
 */
export type ChooseRulesFn = (
  ruleSet: RuleSet,
  storeCurrency: string,
  origin: string | null,
) => ModelRules | null;

/** `pricing/rule-set.ts` -> `ruleSetFingerprint`. sha256 hex of the canonical JSON. */
export type RuleSetFingerprintFn = (ruleSet: RuleSet) => string;

/**
 * `pricing/rule-set.ts` -> `predictedChangePct`. What a rule change alone
 * does to a price of the store currency, in percent with two places; null
 * when either set has no GLOBAL rule for it.
 */
export type PredictedChangeFn = (
  next: RuleSet,
  applied: RuleSet,
  storeCurrency: string,
) => string | null;

/** `pricing/price-planner.ts` -> `priceModel`. Pure: no database, no clock. */
export type PriceModelFn = (input: PriceModelInput) => ModelPricePlan;

/** `pricing/price-guards.ts` -> `evaluatePriceGuards`. Every guard, in list order. */
export type EvaluatePriceGuardsFn = (
  input: PriceGuardInput,
) => PriceGuardResult[];

/** Feeds on plans in key order; `hex()` is the digest of section 7.5. */
export interface PlanDigest {
  add(plan: ModelPricePlan): void;
  hex(): string;
}
/** `pricing/digest.ts` -> `createPlanDigest`. */
export type CreatePlanDigestFn = (ruleSetVersion: number) => PlanDigest;

/** One variant of the margin check: its listed price and the private facts. */
export interface MarginVariantInput extends MarginVariantFacts {
  model_code: string;
  origin: string | null;
  /** The sale price the variant has after the plan (store currency). */
  listed: string;
  /** The rate of the rule the variant was priced with. */
  fx_rate: string;
}

/** Collects the margin counts of a run, batch by batch. */
export interface MarginCheck {
  add(variants: MarginVariantInput[]): void;
  block(): MarginBlock;
}
/**
 * `pricing/margin-check.ts` -> `createMarginCheck`. `tiers` null (the quote
 * app is off, or its table is broken): the check is skipped, `ran: false`.
 */
export type CreateMarginCheckFn = (input: {
  tiers: QuoteTier[] | null;
  currency: string;
}) => MarginCheck;
