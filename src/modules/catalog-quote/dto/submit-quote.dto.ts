import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsDefined,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { MAX_LINES } from '../catalog-quote.constants';

// The DTOs check the type and a generous size only (whitelist +
// forbidNonWhitelisted come from the global pipe), so a validation message
// never echoes a typed value. The rules a person can break (required fields,
// the email and organisation-number format, limits) live in
// quote-contact.ts / the submit service and answer coded errors (QUOTE_*).
//
// A request names variants and quantities only: no price, title or total is
// accepted from the client. The server recomputes everything.

/** Raw lines accepted before duplicate variants are merged. */
export const RAW_LINES_MAX = MAX_LINES * 2;

export class QuoteLineDto {
  @IsUUID()
  variant_id: string;

  // 1..MAX_QTY_PER_LINE; the upper limit answers QUOTE_LIMIT_EXCEEDED.
  @IsInt()
  @Min(1)
  quantity: number;
}

export class QuoteContactDto {
  @IsString()
  @MaxLength(120)
  name: string;

  @IsString()
  @MaxLength(160)
  company: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  org_number?: string;

  @IsString()
  @MaxLength(254)
  email: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  phone?: string;

  // ISO date (YYYY-MM-DD), today .. +3 years.
  @IsOptional()
  @IsString()
  @MaxLength(10)
  needed_by?: string;

  // 'NONE' | 'PRINT' | 'EMBROIDERY' | 'UNSURE'
  @IsOptional()
  @IsString()
  @MaxLength(16)
  print_choice?: string;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  message?: string;
}

/** POST /storefront/:slug/quote-requests/preview */
export class PreviewQuoteDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(RAW_LINES_MAX)
  @ValidateNested({ each: true })
  @Type(() => QuoteLineDto)
  lines: QuoteLineDto[];

  @IsOptional()
  @IsString()
  @MaxLength(8)
  locale?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  market_key?: string;
}

/** POST /storefront/:slug/quote-requests */
export class SubmitQuoteRequestDto extends PreviewQuoteDto {
  // Chosen by the browser once per filled-in form: a retry of the same
  // submit answers the first result again instead of a second request.
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{16,64}$/, {
    message:
      'idempotency_key must be 16 to 64 characters of A-Z, a-z, 0-9, _ or -',
  })
  idempotency_key: string;

  // Without IsDefined a missing `contact` would skip the nested validation.
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => QuoteContactDto)
  contact: QuoteContactDto;

  @IsOptional()
  @IsString()
  @MaxLength(253)
  hostname?: string;

  // Honeypot: a hidden field a person never fills in.
  @IsOptional()
  @IsString()
  @MaxLength(200)
  website?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  turnstile_token?: string;
}
