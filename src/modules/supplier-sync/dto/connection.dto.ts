import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { ReauthDto } from '../../security/dto/security.dto';
import {
  CALLS_PER_DAY_MAX,
  CALLS_PER_DAY_MIN,
  MAX_DETAIL_BATCH,
  MAX_PAUSE_MS,
  MAX_WAREHOUSES,
  MAX_WRITE_PAUSE_MS,
  MIN_PAUSE_MS,
  MIN_WRITE_PAUSE_MS,
} from '../supplier-sync.constants';

// Only type and length validators: a validation message names the property
// and the rule, never the value sent. Values against the connector's lists
// (environment, brand, languages, warehouses, price and fetch choices) are
// checked in the service, by code.

export class ConnectionConfigDto {
  @IsOptional()
  @IsString()
  @MaxLength(16)
  environment?: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  brand?: string;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_WAREHOUSES)
  @IsString({ each: true })
  @MaxLength(8, { each: true })
  warehouses?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(16)
  price_base?: string;

  @IsOptional()
  @IsString()
  @MaxLength(8)
  price_tier?: string;

  @IsOptional()
  @IsString()
  @MaxLength(16)
  fetch_mode?: string;

  @IsOptional()
  @IsBoolean()
  include_outlet?: boolean;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(2)
  @IsString({ each: true })
  @MaxLength(10, { each: true })
  source_langs?: string[];

  @IsOptional()
  @IsInt()
  @Min(MIN_PAUSE_MS)
  @Max(MAX_PAUSE_MS)
  pause_ms?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_DETAIL_BATCH)
  detail_batch?: number;

  // -- Import writer (PHASE2-DESIGN 9.2) --------------------------------------

  /**
   * Platform category every imported product is filed under; null clears
   * it. That it names an active category is checked in the service.
   */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  platform_category_id?: string | null;

  /** Pause between two model transactions of an apply, in ms. */
  @IsOptional()
  @IsInt()
  @Min(MIN_WRITE_PAUSE_MS)
  @Max(MAX_WRITE_PAUSE_MS)
  write_pause_ms?: number;

  // -- Phase 4 (PHASE4-DESIGN 4, 7.2, 11.2): no column, read by
  // resolveCallsPerDay / resolveFailureMail.

  /** Supplier calls per connection in any 24 h. */
  @IsOptional()
  @IsInt()
  @Min(CALLS_PER_DAY_MIN)
  @Max(CALLS_PER_DAY_MAX)
  calls_per_day?: number;

  /** The store's copy of the failure mail (the admin's copy is always sent). */
  @IsOptional()
  @IsBoolean()
  failure_mail?: boolean;
}

/** PUT /stores/my/supplier-sync/connection (+ step-up when a login is sent). */
export class SaveConnectionDto extends ReauthDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(32)
  connector_key!: string;

  // Write-only. Sent together with `password`, or not at all.
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  username?: string;

  // Write-only; never trimmed.
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  password?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => ConnectionConfigDto)
  config?: ConnectionConfigDto;
}

/** DELETE /stores/my/supplier-sync/connection/credentials (step-up only). */
export class RemoveCredentialsDto extends ReauthDto {}
