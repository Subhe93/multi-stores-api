import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import {
  FIXTURE_DIR,
  fixtureFiles,
  manifest,
  readFixture,
  readFixtureText,
} from '../../testing/fake-roly-server.mockspec';
import { RolyConnector } from './roly.connector';
import { ROLY_SHAPES_SOURCE } from './roly.shapes';

// The fixtures of this phase are SYNTHETIC: built from the plugin's field
// names, not from a real answer. These checks keep that visible until the
// probe output replaces them.
describe('synthetic fixtures', () => {
  const files = fixtureFiles();

  it('marks every fixture file as synthetic in its name', () => {
    expect(files.length).toBeGreaterThan(8);
    for (const name of files) {
      if (name === 'MANIFEST.json') continue;
      expect(name).toContain('.synthetic.');
    }
  });

  it('has a manifest that says synthetic and where the shapes come from', () => {
    const m = manifest();
    expect(m.synthetic).toBe(true);
    expect(m.notice).toMatch(/SYNTHETIC/);
    expect(m.notice).toMatch(/NOT confirmed/);
    expect(m.built_from).toMatch(/rc-manager/);
    expect(m.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('keeps shapesSource "synthetic" while only synthetic fixtures exist', () => {
    const fixtureRoot = join(FIXTURE_DIR, '..');
    const sets = readdirSync(fixtureRoot);
    const hasProbe = sets.some((d) => d.startsWith('probe-'));
    if (!hasProbe) {
      expect(sets).toEqual(['synthetic']);
      expect(ROLY_SHAPES_SOURCE).toBe('synthetic');
      expect(new RolyConnector().capabilities().shapesSource).toBe('synthetic');
    } else {
      expect(ROLY_SHAPES_SOURCE).toBe('probe');
    }
  });

  it('says in the shape table that it is synthetic', () => {
    const src = readFileSync(join(__dirname, 'roly.shapes.ts'), 'utf8');
    expect(src).toMatch(/!! SYNTHETIC !!/);
  });

  it('holds invented data only: synthetic codes, no real token, no login', () => {
    const list = readFixture<{ data: { CODE: string }[] }>(
      'model-list.synthetic.json',
    );
    expect(list.data).toHaveLength(48);
    expect(new Set(list.data.map((r) => r.CODE)).size).toBe(47);
    expect(list.data.every((r) => /^SYN\d{4}$/.test(r.CODE))).toBe(true);
    const token = readFixture<{ access_token: string }>('token.synthetic.json');
    expect(token.access_token).toMatch(/^SYNTHETIC-TOKEN-.*not-a-real-token$/);
    for (const name of files) {
      const text = readFixtureText(name);
      expect(text).not.toMatch(/password|username|Bearer /i);
      // Media addresses only under a path that says synthetic.
      for (const url of text.match(/https:\/\/[^"',\s]+/g) ?? []) {
        expect(url).toMatch(
          /^https:\/\/(static\.gorfactory\.es\/synthetic\/|example\.invalid\/)/,
        );
      }
    }
  });

  it('matches the numbers the manifest states', () => {
    const m = manifest();
    const models = new Set<string>();
    const skus = new Set<string>();
    for (const n of [1, 2]) {
      const part = readFixture<{
        models: { SKU: string }[];
        products: { PARENT_SKU: string; CHILD_SKU: string }[];
      }>(`details-${n}.en-GB.synthetic.json`);
      for (const row of part.models) models.add(row.SKU);
      for (const p of part.products) {
        if (models.has(p.PARENT_SKU)) skus.add(p.CHILD_SKU);
      }
    }
    expect(models.size).toBe(m.expected.detailed_with_outlet);
    expect(skus.size).toBe(m.expected.variants_with_outlet);
    expect(m.outlet_only_models).toHaveLength(m.expected.outlet_models);
    expect(m.outlet_only_skus).toHaveLength(m.expected.outlet_variants);
    expect(m.expected.variants_without_outlet).toBe(
      m.expected.variants_with_outlet - m.expected.outlet_variants,
    );
  });
});
