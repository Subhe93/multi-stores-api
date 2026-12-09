import type { FieldRule, JsonType, LevelShape } from '../shape-check';

/**
 * Payload shapes of the Roly / Gorfactory API, as ONE declarative table.
 *
 * !! SYNTHETIC !! No real login existed when this was written. The field
 * names come from the supplier's WordPress plugin (rc-manager 1.0.15:
 * admin/api.php, admin/functions.php, admin/class-rc-manager-admin.php) and
 * the public Swagger; the types are assumptions. The connector checks every
 * answer against this table and fails loudly on a mismatch.
 *
 * Correcting after the real probe output arrives is three edits:
 *   1. this table (field names, types, envelope keys);
 *   2. ROLY_SHAPES_SOURCE below: 'synthetic' -> 'probe';
 *   3. new fixtures under __fixtures__/probe-<date>/ (redacted probe output).
 * The normalizer reads fields only through ROLY_FIELDS, so a renamed field
 * is one line here.
 */
export const ROLY_SHAPES_SOURCE: 'synthetic' | 'probe' = 'synthetic';

/** Supplier field name per normalized field. */
export const ROLY_FIELDS = {
  token: {
    accessToken: 'access_token',
    expiresIn: 'expires_in',
    tokenType: 'token_type',
  },
  listRow: { code: 'CODE', lastModified: 'LASTMODIFIED' },
  model: {
    code: 'SKU',
    title: 'TITLE',
    description: 'DESCRIPTION',
    composition: 'COMPOSITION',
    observations: 'OBSERVATIONS',
    gender: 'GENDER',
    family: 'FAMILY',
    images: 'IMAGES',
    measureImages: 'MEASURE_IMAGES',
    lastModified: 'LASTMODIFIED',
  },
  variant: {
    modelCode: 'PARENT_SKU',
    sku: 'CHILD_SKU',
    title: 'TITLE',
    price: 'PRICE',
    color: 'COLOR',
    colorCode: 'COLORCODE',
    colorHex: 'COLORHEX',
    colorHex2: 'COLORCOMPHEX',
    size: 'SIZE',
    sizeCode: 'SIZECODE',
    ean: 'EAN',
    image: 'IMAGE',
    weight: 'WEIGHT',
    box: 'BOX',
    shopOriginal: 'SHOP_ORIGINAL',
    length: 'LENGTH',
    height: 'HEIGHT',
    width: 'WIDTH',
    // The plugin reads MEASURES on the variant, as an array
    // (admin/functions.php: count($measures), $measures[0]).
    measures: 'MEASURES',
  },
  categoryLink: {
    modelCode: 'MODEL',
    id: 'ID',
    name: 'CATEGORY',
    parentId: 'PARENT_ID',
    parentName: 'PARENT_CATEGORY',
  },
  category: { id: 'ID', name: 'CATEGORY', parentId: 'PARENT_ID' },
  stock: { sku: 'PRODUCT', quantity: 'STOCK' },
} as const;

/** Envelope keys: the arrays each answer must hold. */
export const ROLY_ENVELOPES = {
  modelList: { arrayKey: 'data' },
  details: { models: 'models', variants: 'products', categories: 'categories' },
  categories: { arrayKey: 'data' },
  stock: { arrayKey: 'products' },
} as const;

const TEXT: JsonType[] = ['string', 'null'];
const CODE: JsonType[] = ['string', 'number'];
const CODE_OPT: JsonType[] = ['string', 'number', 'null'];
const NUM_TEXT: JsonType[] = ['string', 'number', 'null'];

const opt = (types: JsonType[]): FieldRule => ({ types });
const req = (types: JsonType[]): FieldRule => ({ types, required: true });

const M = ROLY_FIELDS.model;
const V = ROLY_FIELDS.variant;
const L = ROLY_FIELDS.categoryLink;
const C = ROLY_FIELDS.category;

export const ROLY_SHAPES: {
  listRow: LevelShape;
  model: LevelShape;
  variant: LevelShape;
  categoryLink: LevelShape;
  category: LevelShape;
  stock: LevelShape;
} = {
  listRow: {
    level: 'model_list.data[]',
    group: 'list',
    fields: {
      [ROLY_FIELDS.listRow.code]: req(CODE),
      [ROLY_FIELDS.listRow.lastModified]: opt(TEXT),
    },
  },
  model: {
    level: 'models[]',
    group: 'models',
    fields: {
      [M.code]: req(CODE),
      [M.title]: opt(TEXT),
      [M.description]: opt(TEXT),
      [M.composition]: opt(TEXT),
      [M.observations]: opt(TEXT),
      [M.gender]: opt(TEXT),
      [M.family]: opt(TEXT),
      [M.images]: opt(['string', 'array', 'null']),
      [M.measureImages]: opt(['string', 'array', 'null']),
      [M.lastModified]: opt(TEXT),
    },
  },
  variant: {
    level: 'products[]',
    group: 'variants',
    fields: {
      [V.modelCode]: req(CODE),
      [V.sku]: req(CODE),
      [V.title]: opt(TEXT),
      [V.price]: opt(NUM_TEXT),
      [V.color]: opt(TEXT),
      [V.colorCode]: opt(CODE_OPT),
      [V.colorHex]: opt(TEXT),
      [V.colorHex2]: opt(TEXT),
      [V.size]: opt(CODE_OPT),
      [V.sizeCode]: opt(CODE_OPT),
      [V.ean]: opt(CODE_OPT),
      [V.image]: opt(TEXT),
      [V.weight]: opt(NUM_TEXT),
      [V.box]: opt(NUM_TEXT),
      [V.shopOriginal]: opt(['string', 'number', 'boolean', 'null']),
      [V.length]: opt(NUM_TEXT),
      [V.height]: opt(NUM_TEXT),
      [V.width]: opt(NUM_TEXT),
      [V.measures]: opt(['array', 'string', 'object', 'null']),
    },
  },
  categoryLink: {
    level: 'categories[]',
    group: 'categories',
    fields: {
      [L.modelCode]: opt(CODE_OPT),
      [L.id]: req(CODE),
      [L.name]: opt(TEXT),
      [L.parentId]: opt(CODE_OPT),
      [L.parentName]: opt(TEXT),
    },
  },
  category: {
    level: 'category_tree.data[]',
    group: 'categories',
    fields: {
      [C.id]: req(CODE),
      [C.name]: opt(TEXT),
      [C.parentId]: opt(CODE_OPT),
    },
  },
  stock: {
    level: 'stock.products[]',
    group: 'stock',
    fields: {
      [ROLY_FIELDS.stock.sku]: req(CODE),
      [ROLY_FIELDS.stock.quantity]: opt(NUM_TEXT),
    },
  },
};
