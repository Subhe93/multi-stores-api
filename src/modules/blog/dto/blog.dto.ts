import { Type } from 'class-transformer';
import {
  IsArray,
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

// M184 DTOs. The validator checks types and generous sizes only (the global
// ValidationPipe: whitelist + forbidNonWhitelisted); every real rule (limits,
// locales, store ownership) is checked by the services with coded errors, so
// the dashboard never shows raw validator text for a normal edit.

// Text sizes here are DoS bounds, far above the real limits of §3.3.
const SHORT = 2000;
const BODY = 400_000;
const ID = 64;

// ── Posts ───────────────────────────────────────────────────────────────────

export class BlogPostTranslationDto {
  @IsString()
  @MaxLength(10)
  locale: string;

  @IsString()
  @MaxLength(SHORT)
  title: string;

  @IsOptional()
  @IsString()
  @MaxLength(SHORT)
  slug?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(SHORT)
  excerpt?: string | null;

  @IsString()
  @MaxLength(BODY)
  body: string;

  @IsOptional()
  @IsString()
  @MaxLength(SHORT)
  cover_alt?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(SHORT)
  meta_title?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(SHORT)
  meta_desc?: string | null;

  @IsBoolean()
  is_published: boolean;
}

/** `{ id }` of an existing tag, or `{ new_name, locale }` (D18). */
export class BlogTagInputDto {
  @IsOptional()
  @IsString()
  @MaxLength(ID)
  id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(SHORT)
  new_name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(10)
  locale?: string;
}

export class BlogPostProductDto {
  @IsIn(['product', 'custom_product'])
  kind: 'product' | 'custom_product';

  @IsString()
  @MaxLength(ID)
  id: string;
}

export class BlogPostWriteDto {
  // `updated_at` as the owner read it (PUT only). Checked by the service.
  @IsOptional()
  @IsString()
  @MaxLength(40)
  expected_updated_at?: string;

  @IsOptional()
  @IsString()
  @MaxLength(ID)
  category_id: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(SHORT)
  cover_url: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(SHORT)
  author_name: string | null;

  // M186: author entity id; omitted on PUT = keep, null / '' = none.
  @IsOptional()
  @IsString()
  @MaxLength(ID)
  author_id?: string | null;

  @IsBoolean()
  is_featured: boolean;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => BlogTagInputDto)
  tags: BlogTagInputDto[];

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => BlogPostProductDto)
  products: BlogPostProductDto[];

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => BlogPostTranslationDto)
  translations: BlogPostTranslationDto[];
}

export class BlogPublishDto {
  @IsOptional()
  @IsString()
  @MaxLength(40)
  published_at?: string;
}

export class RemovalRedirectDto {
  @IsIn(['blog', 'none', 'category', 'product'])
  kind: 'blog' | 'none' | 'category' | 'product';

  @IsOptional()
  @IsString()
  @MaxLength(ID)
  id?: string;
}

export class BlogUnpublishDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => RemovalRedirectDto)
  redirect_to?: RemovalRedirectDto;
}

/** DELETE /posts/:id?redirect=blog|none|category:<id>|product:<id> */
export class BlogDeleteQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  redirect?: string;
}

/** GET /posts (read leniently by the service). */
export class OwnerPostsQueryDto {
  @IsOptional() @IsString() @MaxLength(20) status?: string;
  @IsOptional() @IsString() @MaxLength(ID) category_id?: string;
  @IsOptional() @IsString() @MaxLength(ID) tag_id?: string;
  // M186: author id, or `none` = posts without an author entity.
  @IsOptional() @IsString() @MaxLength(ID) author_id?: string;
  @IsOptional() @IsString() @MaxLength(10) locale?: string;
  @IsOptional() @IsString() @MaxLength(10) missing_locale?: string;
  @IsOptional() @IsString() @MaxLength(SHORT) q?: string;
  @IsOptional() @IsString() @MaxLength(10) page?: string;
  @IsOptional() @IsString() @MaxLength(10) limit?: string;
}

// ── Categories ──────────────────────────────────────────────────────────────

export class BlogCategoryTranslationDto {
  @IsString()
  @MaxLength(10)
  locale: string;

  @IsString()
  @MaxLength(SHORT)
  name: string;

  @IsOptional()
  @IsString()
  @MaxLength(SHORT)
  slug?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  description?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(SHORT)
  meta_title?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(SHORT)
  meta_desc?: string | null;
}

export class BlogCategoryWriteDto {
  @IsOptional()
  @IsString()
  @MaxLength(40)
  expected_updated_at?: string;

  @IsOptional()
  @IsString()
  @MaxLength(ID)
  parent_id: string | null;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => BlogCategoryTranslationDto)
  translations: BlogCategoryTranslationDto[];
}

export class BlogCategoryOrderDto {
  @IsOptional()
  @IsString()
  @MaxLength(ID)
  parent_id: string | null;

  @IsArray()
  @IsString({ each: true })
  @MaxLength(ID, { each: true })
  ids: string[];
}

// ── Tags ────────────────────────────────────────────────────────────────────

export class BlogTagTranslationDto {
  @IsString()
  @MaxLength(10)
  locale: string;

  @IsString()
  @MaxLength(SHORT)
  name: string;

  @IsOptional()
  @IsString()
  @MaxLength(SHORT)
  slug?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  description?: string | null;
}

export class BlogTagWriteDto {
  @IsOptional()
  @IsString()
  @MaxLength(40)
  expected_updated_at?: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => BlogTagTranslationDto)
  translations: BlogTagTranslationDto[];
}

export class OwnerTagsQueryDto {
  @IsOptional() @IsString() @MaxLength(SHORT) q?: string;
  @IsOptional() @IsString() @MaxLength(10) locale?: string;
  @IsOptional() @IsString() @MaxLength(10) page?: string;
  @IsOptional() @IsString() @MaxLength(10) limit?: string;
}

// ── Authors (M186) ──────────────────────────────────────────────────────────

export class BlogAuthorLinksDto {
  @IsOptional() @IsString() @MaxLength(SHORT) website?: string | null;
  @IsOptional() @IsString() @MaxLength(SHORT) instagram?: string | null;
  @IsOptional() @IsString() @MaxLength(SHORT) linkedin?: string | null;
  @IsOptional() @IsString() @MaxLength(SHORT) x?: string | null;
  @IsOptional() @IsString() @MaxLength(SHORT) facebook?: string | null;
  @IsOptional() @IsString() @MaxLength(SHORT) tiktok?: string | null;
  @IsOptional() @IsString() @MaxLength(SHORT) youtube?: string | null;
}

export class BlogAuthorTranslationDto {
  @IsString()
  @MaxLength(10)
  locale: string;

  @IsOptional()
  @IsString()
  @MaxLength(SHORT)
  name?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(SHORT)
  job_title?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  bio?: string | null;
}

export class BlogAuthorWriteDto {
  @IsOptional()
  @IsString()
  @MaxLength(40)
  expected_updated_at?: string;

  @IsString()
  @MaxLength(SHORT)
  name: string;

  @IsOptional()
  @IsString()
  @MaxLength(SHORT)
  slug?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(SHORT)
  avatar_url?: string | null;

  @IsOptional()
  @IsInt()
  @Min(-1_000_000)
  @Max(1_000_000)
  sort_order?: number;

  @IsOptional()
  @ValidateNested()
  @Type(() => BlogAuthorLinksDto)
  links?: BlogAuthorLinksDto;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => BlogAuthorTranslationDto)
  translations: BlogAuthorTranslationDto[];
}

export class OwnerAuthorsQueryDto {
  @IsOptional() @IsString() @MaxLength(SHORT) q?: string;
  @IsOptional() @IsString() @MaxLength(10) page?: string;
  @IsOptional() @IsString() @MaxLength(10) limit?: string;
}

// ── Public ──────────────────────────────────────────────────────────────────

/** Common public query (read leniently; bad search input -> BLOG_QUERY_INVALID). */
export class PublicBlogQueryDto {
  @IsOptional() @IsString() @MaxLength(10) locale?: string;
  @IsOptional() @IsString() @MaxLength(100) market?: string;
  @IsOptional() @IsString() @MaxLength(10) preview?: string;
}

export class PublicPostsQueryDto extends PublicBlogQueryDto {
  @IsOptional() @IsString() @MaxLength(10) page?: string;
  @IsOptional() @IsString() @MaxLength(10) limit?: string;
  @IsOptional() @IsString() @MaxLength(SHORT) category?: string;
  @IsOptional() @IsString() @MaxLength(SHORT) tag?: string;
  // M186: author archive (slug).
  @IsOptional() @IsString() @MaxLength(SHORT) author?: string;
  // Long enough for a too-long search to reach the coded 400.
  @IsOptional() @IsString() @MaxLength(SHORT) s?: string;
  @IsOptional() @IsString() @MaxLength(10) featured?: string;
  @IsOptional() @IsString() @MaxLength(10) sticky?: string;
  @IsOptional() @IsString() @MaxLength(ID) exclude?: string;
}
