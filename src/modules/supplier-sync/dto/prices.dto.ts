import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDefined,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  Validate,
  ValidateNested,
  ValidatorConstraint,
  type ValidatorConstraintInterface,
} from 'class-validator';
import {
  DECIMAL_TEXT_MAX,
  MAX_RULES_PER_SET,
  PENDING_DECIDE_MAX_SKUS,
  PENDING_PAGE_LIMIT_MAX,
  PENDING_PAGE_MAX,
  RULE_NOTE_MAX,
  SUPPLIER_SKU_MAX,
} from '../pricing/pricing.constants';
import type { RuleSet } from '../pricing/pricing.types';
import { RULE_SET_VERSION_MAX } from './run.dto';

// Routes of the price screen (PHASE3-DESIGN section 12), under
// /stores/my/supplier-sync, behind the guards of the app's other routes
// (JWT, role CREATOR, @RequireApp('supplier_sync'), throttler); the store
// comes from the JWT:
//
//   GET    /prices/rules                      -> PriceRulesAnswer
//   PUT    /prices/rules/draft   SaveRuleSetDto -> SaveRuleSetAnswer
//   DELETE /prices/rules/draft                -> DiscardDraftAnswer
//   POST   /prices/rules/:version/copy        -> SaveRuleSetAnswer
//   GET    /prices/models/:code?version=      -> ModelPriceView
//   POST   /prices/models/:code/release       -> ReleaseModelAnswer
//   GET    /prices/pending?status=&page=&limit= -> PendingPricesAnswer
//   POST   /prices/pending/decide  DecidePendingDto -> DecidePendingAnswer
//
// A REPRICE run is queued by the existing POST /runs with
// `kind: 'REPRICE'` (dto/run.dto.ts); its preview and report are blocks of
// the run report (RepricePreviewBlock, RepriceReportBlock).
//
// Only type and length validators: a validation message names the property
// and the rule, never the value sent. The values (currencies, scopes,
// decimals, ranges, statuses) are checked in the service, by code, and
// answered as `{ code, message, issues: [{ code, path }] }`.
// `:version` is an integer 1 .. RULE_SET_VERSION_MAX and `:code` a model
// code of at most MODEL_CODE_MAX characters, both checked in the service.
//
// No answer type below holds a supplier base, a cost or a price detail:
// every amount is a SALE price of the store.

// -- Requests -----------------------------------------------------------------

/** One rule of a set, as the screen sends it. Amounts are decimal text. */
export class PriceRuleDto {
  /** Three-letter currency code. */
  @IsString()
  @MaxLength(3)
  currency!: string;

  /** 'GLOBAL' | 'ORIGIN'. */
  @IsString()
  @MaxLength(8)
  scope!: string;

  /** 'roly' | 'stamina' for ORIGIN; null or absent for GLOBAL. */
  @IsOptional()
  @IsString()
  @MaxLength(16)
  scope_ref?: string | null;

  @IsString()
  @MaxLength(DECIMAL_TEXT_MAX)
  multiplier!: string;

  @IsString()
  @MaxLength(DECIMAL_TEXT_MAX)
  fx_rate!: string;

  @IsString()
  @MaxLength(DECIMAL_TEXT_MAX)
  round_step!: string;

  /** 'up' | 'nearest'. */
  @IsString()
  @MaxLength(8)
  round_mode!: string;

  /**
   * The day the rate was set (YYYY-MM-DD). Absent or null: the service keeps
   * the day of the applied set when the rate is unchanged, else stamps today.
   */
  @IsOptional()
  @IsString()
  @MaxLength(10)
  fx_set_at?: string | null;
}

export class PricePolicyDto {
  /** 'hide'. */
  @IsString()
  @MaxLength(8)
  zero_price!: string;

  /** 'keep' | 'overwrite'. */
  @IsString()
  @MaxLength(12)
  manual_prices!: string;

  /** 'manual' | 'auto'. */
  @IsString()
  @MaxLength(8)
  update_mode!: string;

  @IsInt()
  @Min(0)
  @Max(1_000)
  hold_pct!: number;

  @IsBoolean()
  allow_below_cost!: boolean;

  @IsInt()
  @Min(0)
  @Max(10_000)
  fx_reminder_days!: number;
}

/** PUT /prices/rules/draft. */
export class SaveRuleSetDto {
  /** 'EUR'; absent = the default. */
  @IsOptional()
  @IsString()
  @MaxLength(3)
  base_currency?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_RULES_PER_SET)
  @ValidateNested({ each: true })
  @Type(() => PriceRuleDto)
  rules!: PriceRuleDto[];

  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => PricePolicyDto)
  policy!: PricePolicyDto;

  @IsOptional()
  @IsString()
  @MaxLength(RULE_NOTE_MAX)
  note?: string;

  /** Warning codes the owner confirmed ('BELOW_ONE', 'FACTOR_JUMP', 'FX_RANGE'). */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(8)
  @IsString({ each: true })
  @MaxLength(24, { each: true })
  confirm?: string[];
}

/** GET /prices/models/:code. */
export class ModelPriceQueryDto {
  /** Rule set version to preview; absent = the draft, else the applied set. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(RULE_SET_VERSION_MAX)
  version?: number;
}

/** GET /prices/pending. */
export class PendingQueryDto {
  /** 'PENDING' | 'APPROVED' | 'REJECTED' | 'APPLIED' | 'SUPERSEDED'; absent = PENDING. */
  @IsOptional()
  @IsString()
  @MaxLength(12)
  status?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  // Bounded: the page becomes an integer row offset in SQL.
  @Max(PENDING_PAGE_MAX)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(PENDING_PAGE_LIMIT_MAX)
  limit?: number;
}

/** `skus` of a decide request: the word 'all', or a bounded list of item codes. */
@ValidatorConstraint({ name: 'skusOrAll', async: false })
export class SkusOrAllConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    if (value === 'all') return true;
    return (
      Array.isArray(value) &&
      value.length >= 1 &&
      value.length <= PENDING_DECIDE_MAX_SKUS &&
      value.every(
        (v) =>
          typeof v === 'string' &&
          v.length >= 1 &&
          v.length <= SUPPLIER_SKU_MAX,
      )
    );
  }

  /** The property and the rule only: never the value sent. */
  defaultMessage(): string {
    return `skus must be 'all' or a list of 1 to ${PENDING_DECIDE_MAX_SKUS} item codes`;
  }
}

/** POST /prices/pending/decide. */
export class DecidePendingDto {
  @Validate(SkusOrAllConstraint)
  skus!: string[] | 'all';

  /** 'approve' | 'reject'. */
  @IsString()
  @MaxLength(8)
  decision!: string;
}

// -- Answers ------------------------------------------------------------------

/** The age of one exchange rate of a set. */
export interface FxAgeView {
  currency: string;
  /** 'GLOBAL' | 'ORIGIN'. */
  scope: string;
  scope_ref: string | null;
  /** YYYY-MM-DD; null when the rate never got a date. */
  fx_set_at: string | null;
  /** Whole days since `fx_set_at`; null without a date. */
  age_days: number | null;
  /** Older than the set's `fx_reminder_days` (the reminder line). */
  stale: boolean;
}

/** One saved rule set. The owner's own settings: dashboard only. */
export interface RuleSetView {
  version: number;
  /** 'DRAFT' | 'APPLIED' | 'SUPERSEDED' | 'DISCARDED'. */
  status: string;
  /** Null when the stored set no longer validates (`valid: false`). */
  rules: RuleSet | null;
  valid: boolean;
  /** A run references the set: it cannot be edited in place any more. */
  frozen: boolean;
  note: string | null;
  /** User id; the screen shows "who and when". */
  created_by: string | null;
  created_at: Date;
  applied_at: Date | null;
  applied_run_id: string | null;
  fx: FxAgeView[];
}

/** GET /prices/rules. */
export interface PriceRulesAnswer {
  /** The store currency the SEK / EUR rule must cover ('SEK'). */
  store_currency: string;
  applied: RuleSetView | null;
  draft: RuleSetView | null;
  /** DEFAULT_RULE_SET: what the form starts from when nothing is saved. */
  defaults: RuleSet;
  /** Band step per currency of the defaults and of the saved sets ({"SEK": "1"}). */
  band_steps: Record<string, string>;
  /**
   * "Apply not finished": a version some variants were already priced with
   * although its apply did not reach the end; null otherwise.
   */
  unfinished_version: number | null;
  /** Rows of the pending list with status PENDING. */
  pending_count: number;
  /** Earlier versions, newest first (at most RULE_HISTORY_LIMIT), without the draft. */
  history: RuleSetView[];
}

/** PUT /prices/rules/draft and POST /prices/rules/:version/copy. */
export interface SaveRuleSetAnswer {
  draft: RuleSetView;
  /** Warnings that were confirmed with this save. */
  confirmed: string[];
}

/** DELETE /prices/rules/draft. */
export interface DiscardDraftAnswer {
  discarded: true;
}

/** One variant in the before / after of a model. Sale prices and states only. */
export interface VariantPriceView {
  /** Item code. */
  supplier_sku: string;
  /** 'PRICED' | 'HELD' | 'UNPRICED' | 'MANUAL'. */
  state: string;
  /** A VariantChange word: 'first_price' | 'up' | 'down' | 'same' | ... */
  change: string;
  /** The stored sale price; null without a shop row. */
  old_amount: string | null;
  /** The sale price after the plan; null when the variant has none. */
  new_amount: string | null;
  change_pct: string | null;
  /** The shop variant's flag now; null without a shop row. */
  active_before: boolean | null;
  active_after: boolean | null;
  /** Sale prices in the other currencies of the set: {"EUR": "8.50"}. */
  alt: Record<string, string>;
}

/** GET /prices/models/:code. */
export interface ModelPriceView {
  /** Model code. */
  code: string;
  product_id: string | null;
  /** The rule set version the "after" side was computed with. */
  version: number;
  currency: string;
  /** 'PRICE' | 'UNCHANGED' | 'MANUAL' | 'UNPRICED' | 'SKIP'. */
  action: string;
  /** Product.base_price now and after the plan (the "from" price). */
  base_price_before: string | null;
  base_price_after: string | null;
  /** The model carries a MANUAL mark ("use the rule price again" releases it). */
  manual: boolean;
  /** The plan would take a published product without a price back to draft. */
  zero_guard: boolean;
  variants: VariantPriceView[];
}

/** POST /prices/models/:code/release. */
export interface ReleaseModelAnswer {
  code: string;
  released: true;
}

/** One row of the pending list. Sale prices only. */
export interface PendingPriceView {
  /** Item code. */
  supplier_sku: string;
  model_code: string;
  currency: string;
  old_amount: string;
  new_amount: string;
  change_pct: string;
  /** 'PENDING' | 'APPROVED' | 'REJECTED' | 'APPLIED' | 'SUPERSEDED'. */
  status: string;
  run_id: string | null;
  decided_at: Date | null;
  /** When the change was proposed (the age column). */
  updated_at: Date;
}

/** GET /prices/pending. */
export interface PendingPricesAnswer {
  items: PendingPriceView[];
  total: number;
  page: number;
  limit: number;
  /** Rows of the connection by status, for the filter tabs. */
  by_status: Record<string, number>;
}

/** POST /prices/pending/decide. */
export interface DecidePendingAnswer {
  /** Rows that changed status. */
  changed: number;
}
