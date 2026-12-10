import { Type } from 'class-transformer';
import {
  Equals,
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
  GALLERY_CAP_MAX,
  GALLERY_CAP_MIN,
  MEDIA_DAILY_MB_MAX,
  MEDIA_DAILY_MB_MIN,
  MEDIA_MODES,
  MEDIA_PAUSE_MS_MAX,
  MEDIA_PAUSE_MS_MIN,
  MEDIA_PERMISSION_ALLOWS,
  MEDIA_PERMISSION_REFERENCE_MAX,
  MEDIA_QUOTA_MB_MIN,
  MEDIA_RECHECK_DAYS_MAX,
  MEDIA_SOURCE_STATUSES,
  type MediaMode,
  type MediaPermissionAllows,
  type MediaSourceStatus,
} from '../media/media.constants';

// Request shapes of the media routes (plans/namez-business/PHASE5-DESIGN.md,
// section 17). The service additionally refuses a save while a run is
// active (SUPPLIER_RUN_ACTIVE), a quota above MEDIA_QUOTA_MB_OWNER_MAX for
// an owner, and records `confirmed_by` / `confirmed_at` itself: a request
// can never name who confirmed.

/** The owner's confirmation that the supplier's written permission exists. */
export class MediaPermissionDto {
  @IsIn(MEDIA_PERMISSION_ALLOWS)
  allows!: MediaPermissionAllows;

  /** For example "email from the supplier, 2026-12-xx". */
  @IsString()
  @MaxLength(MEDIA_PERMISSION_REFERENCE_MAX)
  reference!: string;

  /** The dialog's checkbox: "I hold the supplier's written permission". */
  @IsBoolean()
  @Equals(true)
  confirm!: true;
}

/** PUT /stores/my/supplier-sync/media/settings. */
export class UpdateMediaSettingsDto {
  @IsOptional()
  @IsIn(MEDIA_MODES)
  media_mode?: MediaMode;

  /** Absent: unchanged. Null: the record is removed. */
  @IsOptional()
  @ValidateNested()
  @Type(() => MediaPermissionDto)
  permission?: MediaPermissionDto | null;

  @IsOptional()
  @IsInt()
  @Min(GALLERY_CAP_MIN)
  @Max(GALLERY_CAP_MAX)
  gallery_cap?: number;

  @IsOptional()
  @IsInt()
  @Min(MEDIA_PAUSE_MS_MIN)
  @Max(MEDIA_PAUSE_MS_MAX)
  pause_ms?: number;

  @IsOptional()
  @IsInt()
  @Min(MEDIA_DAILY_MB_MIN)
  @Max(MEDIA_DAILY_MB_MAX)
  daily_mb?: number;

  /** Upper bound checked in the service (owner vs admin). */
  @IsOptional()
  @IsInt()
  @Min(MEDIA_QUOTA_MB_MIN)
  quota_mb?: number;

  /** 0 = never. */
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MEDIA_RECHECK_DAYS_MAX)
  recheck_days?: number;
}

/** GET /stores/my/supplier-sync/media/sources. */
export class MediaSourcesQueryDto {
  @IsOptional()
  @IsIn(MEDIA_SOURCE_STATUSES)
  status?: MediaSourceStatus;

  /** Model code or file name. */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  q?: string;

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
