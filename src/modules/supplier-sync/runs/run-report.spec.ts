/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument -- report and row JSON is untyped in tests */
import { REPORT_MAX_BYTES } from '../supplier-sync.constants';
import { expectNoSecrets } from '../testing/supplier-harness.mockspec';
import { fitReport, ReportBuilder, type ReportMeta } from './run-report';
import { emptyRunStats, RunSink, type RunStats } from './run-state';

const META: ReportMeta = {
  connector: 'roly',
  catalog: 'roly_stamina',
  langs: ['en-GB'],
  outlet_mode: 'compare',
  complete: true,
  model_limit: null,
  shapes_source: 'synthetic',
  currency: 'EUR',
};

const IMG = 'https://static.gorfactory.es/synthetic';

function variant(
  model: string,
  n: number,
  price: string | null,
  extra: object = {},
) {
  return {
    supplier_sku: `${model}-${n}`,
    model_code: model,
    ean: n % 2 ? '8420000000017' : null,
    cost_amount: price,
    raw: {
      text: { 'en-GB': { color: 'White', size: 'M', title: 'T' } },
      image: `${IMG}/p/${model}.jpg`,
      outlet: false,
      price_state: price === null ? 'unparsed' : 'ok',
      ...extra,
    },
  };
}

function model(
  code: string,
  extra: Record<string, unknown> = {},
  cols: object = {},
) {
  return {
    supplier_code: code,
    origin: null,
    gender: 'Man',
    family: 'Tees',
    variant_count: 0,
    raw: {
      text: {
        'en-GB': { title: `Title ${code}`, description: 'd'.repeat(40) },
      },
      images: [`${IMG}/m/${code}_1.jpg`, `${IMG}/m/${code}_2.jpg`],
      measure_images: [`${IMG}/x/${code}.jpg`],
      category_ids: ['T1'],
      outlet: false,
      ...extra,
    },
    ...cols,
  };
}

type Report = Record<string, any>;

function build(
  feed: (b: ReportBuilder) => void,
  stats: RunStats = emptyRunStats(),
  meta = META,
) {
  const b = new ReportBuilder(meta, () => 0.5);
  feed(b);
  return b.build(stats);
}

describe('dry-run report', () => {
  it('counts models, variants, categories, images, prices and outlet items', () => {
    const stats = emptyRunStats();
    stats.listed = 5;
    stats.not_returned = 1;
    stats.list_duplicates = 1;
    stats.issues.by_code = {
      DUPLICATE_SKU: 2,
      ORPHAN_VARIANT: 1,
      CATEGORY_UNKNOWN: 3,
      DUPLICATE_MODEL: 1,
    };
    stats.images_dropped = 4;
    stats.stock_sample = { asked: 10, returned: 9 };
    const { report, bytes } = build((b) => {
      // A: 3 variants priced 2, 10, 4. B: all zero. C: outlet, unparsed + missing.
      b.addVariant(variant('A', 1, '2'));
      b.addVariant(variant('A', 2, '10'));
      b.addVariant(variant('A', 3, '4.5'));
      b.addVariant(variant('B', 1, '0'));
      b.addVariant(variant('B', 2, '0'));
      b.addVariant(variant('C', 1, null, { outlet: true }));
      b.addVariant(
        variant('C', 2, null, { outlet: true, price_state: 'empty' }),
      );
      b.addModel(model('A'));
      b.addModel(
        model(
          'B',
          { images: [], category_ids: [] },
          { gender: 'Woman', origin: 'roly' },
        ),
      );
      b.addModel(model('C', { outlet: true }, { family: 'Sweats' }));
      b.addModel(model('D', {}, { gender: null }));
      b.addCategory({ supplier_cat_id: 'T', parent_cat_id: null });
      b.addCategory({ supplier_cat_id: 'T1', parent_cat_id: 'T' });
    }, stats);
    const r = report as Report;
    expect(r.v).toBe(1);
    expect(r.shapes_source).toBe('synthetic');
    expect(r.complete).toBe(true);
    expect(r.counts.models).toMatchObject({
      listed: 5,
      detailed: 4,
      not_returned: 1,
      // One duplicate list row = one counter + one issue: counted once.
      duplicates: 1,
      duplicates_in_details: 0,
      by_origin: { '(none)': 3, roly: 1 },
      by_gender: { Man: 2, Woman: 1, '(none)': 1 },
    });
    expect(r.counts.models.by_family_top[0]).toEqual({ family: 'Tees', n: 3 });
    expect(r.counts.variants).toEqual({
      total: 7,
      orphan: 1,
      duplicates: 2,
      // Variants per model: A 3, B 2, C 2, D 0.
      per_model: { min: 0, median: 2, p95: 3, max: 3 },
      ean_missing: 3,
    });
    expect(r.counts.categories).toEqual({
      tree: 2,
      top_level: 1,
      linked_models: 3,
      unknown_links: 3,
    });
    // 3 models x 2 gallery + 4 measure + 3 variant images (one per model).
    expect(r.counts.images).toMatchObject({
      distinct: 6 + 4 + 3,
      model_gallery: 6,
      measure: 4,
      variant: 7,
      by_host: { 'static.gorfactory.es': 13 },
      dropped_foreign_host: 4,
      models_without_image: 1,
    });
    // Zero prices are reported apart, not in the range.
    expect(r.counts.price).toEqual({
      currency_assumed: 'EUR',
      min: '2',
      median: '4.5',
      max: '10',
      unparsed: 1,
      missing: 1,
    });
    expect(r.counts.zero_price).toEqual({ variants: 2, models_all_zero: 1 });
    expect(r.counts.outlet).toEqual({ measured: true, models: 1, variants: 2 });
    expect(r.counts.stock_sample).toEqual({ asked: 10, returned: 9 });
    expect(r.samples.models.find((m: Report) => m.code === 'A')).toEqual({
      code: 'A',
      title: 'Title A',
      origin: null,
      gender: 'Man',
      family: 'Tees',
      variants: 3,
      images: 2,
      price_min: '2',
      price_max: '10',
      zero_price_variants: 0,
      category_ids: ['T1'],
      description_chars: 40,
      outlet: false,
    });
    expect(r.samples.zero_price).toHaveLength(2);
    expect(r.samples.outlet.map((m: Report) => m.code)).toEqual(['C']);
    expect(bytes).toBe(Buffer.byteLength(JSON.stringify(report)));
  });

  it('says "not measured" for outlet items unless the run compared two passes', () => {
    const { report } = build(
      (b) => {
        b.addVariant(variant('A', 1, '1', { outlet: true }));
        b.addModel(model('A', { outlet: true }));
      },
      emptyRunStats(),
      { ...META, outlet_mode: 'include' },
    );
    expect((report as Report).counts.outlet).toEqual({
      measured: false,
      models: 0,
      variants: 0,
    });
  });

  it('reports unknown fields, absent expected fields and mismatch samples from the shape facts', () => {
    const stats = emptyRunStats();
    const sink = new RunSink(stats);
    sink.observe({
      kind: 'field',
      level: 'products[]',
      field: 'UNITS_PACK',
      known: false,
      count: 3,
      types: ['number'],
    });
    sink.observe({
      kind: 'field',
      level: 'products[]',
      field: 'UNITS_PACK',
      known: false,
      count: 2,
      types: ['string'],
    });
    sink.observe({
      kind: 'field',
      level: 'products[]',
      field: 'CHILD_SKU',
      known: true,
      count: 5,
      types: ['string'],
    });
    sink.observe({
      kind: 'level',
      level: 'products[]',
      rows: 5,
      expected: ['EAN', 'PRICE'],
    });
    sink.observe({
      kind: 'level',
      level: 'stock.products[]',
      rows: 0,
      expected: ['STOCK'],
    });
    sink.observe({
      kind: 'row_mismatch',
      group: 'variants',
      skipped: true,
      mismatch: {
        where: 'POST model',
        path: 'products[3].CHILD_SKU',
        expected: 'string|number',
        actual: 'missing',
      },
    });
    sink.observe({
      kind: 'row_mismatch',
      group: 'variants',
      skipped: false,
      mismatch: {
        where: 'POST model',
        path: 'products[4].PRICE',
        expected: 'string|number|null',
        actual: 'object',
      },
    });
    const r = build(() => undefined, stats).report as Report;
    expect(r.shape.unknown_fields).toEqual([
      {
        level: 'products[]',
        field: 'UNITS_PACK',
        count: 5,
        rows: 5,
        types: ['number', 'string'],
      },
    ]);
    // Only levels that had rows can miss a field.
    expect(r.shape.missing_expected_fields).toEqual([
      { level: 'products[]', field: 'EAN' },
      { level: 'products[]', field: 'PRICE' },
    ]);
    expect(r.shape.row_mismatches.variants).toBe(1);
    expect(r.samples.mismatches).toEqual([
      {
        where: 'POST model',
        path: 'products[3].CHILD_SKU',
        expected: 'string|number',
        actual: 'missing',
      },
      {
        where: 'POST model',
        path: 'products[4].PRICE',
        expected: 'string|number|null',
        actual: 'object',
      },
    ]);
    expect(r.shape.fatal).toBeNull();
  });

  it('carries the failure code and the fatal shape detail of a failed run', () => {
    const stats = emptyRunStats();
    stats.shape.fatal = {
      where: 'POST model',
      path: '$.products',
      expected: 'array',
      actual: 'missing',
      keys_found: ['models'],
    };
    const r = build(() => undefined, stats, {
      ...META,
      complete: false,
      failed_code: 'SUPPLIER_SHAPE_MISMATCH',
    }).report as Report;
    expect(r.complete).toBe(false);
    expect(r.failed_code).toBe('SUPPLIER_SHAPE_MISMATCH');
    expect(r.shape.fatal.path).toBe('$.products');
  });

  it('samples the whole run, not the first rows (reservoir), at most 20 / 20 / 10 / 10', () => {
    let seed = 7;
    const random = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    const b = new ReportBuilder(META, random);
    for (let i = 0; i < 400; i++) {
      b.addVariant(variant(`M${i}`, 1, i % 3 ? '5' : '0', { outlet: true }));
    }
    for (let i = 0; i < 400; i++) b.addModel(model(`M${i}`, { outlet: true }));
    const r = b.build(emptyRunStats()).report as Report;
    expect(r.samples.models).toHaveLength(20);
    expect(r.samples.variants).toHaveLength(20);
    expect(r.samples.zero_price).toHaveLength(10);
    expect(r.samples.outlet).toHaveLength(10);
    const index = (m: Report) => Number(String(m.code).slice(1));
    expect(Math.max(...r.samples.models.map(index))).toBeGreaterThan(100);
  });

  it('clips sample text to 200 characters', () => {
    const r = build((b) => {
      b.addModel(
        model('A', {
          text: {
            'en-GB': { title: 'T'.repeat(5000), description: 'd'.repeat(9000) },
          },
        }),
      );
    }).report as Report;
    expect(r.samples.models[0].title).toHaveLength(200);
    expect(r.samples.models[0].description_chars).toBe(9000);
  });

  describe('256 KB cap', () => {
    it('never exceeds the cap under a pathological input and trims in the fixed order', () => {
      const stats = emptyRunStats();
      const sink = new RunSink(stats);
      for (let level = 0; level < 12; level++) {
        for (let f = 0; f < 400; f++) {
          sink.observe({
            kind: 'field',
            level: `level_${level}[]`,
            field: `FIELD_${f}_${'x'.repeat(60)}`,
            known: false,
            count: 1,
            types: ['string', 'number', 'object', 'array'],
          });
        }
      }
      for (let i = 0; i < 400; i++) stats.issues.by_code[`CODE_${i}`] = i;
      const b = new ReportBuilder(META, () => 0.1);
      for (let i = 0; i < 300; i++) {
        b.addVariant(variant(`MODEL-${'y'.repeat(50)}-${i}`, 1, '1'));
        b.addModel(
          model(
            `MODEL-${'y'.repeat(50)}-${i}`,
            {
              category_ids: Array.from(
                { length: 50 },
                (_x, k) => `C${k}${'z'.repeat(60)}`,
              ),
            },
            {
              family: `FAMILY ${i} ${'f'.repeat(50)}`,
              gender: `G${i}${'g'.repeat(60)}`,
            },
          ),
        );
      }
      const { report, bytes } = b.build(stats);
      expect(bytes).toBeLessThanOrEqual(REPORT_MAX_BYTES);
      expect(Buffer.byteLength(JSON.stringify(report))).toBe(bytes);
      const r = report as Report;
      expect(r.trimmed).toBe(true);
      expect(r.v).toBe(1);
      // Samples go first, then the unknown-field list is cut.
      expect(r.samples.models).toHaveLength(0);
      expect(r.shape.unknown_fields.length).toBeLessThanOrEqual(200);
      expect(r.ledger_diff).toBeDefined();
    });

    it('cuts samples to 10, then 5, then 0, before anything else', () => {
      const big = (n: number) => ({
        v: 1,
        samples: {
          models: Array.from({ length: 20 }, () => ({ t: 'x'.repeat(n) })),
        },
        shape: { unknown_fields: [{ a: 1 }] },
        counts: {
          models: { by_family_top: Array.from({ length: 20 }, (_x, i) => i) },
        },
      });
      const fit = (n: number) => fitReport(big(n), 10_000).report as Report;
      expect(fit(100).samples.models).toHaveLength(20);
      expect(fit(100).trimmed).toBeUndefined();
      expect(fit(600).samples.models).toHaveLength(10);
      expect(fit(1500).samples.models).toHaveLength(5);
      const none = fit(5000);
      expect(none.samples.models).toHaveLength(0);
      expect(none.shape.unknown_fields).toHaveLength(1);
      expect(none.counts.models.by_family_top).toHaveLength(20);
    });

    it('falls back to the head when nothing else fits', () => {
      const report = {
        v: 1,
        connector: 'roly',
        counts: { blob: 'x'.repeat(50_000) },
      };
      const out = fitReport(report, 1000);
      expect(out.bytes).toBeLessThanOrEqual(1000);
      expect(out.report).toMatchObject({
        v: 1,
        connector: 'roly',
        truncated: true,
      });
      expect('counts' in out.report).toBe(false);
    });
  });

  it('holds no credential, token or header', () => {
    const stats = emptyRunStats();
    stats.calls.by_endpoint['POST token'] = { n: 1, ms_max: 5, bytes_max: 100 };
    const { report } = build((b) => {
      b.addVariant(variant('A', 1, '2'));
      b.addModel(model('A'));
    }, stats);
    expectNoSecrets(report);
    const text = JSON.stringify(report);
    expect(text).not.toMatch(/authorization|password|username|cookie/i);
  });
});
