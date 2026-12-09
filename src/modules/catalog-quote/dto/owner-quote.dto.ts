import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsISO8601,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { LIST_LIMIT_MAX, QUOTE_STATUSES } from '../catalog-quote.constants';

export class ListQuoteRequestsQueryDto {
  @IsOptional()
  @IsIn(QUOTE_STATUSES)
  status?: (typeof QUOTE_STATUSES)[number];

  // Matches number, company, email and name.
  @IsOptional()
  @IsString()
  @MaxLength(120)
  q?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100000)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(LIST_LIMIT_MAX)
  limit?: number;
}

export class ExportQuoteRequestsQueryDto {
  @IsOptional()
  @IsIn(QUOTE_STATUSES)
  status?: (typeof QUOTE_STATUSES)[number];

  @IsOptional()
  @IsISO8601()
  from?: string;

  @IsOptional()
  @IsISO8601()
  to?: string;
}

export class UpdateQuoteStatusDto {
  @IsIn(QUOTE_STATUSES)
  status: (typeof QUOTE_STATUSES)[number];
}

export class UpdateQuoteNoteDto {
  // Empty text clears the note.
  @IsString()
  @MaxLength(4000)
  internal_note: string;
}

export class ResendQuoteMailDto {
  @IsIn(['owner', 'customer', 'both'])
  target: 'owner' | 'customer' | 'both';
}
