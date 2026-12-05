import {
  IsString,
  IsOptional,
  ValidateIf,
  IsNumber,
  IsEnum,
  IsArray,
  ValidateNested,
  MaxLength,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ProductStatus, ImportMode, PricingType } from '@prisma/client';
import { UploadUrl } from '../../../common/uploads/upload-url.transform';
import { RTE_DESCRIPTION_MAX_CHARS } from '../../../common/html/rich-text-limits';

// ── Sub-DTOs ──────────────────────────────────────────────

export class CustomProductTranslationDto {
  @IsString()
  locale: string;

  @IsString()
  title: string;

  // Rich-text HTML of one locale; capped like the product description
  // (M176, review R10).
  @IsOptional()
  @IsString()
  @MaxLength(RTE_DESCRIPTION_MAX_CHARS)
  description?: string;

  @IsString()
  slug: string;
}

export class CustomProductVariantDto {
  @IsString()
  variant_id: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Type(() => Number)
  custom_price?: number;
}

export class CustomProductFieldValueDto {
  @IsString()
  custom_field_id: string;

  @IsOptional()
  @IsString()
  value?: string;

  @IsOptional()
  @IsString()
  @UploadUrl()
  file_url?: string;
}

// ── Create DTO ────────────────────────────────────────────

export class CreateCustomProductDto {
  @IsString()
  product_id: string;

  @IsEnum(ImportMode)
  import_mode: ImportMode;

  @IsEnum(PricingType)
  pricing_type: PricingType;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Type(() => Number)
  final_price?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Type(() => Number)
  margin_amount?: number;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CustomProductVariantDto)
  selected_variants?: CustomProductVariantDto[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CustomProductFieldValueDto)
  field_values?: CustomProductFieldValueDto[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @UploadUrl()
  mockup_image_urls?: string[];

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CustomProductTranslationDto)
  translations: CustomProductTranslationDto[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  bundle_ids?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  creator_category_ids?: string[];

  // M6: the primary collection (breadcrumb / feed path). Must be one of
  // creator_category_ids; null/absent = auto (see resolvePrimaryCreatorCategory).
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  primary_creator_category_id?: string | null;
}

// ── Update DTO ────────────────────────────────────────────

export class UpdateCustomProductDto {
  @IsOptional()
  @IsEnum(PricingType)
  pricing_type?: PricingType;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Type(() => Number)
  final_price?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Type(() => Number)
  margin_amount?: number;

  @IsOptional()
  @IsEnum(ProductStatus)
  status?: ProductStatus;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CustomProductVariantDto)
  selected_variants?: CustomProductVariantDto[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CustomProductFieldValueDto)
  field_values?: CustomProductFieldValueDto[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @UploadUrl()
  mockup_image_urls?: string[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CustomProductTranslationDto)
  translations?: CustomProductTranslationDto[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  bundle_ids?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  creator_category_ids?: string[];

  // M6: the primary collection (breadcrumb / feed path). Must be one of
  // creator_category_ids; null/absent = auto (see resolvePrimaryCreatorCategory).
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  primary_creator_category_id?: string | null;
}
