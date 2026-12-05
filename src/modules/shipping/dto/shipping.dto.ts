import {
  ArrayMaxSize,
  ArrayMinSize,
  Matches,
  IsString,
  IsOptional,
  IsBoolean,
  IsNumber,
  IsInt,
  IsArray,
  IsEnum,
  IsObject,
  IsNotEmpty,
  ValidateNested,
  Min,
  Max,
  MaxLength,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { ShippingMethodType } from '@prisma/client';

// Bounds that keep dashboard input sane: nothing ships in more than a year,
// and sort orders are small integers (they only order a handful of methods).
const MAX_ESTIMATED_DAYS = 365;
const MAX_SORT_ORDER = 1000;

/** Trim string input before validation (so "   " fails @IsNotEmpty). */
const trim = () =>
  Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  );

// ── Methods ─────────────────────────────────────────────────────────────────

export class CreateShippingMethodDto {
  @trim()
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  name: string;

  // Per-locale display names keyed by locale code, e.g. { "sv": "Standardfrakt" }.
  // Validated as a plain object; the service keeps only string values.
  @IsOptional()
  @IsObject()
  translations?: Record<string, string>;

  @IsOptional()
  @IsEnum(ShippingMethodType)
  type?: ShippingMethodType;

  @IsNumber()
  @Min(0)
  @Type(() => Number)
  base_cost: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Type(() => Number)
  per_item_cost?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Type(() => Number)
  free_threshold?: number | null;

  @IsInt()
  @Min(0)
  @Max(MAX_ESTIMATED_DAYS)
  @Type(() => Number)
  estimated_days_min: number;

  @IsInt()
  @Min(0)
  @Max(MAX_ESTIMATED_DAYS)
  @Type(() => Number)
  estimated_days_max: number;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_SORT_ORDER)
  @Type(() => Number)
  sort_order?: number;
}

export class UpdateShippingMethodDto {
  @IsOptional()
  @trim()
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  name?: string;

  // Nullable on purpose: sending null clears every translation.
  @IsOptional()
  @IsObject()
  translations?: Record<string, string> | null;

  @IsOptional()
  @IsEnum(ShippingMethodType)
  type?: ShippingMethodType;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Type(() => Number)
  base_cost?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Type(() => Number)
  per_item_cost?: number;

  // Nullable on purpose: sending null clears the free-shipping threshold.
  // @IsOptional also skips validation for null, so null passes through as-is.
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Type(() => Number)
  free_threshold?: number | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_ESTIMATED_DAYS)
  @Type(() => Number)
  estimated_days_min?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_ESTIMATED_DAYS)
  @Type(() => Number)
  estimated_days_max?: number;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_SORT_ORDER)
  @Type(() => Number)
  sort_order?: number;
}

// ── Zones ───────────────────────────────────────────────────────────────────

export class CreateShippingZoneDto {
  @IsString()
  name: string;

  @IsArray()
  @IsString({ each: true })
  countries: string[]; // ISO codes

  // Legacy single-method cost fields. Optional since methods took over the
  // pricing (the dashboard no longer sends them); they default to a free,
  // same-day zone and only matter for a zone that has no methods yet.
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Type(() => Number)
  base_cost?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Type(() => Number)
  per_item_cost?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Type(() => Number)
  free_threshold?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Type(() => Number)
  estimated_days_min?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Type(() => Number)
  estimated_days_max?: number;

  // Offer only the threshold-free method(s) once a free_threshold is met
  // (hides every other method of the zone, pickup included).
  @IsOptional()
  @IsBoolean()
  hide_others_when_free?: boolean;

  // Methods to create together with the zone.
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateShippingMethodDto)
  methods?: CreateShippingMethodDto[];
}

export class UpdateShippingZoneDto {
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  countries?: string[]; // ISO codes

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Type(() => Number)
  base_cost?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Type(() => Number)
  per_item_cost?: number;

  // Nullable on purpose: sending null clears the free-shipping threshold.
  // @IsOptional also skips validation for null, so null passes through as-is.
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Type(() => Number)
  free_threshold?: number | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Type(() => Number)
  estimated_days_min?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Type(() => Number)
  estimated_days_max?: number;

  // Offer only the threshold-free method(s) once a free_threshold is met
  // (hides every other method of the zone, pickup included).
  @IsOptional()
  @IsBoolean()
  hide_others_when_free?: boolean;
}

// ── Profiles ────────────────────────────────────────────────────────────────

export class CreateShippingProfileDto {
  @IsString()
  name: string;

  @IsOptional()
  @IsBoolean()
  is_default?: boolean;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateShippingZoneDto)
  zones?: CreateShippingZoneDto[];
}

export class UpdateShippingProfileDto {
  @trim()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name: string;
}

// ── Quotes ──────────────────────────────────────────────────────────────────

// POST /shipping/countries: the cart's product ids (custom product ids are
// resolved through their base product, as in the estimate).
export class ShippableCountriesDto {
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  product_ids: string[];
}

export class EstimateShippingDto {
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  product_ids: string[];

  @IsString()
  country_code: string;

  @IsInt()
  @Min(1)
  @Type(() => Number)
  item_count: number;

  @IsNumber()
  @Min(0)
  @Type(() => Number)
  subtotal: number;

  // Locale the method names are resolved in (translations[locale] → name).
  @IsOptional()
  @IsString()
  @MaxLength(10)
  locale?: string;

  // Markets app: the storefront's store and market. With both set and the
  // app on, `subtotal` is read in the market currency and the method costs
  // come back converted (same math as POST /orders/quote). Absent = base
  // currency, unchanged.
  @IsOptional()
  @IsString()
  @MaxLength(64)
  store_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  market_key?: string;

  // Market-preview host: estimate for a DRAFT market too (display only).
  @IsOptional()
  @IsBoolean()
  preview?: boolean;
}

// Most cases one POST /shipping/early-cost prices (a product page asks for
// its variant cards and the buy line together).
export const EARLY_SHIPPING_MAX_SCENARIOS = 24;

export class EarlyShippingScenarioDto {
  @IsInt()
  @Min(1)
  @Max(9999)
  item_count: number;

  // Line total in the storefront's currency (the market's when one is sent).
  @IsNumber()
  @Min(0)
  subtotal: number;
}

// POST /shipping/early-cost (M177 step 2): the early "+ shipping" line of a
// product page. Store and market travel like in EstimateShippingDto.
export class EarlyShippingCostDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  store_id: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  market_key?: string;

  @IsOptional()
  @IsBoolean()
  preview?: boolean;

  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  product_id: string;

  @IsString()
  @Matches(/^[A-Za-z]{2}$/, {
    message: 'country_code must be an ISO 3166-1 alpha-2 code',
  })
  country_code: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(EARLY_SHIPPING_MAX_SCENARIOS)
  @ValidateNested({ each: true })
  @Type(() => EarlyShippingScenarioDto)
  scenarios: EarlyShippingScenarioDto[];
}

export class CalculateShippingDto {
  @IsString()
  profile_id: string;

  @IsString()
  country_code: string;

  @IsInt()
  @Min(1)
  @Type(() => Number)
  item_count: number;

  @IsNumber()
  @Min(0)
  @Type(() => Number)
  subtotal: number;

  @IsOptional()
  @IsString()
  @MaxLength(10)
  locale?: string;
}
