import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import {
  ACCEPT_CODE_MAX,
  ISSUE_LEVELS,
  MAX_ACCEPT_CODES,
  MAX_MODEL_CODES,
  MAX_MODEL_LIMIT,
  MODEL_CODE_MAX,
  OUTLET_MODES,
  REPRICE_TRIGGER_MAX,
  RUN_KINDS,
  RUN_MODES,
  type RunKind,
  type RunMode,
} from '../supplier-sync.constants';

/** Largest rule set version a request may name. */
export const RULE_SET_VERSION_MAX = 1_000_000;
/** Length of a plan digest (sha256, hex). */
export const CONFIRM_DIGEST_LENGTH = 64;

export class RunOptionsDto {
  @IsOptional()
  @IsIn(OUTLET_MODES)
  outlet?: (typeof OUTLET_MODES)[number];

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(2)
  @IsString({ each: true })
  @MaxLength(10, { each: true })
  langs?: string[];

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_MODEL_LIMIT)
  model_limit?: number;

  @IsOptional()
  @IsBoolean()
  stock_check?: boolean;

  // -- Import writer (PHASE2-DESIGN 9.1) --------------------------------------
  // Type and length validators only: a validation message names the property
  // and the rule, never the value sent. The values (APPLY_SOURCES,
  // SUPPLIER_ORIGINS, IMAGE_MODES, PUBLISH_MODES) and the limits that depend
  // on the store are checked in the service, by code.

  /** 'fetch' | 'ledger'. */
  @IsOptional()
  @IsString()
  @MaxLength(8)
  source?: string;

  /** The allowlist of model codes. */
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_MODEL_CODES)
  @IsString({ each: true })
  @MaxLength(MODEL_CODE_MAX, { each: true })
  model_codes?: string[];

  /** 'roly' | 'stamina'. */
  @IsOptional()
  @IsString()
  @MaxLength(16)
  origin?: string;

  /** 'none' | 'supplier_url'. */
  @IsOptional()
  @IsString()
  @MaxLength(16)
  image_mode?: string;

  /** 'never' | 'when_ready'. */
  @IsOptional()
  @IsString()
  @MaxLength(16)
  publish?: string;

  @IsOptional()
  @IsBoolean()
  refresh_text?: boolean;

  // -- Price run, kind REPRICE (PHASE3-DESIGN 7.1) ----------------------------
  // `model_codes` and `origin` above are shared by both kinds. Type and
  // length validators only, as above: the values (REPRICE_TRIGGERS, the
  // digest pattern, the guard codes, the version that must exist) are
  // checked in the service, by code. The service also refuses an option of
  // the other kind (SUPPLIER_RUN_OPTIONS_INVALID), so a REPRICE request can
  // never carry `source` or `publish`, nor an IMPORT request a digest.

  /** SupplierPriceRuleSet.version; absent = the draft, else the applied set. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(RULE_SET_VERSION_MAX)
  rule_set_version?: number;

  /** 'manual' | 'rule_change' | 'supplier_change'. */
  @IsOptional()
  @IsString()
  @MaxLength(REPRICE_TRIGGER_MAX)
  trigger?: string;

  /** Price the variants held back for a large supplier-side change. */
  @IsOptional()
  @IsBoolean()
  approve_held?: boolean;

  /** APPLY only: the digest (64 hex) of the dry run the owner saw. */
  @IsOptional()
  @IsString()
  @MaxLength(CONFIRM_DIGEST_LENGTH)
  confirm_digest?: string;

  /** APPLY only: confirmable guard codes the owner accepted. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_ACCEPT_CODES)
  @IsString({ each: true })
  @MaxLength(ACCEPT_CODE_MAX, { each: true })
  accept?: string[];
}

/**
 * POST /stores/my/supplier-sync/runs. Kind IMPORT or REPRICE; mode DRY_RUN
 * or APPLY. The route only queues the run: the runner process executes it.
 */
export class StartRunDto {
  @IsIn(RUN_KINDS)
  kind!: RunKind;

  @IsIn(RUN_MODES)
  mode!: RunMode;

  @IsOptional()
  @ValidateNested()
  @Type(() => RunOptionsDto)
  options?: RunOptionsDto;
}

export class RunsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;
}

export class IssuesQueryDto {
  @IsOptional()
  @IsIn(ISSUE_LEVELS)
  level?: (typeof ISSUE_LEVELS)[number];

  @IsOptional()
  @IsString()
  @MaxLength(48)
  code?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}
