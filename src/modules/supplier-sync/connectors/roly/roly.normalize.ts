import {
  cleanCode,
  cleanText,
  hasOwn,
  isAllowedMediaUrl,
  isEmptyValue,
  normalizeEan,
  normalizeHex,
  normalizePrice,
  normalizeStock,
  setOwn,
  splitImages,
  titleCase,
} from '../normalize.util';
import type {
  ModelStub,
  NormalizedCategory,
  NormalizedModel,
  NormalizedVariant,
  PriceState,
} from '../supplier-connector';
import { ROLY_FIELDS, ROLY_SHAPES } from './roly.shapes';

// Row -> normalized value for the Roly connector (design 2.4). Pure. Rows
// arrive already checked by the shape table; fields are read only through
// ROLY_FIELDS.

type Row = Record<string, unknown>;

const EXTRA_MAX_KEYS = 20;
const EXTRA_MAX_TEXT = 200;
const EXTRA_MAX_KEY = 80;
const MEASURES_MAX_TEXT = 500;
/** Longest code the ledger columns hold (varchar 64). */
export const CODE_MAX = 64;

/**
 * A key code that fits its ledger column, else null. An over-long code is
 * refused (the caller reports the row) instead of being cut: two codes with
 * the same first 64 characters would collide in one insert.
 */
function keyCode(v: unknown): string | null {
  const code = cleanCode(v);
  return code !== null && code.length <= CODE_MAX ? code : null;
}

/** MEASURES of a variant as bounded text (shape unconfirmed), else null. */
function measuresText(v: unknown): string | null {
  if (isEmptyValue(v)) return null;
  if (Array.isArray(v) && v.length === 0) return null;
  const text = typeof v === 'string' ? v : JSON.stringify(v);
  return typeof text === 'string' && text !== ''
    ? text.slice(0, MEASURES_MAX_TEXT)
    : null;
}

/** Unknown scalar fields of a row, bounded. Kept out of the hash. */
function extraOf(row: Row, known: Record<string, unknown>): Row {
  const out: Row = {};
  let n = 0;
  for (const [k, v] of Object.entries(row)) {
    if (hasOwn(known, k) || n >= EXTRA_MAX_KEYS) continue;
    const key = k.slice(0, EXTRA_MAX_KEY);
    if (typeof v === 'string') setOwn(out, key, v.slice(0, EXTRA_MAX_TEXT));
    else if (typeof v === 'number' || typeof v === 'boolean') {
      setOwn(out, key, v);
    } else continue;
    n += 1;
  }
  return out;
}

function scalarText(v: unknown, max = 64): string | null {
  if (typeof v === 'boolean') return String(v);
  return cleanText(v, max);
}

export function normalizeListRow(row: Row): ModelStub | null {
  const F = ROLY_FIELDS.listRow;
  const code = keyCode(row[F.code]);
  if (code === null) return null;
  return { code, lastModified: cleanText(row[F.lastModified], 40) };
}

export function normalizeModelRow(
  row: Row,
  opts: { catalog: string; mediaHostSuffixes: readonly string[] },
): NormalizedModel | null {
  const F = ROLY_FIELDS.model;
  const code = keyCode(row[F.code]);
  if (code === null) return null;
  const titleSrc = cleanText(row[F.title]);
  const genderSrc = cleanText(row[F.gender], 64);
  const familySrc = cleanText(row[F.family], 64);
  const images = splitImages(row[F.images], opts.mediaHostSuffixes);
  const measure = splitImages(row[F.measureImages], opts.mediaHostSuffixes);
  return {
    code,
    // The catalog asked says the origin only when it is a single brand.
    origin:
      opts.catalog === 'roly' || opts.catalog === 'stamina'
        ? opts.catalog
        : null,
    gender: titleCase(genderSrc),
    gender_src: genderSrc,
    family: titleCase(familySrc),
    family_src: familySrc,
    last_modified: cleanText(row[F.lastModified], 40),
    text: {
      title: titleCase(titleSrc),
      title_src: titleSrc,
      description: cleanText(row[F.description]),
      composition: cleanText(row[F.composition]),
      observations: cleanText(row[F.observations]),
    },
    images: images.urls,
    measure_images: measure.urls,
    images_dropped: images.dropped + measure.dropped,
    extra: extraOf(row, ROLY_SHAPES.model.fields),
  };
}

export function normalizeVariantRow(
  row: Row,
  opts: { mediaHostSuffixes: readonly string[] },
): NormalizedVariant | null {
  const F = ROLY_FIELDS.variant;
  const sku = keyCode(row[F.sku]);
  const modelCode = keyCode(row[F.modelCode]);
  if (sku === null || modelCode === null) return null;
  const price = normalizePrice(row[F.price]);
  const priceState: PriceState = price.ok
    ? price.zero
      ? 'zero'
      : 'ok'
    : price.empty
      ? 'empty'
      : 'unparsed';
  const titleSrc = cleanText(row[F.title]);
  const colorSrc = cleanText(row[F.color], 128);
  // IMAGE may hold a comma-separated list (the supplier's plugin takes the
  // first entry: explode(",", IMAGE)[0]); a list kept whole would still
  // parse as ONE valid URL on the media host.
  const imageValue = row[F.image];
  const imageRaw =
    typeof imageValue === 'string' && !isEmptyValue(imageValue)
      ? (imageValue
          .split(',')
          .map((p) => p.trim())
          .find((p) => p !== '') ?? null)
      : null;
  const imageOk =
    imageRaw !== null && isAllowedMediaUrl(imageRaw, opts.mediaHostSuffixes);
  const extra = extraOf(row, ROLY_SHAPES.variant.fields);
  // Kept as bounded text, outside the hash, until the probe shows its shape.
  const measures = measuresText(row[F.measures]);
  if (measures !== null) setOwn(extra, F.measures, measures);
  return {
    sku,
    model_code: modelCode,
    color_code: cleanCode(row[F.colorCode]),
    size_code: cleanCode(row[F.sizeCode]),
    ean: normalizeEan(row[F.ean]),
    price: price.ok ? price.amount : null,
    price_state: priceState,
    text: {
      title: titleCase(titleSrc),
      title_src: titleSrc,
      color: titleCase(colorSrc),
      color_src: colorSrc,
      size: scalarText(row[F.size]),
    },
    color_hex: normalizeHex(row[F.colorHex]),
    color_hex2: normalizeHex(row[F.colorHex2]),
    image: imageOk ? imageRaw : null,
    image_dropped: imageRaw !== null && !imageOk,
    weight: scalarText(row[F.weight], 32),
    box: scalarText(row[F.box], 32),
    shop_original: scalarText(row[F.shopOriginal], 64),
    extra,
  };
}

export function normalizeCategoryRow(row: Row): NormalizedCategory | null {
  const F = ROLY_FIELDS.category;
  const id = keyCode(row[F.id]);
  if (id === null) return null;
  const nameSrc = cleanText(row[F.name], 200);
  return {
    id,
    parent_id: cleanCode(row[F.parentId]),
    name: titleCase(nameSrc),
    name_src: nameSrc,
  };
}

export function normalizeCategoryLink(
  row: Row,
): { modelCode: string | null; categoryId: string } | null {
  const F = ROLY_FIELDS.categoryLink;
  const categoryId = keyCode(row[F.id]);
  if (categoryId === null) return null;
  return { modelCode: cleanCode(row[F.modelCode]), categoryId };
}

export function normalizeStockRow(
  row: Row,
): { sku: string; quantity: number | null } | null {
  const F = ROLY_FIELDS.stock;
  const sku = keyCode(row[F.sku]);
  if (sku === null) return null;
  return { sku, quantity: normalizeStock(row[F.quantity]) };
}
