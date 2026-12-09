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
  MAX_MODEL_LIMIT,
  OUTLET_MODES,
  RUN_KIND_IMPORT,
  RUN_MODE_DRY_RUN,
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
  stock_sample?: boolean;
}

/** POST /stores/my/supplier-sync/runs. Phase 1 accepts one kind and mode. */
export class StartRunDto {
  @IsIn([RUN_KIND_IMPORT])
  kind!: typeof RUN_KIND_IMPORT;

  @IsIn([RUN_MODE_DRY_RUN])
  mode!: typeof RUN_MODE_DRY_RUN;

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
