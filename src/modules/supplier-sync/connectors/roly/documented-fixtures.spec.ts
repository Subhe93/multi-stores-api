import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import {
  FAKE_TOKEN_MARK,
  FIXTURE_DIR,
  fixtureFiles,
  manifest,
  readFixture,
  readFixtureText,
} from '../../testing/fake-roly-server.mockspec';
import { checkRows, type LevelShape } from '../shape-check';
import type { ConnectorIssue, ShapeObservation } from '../supplier-connector';
import { RolyConnector } from './roly.connector';
import { ROLY_FIELDS, ROLY_SHAPES, ROLY_SHAPES_SOURCE } from './roly.shapes';

type Row = Record<string, unknown>;

/** Checks rows against a level; returns the usable rows and the findings. */
function check(shape: LevelShape, rows: unknown[]) {
  const issues: ConnectorIssue[] = [];
  const observations: ShapeObservation[] = [];
  const out = checkRows('fixture', shape, rows, {
    issue: (i) => issues.push(i),
    observe: (o) => observations.push(o),
  });
  const unknown = observations.filter((o) => o.kind === 'field' && !o.known);
  const mismatches = observations.filter((o) => o.kind === 'row_mismatch');
  return { out, issues, unknown, mismatches };
}

function expectFits(shape: LevelShape, rows: unknown[]): void {
  const res = check(shape, rows);
  expect(res.out).toHaveLength(rows.length);
  expect(res.issues).toEqual([]);
  expect(res.unknown).toEqual([]);
  expect(res.mismatches).toEqual([]);
}

function walkTree(nodes: Row[], out: Row[] = []): Row[] {
  for (const node of nodes) {
    out.push(node);
    walkTree((node.subcategories as Row[] | null) ?? [], out);
  }
  return out;
}

describe('documented fixtures', () => {
  const files = fixtureFiles();
  const m = manifest();
  const catalog = (lang: string) =>
    readFixture<{ item: Row[] }>(`catalog.${lang}.documented.json`).item;

  it('marks every data file as documented in its name', () => {
    const data = files.filter(
      (f) =>
        !['MANIFEST.json', 'swagger-extract.json', 'generate.mjs'].includes(f),
    );
    expect(data.length).toBeGreaterThanOrEqual(14);
    for (const name of data) expect(name).toContain('.documented.');
  });

  it('has a manifest that names its sources and says the data was never compared with real data', () => {
    expect(m.source).toBe('documented');
    expect(m.notice).toMatch(/no value was ever compared with real data/i);
    expect(m.notice).toMatch(/INVENTED DATA/);
    expect(m.built_from.swagger).toEqual([
      'wsclients-swagger-v1.json',
      'wsclients-swagger-v2.json',
    ]);
    expect(m.built_from.manual).toMatch(/GOR_WSClients_EN_v4\.17/);
    // The price list and the stock have no Swagger schema: said apart.
    expect(m.assumed.pricelist).toMatch(/No Swagger schema.*ASSUMED/);
    expect(m.assumed.stock).toMatch(/No Swagger schema.*ASSUMED/);
  });

  it('stays a documented set while shapesSource is "probe" (the probe set holds the Roly price tiers)', () => {
    const sets = readdirSync(join(FIXTURE_DIR, '..')).sort();
    // The probe set (probe-fixtures.spec.ts) holds a Roly fixed price list
    // since the probe of 2026-12-10: the source switched to 'probe'.
    expect(sets).toEqual(['documented', 'probe']);
    expect(readdirSync(join(FIXTURE_DIR, '..', 'probe'))).toContain(
      'pricelist.roly-fixed.probe.json',
    );
    expect(ROLY_SHAPES_SOURCE).toBe('probe');
    expect(new RolyConnector().capabilities().shapesSource).toBe('probe');
  });

  it('holds invented data only: no login, no real token, marked media addresses', () => {
    for (const name of files) {
      const text = readFixtureText(name);
      expect(text).not.toMatch(/Bearer /);
      expect(text.includes(FAKE_TOKEN_MARK)).toBe(false);
      expect(text).not.toMatch(/eyJ[A-Za-z0-9_-]{6,}\./);
      // The schema copy names the login fields; no other file may.
      if (name !== 'swagger-extract.json' && name !== 'generate.mjs') {
        expect(text).not.toMatch(/password|username/i);
      }
      if (name === 'generate.mjs' || name === 'swagger-extract.json') continue;
      // Media addresses only under a path that says it is a fixture.
      for (const url of text.match(/https?:\/\/[^"',;\s]+/g) ?? []) {
        expect(url).toMatch(
          /^(https?:\/\/static\.gorfactory\.es\/documented-fixture\/|https:\/\/example\.invalid\/)/,
        );
      }
    }
  });

  it.each(['en-GB', 'nb-NO'])(
    'catalogue rows in %s hold exactly the 53 Swagger fields and fit the table',
    (lang) => {
      const rows = catalog(lang);
      expect(rows).toHaveLength(m.expected.catalog_rows);
      const names = Object.values(ROLY_FIELDS.catalog).sort();
      expect(names).toHaveLength(m.expected.catalog_fields);
      for (const row of rows) expect(Object.keys(row).sort()).toEqual(names);
      expectFits(ROLY_SHAPES.catalogRow, rows);
      expectFits(
        ROLY_SHAPES.colorData,
        rows.map((r) => r.colordata),
      );
      expectFits(
        ROLY_SHAPES.rowCategory,
        rows.flatMap((r) => r.categorytree as Row[]),
      );
    },
  );

  it.each([
    ['roly', 'en-GB'],
    ['stamina', 'en-GB'],
    ['roly', 'nb-NO'],
    ['stamina', 'nb-NO'],
  ])('the %s tree in %s fits the table', (brand, lang) => {
    const nodes = walkTree(
      readFixture<Row[]>(`tree.${brand}.${lang}.documented.json`),
    );
    expect(nodes).toHaveLength(
      brand === 'roly'
        ? m.expected.categories_roly
        : m.expected.categories_stamina,
    );
    expectFits(ROLY_SHAPES.tree, nodes);
    expect(nodes.every((n) => n.brand === brand)).toBe(true);
  });

  it('price and stock rows fit the table without regard to case', () => {
    const prices = readFixture<Row[]>('pricelist.documented.json');
    expect(prices).toHaveLength(m.expected.price_rows);
    // The manual prints the first names with a capital.
    expect(Object.keys(prices[0])).toContain('Productcode');
    expectFits(ROLY_SHAPES.price, prices);
    for (const [warehouse, n] of Object.entries(m.expected.stock_rows)) {
      const rows = readFixture<Row[]>(`stock.${warehouse}.documented.json`);
      expect(rows).toHaveLength(n);
      expectFits(ROLY_SHAPES.stock, rows);
    }
  });

  it('matches the numbers the manifest states', () => {
    const rows = catalog('en-GB');
    const skus = new Set(rows.map((r) => String(r.itemcode)));
    const models = new Set(rows.map((r) => String(r.modelcode)));
    expect(models.size).toBe(m.expected.models);
    expect(m.expected.models).toBe(
      m.expected.models_roly + m.expected.models_stamina,
    );
    expect(skus.size).toBe(m.expected.variants);
    expect(rows.length - skus.size).toBe(m.expected.duplicate_rows);
    const outlet = new Set(
      rows.filter((r) => r.isoutlet === '1').map((r) => String(r.itemcode)),
    );
    expect([...outlet].sort()).toEqual([...m.outlet_skus].sort());
    expect(outlet.size).toBe(m.expected.outlet_variants);
    expect(m.outlet_only_models).toHaveLength(m.expected.outlet_models);
    expect(m.expected.variants_without_outlet).toBe(
      m.expected.variants - m.expected.outlet_variants,
    );
    const roly = readFixture<string[]>('models.roly.documented.json');
    const stamina = readFixture<string[]>('models.stamina.documented.json');
    expect(roly).toHaveLength(m.expected.listed_roly);
    expect(stamina).toHaveLength(m.expected.listed_stamina);
    expect(new Set([...roly, ...stamina]).size).toBe(
      m.expected.listed_distinct,
    );
    expect(roly).toContain(m.cases.never_returned_model_id);
    expect(roly.filter((id) => id === m.cases.duplicate_list_id)).toHaveLength(
      2,
    );
    const priced = new Set(
      readFixture<Row[]>('pricelist.documented.json').map((p) =>
        String(p.Productcode),
      ),
    );
    expect([...skus].filter((s) => !priced.has(s)).sort()).toEqual(
      [...m.cases.no_price_row_skus].sort(),
    );
    expect(priced.has(m.cases.price_row_without_variant)).toBe(true);
    expect(skus.has(m.cases.price_row_without_variant)).toBe(false);
  });

  it('covers both brands, a second language and the cases the specs name', () => {
    const en = catalog('en-GB');
    const nb = catalog('nb-NO');
    expect(new Set(en.map((r) => r.originalbrand))).toEqual(
      new Set(['roly', 'stamina']),
    );
    // Roly text is translated, Stamina text is the same in both languages.
    const differs = (brand: string) =>
      en.some(
        (r, i) =>
          r.originalbrand === brand && r.description !== nb[i].description,
      );
    expect(differs('roly')).toBe(true);
    expect(differs('stamina')).toBe(false);
    const of = (code: string) => en.filter((r) => r.modelcode === code);
    const colour = of(m.cases.colour_data_model).map((r) => r.colordata as Row);
    expect(colour.some((c) => String(c.comphexcode).includes('/'))).toBe(true);
    expect(colour.some((c) => !c.hexcode && !c.comphexcode && c.url)).toBe(
      true,
    );
    expect(
      new Set(of(m.cases.mixed_children_model).map((r) => r.isforchildren)),
    ).toEqual(new Set(['0', '1']));
    expect(
      of(m.cases.flag_unparsed_model).some(
        (r) => !['0', '1'].includes(String(r.uncatalog)),
      ),
    ).toBe(true);
    const prices = readFixture<Row[]>('pricelist.documented.json');
    expect(prices.some((p) => p.Currency !== 'EUR')).toBe(true);
    expect(prices.some((p) => 'price_1' in p && 'limit_1' in p)).toBe(true);
  });

  it('is what the generator writes (the script is kept beside the files)', () => {
    const src = readFileSync(join(FIXTURE_DIR, 'generate.mjs'), 'utf8');
    expect(src).toMatch(/swagger-extract\.json/);
    expect(src).toMatch(/No value here was ever compared with real data/);
  });
});
