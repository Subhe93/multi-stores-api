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
  ISSUE_LEVELS,
  MAX_MODEL_CODES,
  MAX_MODEL_LIMIT,
  MODEL_CODE_MAX,
  OUTLET_MODES,
  RUN_KIND_IMPORT,
  RUN_MODES,
  type RunMode,
} from '../supplier-sync.constants';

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
}

/**
 * POST /stores/my/supplier-sync/runs. One kind; mode DRY_RUN or APPLY. The
 * route only queues the run: the runner process executes it.
 */
export class StartRunDto {
  @IsIn([RUN_KIND_IMPORT])
  kind!: typeof RUN_KIND_IMPORT;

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
