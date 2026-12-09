import { isAllowedMediaUrl } from '../connectors/normalize.util';
import {
  BRAND_DISPLAY,
  BRAND_MAX,
  EXTERNAL_REF_MAX,
  MAX_GALLERY_IMAGES,
  modelRef,
  MPN_MAX,
  optionNamesFor,
  variantRef,
} from './apply.constants';
import type {
  ApplySettings,
  ImageCreate,
  LedgerModelView,
  LedgerVariantView,
  ModelPrice,
  OptionConfig,
  ProductCreate,
  TextCreate,
  VariantCreate,
} from './apply.types';
import { axisCodes, type OptionValues } from './option-builder';
import { buildDescription, buildSlugBase, buildTitle, safeLine } from './text';

// Supplier model -> shop rows (PHASE2-DESIGN 3.1 to 3.5, 7). Pure.
//
// Nothing here names a stock code column, a purchase price or any other cost:
// those columns are never written by the import. A sale price comes only
// from the ModelPrice handed in and is used at create only.

/**
 * A ledger row counts as "at the supplier" only when the read the run writes
 * from saw it last (R2); a row of an older read is missing, whatever its
 * state says.
 */
export function isPresent(
  row: { state: string; last_seen_run_id: string | null },
  settings: ApplySettings,
): boolean {
  return (
    row.state === 'ACTIVE' &&
    row.last_seen_run_id !== null &&
    row.last_seen_run_id === settings.ledger_run_id
  );
}

/** Whether the variant is an outlet item the connection leaves out. */
export function isExcludedOutlet(
  variant: LedgerVariantView,
  settings: ApplySettings,
): boolean {
  return settings.exclude_outlet && variant.raw.outlet === true;
}

/**
 * The active flag the import wants for a variant (3.5): at the supplier, not
 * a left-out outlet item, and not hidden by the price resolver. `uncatalog`
 * is recorded by the connector and does not change the flag.
 */
export function wantsActive(
  variant: LedgerVariantView,
  settings: ApplySettings,
  price: ModelPrice,
): boolean {
  if (!isPresent(variant, settings)) return false;
  if (isExcludedOutlet(variant, settings)) return false;
  return price.variants.get(variant.supplier_sku)?.hide !== true;
}

/** Product.brand: the display name of the model's origin; null when unknown. */
export function brandOf(model: LedgerModelView): string | null {
  const origin =
    typeof model.origin === 'string' ? model.origin.trim().toLowerCase() : '';
  if (origin === '' || !Object.hasOwn(BRAND_DISPLAY, origin)) return null;
  return safeLine(BRAND_DISPLAY[origin], BRAND_MAX);
}

/** Product.mpn: the model code. */
export function mpnOf(model: LedgerModelView): string | null {
  return safeLine(model.supplier_code, MPN_MAX);
}

/** Option names of a model: canonical text of the store's primary locale. */
export function optionNamesOf(
  variants: readonly LedgerVariantView[],
  primaryLocale: string,
): { color: string | null; size: string | null } {
  const names = optionNamesFor(primaryLocale);
  return {
    color: axisCodes(variants, 'color').length ? names.color : null,
    size: axisCodes(variants, 'size').length ? names.size : null,
  };
}

/** `options` of a variant: {<colour option name>: value, <size option name>: value}. */
export function variantOptions(
  variant: LedgerVariantView,
  names: { color: string | null; size: string | null },
  values: OptionValues,
): Record<string, string> {
  const out: Record<string, string> = {};
  const put = (
    name: string | null,
    code: string | null,
    map: Record<string, string>,
  ) => {
    if (name === null || code === null || !Object.hasOwn(map, code)) return;
    Object.defineProperty(out, name, {
      value: map[code],
      enumerable: true,
      writable: true,
      configurable: true,
    });
  };
  put(names.color, variant.color_code, values.color);
  put(names.size, variant.size_code, values.size);
  return out;
}

/** Every reference of the model fits the shop column. */
export function refsFit(
  connectorKey: string,
  model: LedgerModelView,
  variants: readonly LedgerVariantView[],
): boolean {
  if (modelRef(connectorKey, model.supplier_code).length > EXTERNAL_REF_MAX) {
    return false;
  }
  return variants.every(
    (v) => variantRef(connectorKey, v.supplier_sku).length <= EXTERNAL_REF_MAX,
  );
}

export function mapVariantCreate(input: {
  variant: LedgerVariantView;
  settings: ApplySettings;
  price: ModelPrice;
  names: { color: string | null; size: string | null };
  values: OptionValues;
}): VariantCreate {
  const { variant, settings, price } = input;
  const active = wantsActive(variant, settings, price);
  return {
    supplier_sku: variant.supplier_sku,
    external_ref: variantRef(
      settings.scope.connector_key,
      variant.supplier_sku,
    ),
    options: variantOptions(variant, input.names, input.values),
    price_adjustment:
      price.variants.get(variant.supplier_sku)?.price_adjustment ?? '0',
    is_active: active,
    sync_deactivated: !active,
    recreated: variant.variant_id !== null,
  };
}

/** Product columns of a first import (3.1). Always a draft. */
export function mapProductCreate(input: {
  model: LedgerModelView;
  settings: ApplySettings;
  price: ModelPrice;
  option_config: OptionConfig;
  primary_creator_category_id: string | null;
}): ProductCreate {
  const { model, settings } = input;
  return {
    external_ref: modelRef(settings.scope.connector_key, model.supplier_code),
    category_id: settings.platform_category_id,
    product_type: 'TRADITIONAL',
    base_price: input.price.priced ? input.price.base_price : '0',
    track_inventory: true,
    brand: brandOf(model),
    mpn: mpnOf(model),
    variant_option_config: input.option_config,
    status: 'DRAFT',
    primary_creator_category_id: input.primary_creator_category_id,
  };
}

/** The one translation of a first import (3.2); null without a model name. */
export function mapTextCreate(
  model: LedgerModelView,
  settings: ApplySettings,
): TextCreate | null {
  const title = buildTitle(model, settings.text_lang);
  if (title === null) return null;
  const locale = settings.scope.primary_locale;
  return {
    locale,
    title,
    description: buildDescription(model, settings.text_lang, locale),
    slug_base: buildSlugBase(model, settings.text_lang, locale),
  };
}

/**
 * Gallery addresses of a model for image mode 'supplier_url' (section 7):
 * https on a supplier media host only, without duplicates, at most
 * MAX_GALLERY_IMAGES. `refused` counts the addresses left out for their host
 * or scheme.
 */
export function galleryUrls(
  model: LedgerModelView,
  settings: ApplySettings,
): { urls: string[]; refused: number } {
  const raw: unknown = model.raw.images;
  const urls: string[] = [];
  let refused = 0;
  if (Array.isArray(raw)) {
    for (const v of raw) {
      if (typeof v !== 'string' || v === '') continue;
      if (!isAllowedMediaUrl(v, settings.media_host_suffixes)) {
        refused += 1;
        continue;
      }
      if (urls.length < MAX_GALLERY_IMAGES && !urls.includes(v)) urls.push(v);
    }
  }
  return { urls, refused };
}

export function mapImages(
  urls: readonly string[],
  opts: { first_sort_order: number; feature_first: boolean },
): ImageCreate[] {
  return urls.map((url, i) => ({
    url,
    sort_order: opts.first_sort_order + i,
    is_featured: opts.feature_first && i === 0,
  }));
}
