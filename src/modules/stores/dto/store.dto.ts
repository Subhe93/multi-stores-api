import {
  IsString,
  IsOptional,
  IsBoolean,
  IsArray,
  ArrayMaxSize,
  IsEnum,
  IsIn,
  IsObject,
  Matches,
  MinLength,
  MaxLength,
} from 'class-validator';
import { Transform } from 'class-transformer';
import { StoreStatus, StoreType } from '@prisma/client';
import { SUPPORTED_CURRENCIES } from '../../../common/money/currency.util';
import { UploadUrl } from '../../../common/uploads/upload-url.transform';

const SLUG_REGEX = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const SLUG_MESSAGE =
  'slug must be lowercase letters, digits, and hyphens (no leading/trailing hyphen)';

// Accepts an empty string (means "clear the domain") OR a valid hostname like
// shop.example.com. Apex domains (example.com) are allowed too, but the user
// must point a CNAME to the platform — they're responsible for DNS setup.
const DOMAIN_REGEX =
  /^$|^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const DOMAIN_MESSAGE =
  'custom_domain must be a valid domain like shop.example.com';

// Tracking ids (Namez go-live 3.9). An empty string clears the id; the
// service stores NULL (and upper-cases the GA4/TikTok ids, which is why the
// regexes are case-insensitive). Public ids only, so no secret ever lands here.
export const GA4_MEASUREMENT_ID_REGEX = /^$|^G-[A-Z0-9]{4,}$/i;
export const GA4_MEASUREMENT_ID_MESSAGE =
  'ga4_measurement_id must look like G-XXXXXXXXXX';
export const META_PIXEL_ID_REGEX = /^$|^[0-9]{5,32}$/;
export const META_PIXEL_ID_MESSAGE = 'meta_pixel_id must be digits only';
export const TIKTOK_PIXEL_ID_REGEX = /^$|^[A-Z0-9]{8,64}$/i;
export const TIKTOK_PIXEL_ID_MESSAGE =
  'tiktok_pixel_id must be letters and digits only';
// Microsoft Clarity project ids are short lower-case alphanumeric strings
// (10 characters today, e.g. "sxtuobatm6"); 8-12 leaves a little room. The
// service stores them lower-cased, so any case is accepted here.
export const CLARITY_PROJECT_ID_REGEX = /^$|^[a-z0-9]{8,12}$/i;
export const CLARITY_PROJECT_ID_MESSAGE =
  'clarity_project_id must be 8-12 letters and digits';
// Google Tag Manager container ids look like "GTM-WH48P24B". Any case is
// accepted here; the service stores them upper-cased.
export const GTM_CONTAINER_ID_REGEX = /^$|^GTM-[A-Z0-9]{4,12}$/i;
export const GTM_CONTAINER_ID_MESSAGE =
  'gtm_container_id must look like GTM-XXXXXXX';
// off = never loaded; preview = only browsers that opened the store with
// ?gtm_preview=1 (Tag Assistant testing); live = every consenting visitor.
export const GTM_MODES = ['off', 'preview', 'live'] as const;
export type GtmMode = (typeof GTM_MODES)[number];
export const GTM_MODE_MESSAGE = 'gtm_mode must be off, preview or live';

// Meta Conversions API (server-side Purchase). The access token is a secret:
// write-only, stored encrypted, never returned (the owner payload carries
// `meta_capi_token_set` instead). Empty string or null clears either field.
export const META_CAPI_TOKEN_MAX_LENGTH = 600;
export const META_CAPI_TOKEN_REGEX = /^$|^[A-Za-z0-9_\-|]+$/;
export const META_CAPI_TOKEN_MESSAGE =
  'meta_capi_token must be a Meta access token (letters, digits, "_", "-", "|")';
export const META_TEST_EVENT_CODE_REGEX = /^$|^[A-Za-z0-9_-]{1,40}$/;
export const META_TEST_EVENT_CODE_MESSAGE =
  'meta_test_event_code must be letters, digits, "_" or "-" (max 40)';

const trimString = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

export class CreateStoreDto {
  @IsString()
  @MinLength(2)
  @MaxLength(50)
  @Matches(SLUG_REGEX, { message: SLUG_MESSAGE })
  slug: string;

  @IsString()
  name: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsString()
  primary_locale?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  secondary_locales?: string[];

  // MARKETPLACE or INDEPENDENT (creator-only products, direct charges).
  // Omitted: derived from the creator's onboarding_profile.account_kind
  // (marketplace → MARKETPLACE, else INDEPENDENT). Chosen once at creation —
  // creators cannot change it afterwards; only an admin can via
  // PUT /stores/by-creator/:creatorId.
  @IsOptional()
  @IsEnum(StoreType)
  store_type?: StoreType;
}

/**
 * PUT /stores/my/trader-details. Shape-checked here; the real rules (Luhn
 * checksum, VAT format, required fields) live in trader-details.ts and
 * answer 400 TRADER_DETAILS_INVALID with the offending `fields`.
 */
export class TraderDetailsDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  legal_name?: string;

  @IsOptional()
  @IsString()
  @IsIn(['company', 'private'])
  business_type?: 'company' | 'private';

  @IsOptional()
  @IsString()
  @MaxLength(32)
  org_number?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  vat_number?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  address_line1?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  address_line2?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  postal_code?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  city?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2)
  country?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  phone?: string;

  @IsOptional()
  @IsString()
  @MaxLength(254)
  support_email?: string;
}

/**
 * PUT /stores/my/merchant-policies (M170 C). Shape guard only: the real
 * rules live in merchant-policies.ts and answer 400
 * MERCHANT_POLICIES_INVALID with the offending `fields`.
 */
export class MerchantPoliciesDto {
  @IsOptional()
  @IsObject()
  handling?: Record<string, unknown> | null;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  returns?: unknown[] | null;

  // M172: personalised products are published as not returnable.
  @IsOptional()
  @IsBoolean()
  personalized_no_returns?: boolean | null;
}

/** PUT /admin/stores/:id/status */
export class AdminStoreStatusDto {
  @IsEnum(StoreStatus)
  @IsIn([
    StoreStatus.LIVE,
    StoreStatus.CHANGES_REQUESTED,
    StoreStatus.SUSPENDED,
    StoreStatus.PAUSED,
  ])
  status: 'LIVE' | 'CHANGES_REQUESTED' | 'SUSPENDED' | 'PAUSED';

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  reason?: string;
}

/** GET /admin/stores */
export class AdminStoresQueryDto {
  @IsOptional()
  @IsString()
  status?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  q?: string;

  @IsOptional()
  @IsString()
  page?: string;

  @IsOptional()
  @IsString()
  limit?: string;
}

export class UpdateStoreDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(50)
  @Matches(SLUG_REGEX, { message: SLUG_MESSAGE })
  slug?: string;

  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsString()
  @UploadUrl()
  logo_url?: string;

  @IsOptional()
  @IsString()
  @UploadUrl()
  favicon_url?: string;

  @IsOptional()
  @IsString()
  @MaxLength(253)
  @Matches(DOMAIN_REGEX, { message: DOMAIN_MESSAGE })
  custom_domain?: string;

  // Creator "Store active" toggle: reinterpreted as LIVE↔PAUSED only
  // (409 STORE_STATUS_TRANSITION from any other status). Never written as a
  // column directly — it is derived from `status`.
  @IsOptional()
  @IsBoolean()
  is_active?: boolean;

  // Toggle storefront caching for this store. When false the storefront is
  // served always-fresh (uncached).
  @IsOptional()
  @IsBoolean()
  cache_enabled?: boolean;

  // Cash on delivery availability at checkout (off by default).
  @IsOptional()
  @IsBoolean()
  cod_enabled?: boolean;

  // Marketplace stores only: show the provider (vendor) name/logo on the
  // storefront for resold products. Off by default.
  @IsOptional()
  @IsBoolean()
  show_vendor_name?: boolean;

  // Presentment currency. Independent stores only — the service rejects it for
  // marketplace stores, which are charged on the platform account. Null/empty
  // clears it back to the platform default.
  @IsOptional()
  @IsString()
  @IsIn([...SUPPORTED_CURRENCIES, ''], {
    message: 'currency must be a supported ISO-4217 code',
  })
  currency?: string;

  // Checkout behaviour overrides (M5.1). Validated and normalized by the
  // service (modules/stores/checkout-settings.ts); null clears them back to
  // the platform defaults.
  @IsOptional()
  @IsObject()
  checkout_settings?: Record<string, unknown> | null;

  // Step-up for a new/changed `checkout_settings.external_site_url` (headless
  // booking P3): the current password, plus a 2FA code when 2FA is on. Never
  // stored; ignored by every other change (`external_focus`, the focused
  // storefront switch, included: the site URL already asked for it).
  @IsOptional()
  @IsString()
  @MaxLength(200)
  current_password?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  totp_code?: string;

  // Tracking + cookie consent (Namez go-live 3.9). Empty string or null
  // clears an id. The storefront only loads a tracker whose id is set.
  @IsOptional()
  @IsString()
  @MaxLength(32)
  @Matches(GA4_MEASUREMENT_ID_REGEX, { message: GA4_MEASUREMENT_ID_MESSAGE })
  ga4_measurement_id?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  @Matches(META_PIXEL_ID_REGEX, { message: META_PIXEL_ID_MESSAGE })
  meta_pixel_id?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  @Matches(TIKTOK_PIXEL_ID_REGEX, { message: TIKTOK_PIXEL_ID_MESSAGE })
  tiktok_pixel_id?: string | null;

  // Microsoft Clarity project id. Unlike the other trackers it is always
  // consent-gated on the storefront (consent_required=false does not apply).
  @IsOptional()
  @IsString()
  @MaxLength(32)
  @Matches(CLARITY_PROJECT_ID_REGEX, { message: CLARITY_PROJECT_ID_MESSAGE })
  clarity_project_id?: string | null;

  // Google Tag Manager container id (M188). Always marketing-gated on the
  // storefront (consent_required=false does not apply).
  @IsOptional()
  @IsString()
  @MaxLength(16)
  @Matches(GTM_CONTAINER_ID_REGEX, { message: GTM_CONTAINER_ID_MESSAGE })
  gtm_container_id?: string | null;

  @IsOptional()
  @IsIn(GTM_MODES, { message: GTM_MODE_MESSAGE })
  gtm_mode?: GtmMode;

  // false = load the trackers without asking (the creator takes the legal
  // responsibility); true (default) = cookie banner first.
  @IsOptional()
  @IsBoolean()
  consent_required?: boolean;

  // Meta Conversions API access token (write-only, see above). Omitted =
  // the stored token is kept.
  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(META_CAPI_TOKEN_MAX_LENGTH)
  @Matches(META_CAPI_TOKEN_REGEX, { message: META_CAPI_TOKEN_MESSAGE })
  meta_capi_token?: string | null;

  // Meta "test event code" (Events Manager > Test events). While set, it is
  // sent with every server event.
  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(40)
  @Matches(META_TEST_EVENT_CODE_REGEX, {
    message: META_TEST_EVENT_CODE_MESSAGE,
  })
  meta_test_event_code?: string | null;
}

// Admin-only store update: also allows switching the store type. The creator
// update endpoint keeps using UpdateStoreDto, where store_type is rejected by
// the global forbidNonWhitelisted validation.
export class AdminUpdateStoreDto extends UpdateStoreDto {
  @IsOptional()
  @IsEnum(StoreType)
  store_type?: StoreType;
}

export class UpdateThemeDto {
  @IsObject()
  theme_config: Record<string, any>;
}

export class UpdateThemeSelectionDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  @Matches(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/, {
    message: 'theme_key must be lowercase letters, digits, and hyphens',
  })
  theme_key?: string;

  @IsOptional()
  @IsObject()
  theme_customizations?: Record<string, any>;

  // When true, applying the theme resets the store to the theme's defaults:
  // clears theme_customizations and strips brand overrides (colours, fonts,
  // typography) from theme_config, while preserving non-brand config such as
  // socials, contact, SEO and translations.
  @IsOptional()
  @IsBoolean()
  reset_customizations?: boolean;
}

export class UpdateLanguageDto {
  @IsOptional()
  @IsString()
  primary_locale?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  secondary_locales?: string[];

  @IsOptional()
  @IsBoolean()
  auto_translate?: boolean;
}
