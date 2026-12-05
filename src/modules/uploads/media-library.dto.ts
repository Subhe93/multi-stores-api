import { Transform, Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import {
  MEDIA_LIBRARY_SOURCE_VALUES,
  type MediaLibrarySource,
} from './media-library.config';

export const MEDIA_LIST_DEFAULT_LIMIT = 40;
export const MEDIA_LIST_MAX_LIMIT = 100;
export const MEDIA_SORT_VALUES = ['newest', 'oldest'] as const;
export type MediaSort = (typeof MEDIA_SORT_VALUES)[number];

/** Query of `GET /media` (M179 phase A). */
export class ListMediaQueryDto {
  /**
   * Search text: file name, or title / SKU of one of the caller's products.
   * Trimmed; an empty value counts as "no search"; otherwise 2-80 characters.
   */
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    return trimmed === '' ? undefined : trimmed;
  })
  @IsString()
  @Length(2, 80)
  q?: string;

  @IsOptional()
  @IsIn(MEDIA_LIBRARY_SOURCE_VALUES)
  source?: MediaLibrarySource | 'all';

  @IsOptional()
  @IsIn(MEDIA_SORT_VALUES)
  sort?: MediaSort;

  /** Opaque value of a previous response's `next_cursor`. */
  @IsOptional()
  @IsString()
  @MaxLength(400)
  cursor?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MEDIA_LIST_MAX_LIMIT)
  limit?: number;
}
