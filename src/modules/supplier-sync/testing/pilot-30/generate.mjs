/*
 * Builds the 30-model PILOT fixture of the supplier import (phase 2).
 *
 * !! INVENTED DATA in the DOCUMENTED shapes !!  Built from the supplier's
 * Swagger schemas (DataArticulosV1_5, ColorData, SimpleCategoryTree,
 * CategoryTree, copied in the connector's swagger-extract.json) and the
 * manual. No value was ever compared with real supplier data, and no real
 * model text, price, EAN or login is in here. There are NO prices at all.
 *
 * Outputs (next to this file):
 *   pilot-30.rows.json    catalogue answers, one `{ item: [...] }` per language
 *   pilot-30.tree.json    category tree answers, one array per brand and language
 *   pilot-30.ledger.json  the same data as ledger rows (LedgerSeedFile of
 *                         apply/apply.types.ts): what the connector's
 *                         normaliser is expected to store
 *   MANIFEST.json         source, assumptions, counts and the named cases
 *
 * Run by hand (Node 22), never by a build or a test:
 *   node generate.mjs
 * The output is deterministic: running it twice changes nothing.
 *
 * The ledger is derived from the rows by a small MIRROR of the connector's
 * normaliser (connectors/roly/roly.normalize.ts and connectors/
 * normalize.util.ts). The mirror is deliberately not an import: this script
 * is plain Node. The source_hash values follow the same recipe (sha256 of the
 * canonical JSON) but are NOT equal to the connector's, which also hashes
 * prices; a contract test must not compare them. Likewise the ledger leaves
 * out the keys the import never reads and that carry money or identity
 * (ean_pack, ean_box, price_state) and the unknown-field `extra`.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SWAGGER = join(
  HERE,
  '..',
  '..',
  'connectors',
  'roly',
  '__fixtures__',
  'documented',
  'swagger-extract.json',
);
const MEDIA = 'https://static.gorfactory.es/documented-fixture';
const FOREIGN_MEDIA = 'https://cdn.other-host.test/pilot';
const DATE = '2026-12-09';
const LANGS = ['en-GB', 'nb-NO'];
const MAX_DESCRIPTION = 8_000;
const MAX_COMPOSITION = 2_000;

const swagger = JSON.parse(readFileSync(SWAGGER, 'utf8'));

/** An object with exactly the properties of a Swagger schema, in its order. */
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

// -- Invented catalogue ------------------------------------------------------

const GENDERS = {
  '00': { 'en-GB': 'Unisex', 'nb-NO': 'Unisex' },
  '01': { 'en-GB': 'Man', 'nb-NO': 'Herre' },
  '02': { 'en-GB': 'Woman', 'nb-NO': 'Dame' },
  '03': { 'en-GB': 'Kids', 'nb-NO': 'Barn' },
  // A code nobody mapped: GENDER_CODE_MAP has no entry for it.
  99: { 'en-GB': 'Special', 'nb-NO': 'Spesial' },
};

const FAMILIES = {
  CA: { brand: 'roly', en: 'T-SHIRTS', nb: 'T-SKJORTER' },
  PO: { brand: 'roly', en: 'POLO SHIRTS', nb: 'PIQUESKJORTER' },
  SU: { brand: 'roly', en: 'SWEATSHIRTS', nb: 'GENSERE' },
  CQ: { brand: 'roly', en: 'JACKETS', nb: 'JAKKER' },
  PA: { brand: 'roly', en: 'TROUSERS', nb: 'BUKSER' },
  BO: { brand: 'stamina', en: 'BAGS', nb: 'BAGS' },
  GO: { brand: 'stamina', en: 'CAPS', nb: 'CAPS' },
  MD: { brand: 'stamina', en: 'MUGS', nb: 'MUGS' },
  ZQ: { brand: 'stamina', en: 'CODES', nb: 'CODES' },
};

// Colour names in capitals, as the supplier sends them. A name without a
// Norwegian entry is sent unchanged (the supplier has no translation).
const PALETTE = [
  ['WHITE', 'HVIT', 'FFFFFF'],
  ['BLACK', 'SVART', '000000'],
  ['NAVY BLUE', 'MARINE', '#1D2A44'],
  ['ROYAL BLUE', null, '1F4FBF'],
  ['RED', 'ROD', 'C8102E'],
  ['BURGUNDY', null, '6D1A2B'],
  ['GREEN', 'GRONN', '2E8B3A'],
  ['BOTTLE GREEN', null, '0B3D2A'],
  ['YELLOW', 'GUL', 'F5D000'],
  ['ORANGE', 'ORANSJE', 'F07E1B'],
  ['PINK', 'ROSA', 'F4A6C0'],
  ['FUCHSIA', null, 'C2185B'],
  ['PURPLE', 'LILLA', '6A3C9B'],
  ['GREY', 'GRA', '8C8C8C'],
  ['DARK GREY', null, '4A4A4A'],
  ['LIGHT GREY', null, 'C9C9C9'],
  ['BROWN', 'BRUN', '6B4423'],
  ['BEIGE', null, 'D8C3A5'],
  ['SAND', null, 'C2B280'],
  ['TURQUOISE', null, '1BB5B0'],
  ['SKY BLUE', null, '87CEEB'],
  ['LIME', null, 'A4D233'],
  ['CORAL', null, 'FF6F61'],
  ['MINT', null, '98E0C0'],
  ['MUSTARD', null, 'D4A017'],
];

const COLOURS = {};
PALETTE.forEach(([en, nb, hex], i) => {
  COLOURS[String(i + 1).padStart(2, '0')] = { en, nb: nb ?? en, hex };
});
// Special colours. Codes 71 and 72 carry the SAME name (two codes, one name).
COLOURS['71'] = { en: 'BLUE', nb: 'BLA', hex: '1E5AA8' };
COLOURS['72'] = { en: 'BLUE', nb: 'BLA', hex: '4F86C6' };
// Two-tone: only the composite hex field is filled.
COLOURS['143'] = {
  en: 'WHITE / BLACK',
  nb: 'HVIT / SVART',
  comp: 'FFFFFF/000000',
};
// No hex, only the address of a swatch picture.
COLOURS['238'] = {
  en: 'CAMOUFLAGE',
  nb: 'KAMUFLASJE',
  url: `${MEDIA}/swatches/238.jpg`,
};
// No hex and no picture at all.
COLOURS['239'] = { en: 'TRANSPARENT', nb: 'GJENNOMSIKTIG' };
// Sixteen-character colour codes for the 64-character item codes.
COLOURS['0000000000000001'] = { en: 'LONG ONE', nb: 'LANG EN', hex: '112233' };
COLOURS['0000000000000002'] = { en: 'LONG TWO', nb: 'LANG TO', hex: '332211' };

const SIZE_NAMES_16 = [
  'XXS', 'XS', 'S', 'M', 'L', 'XL', 'XXL', '3XL', '4XL', '5XL',
  '36', '38', '40', '42', '44', '46',
];
const S16 = SIZE_NAMES_16.map((n, i) => [String(i + 1).padStart(2, '0'), n]);
const S2 = [['01', 'S'], ['02', 'M']];
const S3 = [['01', 'S'], ['02', 'M'], ['03', 'L']];
const KID = [['40', '3/4'], ['41', '5/6']];
const ONE = [['00', 'ONE SIZE']];
// A sixteen-character size code (item code = 2 + 30 + 16 + 16 = 64).
const LONG_SIZE = [['0123456789ABCDEF', 'ONE SIZE']];
const LONG_MODEL_ID = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123'; // 30 characters

// Master category trees (the supplier's two brand trees). Ids never collide
// between the brands. The "Special lines" chain is five levels deep.
const TREES = {
  roly: [
    ['100', 'T-shirts', 'T-skjorter', null],
    ['110', 'Short sleeve', 'Kort erm', '100'],
    ['200', 'Polo shirts', 'Piqueskjorter', null],
    ['210', 'Classic polos', 'Klassiske pique', '200'],
    ['300', 'Sweatshirts', 'Gensere', null],
    ['310', 'Hooded', 'Med hette', '300'],
    ['400', 'Jackets', 'Jakker', null],
    ['450', 'Trousers', 'Bukser', null],
    ['460', 'Sport trousers', 'Sportsbukser', '450'],
    ['900', 'Special lines', 'Spesialserier', null],
    ['910', 'Limited', 'Begrenset', '900'],
    ['920', 'Capsule', 'Kapsel', '910'],
    ['930', 'Archive', 'Arkiv', '920'],
    ['940', 'Vault', 'Hvelv', '930'],
  ],
  // The Stamina tree has no translation: the same text in every language.
  stamina: [
    ['500', 'Bags', 'Bags', null],
    ['510', 'Backpacks', 'Backpacks', '500'],
    ['600', 'Caps', 'Caps', null],
    ['700', 'Mugs', 'Mugs', null],
  ],
};
const NODE = new Map();
for (const [brand, list] of Object.entries(TREES)) {
  for (const [id, en, nb, parent] of list) {
    NODE.set(id, { id, en, nb, parent, brand });
  }
}
const UNKNOWN_CATEGORY = '999';

function pathOf(id) {
  const out = [];
  for (let n = NODE.get(id); n; n = n.parent ? NODE.get(n.parent) : null) {
    out.unshift(n.id);
  }
  return out;
}

/** The nested `categorytree` of a row for a set of categories of the model. */
function rowTree(cats, lang) {
  const roots = [];
  const place = (list, id) => {
    let node = list.find((n) => n.id === id);
    if (!node) {
      node = fromSchema('SimpleCategoryTree', {
        id,
        category: NODE.get(id)[lang === 'nb-NO' ? 'nb' : 'en'],
        subcategory: [],
      });
      list.push(node);
    }
    return node;
  };
  for (const cat of cats) {
    if (!NODE.has(cat)) continue;
    let list = roots;
    for (const id of pathOf(cat)) list = place(list, id).subcategory;
  }
  return roots;
}

// -- The thirty models ---------------------------------------------------------

const ids16 = Object.keys(COLOURS).filter((c) => /^\d\d$/.test(c) && Number(c) <= 25);
const MODELS = [
  // 1: adult and child sizes under one model code
  { family: 'CA', id: '6424', name: 'DOGO PREMIUM', gender: '01', cats: ['110'],
    colours: ['01', '02'], sizes: S3, kidSizes: KID, mixed: true },
  // 2: in two categories
  { family: 'CA', id: '6502', name: 'BEAGLE', gender: '01', cats: ['110', '310'],
    colours: ['01', '02'], sizes: S3 },
  // 3: two-tone colour, swatch-only colour, colour without any hex
  { family: 'CA', id: '6554', name: 'ATOMIC 150', gender: '00', cats: ['110'],
    colours: ['01', '143', '238', '239', '02'], sizes: S2 },
  // 4: two colour codes with the same name
  { family: 'CA', id: '6696', name: 'CAPRI', gender: '02', cats: ['110'],
    colours: ['01', '71', '72'], sizes: S2 },
  // 5: every variant is an outlet item
  { family: 'CA', id: '0407', name: 'STAFFORD', gender: '01', cats: ['110'],
    colours: ['01', '02'], sizes: S3, outlet: 'all' },
  // 6: the variants of one colour are outlet items
  { family: 'CA', id: '6532', name: 'BAHRAIN', gender: '01', cats: ['110'],
    colours: ['01', '02', '03'], sizes: S2, outlet: ['03'] },
  // 7: the large model (25 colours x 16 sizes = 400 variants)
  { family: 'CA', id: '1500', name: 'ROLY MEGA TEE', gender: '00', cats: ['110'],
    colours: Object.keys(COLOURS).filter((c) => /^\d\d$/.test(c) && Number(c) <= 25),
    sizes: S16 },
  // 8: addresses on a foreign host and not https
  { family: 'PO', id: '6614', name: 'STAR', gender: '01', cats: ['210'],
    colours: ['01', '02'], sizes: S2, foreignImages: true },
  // 9: no picture at all
  { family: 'PO', id: '6634', name: 'STAR WOMAN', gender: '02', cats: ['210'],
    colours: ['01', '02'], sizes: S2, noImages: true },
  // 10: linked to a category the trees do not hold
  { family: 'PO', id: '6603', name: 'PEGASO PREMIUM', gender: '01',
    cats: ['210', UNKNOWN_CATEGORY], colours: ['01', '02'], sizes: S2 },
  // 11: no model name
  { family: 'PO', id: '6402', name: null, gender: '01', cats: ['210'],
    colours: ['01', '02'], sizes: S2 },
  // 12: description is the literal NULL, `measures` is text
  { family: 'PO', id: '6638', name: 'MONZHA', gender: '01', cats: ['210'],
    colours: ['01', '02'], sizes: S2, nullText: true },
  // 13: markup, control and bidi characters in the text
  { family: 'PO', id: '6609', name: 'AUSTRAL <B>PRO</B> & "SPORT"', gender: '01',
    cats: ['210'], colours: ['01', '02'], sizes: S2, hostile: true },
  // 14: every variant is out of the catalogue
  { family: 'SU', id: '1070', name: 'CLASICA', gender: '00', cats: ['310'],
    colours: ['01', '02'], sizes: S2, uncatalog: 'all' },
  // 15: a novelty
  { family: 'SU', id: '1087', name: 'CAPUCHA', gender: '00', cats: ['310'],
    colours: ['01', '02'], sizes: S2, novelty: true },
  // 16: a description far over the 8,000 character cap
  { family: 'SU', id: '1067', name: 'URBAN', gender: '01', cats: ['310'],
    colours: ['01', '02'], sizes: S2, longDescription: true },
  // 17: an unmapped gender code
  { family: 'SU', id: '1091', name: 'VINSON', gender: '99', cats: ['310'],
    colours: ['01', '02'], sizes: S2 },
  // 18: no colour codes at all
  { family: 'SU', id: '1068', name: 'URBAN WOMAN', gender: '02', cats: ['310'],
    colours: [null], sizes: S3 },
  // 19: a kids model
  { family: 'CQ', id: '5074', name: 'ALASKA', gender: '03', cats: ['400'],
    colours: ['01', '02'], sizes: KID, kids: true },
  // 20: the middle model (10 colours x 16 sizes = 160 variants)
  { family: 'CQ', id: '5076', name: 'NEBRASKA', gender: '01', cats: ['400'],
    colours: ids16.slice(0, 10), sizes: S16 },
  // 21: a category chain five levels deep
  { family: 'CQ', id: '5090', name: 'FINLAND', gender: '01', cats: ['940'],
    colours: ['01', '02'], sizes: S2 },
  // 22: in a category and its parent's other child
  { family: 'PA', id: '0460', name: 'ADELPHO', gender: '01', cats: ['450', '460'],
    colours: ['01', '02'], sizes: S2 },
  // 23: a second kids model
  { family: 'PA', id: '0666', name: 'PLAYER', gender: '03', cats: ['460'],
    colours: ['01', '02'], sizes: KID, kids: true },
  // 24: one variant
  { family: 'PA', id: '0001', name: 'SINGLE', gender: '00', cats: ['450'],
    colours: ['01'], sizes: ONE },
  // 25-30: Stamina
  { family: 'BO', id: '7501', name: 'CONDOR', gender: '00', cats: ['510'],
    colours: ['01', '02'], sizes: ONE },
  { family: 'BO', id: '7502', name: 'TUCAN', gender: '00', cats: ['510'],
    colours: ['01', '02'], sizes: ONE },
  { family: 'GO', id: '7008', name: 'BASICA', gender: '00', cats: ['600'],
    colours: ['01', '02', '03'], sizes: ONE },
  { family: 'MD', id: '4005', name: 'ZIFAR', gender: '00', cats: ['700'],
    colours: ['01', '02'], sizes: ONE },
  // 29: image lists separated by ';'
  { family: 'MD', id: '4007', name: 'TULIP', gender: '00', cats: ['700'],
    colours: ['01', '02'], sizes: ONE, semicolon: true },
  // 30: 64-character item codes
  { family: 'ZQ', id: LONG_MODEL_ID, name: 'LONG CODE MODEL', gender: '00',
    cats: ['600'], colours: ['0000000000000001', '0000000000000002'],
    sizes: LONG_SIZE, longCodes: true },
];

const caseName = (m) => `${m.family}${m.id}`;
const MODEL_BY = (pred) => MODELS.filter(pred).map(caseName);

function lorem(name, lang) {
  return lang === 'nb-NO'
    ? `Oppfunnet beskrivelse av modellen ${name ?? 'uten navn'}.`
    : `Invented description of the model ${name ?? 'without a name'}.`;
}

/** Text of one model in one language, as the supplier would send it. */
function modelText(m, lang) {
  const fam = FAMILIES[m.family];
  const stamina = fam.brand === 'stamina';
  // Stamina text is not translated: every language answers in English.
  const nb = lang === 'nb-NO' && !stamina;
  const l = nb ? 'nb-NO' : 'en-GB';
  let description = lorem(m.name, l);
  let composition = nb ? '100% bomull' : '100% cotton';
  let name = m.name;
  if (m.hostile) {
    description =
      'First line\n<script>alert("x")</script>\n' +
      '<img src=x onerror=alert(1)> <a href="javascript:alert(1)">click</a> ' +
      '&amp; &lt;b&gt; \u0000control\u0001 ‮bidi‬ ​zero​width \ud800';
    composition = '<i>100%</i> polyester <br/> \u0007';
  }
  if (m.nullText) {
    description = 'NULL';
    composition = 'null';
  }
  if (m.longDescription) {
    const sentence = `${lorem(m.name, l)} Washable, durable, soft. `;
    description = sentence.repeat(Math.ceil(12_000 / sentence.length)).slice(0, 12_000);
  }
  return {
    name,
    description,
    composition,
    observations: nb ? 'Oppfunnet merknad.' : 'Invented note.',
    family: nb ? fam.nb : fam.en,
    gender: GENDERS[m.gender][l],
  };
}

const ean = (n) => `84${String(1_000_000_000 + n).padStart(11, '0')}`;
let eanCounter = 0;

function catalogRows(lang) {
  const rows = [];
  for (const m of MODELS) {
    const code = caseName(m);
    const fam = FAMILIES[m.family];
    const text = modelText(m, lang);
    const sep = m.semicolon ? ';' : ',';
    const list = (kind, n) =>
      m.noImages
        ? null
        : Array.from(
            { length: n },
            (_, i) => `${MEDIA}/models/${m.id}/${kind}_${m.id}_${i + 1}.jpg`,
          ).join(sep);
    const sizes = [
      ...m.sizes.map(([c, n]) => [c, n, m.kids ? '1' : '0']),
      ...(m.kidSizes ?? []).map(([c, n]) => [c, n, '1']),
    ];
    const categoryIds = m.cats.flatMap((c) => (NODE.has(c) ? pathOf(c) : [c]));
    const uniqueIds = [...new Set(categoryIds)];
    const categoryNames = uniqueIds
      .filter((c) => NODE.has(c))
      .map((c) => NODE.get(c)[lang === 'nb-NO' ? 'nb' : 'en']);
    for (const colour of m.colours) {
      for (const [sizeCode, sizeName, kid] of sizes) {
        eanCounter += 1;
        const c = colour === null ? null : COLOURS[colour];
        const colourName = c ? (lang === 'nb-NO' && fam.brand === 'roly' ? c.nb : c.en) : null;
        const itemcode = `${m.family}${m.id}${sizeCode}${colour ?? ''}`;
        const outlet =
          m.outlet === 'all' || (Array.isArray(m.outlet) && m.outlet.includes(colour));
        const image =
          m.noImages
            ? null
            : m.foreignImages
              ? `${FOREIGN_MEDIA}/p_${m.id}_${colour}.jpg`
              : `${MEDIA}/models/${m.id}/p_${m.id}_${colour ?? 'x'}.jpg`;
        let detailsimages = list('d', 2);
        let viewsimages = list('v', 2);
        let otherimages = list('o', 1);
        if (m.foreignImages) {
          // One good address, one on a foreign host, one not https.
          detailsimages = [
            `${MEDIA}/models/${m.id}/d_${m.id}_1.jpg`,
            `${FOREIGN_MEDIA}/d_${m.id}_2.jpg`,
            `http://static.gorfactory.es/documented-fixture/models/${m.id}/d_${m.id}_3.jpg`,
          ].join(',');
        }
        rows.push(
          fromSchema('DataArticulosV1_5', {
            itemcode,
            itemname: `${text.name ?? 'UNNAMED'} ${colourName ?? ''} ${sizeName}`.replace(/\s+/g, ' ').trim(),
            eancode: ean(eanCounter),
            eanpack: `18${String(eanCounter).padStart(11, '0')}`,
            eanbox: `28${String(eanCounter).padStart(11, '0')}`,
            measures: m.nullText
              ? 'Chest 52 cm, length 70 cm'
              : m.noImages
                ? null
                : `${MEDIA}/models/${m.id}/measures_${m.id}.jpg`,
            modelcode: code,
            modelid: m.id,
            modelname: text.name,
            description: text.description,
            composition: text.composition,
            observations: text.observations,
            moq: '1',
            stepqty: '1',
            packunits: '5',
            boxunits: '50.0',
            familycode: m.family,
            family: text.family,
            gendercode: m.gender,
            gender: text.gender,
            sizecode: sizeCode,
            sizename: sizeName,
            colorcode: colour,
            colorname: colourName,
            collections: `${fam.brand.toUpperCase()} ${m.family} 2027`,
            productimage: image,
            modelimage: m.noImages ? null : `${MEDIA}/models/${m.id}/m_${m.id}.jpg`,
            childimage: m.noImages ? null : `${MEDIA}/models/${m.id}/c_${m.id}.jpg`,
            detailsimages,
            viewsimages,
            otherimages,
            isforchildren: kid,
            isnovelty: m.novelty ? '1' : '0',
            isoutlet: outlet ? '1' : '0',
            uncatalog: m.uncatalog === 'all' ? '1' : '0',
            packincr: '5',
            unitsincr: '5',
            boxsize: '60x40x30',
            weight: '0.150',
            weightunit: 'kg',
            volume: '0.072',
            width: '40',
            height: '30',
            length: '60',
            taric: '61091000',
            madein: 'BD',
            canondigital: null,
            brand: fam.brand === 'roly' ? 'Roly' : 'Stamina',
            originalbrand: fam.brand,
            categories: categoryNames.join(','),
            categoriesids: uniqueIds.join(sep),
            categorytree: rowTree(m.cats, lang),
            colordata: fromSchema('ColorData', {
              hexcode: c?.hex ?? null,
              comphexcode: c?.comp ?? null,
              url: c?.url ?? null,
            }),
          }),
        );
      }
    }
  }
  return rows;
}

// -- Category tree answers -----------------------------------------------------

function modelCount(id) {
  const below = (n) => [n.id, ...[...NODE.values()].filter((x) => x.parent === n.id).flatMap(below)];
  const ids = new Set(below(NODE.get(id)));
  return MODELS.filter((m) =>
    m.cats.some((c) => (NODE.has(c) ? pathOf(c) : [c]).some((p) => ids.has(p))),
  ).length;
}

function treeAnswer(brand, lang) {
  const key = lang === 'nb-NO' ? 'nb' : 'en';
  const build = (parentId, siblingsBranch) => {
    const kids = [...NODE.values()].filter((n) => n.brand === brand && n.parent === parentId);
    return kids.map((n, i) =>
      fromSchema('CategoryTree', {
        category: n[key],
        id: n.id,
        models: String(modelCount(n.id)),
        parentCategory: n.parent ? NODE.get(n.parent)[key] : null,
        parentId: n.parent,
        brand,
        branchorder: String(i + 1),
        subcategories: build(n.id),
      }),
    );
  };
  return build(null);
}

// -- Mirror of the connector's normaliser (rows -> ledger) -------------------------

// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩﻿]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const isEmpty = (v) =>
  v === null || v === undefined ||
  (typeof v === 'string' && (v.trim() === '' || v.trim().toUpperCase() === 'NULL'));
const cutText = (t, max) => {
  if (t.length <= max) return t;
  const last = t.charCodeAt(max - 1);
  return t.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
};
function cleanText(v, max) {
  if (typeof v === 'number' || typeof v === 'boolean') v = String(v);
  if (typeof v !== 'string' || isEmpty(v)) return null;
  const out = v.replace(UNSAFE, '').replace(/\s+/g, ' ').trim();
  if (out === '') return null;
  return max === undefined ? out : cutText(out, max);
}
function cleanCode(v) {
  if (typeof v !== 'string' || isEmpty(v)) return null;
  return v.trim();
}
function titleCase(v) {
  if (v === null) return null;
  return v
    .toLocaleLowerCase('en')
    .replace(/(^|[\s\-/(])(\p{L})/gu, (_m, sep, ch) => sep + ch.toLocaleUpperCase('en'));
}
function flag(v) {
  if (isEmpty(v)) return false;
  const w = String(v).trim().toLowerCase();
  if (['true', '1', 'y', 'yes', 's', 'si', 'sí'].includes(w)) return true;
  if (['false', '0', 'n', 'no'].includes(w)) return false;
  return null;
}
function qty(v) {
  if (typeof v !== 'string' || isEmpty(v)) return null;
  const m = /^(\d{1,9})(?:[.,]0+)?$/.exec(v.trim());
  return m ? Number(m[1]) : null;
}
function hexOf(v) {
  const s = cleanCode(v);
  if (s === null) return null;
  const m = /^#?([0-9a-fA-F]{6})$/.exec(s);
  return m ? `#${m[1].toLowerCase()}` : null;
}
function splitList(v) {
  if (typeof v !== 'string' || isEmpty(v)) return [];
  return v.split(/[,;|\s]+/).map((p) => p.trim()).filter((p) => p !== '');
}
const allowedMedia = (raw) => {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && !u.username && !u.password && u.port === '' &&
      u.hostname.toLowerCase().endsWith('.gorfactory.es');
  } catch {
    return false;
  }
};
const images = (v) => {
  const out = [];
  for (const p of splitList(v)) if (allowedMedia(p) && !out.includes(p)) out.push(p);
  return out;
};
const union = (lists) => [...new Set(lists.flat())];
function canonicalJson(v) {
  if (v === null || v === undefined) return 'null';
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (typeof v === 'object') {
    return `{${Object.keys(v)
      .filter((k) => v[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}
const sourceHash = (v) => createHash('sha256').update(canonicalJson(v)).digest('hex');

function colourData(cd) {
  const hex = hexOf(cd.hexcode);
  if (hex !== null) return { hex, hex2: null, hexes: [hex], swatch: null };
  const hexes = [];
  if (!isEmpty(cd.comphexcode)) {
    for (const part of cd.comphexcode.split('/')) {
      const one = hexOf(part);
      if (one !== null && hexes.length < 4) hexes.push(one);
    }
  }
  if (hexes.length > 0) return { hex: hexes[0], hex2: hexes[1] ?? null, hexes, swatch: null };
  const url = typeof cd.url === 'string' && !isEmpty(cd.url) && allowedMedia(cd.url.trim()) ? cd.url.trim() : null;
  return { hex: null, hex2: null, hexes: [], swatch: url };
}

function buildLedger(rowsByLang) {
  const variants = new Map();
  const models = new Map();
  for (const lang of LANGS) {
    for (const row of rowsByLang[lang]) {
      const sku = cleanCode(row.itemcode);
      const code = cleanCode(row.modelcode);
      const titleSrc = cleanText(row.itemname, 300);
      const colorSrc = cleanText(row.colorname, 200);
      const v = variants.get(sku) ?? { row, text: {} };
      v.text[lang] = {
        title: titleCase(titleSrc),
        title_src: titleSrc,
        color: titleCase(colorSrc),
        color_src: colorSrc,
        size: cleanText(row.sizename, 64),
      };
      variants.set(sku, v);
      const e = models.get(code) ?? { rows: [], text: {} };
      if (lang === LANGS[0]) e.rows.push(row);
      if (!e.text[lang]) {
        const mt = cleanText(row.modelname, 300);
        e.text[lang] = {
          title: titleCase(mt),
          title_src: mt,
          description: cleanText(row.description, MAX_DESCRIPTION),
          composition: cleanText(row.composition, MAX_COMPOSITION),
          observations: cleanText(row.observations, 2000),
          family: cleanText(row.family, 200),
          gender: cleanText(row.gender, 200),
        };
      }
      models.set(code, e);
    }
  }

  const variantRows = [];
  const perModel = new Map();
  for (const [sku, { row, text }] of variants) {
    const code = cleanCode(row.modelcode);
    perModel.set(code, (perModel.get(code) ?? 0) + 1);
    const color = colourData(row.colordata ?? {});
    const imageRaw = splitList(row.productimage)[0] ?? null;
    const facts = {
      color_hex: color.hex,
      color_hex2: color.hex2,
      color_hexes: color.hexes,
      color_swatch_url: color.swatch,
      image: imageRaw !== null && allowedMedia(imageRaw) ? imageRaw : null,
      moq: qty(row.moq),
      step_qty: qty(row.stepqty),
      pack_units: qty(row.packunits),
      box_units: qty(row.boxunits),
      weight: cleanText(row.weight, 32),
      weight_unit: cleanText(row.weightunit, 16),
      box_size: cleanText(row.boxsize, 64),
      volume: cleanText(row.volume, 32),
      width: cleanText(row.width, 32),
      height: cleanText(row.height, 32),
      length: cleanText(row.length, 32),
      pack_incr: cleanText(row.packincr, 16),
      units_incr: cleanText(row.unitsincr, 16),
      gender_code: cleanText(row.gendercode, 64),
      is_for_children: flag(row.isforchildren),
      outlet: flag(row.isoutlet),
      uncatalog: flag(row.uncatalog),
    };
    const colorCode = cleanCode(row.colorcode);
    const sizeCode = cleanCode(row.sizecode);
    variantRows.push({
      supplier_sku: sku,
      model_code: code,
      color_code: colorCode,
      size_code: sizeCode,
      state: 'ACTIVE',
      source_hash: sourceHash({ sku, model: code, colorCode, sizeCode, text, ...facts }),
      raw: { text, ...facts },
    });
  }

  const modelRows = [];
  for (const [code, { rows, text }] of models) {
    const first = rows[0];
    const children = new Set(rows.map((r) => flag(r.isforchildren)));
    const mixed = children.has(true) && children.has(false);
    const all = (key) => {
      const vs = rows.map((r) => flag(r[key]));
      if (vs.every((x) => x === true)) return true;
      return vs.some((x) => x === null) ? null : false;
    };
    const ids = union(rows.map((r) => splitList(r.categoriesids))).sort();
    const byKind = {
      model: images(first.modelimage),
      child: images(first.childimage),
      details: union(rows.map((r) => images(r.detailsimages))),
      views: union(rows.map((r) => images(r.viewsimages))),
      other: union(rows.map((r) => images(r.otherimages))),
    };
    const measure = images(first.measures);
    const origin = (cleanText(first.originalbrand, 32) ?? '').toLowerCase() || null;
    const facts = {
      brand: cleanText(first.brand, 32),
      images: union([byKind.model, byKind.views, byKind.details, byKind.other, byKind.child]),
      images_by_kind: byKind,
      measure_images: measure,
      measures: measure.length > 0 || isEmpty(first.measures) ? null : cutText(cleanText(first.measures, 4000) ?? '', 500) || null,
      category_ids: ids,
      collections: cleanText(first.collections, 200),
      is_for_children: mixed ? null : children.has(true) ? true : children.has(false) ? false : null,
      children_mixed: mixed,
      is_novelty: flag(first.isnovelty),
      outlet: all('isoutlet'),
      uncatalog: all('uncatalog'),
      taric: cleanText(first.taric, 32),
      made_in: cleanText(first.madein, 64),
    };
    const modelId = cleanText(first.modelid, 32);
    const gender = cleanText(first.gendercode, 64);
    const family = cleanText(first.familycode, 64);
    modelRows.push({
      supplier_code: code,
      model_id: modelId,
      origin,
      gender,
      family,
      state: 'ACTIVE',
      missing_count: 0,
      source_hash: sourceHash({ code, modelId, origin, gender, family, text, ...facts }),
      variant_count: perModel.get(code) ?? 0,
      raw: { text, ...facts },
    });
  }
  return { models: modelRows, variants: variantRows };
}

function buildCategories(trees) {
  const out = [];
  for (const brand of Object.keys(TREES)) {
    const walk = (nodesByLang, parent) => {
      const first = nodesByLang[LANGS[0]];
      first.forEach((node, i) => {
        const name_src = {};
        for (const lang of LANGS) {
          name_src[lang] = cleanText(nodesByLang[lang][i].category, 200);
        }
        const entry = {
          supplier_cat_id: node.id,
          parent_cat_id: node.parentId ?? parent,
          name_src,
          brand,
          sort_order: qty(node.branchorder),
          state: 'ACTIVE',
        };
        out.push({ ...entry, source_hash: sourceHash(entry) });
        const sub = {};
        for (const lang of LANGS) sub[lang] = nodesByLang[lang][i].subcategories;
        if (first[i].subcategories.length > 0) walk(sub, node.id);
      });
    };
    const byLang = {};
    for (const lang of LANGS) byLang[lang] = trees[brand][lang];
    walk(byLang, null);
  }
  return out;
}

// -- Build and write ----------------------------------------------------------------

const NOTICE =
  'INVENTED DATA in the DOCUMENTED shapes. Built from the supplier Swagger schemas and manual by generate.mjs; no value was ever compared with real data, and no real model text, price, EAN or login is in here. There are no prices in this file.';

const rowsByLang = Object.fromEntries(LANGS.map((l) => [l, catalogRows(l)]));
const trees = {};
for (const brand of Object.keys(TREES)) {
  trees[brand] = Object.fromEntries(LANGS.map((l) => [l, treeAnswer(brand, l)]));
}
const ledgerParts = buildLedger(rowsByLang);
const categories = buildCategories(trees);

const write = (name, value) =>
  writeFileSync(join(HERE, name), `${JSON.stringify(value, null, 1)}\n`);

write('pilot-30.rows.json', {
  notice: NOTICE,
  langs: LANGS,
  answers: Object.fromEntries(LANGS.map((l) => [l, { item: rowsByLang[l] }])),
});
write('pilot-30.tree.json', { notice: NOTICE, langs: LANGS, answers: trees });
write('pilot-30.ledger.json', {
  notice: NOTICE,
  langs: LANGS,
  models: ledgerParts.models,
  variants: ledgerParts.variants,
  categories,
});

const count = (pred) => ledgerParts.variants.filter(pred).length;
const perModelCount = Object.fromEntries(
  ledgerParts.models.map((m) => [m.supplier_code, m.variant_count]),
);
const sizes = Object.values(perModelCount);
write('MANIFEST.json', {
  source: 'documented',
  notice: NOTICE,
  built_from: {
    swagger: ['wsclients-swagger-v1.json', 'wsclients-swagger-v2.json'],
    schemas: ['DataArticulosV1_5', 'ColorData', 'SimpleCategoryTree', 'CategoryTree'],
    schema_copy: 'connectors/roly/__fixtures__/documented/swagger-extract.json',
    manual: 'GOR_WSClients_EN_v4.17',
  },
  compared_with_real_data: false,
  assumed: {
    flags: 'The words of the yes / no fields ("1" / "0") are ASSUMED.',
    lists: 'The separator inside the list fields (",") is ASSUMED; one model uses ";".',
    gender_codes: 'The code list is unknown: 00..03 and 99 are invented; GENDER_CODE_MAP is empty, so every code is unmapped.',
    category_ids: 'Ids never collide between the two brand trees (unknown at the supplier).',
    languages: 'en-GB and nb-NO, as the connector fixtures; whether sv-SE is answered is unknown.',
  },
  date: DATE,
  generator: 'generate.mjs',
  files: {
    rows: 'pilot-30.rows.json: { answers: { <lang>: { item: [...] } } }',
    tree: 'pilot-30.tree.json: { answers: { <brand>: { <lang>: [...] } } }',
    ledger: 'pilot-30.ledger.json: LedgerSeedFile (apply/apply.types.ts) plus `notice`',
  },
  ledger_notes: [
    'Derived from the rows by a mirror of the connector normaliser, not by the normaliser itself.',
    'source_hash is sha256 of canonical JSON of the stored text and facts, NOT equal to the connector hash (which includes prices): do not compare it.',
    'Left out of raw on purpose: ean_pack, ean_box, price_state, extra. No cost, price or EAN anywhere.',
    'A description of the literal text NULL is empty for the normaliser: the ledger holds null for it. A description over 8,000 characters is cut at 8,000 (the normaliser cap): the ledger holds exactly 8,000.',
    'Foreign-host and non-https image addresses of the rows are dropped by the normaliser: the ledger does not hold them.',
    'Every row is state ACTIVE with missing_count 0 (a first import).',
  ],
  counts: {
    models: ledgerParts.models.length,
    models_roly: ledgerParts.models.filter((m) => m.origin === 'roly').length,
    models_stamina: ledgerParts.models.filter((m) => m.origin === 'stamina').length,
    variants: ledgerParts.variants.length,
    catalog_rows_per_language: rowsByLang[LANGS[0]].length,
    categories: categories.length,
    categories_roly: categories.filter((c) => c.brand === 'roly').length,
    categories_stamina: categories.filter((c) => c.brand === 'stamina').length,
    outlet_variants: count((v) => v.raw.outlet === true),
    uncatalog_variants: count((v) => v.raw.uncatalog === true),
    variants_with_two_tone: count((v) => v.raw.color_hex2 !== null),
    variants_without_hex: count((v) => v.raw.color_hex === null),
    min_variants_per_model: Math.min(...sizes),
    max_variants_per_model: Math.max(...sizes),
  },
  cases: {
    one_variant_model: 'PA0001',
    middle_model_160: 'CQ5076',
    large_model_400: 'CA1500',
    mixed_children_model: 'CA6424',
    kids_models: MODEL_BY((m) => m.kids),
    unmapped_gender_model: 'SU1091',
    unmapped_gender_code: '99',
    two_tone_colour_model: 'CA6554',
    swatch_only_colour_code: '238',
    colour_without_hex_code: '239',
    duplicate_colour_name_model: 'CA6696',
    model_without_colour_codes: 'SU1068',
    outlet_only_model: 'CA0407',
    outlet_partial_model: 'CA6532',
    uncatalog_model: 'SU1070',
    novelty_model: 'SU1087',
    category_level_4_model: 'CQ5090',
    category_level_4_id: '940',
    two_categories_model: 'CA6502',
    unknown_category_model: 'PO6603',
    unknown_category_id: UNKNOWN_CATEGORY,
    markup_text_model: 'PO6609',
    long_description_model: 'SU1067',
    null_text_model: 'PO6638',
    empty_title_model: 'PO6402',
    foreign_images_model: 'PO6614',
    no_image_model: 'PO6634',
    semicolon_list_model: 'MD4007',
    long_code_model: `ZQ${LONG_MODEL_ID}`,
    long_item_code_length: 64,
    untranslated_stamina_models: MODEL_BY((m) => FAMILIES[m.family].brand === 'stamina'),
  },
  variants_per_model: perModelCount,
});

console.log(
  `models ${ledgerParts.models.length}, variants ${ledgerParts.variants.length}, categories ${categories.length}`,
);
