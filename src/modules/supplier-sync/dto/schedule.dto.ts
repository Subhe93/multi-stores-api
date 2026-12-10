import { IsBoolean, IsObject, IsOptional, IsString, MaxLength } from 'class-validator';
import { HOLD_NOTE_MAX } from '../supplier-sync.constants';

// Request shapes of the schedule and admin routes
// (plans/namez-business/PHASE4-DESIGN.md, section 14). Type validators
// only: the settings of each kind are checked in the service with
// parseScheduleSettings (schedule/schedule.types.ts), which names the first
// bad key and never echoes a value (SUPPLIER_SCHEDULE_SETTINGS_INVALID). The
// kind is a path parameter, checked with isScheduleKind
// (SUPPLIER_SCHEDULE_KIND_INVALID).

/**
 * PUT /stores/my/supplier-sync/schedule/:kind. `settings` keys left out
 * keep their defaults (CatalogScheduleSettings / StockScheduleSettings).
 */
export class UpdateScheduleDto {
  @IsBoolean()
  enabled!: boolean;

  @IsOptional()
  @IsObject()
  settings?: Record<string, unknown>;
}

/** POST /admin/supplier-sync/connections/:id/hold. */
export class HoldConnectionDto {
  @IsString()
  @MaxLength(HOLD_NOTE_MAX)
  note!: string;
}
