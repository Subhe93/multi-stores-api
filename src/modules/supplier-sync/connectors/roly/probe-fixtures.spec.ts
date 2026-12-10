import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { brandRuleKey } from '../../apply/apply.constants';
import type { LedgerCategoryView } from '../../apply/apply.types';
import { categoryLinkIds, CollectionRules } from '../../apply/collection-rules';
import {
  LANG,
  makeModel,
  makeSettings,
} from '../../apply/planner-fixtures.mockspec';
import { checkRows, type LevelShape } from '../shape-check';
import type { ConnectorIssue, ShapeObservation } from '../supplier-connector';
import { MODEL_LIST_SEPARATOR, CATALOG_VERSION } from './roly.calls';
import { RolyConnector } from './roly.connector';
import { isDouble, sameAmount } from '../normalize.util';
import {
  groupModel,
  normalizeCatalogRow,
  normalizeCategoryTree,
  normalizeModelId,
  normalizePriceRow,
  normalizeStockRow,
  normalizeWeight,
} from './roly.normalize';
import {
  ROLY_ENVELOPES,
  ROLY_FIELDS,
  ROLY_SHAPES,
  ROLY_SHAPES_BY_PART,
  ROLY_SHAPES_SOURCE,
} from './roly.shapes';

// Runs the shape table and the normaliser over the fixtures built from the
// read-only probes of 2026-12-09 and 2026-12-10 (Roly price list)
// (plans/namez-business/PROBE-FINDINGS.md).

type Row = Record<string, unknown>;

const DIR = join(__dirname, '__fixtures__', 'probe');
const read = <T>(name: string): T =>
  JSON.parse(readFileSync(join(DIR, name), 'utf8')) as T;
const MEDIA = ['.gorfactory.es'];

interface ProbedLevel {
  type: string;
  itemTypes?: string[];
  rows?: Record<string, { types: string[]; nested?: ProbedLevel }>;
  fields?: Record<string, ProbedLevel>;
}
type Shapes = Record<string, { status: number; shape: ProbedLevel }>;

function check(shape: LevelShape, rows: unknown[]) {
  const issues: ConnectorIssue[] = [];
  const observations: ShapeObservation[] = [];
  const out = checkRows('probe', shape, rows, {
    issue: (i) => issues.push(i),
    observe: (o) => observations.push(o),
  });
  return {
    out,
    issues,
    unknown: observations.filter((o) => o.kind === 'field' && !o.known),
    mismatches: observations.filter((o) => o.kind === 'row_mismatch'),
  };
}

/** Every probed field is in the table (any case) and every probed type allowed. */
function expectProbedFieldsFit(
  shape: LevelShape,
  probed: Record<string, { types: string[] }>,
): void {
  const rules = new Map(
    Object.entries(shape.fields).map(([k, v]) => [k.toLowerCase(), v]),
  );
  for (const [name, seen] of Object.entries(probed)) {
    const rule = rules.get(name.toLowerCase());
    expect({ name, known: rule !== undefined }).toEqual({ name, known: true });
    for (const type of seen.types) {
      expect({ name, type, ok: rule!.types.includes(type as never) }).toEqual({
        name,
        type,
        ok: true,
      });
    }
  }
}

describe('probe fixtures (real answers of 2026-12-09)', () => {
  const shapes = read<Shapes>('shapes.probe.json');
  const catalog = read<{ item: Row[] }>('catalog.en-GB.probe.json');
  const tree = read<Row[]>('tree.roly.en-GB.probe.json');

  it('is labelled as probe data and holds no secret, no price and no stock figure', () => {
    const m = read<{ source: string; notice: string }>('MANIFEST.json');
    expect(m.source).toBe('probe');
    expect(m.notice).toMatch(/no price value/);
    const files = readdirSync(DIR);
    expect(files.sort()).toEqual([
      'MANIFEST.json',
      'catalog.en-GB.probe.json',
      'pricelist.roly-fixed.probe.json',
      'shapes.probe.json',
      'tree.roly.en-GB.probe.json',
    ]);
    for (const name of files) {
      const text = readFileSync(join(DIR, name), 'utf8');
      expect(text).not.toMatch(/Bearer |eyJ[A-Za-z0-9_-]{6,}\.|password/i);
    }
    // The price and stock calls are present as field names and types only.
    const priceRows = shapes.pricelist.shape.fields!.pricelist.rows!;
    for (const field of Object.values(priceRows)) {
      expect(Object.keys(field)).toEqual(['types']);
    }
    for (const name of [
      'catalog.en-GB.probe.json',
      'tree.roly.en-GB.probe.json',
    ]) {
      expect(readFileSync(join(DIR, name), 'utf8')).not.toMatch(
        /price_|_conf|_pvp|onhand/,
      );
    }
  });

  describe('envelopes', () => {
    it('matches the connector: catalogue { item }, price { pricelist }, stock { stock }, list and tree root arrays', () => {
      expect(Object.keys(shapes['getcatalog en-GB'].shape.fields!)).toEqual([
        ROLY_ENVELOPES.catalog.arrayKey,
      ]);
      expect(Object.keys(shapes.pricelist.shape.fields!)).toEqual([
        ROLY_ENVELOPES.price.arrayKey,
      ]);
      expect(Object.keys(shapes.getuserstock.shape.fields!)).toEqual([
        ROLY_ENVELOPES.stock.arrayKey,
      ]);
      expect(shapes.getmodelsidlist.shape).toEqual({
        type: 'array',
        itemTypes: ['string'],
      });
      expect(shapes['categories/tree'].shape.type).toBe('array');
      expect(shapes['categories/tree stamina'].shape.type).toBe('array');
      expect(shapes.login.shape).toEqual({
        type: 'object',
        fields: { [ROLY_FIELDS.login.token]: { type: 'string' } },
      });
      expect(CATALOG_VERSION).toBe('v2.4');
      expect(MODEL_LIST_SEPARATOR).toBe(';');
    });
  });

  describe('shape table against the probed field names and types', () => {
    it('catalogue row: exactly the 53 fields of the table, every one text except the tree and the colour data', () => {
      const probed = shapes['getcatalog en-GB'].shape.fields!.item.rows!;
      expect(Object.keys(probed).sort()).toEqual(
        [...Object.values(ROLY_FIELDS.catalog)].sort(),
      );
      expectProbedFieldsFit(ROLY_SHAPES.catalogRow, probed);
      const colour = probed[ROLY_FIELDS.catalog.colorData].nested!.fields!;
      expect(Object.keys(colour).sort()).toEqual(
        Object.values(ROLY_FIELDS.colorData).sort(),
      );
      const rowTree = probed[ROLY_FIELDS.catalog.categoryTree].nested!.rows!;
      expect(Object.keys(rowTree).sort()).toEqual(
        Object.values(ROLY_FIELDS.rowCategory).sort(),
      );
    });

    it('category tree: the table fields, at three levels, for both brands', () => {
      for (const call of ['categories/tree', 'categories/tree stamina']) {
        let level: ProbedLevel | undefined = shapes[call].shape;
        let depth = 0;
        while (level?.rows) {
          expect(Object.keys(level.rows).sort()).toEqual(
            Object.values(ROLY_FIELDS.tree).sort(),
          );
          expectProbedFieldsFit(ROLY_SHAPES.tree, level.rows);
          level = level.rows[ROLY_FIELDS.tree.children].nested;
          depth += 1;
        }
        expect(depth).toBe(3);
      }
    });

    it('stock row: the seven documented names in lower case, all sent as text', () => {
      const probed = shapes.getuserstock.shape.fields!.stock.rows!;
      expect(Object.keys(probed).sort()).toEqual(
        Object.values(ROLY_FIELDS.stock).sort(),
      );
      for (const field of Object.values(probed)) {
        expect(field.types).toEqual(['string']);
      }
      expectProbedFieldsFit(ROLY_SHAPES.stock, probed);
    });

    it('price row (one Stamina model): the documented names in lower case; numbers, null and text limits', () => {
      const probed = shapes.pricelist.shape.fields!.pricelist.rows!;
      const P = ROLY_FIELDS.price;
      const names = [
        P.sku,
        P.model,
        P.size,
        P.color,
        P.outlet,
        P.shop,
        P.currency,
        P.type,
        P.packIncr,
        P.unitsIncr,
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
      ];
      expect(Object.keys(probed).sort()).toEqual([...names].sort());
      expectProbedFieldsFit(ROLY_SHAPES.price, probed);
      expect(probed[P.currency].types).toEqual(['null']);
      expect(probed[P.outlet].types).toEqual(['number']);
      for (const limit of P.limits) {
        expect(probed[limit].types).toEqual(['string']);
      }
      // Stamina range rows: the Roly tiers arrive as null (their numbers
      // were probed on a Roly model: see the fixed price list below).
      for (const tier of [P.box, P.pack, P.unit, P.boxConf, P.unitPvp]) {
        expect(probed[tier].types).toEqual(['null']);
      }
    });
  });

  describe('normaliser over the real catalogue rows', () => {
    const rows = catalog.item;

    it('passes the shape check with no unknown field and no mismatch', () => {
      const res = check(ROLY_SHAPES.catalogRow, rows);
      expect(res.out).toHaveLength(rows.length);
      expect(res.issues).toEqual([]);
      expect(res.unknown).toEqual([]);
      expect(res.mismatches).toEqual([]);
    });

    it('reads codes, flags, lists, colour, quantities and weights', () => {
      const out = rows.map((r) =>
        normalizeCatalogRow(r, { mediaHostSuffixes: MEDIA }),
      );
      for (const row of out) {
        expect(row).not.toBeNull();
        expect(row!.composition_ok).toBe(true);
        expect(row!.flags_unparsed).toEqual([]);
      }
      const first = out[0]!;
      expect(first.flag_words).toEqual({
        isoutlet: '0',
        uncatalog: '0',
        isforchildren: 'false',
        isnovelty: 'true',
      });
      expect(first.variant).toMatchObject({
        sku: 'NE2035S101',
        model_code: 'NE2035',
        color_code: '01',
        size_code: 'S1',
        ean: '8434344519133',
        color_hex: '#ffffff',
        color_hexes: ['#ffffff'],
        color_swatch_url: null,
        image_dropped: false,
        moq: 1,
        step_qty: 1,
        pack_units: 10,
        box_units: 200,
        // `weightunit` is the weight of one piece with a decimal comma;
        // `weight` is the gross weight of a full box (12.50 / 200).
        weight: '0.0625',
        weight_unit: 'kg',
        box_weight: '12.50 kg',
        box_size: '35.00 cm x 45.00 cm x 30.00 cm',
        height: '31 cm',
        is_for_children: false,
        outlet: false,
        uncatalog: false,
        gender_code: 'UN',
      });
      expect(first.variant.image).toMatch(
        /^https:\/\/static\.gorfactory\.es\/images\/models\/2035\//,
      );
      // One address left in the trimmed list: no separator between entries.
      expect(first.separators).toEqual({
        categoriesids: [','],
        detailsimages: [],
      });
      // 'stamina' of `categoriesids` is the brand root (name 'Stamina'), not
      // a node of the brand tree: it is left out.
      expect(first.model.category_ids).toEqual([
        'toliet_bag',
        'novelty',
        'travel_accessories',
        'bags_travel',
      ]);
      expect(first.model.details).toHaveLength(1);
      expect(first.model.images_dropped).toBe(0);
    });

    it('groups the rows into one model without disagreements', () => {
      const out = rows.map(
        (r) => normalizeCatalogRow(r, { mediaHostSuffixes: MEDIA })!,
      );
      const { model, varies } = groupModel(
        out.map((r) => r.model),
        out.map((r) => r.variant),
        { mediaHostSuffixes: MEDIA },
      );
      expect(varies).toEqual([]);
      expect(model).toMatchObject({
        code: 'NE2035',
        model_id: '2035',
        origin: 'stamina',
        brand: 'stamina',
        gender: 'UN',
        family: 'NE',
        is_novelty: true,
        is_for_children: false,
        children_mixed: false,
        outlet: false,
        uncatalog: false,
        taric: '42022290',
        made_in: 'China',
        // Text, not picture addresses.
        measures: '[18cm/31cm]',
        measure_images: [],
      });
      expect(model.text.observations).toBe('Carrying handle length: 20 cm');
      expect(model.images_by_kind.model).toHaveLength(1);
      expect(normalizeModelId(model.model_id)).toEqual({ id: '2035' });
    });
  });

  describe('normaliser over the real tree nodes', () => {
    it('walks three levels and reads the order despite the trailing carriage return', () => {
      const res = check(ROLY_SHAPES.tree, tree);
      expect(res.mismatches).toEqual([]);
      const { categories, truncated } = normalizeCategoryTree(
        tree,
        (node) =>
          node && typeof node === 'object' && !Array.isArray(node)
            ? (node as Row)
            : null,
        'roly',
      );
      expect(truncated).toBe(false);
      expect(categories.map((c) => [c.id, c.parent_id, c.sort_order])).toEqual([
        ['cam_po', null, 0],
        ['t_shirts', 'cam_po', 0],
        ['cat', 't_shirts', 0],
        ['cam', 't_shirts', 1],
        ['cam_w', 't_shirts', 2],
        ['pol_s', 'cam_po', 1],
        ['pmc', 'pol_s', 0],
        ['pol_w', 'pol_s', 1],
        ['sud_cha', null, 1],
        ['swe', 'sud_cha', 0],
        ['swe_sh', 'swe', 0],
        ['swe_h', 'swe', 1],
      ]);
      expect(categories[0]).toMatchObject({
        name_src: 'T-shirts and polo shirts',
        brand: 'roly',
      });
    });
  });

  describe('category links of the probed model against its brand tree', () => {
    // The Stamina tree in the shape of the tree call (root nodes carry
    // parentId ''), holding the nodes the probed row names: ids and names
    // from its `categoriesids` / `categories`, nesting from its own
    // `categorytree` (the third level, cut by the probe, sits under
    // travel_accessories). As in the real tree call per brand, there is no
    // node for the brand itself.
    const node = (
      id: string,
      name: string,
      parentId: string,
      order: string,
      subcategories: Row[] = [],
    ): Row => ({
      category: name,
      id,
      models: '1',
      parentCategory: '',
      parentId,
      brand: 'stamina',
      branchorder: `${order}\r`,
      subcategories,
    });
    const staminaTree: Row[] = [
      node('bags_travel', 'BAGS & TRAVEL', '', '0', [
        node('travel_accessories', 'TRAVEL ACCESSORIES', 'bags_travel', '0', [
          node('toliet_bag', 'Tolietry bags', 'travel_accessories', '0'),
        ]),
      ]),
      node('novelty', 'New', '', '1'),
    ];
    const asRow = (n: unknown) =>
      n && typeof n === 'object' && !Array.isArray(n) ? (n as Row) : null;

    const model = () => {
      const out = catalog.item.map(
        (r) => normalizeCatalogRow(r, { mediaHostSuffixes: MEDIA })!,
      );
      return groupModel(
        out.map((r) => r.model),
        out.map((r) => r.variant),
        { mediaHostSuffixes: MEDIA },
      ).model;
    };

    it('every category id of the model is a node of the tree (no CATEGORY_UNKNOWN)', () => {
      const tree = normalizeCategoryTree(staminaTree, asRow, 'stamina');
      expect(check(ROLY_SHAPES.tree, staminaTree).mismatches).toEqual([]);
      const ids = new Set(tree.categories.map((c) => c.id));
      // The dry-run check: an id the tree does not hold is CATEGORY_UNKNOWN.
      const m = model();
      expect(m.category_ids.length).toBeGreaterThan(0);
      expect(m.category_ids.filter((id) => !ids.has(id))).toEqual([]);
      // The brand root names the brand, not a category.
      expect(m.category_ids).not.toContain('stamina');
      expect(m.origin).toBe('stamina');
    });

    it('the import plans one collection per linked category and links the model to all of them', () => {
      const tree = normalizeCategoryTree(staminaTree, asRow, 'stamina');
      const ledger: LedgerCategoryView[] = tree.categories.map((c) => ({
        id: `row-${c.id}`,
        supplier_cat_id: c.id,
        parent_cat_id: c.parent_id,
        name_src: { [LANG]: c.name_src },
        brand: c.brand,
        sort_order: c.sort_order,
        state: 'ACTIVE',
        creator_category_id: null,
        mode: 'AUTO',
        applied_hash: null,
      }));
      const rules = new CollectionRules();
      const plan = rules.planCollections(
        { categories: ledger, auto: [], shop: new Map() },
        makeSettings(),
      );
      const index = rules.previewIndex(plan);
      const m = model();
      const view = makeModel({
        supplier_code: m.code,
        origin: m.origin,
        raw: { ...makeModel().raw, category_ids: m.category_ids },
      });
      const categoryItems = plan.items.filter((i) => i.kind === 'category');
      expect(categoryItems.map((i) => [i.key, i.depth]).sort()).toEqual(
        [
          ['bags_travel', 0],
          ['novelty', 0],
          ['toliet_bag', 2],
          ['travel_accessories', 1],
        ].sort(),
      );
      expect(plan.issues).toEqual([]);
      // Every category id of the model resolves to its own collection.
      expect(categoryLinkIds(view, index)).toHaveLength(m.category_ids.length);
      const { ids } = rules.wantedLinks(view, index);
      // The brand collection comes from the brand rule, not from a category.
      expect(ids).toContain(index.by_rule.get(brandRuleKey('stamina')));
    });
  });

  describe('rows in the probed types (invented values, real field names and types)', () => {
    it('reads a stock row sent as text, a listed zero row included', () => {
      const S = ROLY_FIELDS.stock;
      expect(
        normalizeStockRow({
          [S.sku]: 'NE2035S101',
          [S.description]: 'NECESSER CRAVIT WHITE',
          [S.onhand]: '0',
          [S.incoming]: '',
          [S.state]: '',
          [S.incomingQty]: '0',
          [S.brand]: 'stamina',
        }),
      ).toEqual({
        sku: 'NE2035S101',
        onhand: 0,
        incoming: null,
        incoming_qty: 0,
        state: null,
        brand: 'stamina',
      });
    });

    it('reads a Stamina range row: numbers, null currency (EUR assumed), text limits', () => {
      const P = ROLY_FIELDS.price;
      const row: Row = {
        [P.sku]: 'NE2035S101',
        [P.model]: 'NE2035',
        [P.size]: 'S1',
        [P.color]: '01',
        [P.outlet]: 0,
        [P.shop]: 'stamina',
        [P.currency]: null,
        [P.type]: 'range',
        [P.packIncr]: null,
        [P.unitsIncr]: null,
      };
      for (const f of [P.box, P.pack, P.unit, P.boxConf, P.packConf]) {
        row[f] = null;
      }
      for (const f of [P.unitConf, P.boxPvp, P.packPvp, P.unitPvp]) {
        row[f] = null;
      }
      // Made-up amounts of the probed form (numbers, four places).
      P.range.forEach((f, i) => (row[f] = 1.1111 - i * 0.1));
      P.rangeConf.forEach((f, i) => (row[f] = 1.1111 - i * 0.1));
      P.rangePvp.forEach((f, i) => (row[f] = 2.2222 - i * 0.2));
      P.limits.forEach((f, i) => (row[f] = String((i + 1) * 100 - 1)));
      const res = check(ROLY_SHAPES.price, [row]);
      expect(res.mismatches).toEqual([]);
      const price = normalizePriceRow(row, { assumedCurrency: 'EUR' })!;
      expect(price).toMatchObject({
        sku: 'NE2035S101',
        currency: 'EUR',
        currency_assumed: true,
        kind: 'range',
        limits: [99, 199, 299],
        pvp_checked: true,
        unparsed: false,
        outlet: false,
        type: 'range',
        shop: 'stamina',
        pack_incr: null,
        units_incr: null,
      });
      expect(price.customer).toMatchObject({
        box: null,
        pack: null,
        unit: null,
      });
      expect(price.conf.ranges).toHaveLength(4);
      // Without the option the currency stays unknown, as before.
      expect(normalizePriceRow(row)!.currency).toBeNull();
      expect(normalizePriceRow(row)!.currency_assumed).toBe(false);
    });

    it('keeps the documented weight reading when weightunit is a unit word', () => {
      expect(normalizeWeight('0.150', 'kg')).toEqual({
        weight: '0.150',
        weight_unit: 'kg',
        box_weight: null,
      });
      expect(normalizeWeight('12.50 kg', '0,0625 kg')).toEqual({
        weight: '0.0625',
        weight_unit: 'kg',
        box_weight: '12.50 kg',
      });
      expect(normalizeWeight(null, null)).toEqual({
        weight: null,
        weight_unit: null,
        box_weight: null,
      });
    });
  });

  describe('Roly fixed price list (probe of 2026-12-10, made-up amounts)', () => {
    const P = ROLY_FIELDS.price;
    const file = read<Record<string, Row[]>>('pricelist.roly-fixed.probe.json');
    const rows = file[ROLY_ENVELOPES.price.arrayKey];
    const TIERS = [
      P.box,
      P.pack,
      P.unit,
      P.boxConf,
      P.packConf,
      P.unitConf,
      P.boxPvp,
      P.packPvp,
      P.unitPvp,
    ];
    const NULLS = [...P.range, ...P.rangeConf, ...P.rangePvp, ...P.limits];

    it('is the real envelope with one row per size / colour, in the probed types', () => {
      expect(Object.keys(file)).toEqual([ROLY_ENVELOPES.price.arrayKey]);
      expect(rows).toHaveLength(5);
      for (const row of rows) {
        // Exactly the field names of the Stamina probe: one table for both.
        expect(Object.keys(row).sort()).toEqual(
          Object.keys(shapes.pricelist.shape.fields!.pricelist.rows!).sort(),
        );
        for (const f of [P.sku, P.model, P.size, P.color, P.shop, P.type]) {
          expect(typeof row[f]).toBe('string');
        }
        expect(row[P.model]).toBe('CA6424');
        expect(row[P.shop]).toBe('roly');
        expect(row[P.currency]).toBe('EUR');
        expect(row[P.type]).toBe('fixed');
        for (const f of [P.outlet, P.packIncr, P.unitsIncr, ...TIERS]) {
          expect({ f, type: typeof row[f] }).toEqual({ f, type: 'number' });
        }
        for (const f of NULLS) expect({ f, v: row[f] }).toEqual({ f, v: null });
      }
    });

    it('passes the shape check with no unknown field, no mismatch and no issue', () => {
      const res = check(ROLY_SHAPES.price, rows);
      expect(res.issues).toEqual([]);
      expect(res.unknown).toEqual([]);
      expect(res.mismatches).toEqual([]);
      expect(res.out).toHaveLength(rows.length);
    });

    it('normalises to box / pack / unit tiers with the probed relations', () => {
      for (const row of rows) {
        const price = normalizePriceRow(row, { assumedCurrency: 'EUR' })!;
        expect(price).toMatchObject({
          sku: row[P.sku],
          // Sent by the supplier: not assumed.
          currency: 'EUR',
          currency_assumed: false,
          kind: 'fixed',
          limits: [null, null, null],
          pvp_checked: true,
          unparsed: false,
          outlet: false,
          type: 'fixed',
          shop: 'roly',
          pack_incr: '5',
          units_incr: '20',
        });
        for (const tiers of [price.customer, price.conf]) {
          expect(tiers.ranges).toEqual([]);
          expect(tiers.box).not.toBeNull();
          // pack = 1.05 x box, unit = 1.2 x box (as probed).
          expect(
            sameAmount(tiers.pack!, (Number(tiers.box) * 1.05).toFixed(4)),
          ).toBe(true);
          expect(
            sameAmount(tiers.unit!, (Number(tiers.box) * 1.2).toFixed(4)),
          ).toBe(true);
        }
        // pvp = 2 x conf.
        expect(isDouble(price.conf.box!, String(row[P.boxPvp]))).toBe(true);
      }
      const first = normalizePriceRow(rows[0])!;
      expect(first.customer).toEqual({
        box: '2',
        pack: '2.1',
        unit: '2.4',
        ranges: [],
      });
      expect(first.conf).toEqual({
        box: '1',
        pack: '1.05',
        unit: '1.2',
        ranges: [],
      });
      const last = normalizePriceRow(rows[4])!;
      expect(last.customer).toEqual({
        box: '4',
        pack: '4.2',
        unit: '4.8',
        ranges: [],
      });
      expect(last.conf).toEqual({
        box: '2',
        pack: '2.1',
        unit: '2.4',
        ranges: [],
      });
    });

    it('holds made-up round amounts only', () => {
      for (const row of rows) {
        expect([2, 4]).toContain(row[P.box]);
      }
    });
  });

  describe('shapes source', () => {
    it('reports "probe" for every part, so the connector reports "probe"', () => {
      expect(ROLY_SHAPES_BY_PART).toEqual({
        login: 'probe',
        models: 'probe',
        tree: 'probe',
        catalog: 'probe',
        stock: 'probe',
        price_stamina_range: 'probe',
        price_roly_tiers: 'probe',
      });
      // 'probe' lifts the 50-model limit of a full import and reprice.
      expect(ROLY_SHAPES_SOURCE).toBe('probe');
      expect(new RolyConnector().capabilities().shapesSource).toBe('probe');
      expect(new RolyConnector().capabilities().languages).toContain('sv-SE');
    });
  });
});
