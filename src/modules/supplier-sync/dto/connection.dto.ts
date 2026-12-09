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
  MAX_DETAIL_BATCH,
  MAX_PAUSE_MS,
  MIN_PAUSE_MS,
} from '../supplier-sync.constants';

// Only type and length validators: a validation message names the property
// and the rule, never the value sent. Values against the connector's lists
// (catalog, languages) are checked in the service, by code.

export class ConnectionConfigDto {
  @IsOptional()
  @IsString()
  @MaxLength(32)
  catalog?: string;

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
