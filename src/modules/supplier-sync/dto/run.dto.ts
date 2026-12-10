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
  QUEUEABLE_RUN_KINDS,
  REPRICE_TRIGGER_MAX,
  RUN_MODES,
  type QueueableRunKind,
  type RunMode,
} from '../supplier-sync.constants';
import { MEDIA_MAX_FILES_MAX } from '../media/media.constants';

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

  // -- Phase 4 (PHASE4-DESIGN 3.5, 9, 14.1) -----------------------------------
  // The service refuses an option of another kind (SUPPLIER_RUN_OPTIONS_INVALID)
  // and refuses both flags on anything but a manual run.

  /** STOCK, manual only: the three share guards become WARN for this run. */
  @IsOptional()
  @IsBoolean()
  accept_guard?: boolean;

  /** IMPORT, manual only: the supplier really cut the catalogue (list stop off). */
  @IsOptional()
  @IsBoolean()
  accept_short_list?: boolean;

  // -- Phase 5, kind MEDIA (PHASE5-DESIGN 10.1) -------------------------------
  // `model_codes` and `origin` above are shared. Values of `purge`
  // (MEDIA_PURGE_MODES) are checked in the service, by code.

  /** Files this run may download (1 to 10,000; default 4,000). */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MEDIA_MAX_FILES_MAX)
  max_files?: number;

  /** Conditional re-check of stored files that are due. */
  @IsOptional()
  @IsBoolean()
  recheck?: boolean;

  /** FAILED and SOURCE_GONE sources go back to PENDING. */
  @IsOptional()
  @IsBoolean()
  retry_failed?: boolean;

  /** 'none' | 'unreferenced' | 'all' ('all' only with media_mode off). */
  @IsOptional()
  @IsString()
  @MaxLength(16)
  purge?: string;

  /** Dry run only: request the first 64 KB of up to 20 addresses. */
  @IsOptional()
  @IsBoolean()
  sample_check?: boolean;
}

/**
 * POST /stores/my/supplier-sync/runs. Kind IMPORT, REPRICE, STOCK or MEDIA;
 * mode DRY_RUN or APPLY. CATALOG is never accepted: only the schedule
 * creates it. The route only queues the run: the runner process executes it.
 */
export class StartRunDto {
  @IsIn(QUEUEABLE_RUN_KINDS)
  kind!: QueueableRunKind;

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
