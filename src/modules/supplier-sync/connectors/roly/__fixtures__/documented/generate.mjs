/*
 * Builds the DOCUMENTED fixtures of the Roly / Stamina connector.
 *
 * The rows are built FROM THE SUPPLIER'S SWAGGER SCHEMAS (kept in
 * swagger-extract.json): every property of DataArticulosV1_5, ColorData,
 * SimpleCategoryTree and CategoryTree is present with its documented type.
 * The price list and the stock rows have no Swagger schema: their field
 * names come from the manual (v4.17, sections 4.3.2 and 7.1.2) and their
 * envelope (a root array) is ASSUMED.
 *
 * Every value is invented. No value here was ever compared with real data.
 *
 * Run by hand (Node 22), never by a build or a test:
 *   node generate.mjs                      rebuild the fixtures
 *   node generate.mjs --extract <folder>   first refresh swagger-extract.json
 *                                          from wsclients-swagger-v1.json and
 *                                          wsclients-swagger-v2.json in <folder>
 * The output is deterministic: running it twice changes nothing.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const MEDIA = 'https://static.gorfactory.es/documented-fixture';
const DATE = '2026-12-09';

// -- Swagger extract ------------------------------------------------------------

const extractArg = process.argv.indexOf('--extract');
if (extractArg !== -1) {
  const folder = process.argv[extractArg + 1];
  if (!folder) throw new Error('--extract needs the folder of the Swagger files');
  const v1 = JSON.parse(
    readFileSync(join(folder, 'wsclients-swagger-v1.json'), 'utf8'),
  );
  const v2 = JSON.parse(
    readFileSync(join(folder, 'wsclients-swagger-v2.json'), 'utf8'),
  );
  const pick = (doc, names) =>
    Object.fromEntries(names.map((n) => [n, doc.components.schemas[n]]));
  const methods = (doc) =>
    Object.fromEntries(
      Object.entries(doc.paths).map(([path, item]) => [
        path,
        Object.keys(item)
          .filter((m) => ['get', 'post', 'put', 'delete', 'patch'].includes(m))
          .map((m) => m.toUpperCase())
          .sort(),
      ]),
    );
  writeFileSync(
    join(HERE, 'swagger-extract.json'),
    `${JSON.stringify(
      {
        notice:
          'Copied from the supplier Swagger files (WSCLIENTS - V1 and V2) so the shape specs run without the files, which are outside the repository. Schemas and path names only.',
        sources: {
          v1: { file: 'wsclients-swagger-v1.json', title: v1.info.title },
          v2: { file: 'wsclients-swagger-v2.json', title: v2.info.title },
          manual: 'GOR_WSClients_EN_v4.17',
        },
        paths: { v1: methods(v1), v2: methods(v2) },
        schemas: {
          ...pick(v1, ['CategoryTree', 'JsonLogin']),
          ...pick(v2, [
            'DataArticulosV1_4',
            'DataArticulosV1_5',
            'JSON_Catalog_v1_5',
            'ColorData',
            'SimpleCategoryTree',
          ]),
        },
      },
      null,
      1,
    )}\n`,
  );
}

const swagger = JSON.parse(
  readFileSync(join(HERE, 'swagger-extract.json'), 'utf8'),
);

/**
 * An object with exactly the properties of a Swagger schema, in its order.
 * A missing or an extra value is an error: the fixture cannot drift from
 * the schema.
 */
function fromSchema(name, values) {
  const props = Object.keys(swagger.schemas[name].properties);
  const out = {};
  for (const prop of props) {
    if (!Object.hasOwn(values, prop)) {
      throw new Error(`${name}: no value for ${prop}`);
    }
    out[prop] = values[prop];
  }
  for (const key of Object.keys(values)) {
    if (!props.includes(key)) throw new Error(`${name}: ${key} is not in Swagger`);
  }
  return out;
}

// -- Invented catalogue ---------------------------------------------------------------

const LANGS = ['en-GB', 'nb-NO'];

const GENDERS = {
  '00': { 'en-GB': 'Unisex', 'nb-NO': 'Unisex' },
  '01': { 'en-GB': 'Man', 'nb-NO': 'Herre' },
  '02': { 'en-GB': 'Woman', 'nb-NO': 'Dame' },
  '03': { 'en-GB': 'Kids', 'nb-NO': 'Barn' },
};

const SIZES = [
  ['01', 'S'],
  ['02', 'M'],
  ['03', 'L'],
  ['04', 'XL'],
  ['05', 'XXL'],
];
const KID_SIZES = [
  ['40', '3/4'],
  ['41', '5/6'],
];
const ONE_SIZE = [['00', 'ONE SIZE']];

const COLORS = {
  '01': { name: { 'en-GB': 'WHITE', 'nb-NO': 'HVIT' }, hex: 'FFFFFF' },
  '02': { name: { 'en-GB': 'BLACK', 'nb-NO': 'SVART' }, hex: '000000' },
  55: { name: { 'en-GB': 'NAVY BLUE', 'nb-NO': 'MARINE' }, hex: '#1D2A44' },
  60: { name: { 'en-GB': 'RED', 'nb-NO': 'ROD' }, hex: 'C8102E' },
  // More than one colour: a composite of hex codes separated by '/'.
  143: {
    name: { 'en-GB': 'WHITE / BLACK', 'nb-NO': 'HVIT / SVART' },
    comp: 'FFFFFF/000000',
  },
  // No hex at all: only the address of a swatch picture.
  238: {
    name: { 'en-GB': 'CAMOUFLAGE', 'nb-NO': 'KAMUFLASJE' },
    url: `${MEDIA}/swatches/238.jpg`,
  },
};

const FAMILIES = {
  CA: {
    brand: 'roly',
    name: { 'en-GB': 'T-SHIRTS', 'nb-NO': 'T-SKJORTER' },
    cats: ['100', '110'],
  },
  PO: {
    brand: 'roly',
    name: { 'en-GB': 'POLO SHIRTS', 'nb-NO': 'PIQUESKJORTER' },
    cats: ['200', '210'],
  },
  SU: {
    brand: 'roly',
    name: { 'en-GB': 'SWEATSHIRTS', 'nb-NO': 'GENSERE' },
    cats: ['300', '310'],
  },
  CQ: {
    brand: 'roly',
    name: { 'en-GB': 'JACKETS', 'nb-NO': 'JAKKER' },
    cats: ['400'],
  },
  PA: {
    brand: 'roly',
    name: { 'en-GB': 'TROUSERS', 'nb-NO': 'BUKSER' },
    cats: ['450', '460'],
  },
  BO: {
    brand: 'stamina',
    name: { 'en-GB': 'BAGS', 'nb-NO': 'BAGS' },
    cats: ['500', '510'],
  },
  GO: {
    brand: 'stamina',
    name: { 'en-GB': 'CAPS', 'nb-NO': 'CAPS' },
    cats: ['600'],
  },
  MD: {
    brand: 'stamina',
    name: { 'en-GB': 'MUGS', 'nb-NO': 'MUGS' },
    cats: ['700'],
  },
};

const CATEGORY_NAMES = {
  100: { 'en-GB': 'T-shirts', 'nb-NO': 'T-skjorter' },
  110: { 'en-GB': 'Short sleeve', 'nb-NO': 'Kort erm' },
  200: { 'en-GB': 'Polo shirts', 'nb-NO': 'Piqueskjorter' },
  210: { 'en-GB': 'Classic polos', 'nb-NO': 'Klassiske pique' },
  300: { 'en-GB': 'Sweatshirts', 'nb-NO': 'Gensere' },
  310: { 'en-GB': 'Hooded', 'nb-NO': 'Med hette' },
  400: { 'en-GB': 'Jackets', 'nb-NO': 'Jakker' },
  450: { 'en-GB': 'Trousers', 'nb-NO': 'Bukser' },
  460: { 'en-GB': 'Sport trousers', 'nb-NO': 'Sportsbukser' },
  // The Stamina tree has no translation: the same text in every language.
  500: { 'en-GB': 'Bags', 'nb-NO': 'Bags' },
  510: { 'en-GB': 'Backpacks', 'nb-NO': 'Backpacks' },
  600: { 'en-GB': 'Caps', 'nb-NO': 'Caps' },
  700: { 'en-GB': 'Mugs', 'nb-NO': 'Mugs' },
};

// [family, model id, name, gender code, colour codes, sizes]
const BIG = ['01', '02', '55', '60'];
const SMALL = ['01', '02', '55'];
const MODELS = [
  ['CA', '6424', 'DOGO PREMIUM', '01', BIG, SIZES],
  ['CA', '6502', 'BEAGLE', '01', BIG, SIZES],
  ['CA', '6627', 'JAMAICA', '02', BIG, SIZES],
  ['CA', '6554', 'ATOMIC 150', '00', ['01', '02', '143', '238'], SIZES],
  ['CA', '6696', 'CAPRI', '02', BIG, SIZES],
  ['CA', '0407', 'STAFFORD', '01', BIG, SIZES],
  ['CA', '6532', 'BAHRAIN', '01', BIG, SIZES],
  ['CA', '6564', 'BRACO', '01', BIG, SIZES],
  ['PO', '6614', 'STAR', '01', SMALL, SIZES.slice(0, 4)],
  ['PO', '6634', 'STAR WOMAN', '02', SMALL, SIZES.slice(0, 4)],
  ['PO', '6603', 'PEGASO PREMIUM', '01', SMALL, SIZES.slice(0, 4)],
  ['PO', '6402', 'ESTRELLA', '01', SMALL, SIZES.slice(0, 4)],
  ['PO', '6609', 'AUSTRAL', '01', SMALL, SIZES.slice(0, 4)],
  ['PO', '6638', 'MONZHA', '01', SMALL, SIZES.slice(0, 4)],
  ['SU', '1070', 'CLASICA', '00', SMALL, SIZES.slice(0, 4)],
  ['SU', '1087', 'CAPUCHA', '00', SMALL, SIZES.slice(0, 4)],
  ['SU', '1067', 'URBAN', '01', SMALL, SIZES.slice(0, 4)],
  ['SU', '1091', 'VINSON', '01', SMALL, SIZES.slice(0, 4)],
  ['SU', '1068', 'URBAN WOMAN', '02', SMALL, SIZES.slice(0, 4)],
  ['SU', '1111', 'ACONCAGUA', '01', SMALL, SIZES.slice(0, 4)],
  ['CQ', '5074', 'ALASKA', '01', SMALL, SIZES.slice(0, 4)],
  ['CQ', '5076', 'NEBRASKA', '01', SMALL, SIZES.slice(0, 4)],
  ['CQ', '5090', 'FINLAND', '01', SMALL, SIZES.slice(0, 4)],
  ['CQ', '5092', 'NORWAY', '01', SMALL, SIZES.slice(0, 4)],
  ['PA', '0460', 'ADELPHO', '01', SMALL, SIZES.slice(0, 4)],
  ['PA', '1173', 'NEW ASTUN', '00', SMALL, SIZES.slice(0, 4)],
  ['PA', '0317', 'MIAMI', '01', SMALL, SIZES.slice(0, 4)],
  ['PA', '0666', 'PLAYER', '03', SMALL, SIZES.slice(0, 4)],
  ['BO', '7501', 'CONDOR', '00', SMALL, ONE_SIZE],
  ['BO', '7502', 'TUCAN', '00', SMALL, ONE_SIZE],
  ['BO', '7503', 'IBIS', '00', SMALL, ONE_SIZE],
  ['BO', '7504', 'HERON', '00', SMALL, ONE_SIZE],
  ['GO', '7008', 'BASICA', '00', SMALL, ONE_SIZE],
  ['GO', '7009', 'URANUS', '00', SMALL, ONE_SIZE],
  ['GO', '7010', 'ERIS', '00', SMALL, ONE_SIZE],
  ['GO', '7011', 'CERES', '00', SMALL, ONE_SIZE],
  ['MD', '4005', 'ZIFAR', '00', SMALL, ONE_SIZE],
  ['MD', '4006', 'LAGOS', '00', SMALL, ONE_SIZE],
  ['MD', '4007', 'TULIP', '00', SMALL, ONE_SIZE],
  ['MD', '4008', 'KAFFIR', '00', SMALL, ONE_SIZE],
];

// The cases the specs name. Every one is listed in MANIFEST.json.
const CASE = {
  mixedChildren: 'CA6424', // adult and child sizes under one model code
  fieldVaries: 'CA6502', // one row with another composition
  semicolonList: 'CA6627', // image list separated by ';'
  colourData: 'CA6554', // composite hex and swatch-only colours
  itemcodeComposition: 'CA6696', // one item code that is not the four parts
  outletOnly: 'CA0407', // every row is an outlet row
  outletPartial: 'CA6532', // the rows of one colour are outlet rows
  flagUnparsed: 'CA6564', // one row with an unknown flag word
  foreignImages: 'PO6614', // addresses on a foreign host / not https
  noImage: 'PO6634', // no picture at all
  unknownCategory: 'PO6603', // linked to a category the trees do not hold
  emptyTitle: 'PO6402', // no model name
  hostileText: 'PO6609', // markup and control characters in the text
  measuresText: 'PO6638', // `measures` as text, decimal comma in the weight
  uncatalog: 'SU1070', // every row is out of the catalogue
  novelty: 'SU1087',
  duplicateRow: 'SU1067', // its first row comes twice
  noDiscount: 'PA', // customer price = confidential price (family)
  zeroPrice: 'PA0317',
  noPriceRows: 'PA0666', // its first three variants have no price row
  staminaFixed: ['MD4007', 'MD4008'], // Stamina with a fixed customer list
};
const UNKNOWN_CATEGORY = '999';
const NEVER_RETURNED_ID = '9999';
const DUPLICATE_LIST_ID = '6424';
const PRICE_ROW_WITHOUT_VARIANT = 'ZZ00000000';
const STOCK_ROW_WITHOUT_VARIANT = 'ZZ99990000';

const ean = (n, prefix = '84') => `${prefix}${String(1000000000 + n).padStart(11, '0')}`;

function colorData(code) {
  const c = COLORS[code];
  return fromSchema('ColorData', {
    hexcode: c.hex ?? null,
    comphexcode: c.comp ?? null,
    url: c.url ?? null,
  });
}

function rowTree(family, lang) {
  const [top, sub] = FAMILIES[family].cats;
  return [
    fromSchema('SimpleCategoryTree', {
      id: top,
      category: CATEGORY_NAMES[top][lang],
      subcategory: sub
        ? [
            fromSchema('SimpleCategoryTree', {
              id: sub,
              category: CATEGORY_NAMES[sub][lang],
              subcategory: [],
            }),
          ]
        : [],
    }),
  ];
}

function catalogRows(lang) {
  const rows = [];
  let n = 0;
  MODELS.forEach(([family, id, name, genderCode, colors, sizes], modelIndex) => {
    const code = `${family}${id}`;
    const fam = FAMILIES[family];
    const stamina = fam.brand === 'stamina';
    const translated = lang === 'en-GB' || !stamina;
    const text = (en, nb) => (lang === 'en-GB' || !translated ? en : nb);
    const allSizes =
      code === CASE.mixedChildren ? [...sizes, ...KID_SIZES] : sizes;
    const sep = code === CASE.semicolonList ? ';' : ',';
    const images = (kind, count) =>
      code === CASE.noImage
        ? null
        : Array.from(
            { length: count },
            (_, i) => `${MEDIA}/models/${id}/${kind}_${id}_${i + 1}.jpg`,
          ).join(sep);
    const first = { row: true };
    for (const colorCode of colors) {
      for (const [sizeCode, sizeName] of allSizes) {
        n += 1;
        const child = KID_SIZES.some(([c]) => c === sizeCode);
        const firstRow = first.row;
        first.row = false;
        let itemcode = `${family}${id}${sizeCode}${colorCode}`;
        if (code === CASE.itemcodeComposition && firstRow) itemcode += 'B';
        const color = COLORS[colorCode];
        const categoriesIds = [
          ...fam.cats,
          ...(code === CASE.unknownCategory ? [UNKNOWN_CATEGORY] : []),
        ];
        const values = {
          itemcode,
          itemname: `${name} ${color.name[lang]} ${sizeName}`,
          eancode: n % 17 === 0 ? null : ean(n),
          eanpack: ean(n, '18'),
          eanbox: ean(n, '28'),
          measures:
            code === CASE.measuresText
              ? '60 x 40 cm'
              : code === CASE.noImage
                ? null
                : `${MEDIA}/models/${id}/measures_${id}.jpg`,
          modelcode: code,
          modelid: id,
          modelname: code === CASE.emptyTitle ? '' : name,
          description:
            code === CASE.hostileText
              ? `Polo <script>alert(1)</script>\u0007 with <b>markup</b>`
              : text(
                  `Invented description of the model ${name}.`,
                  `Oppdiktet beskrivelse av modellen ${name}.`,
                ),
          composition:
            code === CASE.fieldVaries && firstRow
              ? text('95% cotton / 5% elastane', '95% bomull / 5% elastan')
              : text('100% cotton', '100% bomull'),
          observations: modelIndex % 5 === 0 ? text('Invented note.', 'Oppdiktet merknad.') : null,
          moq: stamina ? '10' : '1',
          stepqty: stamina ? '10' : '1',
          packunits: stamina ? '10' : '5',
          boxunits: stamina ? '100,0' : '50.0',
          familycode: family,
          family: fam.name[lang],
          gendercode: child ? '03' : genderCode,
          gender: GENDERS[child ? '03' : genderCode][lang],
          sizecode: sizeCode,
          sizename: sizeName,
          colorcode: colorCode,
          colorname: color.name[lang],
          collections: stamina ? 'STAMINA 2027' : `ROLY ${family} 2027`,
          productimage:
            code === CASE.noImage
              ? null
              : code === CASE.foreignImages && firstRow
                ? `http://static.gorfactory.es/documented-fixture/models/${id}/p_${id}_${colorCode}.jpg`
                : `${MEDIA}/models/${id}/p_${id}_${colorCode}.jpg`,
          modelimage:
            code === CASE.noImage ? null : `${MEDIA}/models/${id}/m_${id}.jpg`,
          childimage:
            code === CASE.mixedChildren ? `${MEDIA}/models/${id}/c_${id}.jpg` : null,
          detailsimages: images('d', 2),
          viewsimages: images('v', 2),
          otherimages:
            code === CASE.foreignImages
              ? `${MEDIA}/models/${id}/o_${id}_1.jpg,https://example.invalid/o_${id}_2.jpg`
              : images('o', 1),
          isforchildren: child || genderCode === '03' ? '1' : '0',
          isnovelty: code === CASE.novelty ? '1' : '0',
          isoutlet:
            code === CASE.outletOnly ||
            (code === CASE.outletPartial && colorCode === '60')
              ? '1'
              : '0',
          uncatalog:
            code === CASE.uncatalog
              ? '1'
              : code === CASE.flagUnparsed && firstRow
                ? 'X'
                : '0',
          packincr: '5',
          unitsincr: '5',
          boxsize: '60x40x30',
          weight: code === CASE.measuresText ? '0,215' : stamina ? '0.320' : '0.150',
          weightunit: n % 23 === 0 ? null : 'kg',
          volume: '0.072',
          width: '40',
          height: '30',
          length: '60',
          taric: '61091000',
          madein: stamina ? 'CN' : 'BD',
          canondigital: null,
          brand: stamina ? 'Stamina' : 'Roly',
          originalbrand: fam.brand,
          categories: fam.cats.map((c) => CATEGORY_NAMES[c][lang]).join(','),
          categoriesids: categoriesIds.join(','),
          categorytree: rowTree(family, lang),
          colordata: colorData(colorCode),
        };
        const row = fromSchema('DataArticulosV1_5', values);
        rows.push(row);
        // The same row once more: a repeated item code.
        if (code === CASE.duplicateRow && firstRow) rows.push({ ...row });
      }
    }
  });
  return rows;
}

function tree(brand, lang) {
  const node = (id, parentId, order, children) =>
    fromSchema('CategoryTree', {
      category: CATEGORY_NAMES[id][lang],
      id,
      models: String(
        MODELS.filter(([family]) => FAMILIES[family].cats.includes(id)).length,
      ),
      parentCategory: parentId ? CATEGORY_NAMES[parentId][lang] : null,
      parentId,
      brand,
      branchorder: String(order),
      subcategories: children,
    });
  const tops = [];
  let order = 0;
  for (const fam of Object.values(FAMILIES)) {
    if (fam.brand !== brand) continue;
    const [top, sub] = fam.cats;
    order += 1;
    tops.push(node(top, null, order, sub ? [node(sub, top, 1, [])] : []));
  }
  return tops;
}

// -- Price list (no Swagger schema; names from the manual, envelope assumed) -------------

const money = (tenThousandths) => tenThousandths / 10_000;
const text4 = (tenThousandths) => (tenThousandths / 10_000).toFixed(4);

function priceRows(catalog) {
  const rows = [];
  const seen = new Set();
  const noPrice = new Set(
    catalog
      .filter((r) => r.modelcode === CASE.noPriceRows)
      .slice(0, 3)
      .map((r) => r.itemcode),
  );
  let i = 0;
  let nonEurDone = false;
  let unparsedDone = false;
  let pvpMismatchDone = false;
  for (const r of catalog) {
    if (seen.has(r.itemcode)) continue;
    seen.add(r.itemcode);
    i += 1;
    if (noPrice.has(r.itemcode)) continue;
    const stamina = r.originalbrand === 'stamina';
    // The manual prints these ten names with a capital.
    const head = {
      Productcode: r.itemcode,
      Model: r.modelcode,
      Size: r.sizecode,
      Color: r.colorcode,
      Outlet: r.isoutlet,
      Shop: 'B2B',
      Currency: 'EUR',
      Type: stamina ? 'RANGE' : 'FIXED',
      Packincr: '5',
      Unitsincr: '5',
    };
    // Confidential box price in 1/10000, a multiple of 0.01.
    let conf = (200 + ((i * 37) % 2000)) * 100;
    if (r.modelcode === CASE.zeroPrice && r.sizecode === '01' && r.colorcode === '01') {
      conf = 0;
    }
    const discount = r.familycode === CASE.noDiscount ? 1 : 0.9;
    if (!stamina) {
      const up = (v) => Math.round(v * 1.05);
      const box = Math.round(conf * discount);
      const row = {
        ...head,
        price_box: money(box),
        price_pack: money(up(box)),
        price_unit: money(up(box)),
        price_box_conf: money(conf),
        price_pack_conf: money(up(conf)),
        price_unit_conf: money(up(conf)),
        price_box_pvp: money(conf * 2),
        price_pack_pvp: money(up(conf) * 2),
        price_unit_pvp: money(up(conf) * 2),
      };
      if (!nonEurDone && r.modelcode === 'CQ5074') {
        row.Currency = 'USD';
        nonEurDone = true;
      } else if (!unparsedDone && r.modelcode === 'CQ5076') {
        row.price_box_conf = 'n/a';
        unparsedDone = true;
      } else if (!pvpMismatchDone && r.modelcode === 'CQ5090') {
        row.price_box_pvp = money(conf * 2 + 100);
        pvpMismatchDone = true;
      }
      rows.push(row);
      continue;
    }
    // Stamina: the confidential list is always a range list. Prices as text.
    const ranges = [conf, conf - 1000, conf - 2000, conf - 3000].map((v) =>
      Math.max(v, 500),
    );
    const row = { ...head };
    if (CASE.staminaFixed.includes(r.modelcode)) {
      const box = Math.round(ranges[0] * discount);
      row.Type = 'FIXED';
      row.price_box = text4(box);
      row.price_pack = text4(Math.round(box * 1.05));
      row.price_unit = text4(Math.round(box * 1.05));
    } else {
      ranges.forEach((v, k) => {
        row[`price_${k + 1}`] = text4(Math.round(v * discount));
      });
    }
    ranges.forEach((v, k) => {
      row[`price_${k + 1}_conf`] = text4(v);
    });
    ranges.forEach((v, k) => {
      row[`price_${k + 1}_pvp`] = text4(v * 2);
    });
    row.limit_1 = '100';
    row.limit_2 = '500';
    row.limit_3 = '1000';
    rows.push(row);
  }
  rows.push({
    Productcode: PRICE_ROW_WITHOUT_VARIANT,
    Model: 'ZZ0000',
    Size: '00',
    Color: '00',
    Outlet: '0',
    Shop: 'B2B',
    Currency: 'EUR',
    Type: 'FIXED',
    Packincr: '5',
    Unitsincr: '5',
    price_box: 1,
    price_pack: 1.05,
    price_unit: 1.05,
    price_box_conf: 1,
    price_pack_conf: 1.05,
    price_unit_conf: 1.05,
    price_box_pvp: 2,
    price_pack_pvp: 2.1,
    price_unit_pvp: 2.1,
  });
  return rows;
}

// -- Stock (no Swagger schema; names from the manual, envelope assumed) -----------------

function stockRows(catalog, warehouse) {
  const every = { 2010: 1, 2020: 2, 2030: 3, 2040: 10 }[warehouse];
  const rows = [];
  const seen = new Set();
  let i = 0;
  for (const r of catalog) {
    if (seen.has(r.itemcode)) continue;
    seen.add(r.itemcode);
    i += 1;
    if (i % every !== 0) continue;
    // Ten variants are in no warehouse at all.
    if (r.modelcode === 'SU1111' && i % 12 < 10) continue;
    const onhand = (i * 7 + Number(warehouse)) % 400;
    const incoming = i % 5 === 0;
    rows.push({
      sku: r.itemcode,
      description: r.itemname,
      onhand: i % 9 === 0 ? 0 : onhand,
      incoming: incoming ? '2027-01-15' : null,
      state: 'A',
      canteco: incoming ? 120 : 0,
      brand: r.originalbrand,
    });
  }
  if (warehouse === '2040') {
    rows.push({
      sku: STOCK_ROW_WITHOUT_VARIANT,
      description: 'INVENTED ITEM THE CATALOGUE DOES NOT HOLD',
      onhand: 3,
      incoming: null,
      state: 'A',
      canteco: 0,
      brand: 'roly',
    });
  }
  return rows;
}

// -- Write ---------------------------------------------------------------------------------

/** One row per line: readable diffs without a 50,000-line file. */
function rowsJson(rows, wrap) {
  const body = rows.map((r) => ` ${JSON.stringify(r)}`).join(',\n');
  return wrap ? `{"${wrap}":[\n${body}\n]}\n` : `[\n${body}\n]\n`;
}

const files = {};
const catalogs = Object.fromEntries(LANGS.map((l) => [l, catalogRows(l)]));
for (const lang of LANGS) {
  files[`catalog.${lang}.documented.json`] = rowsJson(catalogs[lang], 'item');
  for (const brand of ['roly', 'stamina']) {
    files[`tree.${brand}.${lang}.documented.json`] =
      `${JSON.stringify(tree(brand, lang), null, 1)}\n`;
  }
}
const base = catalogs['en-GB'];
const idsOf = (brand) => [
  ...new Set(base.filter((r) => r.originalbrand === brand).map((r) => r.modelid)),
];
const modelIds = {
  // One id the catalogue never returns and one id listed twice.
  roly: [...idsOf('roly'), NEVER_RETURNED_ID, DUPLICATE_LIST_ID],
  stamina: idsOf('stamina'),
};
for (const brand of ['roly', 'stamina']) {
  files[`models.${brand}.documented.json`] =
    `${JSON.stringify(modelIds[brand])}\n`;
}
const prices = priceRows(base);
files['pricelist.documented.json'] = rowsJson(prices);
const stock = {};
for (const warehouse of ['2010', '2020', '2030', '2040']) {
  stock[warehouse] = stockRows(base, warehouse);
  files[`stock.${warehouse}.documented.json`] = rowsJson(stock[warehouse]);
}
files['broken.html-error-page.documented.html'] =
  '<!DOCTYPE html><html><head><title>502 Bad Gateway</title></head><body><h1>Bad Gateway</h1><p>Invented error page of a proxy.</p></body></html>\n';

const skus = new Set(base.map((r) => r.itemcode));
const outletSkus = [
  ...new Set(base.filter((r) => r.isoutlet === '1').map((r) => r.itemcode)),
];
const modelCodes = [...new Set(base.map((r) => r.modelcode))];
const outletModels = modelCodes.filter((code) =>
  base.filter((r) => r.modelcode === code).every((r) => r.isoutlet === '1'),
);
const priced = new Set(prices.map((p) => p.Productcode));
const inAnyWarehouse = new Set(
  Object.values(stock).flatMap((rows) => rows.map((r) => r.sku)),
);
const manifest = {
  source: 'documented',
  notice:
    'INVENTED DATA in the DOCUMENTED shapes. Built from the supplier Swagger schemas and manual; no value was ever compared with real data, and no real model text, price or login is in here.',
  built_from: {
    swagger: ['wsclients-swagger-v1.json', 'wsclients-swagger-v2.json'],
    schemas: ['DataArticulosV1_5', 'ColorData', 'SimpleCategoryTree', 'CategoryTree'],
    manual: 'GOR_WSClients_EN_v4.17 (sections 4.3.2 and 7.1.2)',
  },
  assumed: {
    pricelist:
      'No Swagger schema. Field names from the manual; the envelope (a root array) and the value types are ASSUMED.',
    stock:
      'No Swagger schema. Field names from the manual; the envelope (a root array) and the value types are ASSUMED.',
    flags: 'The words of the yes / no fields ("1" / "0") are ASSUMED.',
    lists: 'The separator inside the list fields (",") is ASSUMED.',
  },
  date: DATE,
  generator: 'generate.mjs',
  langs: LANGS,
  cases: {
    mixed_children_model: CASE.mixedChildren,
    field_varies_model: CASE.fieldVaries,
    semicolon_list_model: CASE.semicolonList,
    colour_data_model: CASE.colourData,
    itemcode_composition_model: CASE.itemcodeComposition,
    outlet_only_model: CASE.outletOnly,
    outlet_partial_model: CASE.outletPartial,
    flag_unparsed_model: CASE.flagUnparsed,
    foreign_images_model: CASE.foreignImages,
    no_image_model: CASE.noImage,
    unknown_category_model: CASE.unknownCategory,
    unknown_category_id: UNKNOWN_CATEGORY,
    empty_title_model: CASE.emptyTitle,
    hostile_text_model: CASE.hostileText,
    measures_text_model: CASE.measuresText,
    uncatalog_model: CASE.uncatalog,
    novelty_model: CASE.novelty,
    duplicate_row_model: CASE.duplicateRow,
    no_discount_family: CASE.noDiscount,
    zero_price_sku: `${CASE.zeroPrice}0101`,
    non_eur_sku: prices.find((p) => p.Currency !== 'EUR').Productcode,
    unparsed_price_sku: prices.find((p) => p.price_box_conf === 'n/a').Productcode,
    pvp_mismatch_sku: prices.find(
      (p) =>
        typeof p.price_box_pvp === 'number' &&
        typeof p.price_box_conf === 'number' &&
        Math.round(p.price_box_pvp * 10000) !== Math.round(p.price_box_conf * 20000),
    ).Productcode,
    no_price_row_skus: [...skus].filter((s) => !priced.has(s)),
    price_row_without_variant: PRICE_ROW_WITHOUT_VARIANT,
    stamina_fixed_models: CASE.staminaFixed,
    stock_row_without_variant: STOCK_ROW_WITHOUT_VARIANT,
    never_returned_model_id: NEVER_RETURNED_ID,
    duplicate_list_id: DUPLICATE_LIST_ID,
  },
  outlet_only_models: outletModels,
  outlet_skus: outletSkus,
  expected: {
    listed_roly: modelIds.roly.length,
    listed_stamina: modelIds.stamina.length,
    listed_distinct: new Set([...modelIds.roly, ...modelIds.stamina]).size,
    list_duplicates: 1,
    not_returned: 1,
    models: modelCodes.length,
    models_roly: modelCodes.filter((c) => FAMILIES[c.slice(0, 2)].brand === 'roly').length,
    models_stamina: modelCodes.filter((c) => FAMILIES[c.slice(0, 2)].brand === 'stamina').length,
    catalog_rows: base.length,
    variants: skus.size,
    duplicate_rows: base.length - skus.size,
    outlet_models: outletModels.length,
    outlet_variants: outletSkus.length,
    variants_without_outlet: skus.size - outletSkus.length,
    categories_roly: Object.values(FAMILIES)
      .filter((f) => f.brand === 'roly')
      .reduce((n, f) => n + f.cats.length, 0),
    categories_stamina: Object.values(FAMILIES)
      .filter((f) => f.brand === 'stamina')
      .reduce((n, f) => n + f.cats.length, 0),
    price_rows: prices.length,
    price_rows_range: prices.filter((p) => 'price_1' in p || 'price_1_conf' in p).length,
    price_rows_outlet: prices.filter((p) => p.Outlet === '1').length,
    variants_without_price_row: [...skus].filter((s) => !priced.has(s)).length,
    stock_rows: Object.fromEntries(
      Object.entries(stock).map(([w, rows]) => [w, rows.length]),
    ),
    variants_in_no_warehouse: [...skus].filter((s) => !inAnyWarehouse.has(s)).length,
    catalog_fields: Object.keys(swagger.schemas.DataArticulosV1_5.properties).length,
  },
};
files['MANIFEST.json'] = `${JSON.stringify(manifest, null, 1)}\n`;

for (const [name, content] of Object.entries(files)) {
  writeFileSync(join(HERE, name), content);
}
console.log(
  `wrote ${Object.keys(files).length} files: ${manifest.expected.models} models, ${manifest.expected.variants} variants, ${prices.length} price rows`,
);
