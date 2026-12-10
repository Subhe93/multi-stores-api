import {
  cleanCode,
  cleanText,
  cutText,
  flagWord,
  hasOwn,
  isAllowedMediaUrl,
  isDouble,
  isEmptyValue,
  normalizeEan,
  normalizeFlag,
  normalizeHex,
  normalizePrice,
  normalizeQty,
  setOwn,
  splitImages,
  splitList,
  titleCase,
  type ListSeparator,
} from '../normalize.util';
import type {
  ImagesByKind,
  ModelStub,
  NormalizedCategory,
  NormalizedModel,
  NormalizedPrice,
  NormalizedStock,
  NormalizedVariant,
  PriceTiers,
} from '../supplier-connector';
import { ROLY_FIELDS, ROLY_SHAPES } from './roly.shapes';

// Row -> normalized value for the Roly / Stamina connector on WSCLIENTS
// (plans/namez-business/WSCLIENTS-CONNECTOR-DESIGN.md, sections 3 and 4).
// Pure. Rows arrive already checked by the shape table; fields are read only
// through ROLY_FIELDS. All supplier text is untrusted: it is cleaned and cut
// to a length here and never treated as markup.

type Row = Record<string, unknown>;

const EXTRA_MAX_KEYS = 20;
const EXTRA_MAX_TEXT = 200;
const EXTRA_MAX_KEY = 80;
const TITLE_MAX = 300;
const DESCRIPTION_MAX = 8_000;
const NOTE_MAX = 2_000;
const NAME_MAX = 200;
const MEASURES_MAX_TEXT = 500;
/** Longest code the ledger columns hold (varchar 64). */
export const CODE_MAX = 64;
/** Longest model id (SupplierModel.model_id, varchar 32). */
export const MODEL_ID_MAX = 32;
/** Longest colour / size code (varchar 32). */
const SHORT_CODE_MAX = 32;
/** Addresses kept per image kind and model. */
export const IMAGES_PER_KIND_MAX = 60;
/** Category nesting read, in a row and in a tree. */
export const CATEGORY_DEPTH_MAX = 8;
export const CATEGORY_NODES_MAX = 5_000;
const CATEGORY_IDS_PER_MODEL_MAX = 60;

/**
 * A key code that fits its ledger column, else null. An over-long code is
 * refused (the caller reports the row) instead of being cut: two codes with
 * the same first characters would collide in one insert.
 */
function keyCode(v: unknown, max = CODE_MAX): string | null {
  const code = cleanCode(v);
  return code !== null && code.length <= max ? code : null;
}

/** A non-key code: cut to its column instead of refused. */
function shortCode(v: unknown, max = SHORT_CODE_MAX): string | null {
  const code = cleanCode(v);
  return code === null ? null : cutText(code, max);
}

/**
 * Field names that may carry an amount. The catalogue documents no price
 * field; should an undocumented one appear, it must not land in `raw.extra`,
 * which is not a private column.
 */
const PRICE_LIKE_FIELD =
  /pric|prec|pvp|conf|cost|tarif|amount|importe|dto|discount/i;

/**
 * Unknown scalar fields of a row, bounded and cleaned like any supplier
 * text (names too). Price-like names are left out. Kept out of the hash.
 */
export function extraOf(row: Row, known: Record<string, unknown>): Row {
  const out: Row = {};
  let n = 0;
  for (const [k, v] of Object.entries(row)) {
    if (hasOwn(known, k) || n >= EXTRA_MAX_KEYS) continue;
    const key = cleanText(k, EXTRA_MAX_KEY);
    if (key === null || PRICE_LIKE_FIELD.test(key) || hasOwn(out, key)) {
      continue;
    }
    if (typeof v === 'string') {
      setOwn(out, key, cleanText(v, EXTRA_MAX_TEXT) ?? '');
    } else if (typeof v === 'boolean') setOwn(out, key, v);
    else if (typeof v === 'number' && Number.isFinite(v)) setOwn(out, key, v);
    else continue;
    n += 1;
  }
  return out;
}

/** A model id of the id list (the document is an array of strings). */
export function normalizeModelId(v: unknown): ModelStub | null {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const id = keyCode(v, MODEL_ID_MAX);
  // The id travels in a query string, joined with ';'.
  return id !== null && /^[A-Za-z0-9._-]+$/.test(id) ? { id } : null;
}

// -- Colour ---------------------------------------------------------------------

export interface NormalizedColorData {
  hex: string | null;
  hex2: string | null;
  hexes: string[];
  swatch_url: string | null;
}

/**
 * `colordata`: one hex code, or a composite of up to four codes separated by
 * '/', or (when both are empty) the address of a swatch picture, kept only
 * when it is https on a supplier media host.
 */
export function normalizeColorData(
  v: unknown,
  mediaHostSuffixes: readonly string[],
): NormalizedColorData {
  const F = ROLY_FIELDS.colorData;
  const o: Row =
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : {};
  const own = (name: string): unknown => (hasOwn(o, name) ? o[name] : null);
  const hex = normalizeHex(own(F.hex));
  if (hex !== null) return { hex, hex2: null, hexes: [hex], swatch_url: null };
  const comp = own(F.compHex);
  const hexes: string[] = [];
  if (typeof comp === 'string' && !isEmptyValue(comp)) {
    for (const part of comp.split('/')) {
      const one = normalizeHex(part);
      if (one !== null && hexes.length < 4) hexes.push(one);
    }
  }
  if (hexes.length > 0) {
    return { hex: hexes[0], hex2: hexes[1] ?? null, hexes, swatch_url: null };
  }
  const url = own(F.url);
  const swatch =
    typeof url === 'string' &&
    !isEmptyValue(url) &&
    isAllowedMediaUrl(url.trim(), mediaHostSuffixes)
      ? url.trim()
      : null;
  return { hex: null, hex2: null, hexes: [], swatch_url: swatch };
}

// -- Catalogue row ----------------------------------------------------------------

/** Model-level fields compared between the rows of one model. */
const MODEL_SCALARS = [
  'modelId',
  'modelTitle',
  'description',
  'composition',
  'observations',
  'familyCode',
  'family',
  'genderCode',
  'gender',
  'collections',
  'modelImage',
  'childImage',
  'measures',
  'isNovelty',
  'taric',
  'madeIn',
  'brand',
  'originalBrand',
] as const;
type ModelScalar = (typeof MODEL_SCALARS)[number];

const SCALAR_MAX: Record<ModelScalar, number> = {
  modelId: MODEL_ID_MAX,
  modelTitle: TITLE_MAX,
  description: DESCRIPTION_MAX,
  composition: NOTE_MAX,
  observations: NOTE_MAX,
  familyCode: CODE_MAX,
  family: NAME_MAX,
  genderCode: CODE_MAX,
  gender: NAME_MAX,
  collections: NAME_MAX,
  modelImage: 2_000,
  childImage: 2_000,
  measures: 4_000,
  isNovelty: 16,
  taric: 32,
  madeIn: 64,
  brand: 32,
  originalBrand: 32,
};

/** The four yes / no fields of a row, by their supplier names. */
const FLAG_FIELDS = {
  outlet: ROLY_FIELDS.catalog.isOutlet,
  uncatalog: ROLY_FIELDS.catalog.uncatalog,
  children: ROLY_FIELDS.catalog.isForChildren,
  novelty: ROLY_FIELDS.catalog.isNovelty,
} as const;

/** What one catalogue row says about its model. */
export interface RowModelPart {
  sku: string;
  code: string;
  scalars: Record<ModelScalar, string | null>;
  details: string[];
  views: string[];
  other: string[];
  images_dropped: number;
  category_ids: string[];
  is_for_children: boolean | null;
}

export interface NormalizedCatalogRow {
  variant: NormalizedVariant;
  model: RowModelPart;
  /** itemcode = family code + model id + size code + colour code; null: a part is missing. */
  composition_ok: boolean | null;
  /** Supplier names of the flag fields whose word is not known. */
  flags_unparsed: string[];
  /** Supplier field -> word, for the report's vocabulary list. */
  flag_words: Record<string, string>;
  /** Supplier field -> separators seen inside its list. */
  separators: Record<string, ListSeparator[]>;
}

/** Category ids of a row's `categorytree`, depth first, bounded. */
function rowTreeIds(v: unknown, out: string[], depth = 0): void {
  if (!Array.isArray(v) || depth >= CATEGORY_DEPTH_MAX) return;
  const F = ROLY_FIELDS.rowCategory;
  for (const node of v) {
    if (out.length >= CATEGORY_IDS_PER_MODEL_MAX) return;
    if (!node || typeof node !== 'object' || Array.isArray(node)) continue;
    const o = node as Row;
    const id = hasOwn(o, F.id) ? keyCode(o[F.id]) : null;
    if (id !== null && !out.includes(id)) out.push(id);
    if (hasOwn(o, F.children)) rowTreeIds(o[F.children], out, depth + 1);
  }
}

/** An amount with an optional unit word: '0,0625 kg', '12.50 kg', '0.150'. */
const AMOUNT_WITH_UNIT = /^(\d{1,9}(?:[.,]\d{1,8})?)\s*([A-Za-z]{1,8})?$/;
/** A unit word alone: 'kg' (the documented reading of `weightunit`). */
const UNIT_WORD = /^[A-Za-z]{1,8}$/;

interface Weight {
  weight: string | null;
  weight_unit: string | null;
  box_weight: string | null;
}

/**
 * The two weight fields. Swagger reads `weightunit` as the unit of
 * `weight`; the probe (2026-12-09) showed `weight` = gross weight of a full
 * box ('12.50 kg') and `weightunit` = weight of one piece with a decimal
 * comma ('0,0625 kg' = 12.50 / 200 box units). When `weightunit` holds an
 * amount, it is the piece weight and `weight` is kept as the box weight;
 * when it holds a unit word only, the documented reading stays.
 */
export function normalizeWeight(weightRaw: unknown, unitRaw: unknown): Weight {
  const weightText = cleanText(weightRaw, 32);
  const unitText = cleanText(unitRaw, 32);
  const piece = unitText === null ? null : AMOUNT_WITH_UNIT.exec(unitText);
  if (piece) {
    return {
      weight: piece[1].replace(',', '.'),
      weight_unit: piece[2] ?? null,
      box_weight: weightText,
    };
  }
  const gross = weightText === null ? null : AMOUNT_WITH_UNIT.exec(weightText);
  const unitWord =
    unitText !== null && UNIT_WORD.test(unitText) ? unitText : null;
  return {
    weight: gross ? gross[1].replace(',', '.') : weightText,
    weight_unit: unitWord ?? gross?.[2] ?? null,
    box_weight: null,
  };
}

export function normalizeCatalogRow(
  row: Row,
  opts: { mediaHostSuffixes: readonly string[] },
): NormalizedCatalogRow | null {
  const F = ROLY_FIELDS.catalog;
  const media = opts.mediaHostSuffixes;
  const sku = keyCode(row[F.sku]);
  const code = keyCode(row[F.modelCode]);
  if (sku === null || code === null) return null;

  const flagsUnparsed: string[] = [];
  const flagWords: Record<string, string> = {};
  const flag = (field: string): boolean | null => {
    if (!hasOwn(row, field)) return null;
    const parsed = normalizeFlag(row[field]);
    flagWords[field] = flagWord(row[field]);
    if (!parsed.ok) flagsUnparsed.push(field);
    return parsed.value;
  };
  const separators: Record<string, ListSeparator[]> = {};
  const images = (field: string) => {
    const out = splitImages(row[field], media, IMAGES_PER_KIND_MAX);
    if (out.urls.length + out.dropped > 0) separators[field] = out.separators;
    return out;
  };

  const titleSrc = cleanText(row[F.title], TITLE_MAX);
  const colorSrc = cleanText(row[F.color], NAME_MAX);
  // One picture per variant; a list is not documented, the first entry of
  // one is taken (a list kept whole would parse as ONE address).
  const productImages = splitList(row[F.image]).parts;
  const imageRaw = productImages[0] ?? null;
  const imageOk = imageRaw !== null && isAllowedMediaUrl(imageRaw, media);
  const color = normalizeColorData(row[F.colorData], media);
  const weight = normalizeWeight(row[F.weight], row[F.weightUnit]);
  const outlet = flag(FLAG_FIELDS.outlet);
  const uncatalog = flag(FLAG_FIELDS.uncatalog);
  const children = flag(FLAG_FIELDS.children);
  // Read for the vocabulary and the unparsed check; the model keeps the word.
  flag(FLAG_FIELDS.novelty);

  const colorCode = shortCode(row[F.colorCode]);
  const sizeCode = shortCode(row[F.sizeCode]);
  const scalars = {} as Record<ModelScalar, string | null>;
  for (const name of MODEL_SCALARS) {
    scalars[name] = cleanText(row[F[name]], SCALAR_MAX[name]);
  }
  const parts = [scalars.familyCode, scalars.modelId, sizeCode, colorCode];
  const compositionOk = parts.some((p) => p === null)
    ? null
    : parts.join('') === sku;

  const details = images(F.detailsImages);
  const views = images(F.viewsImages);
  const other = images(F.otherImages);
  // The flat `categoriesids` list also names the brand itself ('stamina',
  // 'roly'; name 'Stamina'): the root above the brand tree. The tree call
  // per brand returns only the nodes below that root and the row's own
  // `categorytree` never lists it (probe 2026-12-09), so it is no category
  // link: the brand is carried by `brand` / `originalbrand` and the brand
  // collection. Dropped unless the row's tree names it.
  const rowTree: string[] = [];
  rowTreeIds(row[F.categoryTree], rowTree);
  const brandRoots = new Set(
    [originOf(scalars.brand), originOf(scalars.originalBrand)].filter(
      (b): b is string => b !== null,
    ),
  );
  const categoryIds: string[] = [];
  const idList = splitList(row[F.categoryIds]);
  if (idList.parts.length > 0) separators[F.categoryIds] = idList.separators;
  for (const part of idList.parts) {
    const id = keyCode(part);
    if (
      id !== null &&
      !(brandRoots.has(id.toLowerCase()) && !rowTree.includes(id)) &&
      !categoryIds.includes(id) &&
      categoryIds.length < CATEGORY_IDS_PER_MODEL_MAX
    ) {
      categoryIds.push(id);
    }
  }
  for (const id of rowTree) {
    if (categoryIds.length >= CATEGORY_IDS_PER_MODEL_MAX) break;
    if (!categoryIds.includes(id)) categoryIds.push(id);
  }

  const extra = extraOf(row, ROLY_SHAPES.catalogRow.fields);
  // The storage-device levy: not used, kept as bounded text.
  const levy = cleanText(row[F.canonDigital], EXTRA_MAX_TEXT);
  if (levy !== null) setOwn(extra, F.canonDigital, levy);

  return {
    variant: {
      sku,
      model_code: code,
      color_code: colorCode,
      size_code: sizeCode,
      ean: normalizeEan(row[F.ean]),
      ean_pack: normalizeEan(row[F.eanPack]),
      ean_box: normalizeEan(row[F.eanBox]),
      text: {
        title: titleCase(titleSrc),
        title_src: titleSrc,
        color: titleCase(colorSrc),
        color_src: colorSrc,
        size: cleanText(row[F.size], 64),
      },
      color_hex: color.hex,
      color_hex2: color.hex2,
      color_hexes: color.hexes,
      color_swatch_url: color.swatch_url,
      image: imageOk ? imageRaw : null,
      image_dropped: imageRaw !== null && !imageOk,
      moq: normalizeQty(row[F.moq]),
      step_qty: normalizeQty(row[F.stepQty]),
      pack_units: normalizeQty(row[F.packUnits]),
      box_units: normalizeQty(row[F.boxUnits]),
      weight: weight.weight,
      weight_unit: weight.weight_unit,
      box_weight: weight.box_weight,
      box_size: cleanText(row[F.boxSize], 64),
      volume: cleanText(row[F.volume], 32),
      width: cleanText(row[F.width], 32),
      height: cleanText(row[F.height], 32),
      length: cleanText(row[F.length], 32),
      pack_incr: cleanText(row[F.packIncr], 16),
      units_incr: cleanText(row[F.unitsIncr], 16),
      gender_code: scalars.genderCode,
      is_for_children: children,
      outlet,
      uncatalog,
      extra,
    },
    model: {
      sku,
      code,
      scalars,
      details: details.urls,
      views: views.urls,
      other: other.urls,
      images_dropped: details.dropped + views.dropped + other.dropped,
      category_ids: categoryIds,
      is_for_children: children,
    },
    composition_ok: compositionOk,
    flags_unparsed: flagsUnparsed,
    flag_words: flagWords,
    separators,
  };
}

// -- Rows to a model ----------------------------------------------------------------

/** 'roly' | 'stamina' from the row's original brand, else null. */
function originOf(v: string | null): string | null {
  if (v === null) return null;
  const word = v.trim().toLowerCase();
  return /^[a-z][a-z0-9_-]{0,15}$/.test(word) ? word : null;
}

function union(lists: string[][], max: number): string[] {
  const out: string[] = [];
  for (const list of lists) {
    for (const item of list) {
      if (out.length >= max) return out;
      if (!out.includes(item)) out.push(item);
    }
  }
  return out;
}

export interface GroupedModel {
  model: NormalizedModel;
  /** Supplier names of the model-level fields whose rows disagree. */
  varies: string[];
}

/**
 * The model of its rows. A model-level value is the most frequent non-empty
 * value over the rows; on a tie, the value of the smallest item code.
 */
export function groupModel(
  parts: RowModelPart[],
  variants: NormalizedVariant[],
  opts: { mediaHostSuffixes: readonly string[] },
): GroupedModel {
  const F = ROLY_FIELDS.catalog;
  const media = opts.mediaHostSuffixes;
  const varies: string[] = [];
  const pick = (name: ModelScalar): string | null => {
    const seen = new Map<string, { n: number; sku: string }>();
    for (const part of parts) {
      const value = part.scalars[name];
      if (value === null) continue;
      const entry = seen.get(value);
      if (!entry) seen.set(value, { n: 1, sku: part.sku });
      else {
        entry.n += 1;
        if (part.sku < entry.sku) entry.sku = part.sku;
      }
    }
    if (seen.size > 1) varies.push(F[name]);
    let best: string | null = null;
    let bestEntry: { n: number; sku: string } | null = null;
    for (const [value, entry] of seen) {
      if (
        bestEntry === null ||
        entry.n > bestEntry.n ||
        (entry.n === bestEntry.n && entry.sku < bestEntry.sku)
      ) {
        best = value;
        bestEntry = entry;
      }
    }
    return best;
  };
  const scalars = {} as Record<ModelScalar, string | null>;
  for (const name of MODEL_SCALARS) scalars[name] = pick(name);

  const modelImage = splitImages(
    scalars.modelImage,
    media,
    IMAGES_PER_KIND_MAX,
  );
  const childImage = splitImages(
    scalars.childImage,
    media,
    IMAGES_PER_KIND_MAX,
  );
  const byKind: ImagesByKind = {
    model: modelImage.urls,
    child: childImage.urls,
    details: union(
      parts.map((p) => p.details),
      IMAGES_PER_KIND_MAX,
    ),
    views: union(
      parts.map((p) => p.views),
      IMAGES_PER_KIND_MAX,
    ),
    other: union(
      parts.map((p) => p.other),
      IMAGES_PER_KIND_MAX,
    ),
  };
  // `measures` is documented only as "product dimensions": pictures when it
  // holds media addresses, else bounded text.
  const measure = splitImages(scalars.measures, media, IMAGES_PER_KIND_MAX);
  const measuresText =
    measure.urls.length > 0 || scalars.measures === null
      ? null
      : cutText(scalars.measures, MEASURES_MAX_TEXT);

  const childFlags = new Set(parts.map((p) => p.is_for_children));
  const childrenMixed = childFlags.has(true) && childFlags.has(false);
  if (childrenMixed) varies.push(F.isForChildren);
  const all = (key: 'outlet' | 'uncatalog'): boolean | null => {
    if (variants.length === 0) return null;
    if (variants.every((v) => v[key] === true)) return true;
    return variants.some((v) => v[key] === null) ? null : false;
  };
  const titleSrc = scalars.modelTitle;
  const novelty = normalizeFlag(scalars.isNovelty);

  return {
    varies,
    model: {
      code: parts[0].code,
      model_id: scalars.modelId,
      origin: originOf(scalars.originalBrand),
      brand: scalars.brand,
      gender: scalars.genderCode,
      family: scalars.familyCode,
      sibling_key: null,
      text: {
        title: titleCase(titleSrc),
        title_src: titleSrc,
        description: scalars.description,
        composition: scalars.composition,
        observations: scalars.observations,
        family: scalars.family,
        gender: scalars.gender,
      },
      images: union(
        [
          byKind.model,
          byKind.views,
          byKind.details,
          byKind.other,
          byKind.child,
        ],
        IMAGES_PER_KIND_MAX * 5,
      ),
      images_by_kind: byKind,
      measure_images: measure.urls,
      measures: measuresText,
      images_dropped:
        // The lists are model-level and repeated on every row: the row with
        // the most dropped entries, not their sum over the rows.
        parts.reduce((n, p) => Math.max(n, p.images_dropped), 0) +
        modelImage.dropped +
        childImage.dropped +
        // Not counted as dropped when the field is plain text, not addresses.
        (measure.urls.length > 0 ? measure.dropped : 0),
      category_ids: union(
        parts.map((p) => p.category_ids),
        CATEGORY_IDS_PER_MODEL_MAX,
      ),
      collections: scalars.collections,
      is_for_children: childrenMixed
        ? null
        : childFlags.has(true)
          ? true
          : childFlags.has(false)
            ? false
            : null,
      children_mixed: childrenMixed,
      is_novelty: novelty.value,
      outlet: all('outlet'),
      uncatalog: all('uncatalog'),
      taric: scalars.taric,
      made_in: scalars.madeIn,
    },
  };
}

// -- Category tree ----------------------------------------------------------------

export interface NormalizedTree {
  categories: NormalizedCategory[];
  /** The depth or node cap cut the walk short. */
  truncated: boolean;
}

/**
 * Walks one brand tree, depth first. `check` is the row check of the shape
 * table (null: the node does not fit and is left out with its branch).
 */
export function normalizeCategoryTree(
  nodes: unknown[],
  check: (node: unknown) => Row | null,
  fallbackBrand: string | null,
): NormalizedTree {
  const F = ROLY_FIELDS.tree;
  const categories: NormalizedCategory[] = [];
  const seen = new Set<string>();
  let truncated = false;
  const walk = (list: unknown[], parent: string | null, depth: number) => {
    for (const node of list) {
      if (categories.length >= CATEGORY_NODES_MAX) {
        truncated = true;
        return;
      }
      const row = check(node);
      const id = row ? keyCode(row[F.id]) : null;
      if (!row || id === null) continue;
      if (!seen.has(id)) {
        seen.add(id);
        const nameSrc = cleanText(row[F.name], NAME_MAX);
        categories.push({
          id,
          // The node's own parent id; inside a branch, the enclosing node.
          parent_id: shortCode(row[F.parentId], CODE_MAX) ?? parent,
          name: titleCase(nameSrc),
          name_src: nameSrc,
          brand: originOf(cleanText(row[F.brand], 32)) ?? fallbackBrand,
          sort_order: normalizeQty(row[F.order]),
        });
      }
      const children = row[F.children];
      if (Array.isArray(children) && children.length > 0) {
        if (depth + 1 >= CATEGORY_DEPTH_MAX) truncated = true;
        else walk(children, id, depth + 1);
      }
    }
  };
  walk(nodes, null, 0);
  return { categories, truncated };
}

// -- Price list ----------------------------------------------------------------------

/**
 * One row of the price list. Amounts stay decimal strings (never floats).
 * The result is private data: see NormalizedPrice.
 */
export function normalizePriceRow(
  row: Row,
  opts: { assumedCurrency?: string } = {},
): NormalizedPrice | null {
  const F = ROLY_FIELDS.price;
  const sku = keyCode(row[F.sku]);
  if (sku === null) return null;
  let unparsed = false;
  const amount = (field: string): string | null => {
    const value = hasOwn(row, field) ? row[field] : null;
    const price = normalizePrice(value);
    if (price.ok) return price.amount;
    if (!price.empty) unparsed = true;
    return null;
  };
  const ranges = (fields: readonly string[]): (string | null)[] => {
    const list = fields.map(amount);
    return list.some((a) => a !== null) ? list : [];
  };
  const customer: PriceTiers = {
    box: amount(F.box),
    pack: amount(F.pack),
    unit: amount(F.unit),
    ranges: ranges(F.range),
  };
  const conf: PriceTiers = {
    box: amount(F.boxConf),
    pack: amount(F.packConf),
    unit: amount(F.unitConf),
    ranges: ranges(F.rangeConf),
  };
  const pvp: PriceTiers = {
    box: amount(F.boxPvp),
    pack: amount(F.packPvp),
    unit: amount(F.unitPvp),
    ranges: ranges(F.rangePvp),
  };
  // The supplier's retail price is documented as twice the confidential
  // price. It is only checked, never used as a price.
  const pairs: [string | null, string | null][] = [
    [conf.box, pvp.box],
    [conf.pack, pvp.pack],
    [conf.unit, pvp.unit],
    ...conf.ranges.map(
      (c, i) => [c, pvp.ranges[i] ?? null] as [string | null, string | null],
    ),
  ];
  const checked = pairs.filter(
    (p): p is [string, string] => p[0] !== null && p[1] !== null,
  );
  const currencyText = cleanText(row[F.currency], 8);
  const currency = currencyText?.toUpperCase() ?? null;
  // The probe saw `currency` null on every row; the manual says the lists
  // are in EUR. An absent currency is the expected one (counted by the
  // connector); a present but unreadable one stays null.
  const assumed =
    currencyText === null && opts.assumedCurrency !== undefined
      ? opts.assumedCurrency
      : null;
  return {
    sku,
    currency:
      assumed !== null
        ? assumed
        : currency !== null && /^[A-Z]{3}$/.test(currency)
          ? currency
          : null,
    currency_assumed: assumed !== null,
    kind:
      customer.ranges.length > 0 || conf.ranges.length > 0 ? 'range' : 'fixed',
    customer,
    conf,
    limits: F.limits.map((f) => normalizeQty(hasOwn(row, f) ? row[f] : null)),
    pvp_checked: checked.length
      ? checked.every(([c, p]) => isDouble(c, p))
      : null,
    unparsed,
    outlet: hasOwn(row, F.outlet) ? normalizeFlag(row[F.outlet]).value : null,
    type: cleanText(row[F.type], 32),
    shop: cleanText(row[F.shop], 32),
    pack_incr: cleanText(row[F.packIncr], 16),
    units_incr: cleanText(row[F.unitsIncr], 16),
  };
}

// -- Stock ---------------------------------------------------------------------------

export function normalizeStockRow(row: Row): NormalizedStock | null {
  const F = ROLY_FIELDS.stock;
  const sku = keyCode(row[F.sku]);
  if (sku === null) return null;
  const incoming = cleanText(row[F.incoming], 40);
  const date = incoming ? /^\d{4}-\d{2}-\d{2}/.exec(incoming) : null;
  return {
    sku,
    onhand: normalizeQty(row[F.onhand]),
    incoming: date ? date[0] : null,
    incoming_qty: normalizeQty(row[F.incomingQty]),
    state: cleanText(row[F.state], 32),
    brand: originOf(cleanText(row[F.brand], 32)),
  };
}
