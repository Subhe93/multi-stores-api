import {
  IsString,
  IsOptional,
  IsBoolean,
  IsNumber,
  IsInt,
  IsObject,
  Min,
  MaxLength,
  ValidateIf,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';

/** Variant mpn: trimmed, '' becomes null (clears). */
const trimMpn = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() || null : value;

export class CreateVariantDto {
  @IsOptional()
  @IsString()
  sku?: string;

  // Manufacturer part number of this variant (feeds prefer it over the
  // product's mpn).
  @IsOptional()
  @Transform(trimMpn)
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @MaxLength(70)
  mpn?: string | null;

  @IsOptional()
  @IsNumber()
  @Type(() => Number)
  price_adjustment?: number;

  @IsOptional()
  @IsNumber()
  @Type(() => Number)
  compare_at_price?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Type(() => Number)
  stock_quantity?: number;

  @IsObject()
  options: Record<string, string>; // { "size": "L", "color": "black" }
}

export class UpdateVariantDto {
  @IsOptional()
  @IsString()
  sku?: string;

  // Manufacturer part number of this variant (feeds prefer it over the
  // product's mpn).
  @IsOptional()
  @Transform(trimMpn)
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @MaxLength(70)
  mpn?: string | null;

  @IsOptional()
  @IsNumber()
  @Type(() => Number)
  price_adjustment?: number;

  @IsOptional()
  @IsNumber()
  @Type(() => Number)
  compare_at_price?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Type(() => Number)
  stock_quantity?: number;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;

  @IsOptional()
  @IsObject()
  options?: Record<string, string>;
}
