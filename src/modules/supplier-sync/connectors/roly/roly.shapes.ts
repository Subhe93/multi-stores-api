import type { FieldRule, JsonType, LevelShape } from '../shape-check';
import type { ShapesSource } from '../supplier-connector';

/**
 * Payload shapes of the supplier's client API "WSCLIENTS" (Roly / Stamina),
 * as ONE declarative table.
 *
 * VERIFIED BY PROBE: EVERY PART.
 * Written from the supplier's Swagger files (schemas DataArticulosV1_5,
 * ColorData, SimpleCategoryTree, CategoryTree) and the manual (v4.17,
 * sections 4.3.2 and 7.1.2), then compared with the read-only probes on the
 * production account (plans/namez-business/PROBE-FINDINGS.md). 2026-12-09:
 * login, model id list, both category trees, the catalogue row (v2.4, en-GB
 * and sv-SE), the stock of warehouse 2010 and the price list of ONE Stamina
 * model (range list). 2026-12-10: the price list of ONE Roly model (CA6424,
 * fixed list: box / pack / unit tiers with their _conf and _pvp as numbers,
 * the range fields and limits null, currency "EUR", packincr / unitsincr as
 * numbers). The probes confirmed every field name and the envelopes below.
 * ROLY_SHAPES_BY_PART says which part is which; the connector reports
 * 'probe' only when every part is probed, because that switch lifts the
 * 50-model limit of a full import and of a full reprice
 * (SUPPLIER_SHAPES_UNVERIFIED).
 *
 * The connector checks every answer against this table and fails loudly on
 * a mismatch. The normalizer reads fields only through ROLY_FIELDS, so a
 * renamed field is one line here.
 */
export const ROLY_SHAPES_BY_PART = {
  login: 'probe',
  models: 'probe',
  tree: 'probe',
  catalog: 'probe',
  stock: 'probe',
  // One Stamina model: range list, lower-case names, envelope `pricelist`.
  price_stamina_range: 'probe',
  // One Roly model (CA6424, 2026-12-10): fixed list, the box / pack / unit
  // tiers and their _conf / _pvp as numbers, the range fields null.
  price_roly_tiers: 'probe',
} as const satisfies Record<string, ShapesSource>;

/** 'probe' once every part is; otherwise the 50-model limits apply. */
export const ROLY_SHAPES_SOURCE: ShapesSource = (
  Object.values(ROLY_SHAPES_BY_PART) as ShapesSource[]
).every((part) => part === 'probe')
  ? 'probe'
  : 'documented';

/** Fields that exist only in getcatalog v2.4 (the diff to DataArticulosV1_4). */
export const CATALOG_V2_4_FIELDS = [
  'uncatalog',
  'volume',
  'width',
  'height',
  'length',
] as const;

/** Supplier field name per normalized field. */
export const ROLY_FIELDS = {
  login: { token: 'token' },
  catalog: {
    sku: 'itemcode',
    title: 'itemname',
    ean: 'eancode',
    eanPack: 'eanpack',
    eanBox: 'eanbox',
    measures: 'measures',
    modelCode: 'modelcode',
    modelId: 'modelid',
    modelTitle: 'modelname',
    description: 'description',
    composition: 'composition',
    observations: 'observations',
    moq: 'moq',
    stepQty: 'stepqty',
    packUnits: 'packunits',
    boxUnits: 'boxunits',
    familyCode: 'familycode',
    family: 'family',
    genderCode: 'gendercode',
    gender: 'gender',
    sizeCode: 'sizecode',
    size: 'sizename',
    colorCode: 'colorcode',
    color: 'colorname',
    collections: 'collections',
    image: 'productimage',
    modelImage: 'modelimage',
    childImage: 'childimage',
    detailsImages: 'detailsimages',
    viewsImages: 'viewsimages',
    otherImages: 'otherimages',
    isForChildren: 'isforchildren',
    isNovelty: 'isnovelty',
    isOutlet: 'isoutlet',
    uncatalog: 'uncatalog',
    packIncr: 'packincr',
    unitsIncr: 'unitsincr',
    boxSize: 'boxsize',
    weight: 'weight',
    weightUnit: 'weightunit',
    volume: 'volume',
    width: 'width',
    height: 'height',
    length: 'length',
    taric: 'taric',
    madeIn: 'madein',
    canonDigital: 'canondigital',
    brand: 'brand',
    originalBrand: 'originalbrand',
    categories: 'categories',
    categoryIds: 'categoriesids',
    categoryTree: 'categorytree',
    colorData: 'colordata',
  },
  colorData: { hex: 'hexcode', compHex: 'comphexcode', url: 'url' },
  rowCategory: { id: 'id', name: 'category', children: 'subcategory' },
  tree: {
    name: 'category',
    id: 'id',
    models: 'models',
    parentName: 'parentCategory',
    parentId: 'parentId',
    brand: 'brand',
    order: 'branchorder',
    children: 'subcategories',
  },
  // Lower case, as the probe saw them (the manual prints `Productcode`,
  // `Model`, ... with a capital); still matched without regard to case.
  price: {
    sku: 'productcode',
    model: 'model',
    size: 'size',
    color: 'color',
    outlet: 'outlet',
    shop: 'shop',
    currency: 'currency',
    type: 'type',
    packIncr: 'packincr',
    unitsIncr: 'unitsincr',
    box: 'price_box',
    pack: 'price_pack',
    unit: 'price_unit',
    boxConf: 'price_box_conf',
    packConf: 'price_pack_conf',
    unitConf: 'price_unit_conf',
    boxPvp: 'price_box_pvp',
    packPvp: 'price_pack_pvp',
    unitPvp: 'price_unit_pvp',
    range: ['price_1', 'price_2', 'price_3', 'price_4'],
    rangeConf: ['price_1_conf', 'price_2_conf', 'price_3_conf', 'price_4_conf'],
    rangePvp: ['price_1_pvp', 'price_2_pvp', 'price_3_pvp', 'price_4_pvp'],
    limits: ['limit_1', 'limit_2', 'limit_3'],
  },
  stock: {
    sku: 'sku',
    description: 'description',
    onhand: 'onhand',
    incoming: 'incoming',
    state: 'state',
    incomingQty: 'canteco',
    brand: 'brand',
  },
} as const;

/** Envelope keys: the arrays each answer must hold. */
export const ROLY_ENVELOPES = {
  // JSON_Catalog_v1_5: { item: [ ... ] } (probe: confirmed).
  catalog: { arrayKey: 'item' },
  // Undocumented; the probe saw { pricelist: [ ... ] } and
  // { stock: [ ... ] }. Any other envelope is a shape error.
  price: { arrayKey: 'pricelist' },
  stock: { arrayKey: 'stock' },
  // getmodelsidlist and categories/tree: the document is the array (probe:
  // confirmed).
} as const;

const TEXT: JsonType[] = ['string', 'null'];
/**
 * No schema: a value may arrive as text or as a JSON number. The probe saw
 * text for every stock field, numbers for the range prices and `outlet`,
 * text for `limit_1..3`, null for `currency`, `packincr` and `unitsincr`
 * (Stamina range list); numbers for the tiers, `packincr` and `unitsincr`,
 * "EUR" for `currency` and null for the range fields and limits (Roly fixed
 * list).
 */
const LOOSE: JsonType[] = ['string', 'number', 'null'];
const LOOSE_FLAG: JsonType[] = ['string', 'number', 'boolean', 'null'];

const opt = (types: JsonType[]): FieldRule => ({ types });
const req = (types: JsonType[]): FieldRule => ({ types, required: true });

const C = ROLY_FIELDS.catalog;
const T = ROLY_FIELDS.tree;
const P = ROLY_FIELDS.price;
const S = ROLY_FIELDS.stock;

const catalogFields: Record<string, FieldRule> = {};
for (const name of Object.values(C)) catalogFields[name] = opt(TEXT);
// In Swagger every field is optional and nullable; a row without its two
// key codes cannot be used, so the table requires them.
catalogFields[C.sku] = req(['string']);
catalogFields[C.modelCode] = req(['string']);
catalogFields[C.categoryTree] = opt(['array', 'null']);
catalogFields[C.colorData] = opt(['object', 'null']);

const priceFields: Record<string, FieldRule> = {
  [P.sku]: req(['string', 'number']),
  [P.model]: opt(LOOSE),
  [P.size]: opt(LOOSE),
  [P.color]: opt(LOOSE),
  [P.outlet]: opt(LOOSE_FLAG),
  [P.shop]: opt(LOOSE),
  [P.currency]: opt(TEXT),
  [P.type]: opt(LOOSE),
  [P.packIncr]: opt(LOOSE),
  [P.unitsIncr]: opt(LOOSE),
};
for (const name of [
  P.box,
  P.pack,
  P.unit,
  P.boxConf,
  P.packConf,
  P.unitConf,
  P.boxPvp,
  P.packPvp,
  P.unitPvp,
  ...P.range,
  ...P.rangeConf,
  ...P.rangePvp,
  ...P.limits,
]) {
  priceFields[name] = opt(LOOSE);
}

export const ROLY_SHAPES: {
  catalogRow: LevelShape;
  colorData: LevelShape;
  rowCategory: LevelShape;
  tree: LevelShape;
  price: LevelShape;
  stock: LevelShape;
} = {
  catalogRow: {
    level: 'catalog.item[]',
    group: 'variants',
    fields: catalogFields,
  },
  colorData: {
    level: 'catalog.item[].colordata',
    group: 'variants',
    fields: {
      [ROLY_FIELDS.colorData.hex]: opt(TEXT),
      [ROLY_FIELDS.colorData.compHex]: opt(TEXT),
      [ROLY_FIELDS.colorData.url]: opt(TEXT),
    },
  },
  rowCategory: {
    level: 'catalog.item[].categorytree[]',
    group: 'categories',
    fields: {
      [ROLY_FIELDS.rowCategory.id]: opt(TEXT),
      [ROLY_FIELDS.rowCategory.name]: opt(TEXT),
      [ROLY_FIELDS.rowCategory.children]: opt(['array', 'null']),
    },
  },
  tree: {
    level: 'tree[]',
    group: 'categories',
    // The tree schema spells `branchorder`, the flat category schemas
    // `branchOrder`: both are taken.
    caseInsensitive: true,
    fields: {
      [T.name]: opt(TEXT),
      [T.id]: req(['string']),
      [T.models]: opt(TEXT),
      [T.parentName]: opt(TEXT),
      [T.parentId]: opt(TEXT),
      [T.brand]: opt(TEXT),
      [T.order]: opt(TEXT),
      [T.children]: opt(['array', 'null']),
    },
  },
  price: {
    level: 'pricelist[]',
    group: 'prices',
    caseInsensitive: true,
    fields: priceFields,
  },
  stock: {
    level: 'stock[]',
    group: 'stock',
    caseInsensitive: true,
    fields: {
      [S.sku]: req(['string', 'number']),
      [S.description]: opt(TEXT),
      [S.onhand]: opt(LOOSE),
      [S.incoming]: opt(TEXT),
      [S.state]: opt(LOOSE),
      [S.incomingQty]: opt(LOOSE),
      [S.brand]: opt(TEXT),
    },
  },
};
