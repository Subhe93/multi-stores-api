// Public answers of the supplier_sync storefront reads (plans/namez-business/
// PHASE7-DESIGN.md, sections 5.5, 5.6 and 7) and the pure helpers that build
// them. No database here.
//
// What never leaves: supplier cost, a stock quantity on hand, a warehouse,
// the login, the raw ledger payload and any address on a supplier host. Of
// stock only the flags of the facts' `stock` block leave (PHASE4-DESIGN 3.7).

import type { SupplierFactsStockBlock } from '../stock/stock.types';

/** Requests per minute per client address, both routes. */
export const SUPPLIER_STOREFRONT_THROTTLE = {
  default: { limit: 60, ttl: 60_000 },
};

/** The one answer of both routes for everything that is not there. */
export const SUPPLIER_NOT_AVAILABLE = {
  code: 'NOT_AVAILABLE',
  message: 'Not available.',
} as const;

/** Seconds a facts answer may be kept by a browser or a shared cache. */
export const FACTS_MAX_AGE_S = 300;
/** Ledger variants read for the weight and quantity ranges of one model. */
export const FACTS_MAX_LEDGER_VARIANTS = 500;
/** Sibling models listed as "other versions". */
export const FACTS_MAX_VERSIONS = 12;

/** An article code as a visitor may type or follow it. */
const CODE = /^[A-Za-z0-9._-]{2,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOCALE = /^[a-z]{2}(-[a-z]{2})?$/;

/** The trimmed code when it has the allowed shape, else null. */
export function cleanArticleCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const code = raw.trim();
  return CODE.test(code) ? code : null;
}

export const isUuid = (raw: unknown): raw is string =>
  typeof raw === 'string' && UUID.test(raw);

/** A request locale when it looks like one, else null. */
export function cleanLocale(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const locale = raw.trim().toLowerCase();
  return LOCALE.test(locale) ? locale : null;
}

/**
 * The spellings a typed code is looked up with: as typed, upper case, lower
 * case (one to three values). They go into one `IN (...)` on the existing
 * unique indexes, so a code stored in either case is found whatever case the
 * visitor types, without a case-insensitive scan. A code stored in mixed case
 * is found only when typed exactly.
 */
export function codeSpellings(code: string): string[] {
  return [...new Set([code, code.toUpperCase(), code.toLowerCase()])];
}

// -- Statement budget ------------------------------------------------------------
// Counted as SQL statements, the unit the database spec measures. The client
// sends one statement per call plus one per relation in its `select` when the
// parent row exists (no join), so the store read is two statements (Store,
// then its language config) and a found product is two (Product, then its
// translations or variants).

/**
 * Longest path of the article-number lookup, a model id the ledger knows
 * but the shop does not, answered by a hand-made product: Store,
 * StoreLanguageConfig, SupplierConnection, Product by model reference (miss,
 * so no translations statement), SupplierVariant (miss), SupplierModel by
 * model id, Product of that model (miss), Product by plain data,
 * ProductTranslation. An article number that names a variant is eight.
 */
export const GO_MAX_STATEMENTS = 9;

/**
 * Facts of a model without a sibling key (every model today): Store,
 * StoreLanguageConfig, Product, ProductVariant, SupplierConnection,
 * SupplierModel, SupplierVariant and, for a product with synced variants,
 * SupplierSyncSchedule (the stock stamp, PHASE4-DESIGN 3.7).
 */
export const FACTS_STATEMENTS_WITHOUT_VERSIONS = 8;

/**
 * Longest path of the facts read: the eight above plus, for a model with a
 * sibling key, SupplierModel siblings and, when one of another gender
 * exists, Product of the siblings, ProductTranslation and ProductImage.
 */
export const FACTS_MAX_STATEMENTS = 12;

// -- External references -------------------------------------------------------
// The import (phase 2) writes `sup:<connector>:model:<code>` on a product and
// `sup:<connector>:variant:<sku>` on a variant. Until the ledger carries a
// product id, these references are the link between shop rows and ledger rows.

export const modelRef = (connector: string, code: string): string =>
  `sup:${connector}:model:${code}`;

export const variantRef = (connector: string, sku: string): string =>
  `sup:${connector}:variant:${sku}`;

export function parseSupplierRef(
  ref: string | null | undefined,
  kind: 'model' | 'variant',
): { connector: string; code: string } | null {
  if (!ref) return null;
  const m = /^sup:([^:]+):(model|variant):(.+)$/.exec(ref);
  return m && m[2] === kind ? { connector: m[1], code: m[3] } : null;
}

// -- Answers -------------------------------------------------------------------

export interface SupplierGoAnswer {
  /** Slug of the product in the request locale. */
  slug: string;
  /** Set when the code names one variant. */
  variant_id?: string;
}

export interface FactsRange {
  min: number;
  max: number;
}

export interface FactsVersion {
  slug: string;
  title: string;
  /** Gender of the sibling model as the supplier names it. */
  gender: string | null;
  image_url: string | null;
}

export interface SupplierFactsAnswer {
  model_code: string;
  /** The supplier's model id, when it differs from the model code. */
  model_id?: string;
  brand?: string;
  composition?: string;
  care?: string;
  /** Weight of one piece (logistics, not fabric weight), with its unit. */
  weight?: FactsRange;
  weight_unit?: string;
  /** Pieces per pack. */
  pack_units?: FactsRange;
  /** Pieces per box. */
  box_units?: FactsRange;
  /** Same as pack_units, under its earlier name. */
  pack_size?: FactsRange;
  /** Smallest quantity and the step above it. */
  min_qty?: FactsRange;
  step_qty?: FactsRange;
  standards?: string[];
  size_chart?: string[];
  variants: { variant_id: string; article: string }[];
  versions: FactsVersion[];
  /**
   * Known / unknown, incoming stock and the freshness stamp per variant
   * (PHASE4-DESIGN 3.7). Absent when the setting `publish` is off, when no
   * stock run ever succeeded, or when the product has no synced variant.
   */
  stock?: SupplierFactsStockBlock;
}

// -- Readers of the ledger payload ----------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

const TEXT_MAX = 2000;

function cleanText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text ? text.slice(0, TEXT_MAX) : null;
}

/**
 * One text field of a model payload (`raw.text[<lang>][<field>]`) in the
 * request locale, else English, else the first language that has it.
 */
export function modelText(
  raw: unknown,
  field: string,
  locale: string | null,
): string | null {
  const text = isRecord(raw) ? raw.text : null;
  if (!isRecord(text)) return null;
  const read = (lang: string): string | null => {
    const entry = text[lang];
    return isRecord(entry) ? cleanText(entry[field]) : null;
  };
  const base = locale ? locale.split('-')[0] : null;
  for (const lang of [locale, base, 'en']) {
    if (!lang || !Object.prototype.hasOwnProperty.call(text, lang)) continue;
    const hit = read(lang);
    if (hit) return hit;
  }
  for (const lang of Object.keys(text)) {
    const hit = read(lang);
    if (hit) return hit;
  }
  return null;
}

/**
 * Name of the model text field that holds the care instructions. Null: no
 * documented field does. The supplier's `observations` is a free note that
 * may hold anything, so it is not published as care text on an assumption.
 * With null the answer has no `care`.
 */
export const CARE_TEXT_FIELD: string | null = null;

/** Care text of a model payload; null while no field is named. */
export function careOf(
  raw: unknown,
  locale: string | null,
  field: string | null = CARE_TEXT_FIELD,
): string | null {
  return field ? modelText(raw, field, locale) : null;
}

function positiveNumber(value: unknown): number | null {
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value.trim().replace(',', '.'))
        : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Smallest and largest positive number of one field over the variant
 * payloads; null when no variant has one.
 */
export function rangeOf(
  raws: readonly unknown[],
  field: string,
): FactsRange | null {
  let min = Infinity;
  let max = -Infinity;
  for (const raw of raws) {
    const n = isRecord(raw) ? positiveNumber(raw[field]) : null;
    if (n === null) continue;
    if (n < min) min = n;
    if (n > max) max = n;
  }
  return max >= min ? { min, max } : null;
}

const UNIT = /^[A-Za-z]{1,8}$/;

/**
 * Weight range of the variant payloads with its unit; null unless every
 * variant that has a weight names the same unit. A weight without a unit is
 * not published: a number alone says nothing.
 */
export function weightOf(
  raws: readonly unknown[],
): { range: FactsRange; unit: string } | null {
  let unit: string | null = null;
  const weighed: unknown[] = [];
  for (const raw of raws) {
    if (!isRecord(raw) || positiveNumber(raw.weight) === null) continue;
    const u = typeof raw.weight_unit === 'string' ? raw.weight_unit.trim() : '';
    if (!UNIT.test(u)) return null;
    if (unit !== null && unit.toLowerCase() !== u.toLowerCase()) return null;
    unit ??= u;
    weighed.push(raw);
  }
  const range = rangeOf(weighed, 'weight');
  return range && unit ? { range, unit } : null;
}

/**
 * Field names of `raw.extra` that hold the standards of a model. Empty: no
 * documented field holds them, so the answer has no `standards`.
 */
export const STANDARDS_EXTRA_FIELDS: readonly string[] = [];

export function standardsOf(raw: unknown): string[] {
  const extra = isRecord(raw) ? raw.extra : null;
  if (!isRecord(extra)) return [];
  const out: string[] = [];
  for (const field of STANDARDS_EXTRA_FIELDS) {
    const value = extra[field];
    for (const item of Array.isArray(value) ? value : [value]) {
      const text = cleanText(item);
      if (text && !out.includes(text)) out.push(text.slice(0, 120));
    }
  }
  return out.slice(0, 20);
}

/**
 * Whether an image address is inside our own storage: a path under
 * /uploads/. A supplier address is never sent to the browser.
 */
export function isOwnStoragePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^\/uploads\/[^\s\\]+$/.test(value) &&
    !value.includes('..')
  );
}

/** Size chart images of a model payload that are in our own storage. */
export function sizeChartOf(raw: unknown): string[] {
  const list = isRecord(raw) ? raw.measure_images : null;
  if (!Array.isArray(list)) return [];
  return list.filter(isOwnStoragePath).slice(0, 8);
}
