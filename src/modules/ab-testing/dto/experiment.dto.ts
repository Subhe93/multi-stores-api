import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { PaginationDto } from '../../../common/dto/pagination.dto';

// The validator only checks shapes and hard upper bounds (so a wrong type is
// a plain 400). Every rule an admin can run into while filling the form is
// checked by the service and answered with a stable code: AB_NAME_INVALID,
// AB_NOTES_TOO_LONG, AB_SPLIT_INVALID, AB_TOO_MANY_PRODUCTS,
// AB_PRODUCT_INVALID, AB_CODE_TOO_LARGE, AB_CSS_FORBIDDEN, AB_JS_FORBIDDEN.

/** Hard bound of a code box in characters (the byte cap is the service's). */
const CODE_HARD_MAX = 100_000;

export const AB_PRODUCT_KINDS = ['product', 'custom_product'] as const;
export type AbProductKind = (typeof AB_PRODUCT_KINDS)[number];

export class AbProductRefDto {
  @IsIn(AB_PRODUCT_KINDS)
  kind: AbProductKind;

  @IsUUID()
  id: string;
}

/** POST /admin/ab-testing/experiments */
export class CreateAbExperimentDto {
  @IsUUID()
  store_id: string;

  @IsString()
  @MaxLength(500)
  name: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  notes?: string | null;

  @IsOptional()
  @IsInt()
  split_b?: number;

  @IsOptional()
  @IsString()
  @MaxLength(CODE_HARD_MAX)
  css?: string;

  @IsOptional()
  @IsString()
  @MaxLength(CODE_HARD_MAX)
  js?: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AbProductRefDto)
  products?: AbProductRefDto[];
}

/** PATCH /admin/ab-testing/experiments/:id (only the fields to change). */
export class UpdateAbExperimentDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  notes?: string | null;

  @IsOptional()
  @IsInt()
  split_b?: number;

  @IsOptional()
  @IsString()
  @MaxLength(CODE_HARD_MAX)
  css?: string;

  @IsOptional()
  @IsString()
  @MaxLength(CODE_HARD_MAX)
  js?: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AbProductRefDto)
  products?: AbProductRefDto[];
}

/** POST /admin/ab-testing/experiments/:id/duplicate */
export class DuplicateAbExperimentDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  name?: string;
}

export const AB_STATUSES = ['DRAFT', 'RUNNING', 'PAUSED', 'ENDED'] as const;

/** GET /admin/ab-testing/experiments */
export class AdminAbExperimentsQueryDto extends PaginationDto {
  @IsOptional()
  @IsUUID()
  store_id?: string;

  @IsOptional()
  @IsIn(AB_STATUSES)
  status?: (typeof AB_STATUSES)[number];

  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;
}

/** GET /stores/my/ab-testing/experiments (a draft is never listed). */
export class OwnerAbExperimentsQueryDto extends PaginationDto {
  @IsOptional()
  @IsIn(['RUNNING', 'PAUSED', 'ENDED'])
  status?: 'RUNNING' | 'PAUSED' | 'ENDED';
}

/** GET /admin/ab-testing/stores/:storeId/products */
export class AbProductPickerQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;
}

/** PUT /admin/ab-testing/stores/:storeId/settings */
export class AbTestingSettingsDto {
  @IsBoolean()
  require_consent: boolean;
}
