import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';

/** Max lines per POST /storefront/:slug/cart-fields (QShot hand-off). */
export const CART_FIELDS_MAX_LINES = 20;

/** One cart line whose personalization fields the cart must render. */
export class CartFieldsLineDto {
  @IsOptional()
  @IsString()
  @MaxLength(64)
  product_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  custom_product_id?: string;
}

/** POST /storefront/:slug/cart-fields */
export class CartFieldsDto {
  /** Page locale (product slug of the fallback link); omitted = store language. */
  @IsOptional()
  @IsString()
  @MaxLength(10)
  @Matches(/^[a-zA-Z]{2,3}([-_][a-zA-Z0-9]{2,4})?$/)
  locale?: string;

  @IsArray()
  @ArrayMaxSize(CART_FIELDS_MAX_LINES)
  @ValidateNested({ each: true })
  @Type(() => CartFieldsLineDto)
  lines: CartFieldsLineDto[];
}
