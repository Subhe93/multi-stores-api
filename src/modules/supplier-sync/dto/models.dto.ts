import { Type } from 'class-transformer';
import {
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

// Routes of the models screen (PHASE2-DESIGN section 17), under
// /stores/my/supplier-sync:
//
//   GET  /models?state=&q=&page=&limit=   -> SupplierModelsAnswer
//   POST /models/:code/exclude            -> SupplierModelView
//   POST /models/:code/include            -> SupplierModelView
//   POST /models/:code/unlock  {field}    -> SupplierModelView
//
// Only type and length validators: a validation message names the property
// and the rule, never the value sent. The values (LEDGER_MODEL_STATES,
// FIELD_GROUPS) are checked in the service, by code. `:code` is the model
// code, at most MODEL_CODE_MAX characters, checked in the service too.

export const MODELS_PAGE_LIMIT_DEFAULT = 50;
export const MODELS_PAGE_LIMIT_MAX = 100;
/** Page x limit stays far inside a 32-bit row offset. */
export const MODELS_PAGE_MAX = 100_000;
export const MODELS_QUERY_MAX = 64;

export class ModelsQueryDto {
  /** 'ACTIVE' | 'MISSING' | 'ARCHIVED' | 'EXCLUDED'; absent = all. */
  @IsOptional()
  @IsString()
  @MaxLength(12)
  state?: string;

  /** Start of a model code or of a model id; case is ignored. */
  @IsOptional()
  @IsString()
  @MaxLength(MODELS_QUERY_MAX)
  q?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  // Bounded: the page becomes an integer row offset in SQL.
  @Max(MODELS_PAGE_MAX)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MODELS_PAGE_LIMIT_MAX)
  limit?: number;
}

/** POST /models/:code/unlock. */
export class UnlockModelDto {
  /** A field group: 'title' | 'description' | 'brand' | 'mpn' | 'status'. */
  @IsString()
  @MaxLength(16)
  field!: string;
}

/** One lock of a model, as the models screen shows it. */
export interface ModelLockView {
  /** Field group. */
  field: string;
  /** ISO time the lock was recorded. */
  at: string;
}

/**
 * One ledger model. No cost, no price, no supplier address: codes, states
 * and what the import did.
 */
export interface SupplierModelView {
  /** Model code with its family code (the key of the routes). */
  code: string;
  model_id: string | null;
  /** 'roly' | 'stamina' | null. */
  brand: string | null;
  /** Model name in the first source language, bounded; null when empty. */
  name: string | null;
  /** 'ACTIVE' | 'MISSING' | 'ARCHIVED' | 'EXCLUDED' (effectiveModelState). */
  state: string;
  /** 'owner' | 'product_deleted' while the state is EXCLUDED, else null. */
  excluded_reason: string | null;
  variant_count: number;
  missing_count: number;
  /** The product written for the model; null before the first import. */
  product_id: string | null;
  /** Status of that product; null when there is none or it was deleted. */
  product_status: string | null;
  locks: ModelLockView[];
  /** CREATE | UPDATE | UNCHANGED | SKIP | ERROR | ARCHIVE | RESTORE. */
  last_apply_action: string | null;
  last_apply_run_id: string | null;
  applied_at: Date | null;
  last_seen_at: Date;
}

export interface SupplierModelsAnswer {
  items: SupplierModelView[];
  total: number;
  page: number;
  limit: number;
  /** Models of the connection by state, for the filter tabs. */
  by_state: Record<string, number>;
}
