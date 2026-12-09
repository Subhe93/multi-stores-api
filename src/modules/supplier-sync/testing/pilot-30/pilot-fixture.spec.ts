import { readFileSync } from 'fs';
import { join } from 'path';
import {
  COLLECTION_MAX_DEPTH,
  EXTERNAL_REF_MAX,
  GENDER_CODE_MAP,
  MAX_VARIANTS_PER_MODEL,
  modelRef,
  variantRef,
} from '../../apply/apply.constants';
import type { LedgerSeedFile } from '../../apply/apply.types';
import {
  loadPilotLedger,
  seedPilotLedger,
  type PilotSeedScope,
} from '../pilot-seed.mockspec';

/*
 * Sanity of the generated pilot fixture (no database): the file keeps the
 * promises of its manifest and of the section 2 contract. The generator is
 * run by hand (node generate.mjs); this spec only reads its output.
 */

const DIR = __dirname;
const manifest = JSON.parse(
  readFileSync(join(DIR, 'MANIFEST.json'), 'utf8'),
) as {
  source: string;
  compared_with_real_data: boolean;
  counts: Record<string, number>;
  cases: Record<string, unknown>;
};

describe('pilot-30 fixture', () => {
  const file: LedgerSeedFile = loadPilotLedger();
  const perModel = new Map<string, number>();
  for (const v of file.variants) {
    perModel.set(v.model_code, (perModel.get(v.model_code) ?? 0) + 1);
  }

  it('is labelled as built from the documented shapes', () => {
    expect(manifest.source).toBe('documented');
    expect(manifest.compared_with_real_data).toBe(false);
    for (const name of ['rows', 'tree', 'ledger']) {
      const text = readFileSync(join(DIR, `pilot-30.${name}.json`), 'utf8');
      expect((JSON.parse(text) as { notice: string }).notice).toMatch(
        /INVENTED DATA/,
      );
    }
  });

  it('has 30 models and about 700 variants on both brands', () => {
    expect(file.models).toHaveLength(30);
    expect(file.variants.length).toBeGreaterThanOrEqual(650);
    expect(file.variants.length).toBeLessThanOrEqual(750);
    expect(new Set(file.models.map((m) => m.origin))).toEqual(
      new Set(['roly', 'stamina']),
    );
    expect(manifest.counts.variants).toBe(file.variants.length);
  });

  it('keeps keys unique, variants attached and counts consistent', () => {
    expect(new Set(file.models.map((m) => m.supplier_code)).size).toBe(30);
    expect(new Set(file.variants.map((v) => v.supplier_sku)).size).toBe(
      file.variants.length,
    );
    for (const m of file.models) {
      expect([m.supplier_code, perModel.get(m.supplier_code)]).toEqual([
        m.supplier_code,
        m.variant_count,
      ]);
      expect(m.state).toBe('ACTIVE');
    }
    for (const v of file.variants) {
      expect(perModel.has(v.model_code)).toBe(true);
    }
  });

  it('places the size edge cases under the caps', () => {
    const sizes = [...perModel.values()];
    expect(Math.min(...sizes)).toBe(1);
    expect(sizes).toContain(160);
    expect(Math.max(...sizes)).toBe(400);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(MAX_VARIANTS_PER_MODEL);
  });

  it('holds 64-character item codes whose references fit the shop column', () => {
    const long = file.variants.filter((v) => v.supplier_sku.length === 64);
    expect(long.length).toBeGreaterThan(0);
    for (const v of long) {
      expect(variantRef('roly', v.supplier_sku).length).toBeLessThanOrEqual(
        EXTERNAL_REF_MAX,
      );
    }
    for (const m of file.models) {
      expect(modelRef('roly', m.supplier_code).length).toBeLessThanOrEqual(
        EXTERNAL_REF_MAX,
      );
    }
  });

  it('carries no cost, price, amount or EAN key anywhere', () => {
    const keys = new Set<string>();
    const visit = (value: unknown) => {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === 'object') {
        for (const [k, v] of Object.entries(value)) {
          keys.add(k.toLowerCase());
          visit(v);
        }
      }
    };
    visit(file);
    expect([...keys].filter((k) => /cost|pric|amount|ean|pvp/.test(k))).toEqual(
      [],
    );
  });

  it('places the gender edge cases against the (empty) code map', () => {
    expect(Object.keys(GENDER_CODE_MAP)).toHaveLength(0);
    const codes = new Set(file.models.map((m) => m.gender));
    expect(codes.has('99')).toBe(true);
    expect(file.models.some((m) => m.raw.children_mixed === true)).toBe(true);
    expect(file.models.some((m) => m.raw.is_for_children === true)).toBe(true);
  });

  it('places the category edge cases', () => {
    const byId = new Map(file.categories.map((c) => [c.supplier_cat_id, c]));
    const depth = (id: string): number => {
      let n = 0;
      for (
        let c = byId.get(id);
        c && c.parent_cat_id;
        c = byId.get(c.parent_cat_id)
      ) {
        n += 1;
      }
      return n;
    };
    const deepest = Math.max(...[...byId.keys()].map(depth));
    expect(deepest).toBeGreaterThan(COLLECTION_MAX_DEPTH);
    expect(depth('940')).toBe(4);
    expect(
      file.models.some((m) => (m.raw.category_ids ?? []).includes('940')),
    ).toBe(true);
    expect(
      file.models.some((m) => (m.raw.category_ids ?? []).length >= 4),
    ).toBe(true);
    // One model points at a category the trees do not hold.
    expect(
      file.models.some((m) =>
        (m.raw.category_ids ?? []).some((id) => !byId.has(id)),
      ),
    ).toBe(true);
    for (const c of file.categories) {
      if (c.parent_cat_id) expect(byId.has(c.parent_cat_id)).toBe(true);
    }
  });

  it('places the text edge cases', () => {
    const text = (code: string) =>
      file.models.find((m) => m.supplier_code === code)!.raw.text!['en-GB']!;
    expect(text('SU1067').description).toHaveLength(8_000);
    expect(text('PO6638').description).toBeNull();
    expect(text('PO6402').title_src).toBeNull();
    expect(text('PO6609').title_src).toContain('<B>');
    expect(text('PO6609').description).toContain('<script>');
    // Control, bidi and zero-width characters are gone as the normaliser leaves it.
    const unsafe = [...text('PO6609').description!].filter((ch) => {
      const c = ch.charCodeAt(0);
      return c <= 0x08 || (c >= 0x200b && c <= 0x202e);
    });
    expect(unsafe).toEqual([]);
  });

  it('seeds the ledger with no money and the scope ids', async () => {
    const calls: Record<string, Record<string, unknown>[]> = {};
    const fake = (name: string) => ({
      createMany: ({ data }: { data: Record<string, unknown>[] }) => {
        (calls[name] ??= []).push(...data);
        return Promise.resolve({ count: data.length });
      },
    });
    const scope: PilotSeedScope = {
      connectionId: 'conn-1',
      storeId: 'store-1',
      runId: 'run-1',
    };
    const counts = await seedPilotLedger(
      {
        supplierModel: fake('model'),
        supplierVariant: fake('variant'),
        supplierCategoryMap: fake('category'),
      } as never,
      scope,
    );
    expect(counts).toEqual({
      models: 30,
      variants: file.variants.length,
      categories: file.categories.length,
    });
    expect(calls.model).toHaveLength(30);
    expect(calls.variant).toHaveLength(file.variants.length);
    for (const row of [...calls.model, ...calls.variant, ...calls.category]) {
      expect(row.connection_id).toBe('conn-1');
      expect(row.store_id).toBe('store-1');
      expect(row.last_seen_run_id).toBe('run-1');
      for (const key of Object.keys(row)) {
        expect(key).not.toMatch(
          /^(cost_amount|price_base_amount|price_detail|ean)$/,
        );
      }
    }
    expect(calls.variant.every((r) => r.cost_currency === 'EUR')).toBe(true);
  });
});
