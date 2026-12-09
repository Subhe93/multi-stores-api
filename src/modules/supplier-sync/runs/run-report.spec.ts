/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument -- report and row JSON is untyped in tests */
import { REPORT_MAX_BYTES } from '../supplier-sync.constants';
import { expectNoSecrets } from '../testing/supplier-harness.mockspec';
import { fitReport, ReportBuilder, type ReportMeta } from './run-report';
import { emptyRunStats, RunSink, type RunStats } from './run-state';

const META: ReportMeta = {
  connector: 'roly',
  environment: 'development',
  brand: 'roly_stamina',
  catalog_version: 'v2.4',
  fetch_mode: 'batched',
  langs: ['en-GB'],
  outlet_mode: 'include',
  warehouses: ['2010'],
  price_base: 'confidential',
  price_tier: 'box',
  complete: true,
  model_limit: null,
  shapes_source: 'documented',
  currency: 'EUR',
};

const IMG = 'https://static.gorfactory.es/documented';

function variant(
  model: string,
  n: number,
  price: string | null,
  extra: object = {},
  base: string | null = price,
) {
  return {
    supplier_sku: `${model}-${n}`,
    model_code: model,
    ean: n % 2 ? '8420000000017' : null,
    cost_amount: price,
    price_base_amount: base,
    raw: {
      text: { 'en-GB': { color_src: 'White', size: 'M' } },
      image: `${IMG}/p/${model}.jpg`,
      outlet: false,
      price_state: price === null ? 'unparsed' : 'ok',
      moq: 1,
      step_qty: 1,
      pack_units: 5,
      box_units: 50,
      weight: '0.15',
      weight_unit: 'kg',
      ...extra,
    },
  };
}

function model(
  code: string,
  extra: Record<string, unknown> = {},
  cols: object = {},
) {
  const images = [`${IMG}/m/${code}_1.jpg`, `${IMG}/m/${code}_2.jpg`];
  return {
    supplier_code: code,
    model_id: '6424',
    origin: null,
    gender: 'Man',
    family: 'Tees',
    variant_count: 0,
    raw: {
      text: {
        'en-GB': { title_src: `Title ${code}`, description: 'd'.repeat(40) },
      },
      images,
      images_by_kind: { views: images, model: [], child: 'not a list' },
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
  it('counts models, variants, categories, images, prices, outlet items and stock', () => {
    const stats = emptyRunStats();
    stats.listed = 5;
    stats.not_returned = 1;
    stats.list_duplicates = 1;
    stats.issues.by_code = {
      DUPLICATE_SKU: 2,
      CATEGORY_UNKNOWN: 3,
      DUPLICATE_MODEL: 1,
    };
    stats.images_dropped = 4;
    stats.outlet_skipped = 3;
    stats.price = {
      list: { rows: 9, currencies: { EUR: 8, USD: 1 } },
      joined: {
        with_row: 6,
        without_row: 1,
        fixed: 4,
        range: 2,
        currency_unexpected: 1,
        pvp_mismatch: 1,
        customer_equals_conf: 4,
      },
      rows_without_variant: 2,
    };
    stats.stock = {
      checked: true,
      variants: 7,
      variants_matched: 6,
      warehouses: {
        '2010': {
          rows: 8,
          with_onhand: 5,
          with_incoming: 2,
          matched: 6,
          unmatched: 2,
        },
      },
    };
    const { report, bytes } = build((b) => {
      // A: 3 variants priced 2, 10, 4.5. B: all zero. C: outlet, one price
      // that could not be read and one variant without a price row.
      b.addVariant(variant('A', 1, '2', {}, '3'));
      b.addVariant(variant('A', 2, '10'));
      b.addVariant(variant('A', 3, '4.5'));
      b.addVariant(variant('B', 1, '0'));
      b.addVariant(variant('B', 2, '0'));
      b.addVariant(variant('C', 1, null, { outlet: true }));
      b.addVariant(
        variant('C', 2, null, {
          outlet: true,
          price_state: 'empty',
          moq: null,
          pack_units: null,
          weight: null,
        }),
      );
      b.addModel(model('A'));
      b.addModel(
        model(
          'B',
          {
            images: [],
            images_by_kind: {},
            category_ids: [],
            is_novelty: true,
            uncatalog: true,
          },
          { gender: 'Woman', origin: 'roly' },
        ),
      );
      b.addModel(
        model(
          'C',
          { outlet: true, is_for_children: true, children_mixed: true },
          { family: 'Sweats' },
        ),
      );
      b.addModel(model('D', {}, { gender: null, model_id: null }));
      b.addCategory({ supplier_cat_id: 'T', parent_cat_id: null });
      b.addCategory({ supplier_cat_id: 'T1', parent_cat_id: 'T' });
    }, stats);
    const r = report as Report;
    expect(r).toMatchObject({
      v: 2,
      shapes_source: 'documented',
      connector: 'roly',
      environment: 'development',
      brand: 'roly_stamina',
      catalog_version: 'v2.4',
      fetch_mode: 'batched',
      langs: ['en-GB'],
      outlet_mode: 'include',
      warehouses: ['2010'],
      price_base: 'confidential',
      price_tier: 'box',
      complete: true,
      model_limit: null,
      failed_code: null,
    });
    expect(r.counts.models).toMatchObject({
      listed: 5,
      detailed: 4,
      not_returned: 1,
      with_model_id: 3,
      // One duplicate list row = one counter + one issue: counted once.
      duplicates: 1,
      duplicates_in_details: 0,
      for_children: 1,
      children_mixed: 1,
      novelty: 1,
      uncatalog: 1,
      by_origin: { '(none)': 3, roly: 1 },
      by_gender: { Man: 2, Woman: 1, '(none)': 1 },
    });
    expect(r.counts.models.by_family_top[0]).toEqual({ family: 'Tees', n: 3 });
    expect(r.counts.variants).toEqual({
      total: 7,
      duplicates: 2,
      // Variants per model: A 3, B 2, C 2, D 0.
      per_model: { min: 0, median: 2, p95: 3, max: 3 },
      ean_missing: 3,
      moq: { '1': 6, '(none)': 1 },
      step_qty: { '1': 7 },
      pack_units_present: 6,
      box_units_present: 7,
      weight_present: 6,
      weight_units: { kg: 6 },
    });
    expect(r.counts.categories).toEqual({
      tree: 2,
      top_level: 1,
      linked_models: 3,
      unknown_links: 3,
    });
    // 3 models x 2 gallery + 4 measure + 3 variant images (one per model).
    expect(r.counts.images).toEqual({
      distinct: 6 + 4 + 3,
      model_gallery: 6,
      measure: 4,
      variant: 7,
      // Only lists count, and only kinds that hold an image.
      by_kind: { views: 6 },
      by_host: { 'static.gorfactory.es': 13 },
      dropped_foreign_host: 4,
      models_without_image: 1,
    });
    // Zero prices are reported apart, not in the range.
    expect(r.counts.price).toEqual({
      currency_expected: 'EUR',
      list_rows: 9,
      currencies: { EUR: 8, USD: 1 },
      cost: { min: '2', median: '4.5', max: '10' },
      base: { min: '3', median: '4.5', max: '10' },
      kinds: { fixed: 4, range: 2 },
      without_price_row: 1,
      price_rows_without_variant: 2,
      currency_unexpected: 1,
      pvp_mismatch: 1,
      customer_equals_conf: 4,
      unparsed: 1,
      missing: 1,
    });
    expect(r.counts.zero_price).toEqual({ variants: 2, models_all_zero: 1 });
    expect(r.counts.outlet).toEqual({
      measured: true,
      models: 1,
      variants: 2,
      skipped_variants: 3,
    });
    expect(r.counts.stock).toEqual(stats.stock);
    expect(r.samples.models.find((m: Report) => m.code === 'A')).toEqual({
      code: 'A',
      model_id: '6424',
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
    expect(r.samples.variants.find((v: Report) => v.sku === 'A-1')).toEqual({
      sku: 'A-1',
      model: 'A',
      color: 'White',
      size: 'M',
      price: '2',
      price_base: '3',
      ean: '8420000000017',
    });
    expect(r.samples.zero_price).toHaveLength(2);
    expect(r.samples.outlet.map((m: Report) => m.code)).toEqual(['C']);
    expect(bytes).toBe(Buffer.byteLength(JSON.stringify(report)));
  });

  it('counts a variant of an unexpected currency as "missing", not as unparsed', () => {
    const r = build((b) => {
      b.addVariant(variant('A', 1, null, { price_state: 'currency' }));
      b.addVariant(variant('A', 2, null, { price_state: 'empty' }));
      b.addVariant(variant('A', 3, null));
      // A base amount of zero is not part of the base range.
      b.addVariant(variant('A', 4, '5', {}, '0'));
      b.addModel(model('A'));
    }).report as Report;
    expect(r.counts.price).toMatchObject({
      missing: 2,
      unparsed: 1,
      cost: { min: '5', median: '5', max: '5' },
      base: { min: null, median: null, max: null },
      price_rows_without_variant: null,
    });
  });

  it('always measures outlet items (they are marked per row) and counts the rows a run left out', () => {
    const stats = emptyRunStats();
    stats.outlet_skipped = 25;
    const excluded = build(() => undefined, stats, {
      ...META,
      outlet_mode: 'exclude',
    }).report as Report;
    expect(excluded.outlet_mode).toBe('exclude');
    expect(excluded.counts.outlet).toEqual({
      measured: true,
      models: 0,
      variants: 0,
      skipped_variants: 25,
    });
    const included = build((b) => {
      b.addVariant(variant('A', 1, '1', { outlet: true }));
      b.addModel(model('A', { outlet: true }));
    }).report as Report;
    expect(included.counts.outlet).toEqual({
      measured: true,
      models: 1,
      variants: 1,
      skipped_variants: 0,
    });
  });

  it('lists what the documentation leaves open as the run measured it', () => {
    const stats = emptyRunStats();
    const sink = new RunSink(stats);
    sink.observe({
      kind: 'fact',
      topic: 'envelopes',
      key: 'POST pricelist',
      value: 'root array',
    });
    sink.observe({
      kind: 'fact',
      topic: 'flag_vocab',
      key: 'uncatalog',
      value: 'true',
      count: 40,
    });
    sink.observe({
      kind: 'fact',
      topic: 'flag_vocab',
      key: 'uncatalog',
      value: '(other)',
    });
    sink.observe({
      kind: 'fact',
      topic: 'flag_vocab',
      key: 'uncatalog',
      value: 'true',
      count: 2,
    });
    sink.observe({
      kind: 'fact',
      topic: 'list_separators',
      key: 'modelimages',
      value: ';',
      count: 3,
    });
    sink.observe({
      kind: 'fact',
      topic: 'field_case',
      key: 'productcode',
      value: 'Productcode',
    });
    sink.observe({
      kind: 'fact',
      topic: 'field_varies',
      key: 'composition',
      value: 'CA6502',
    });
    // A supplier key named like a prototype member is a plain key.
    sink.observe({
      kind: 'fact',
      topic: 'field_case',
      key: '__proto__',
      value: 'constructor',
    });
    const r = build(() => undefined, stats).report as Report;
    expect(r.shape.envelopes).toEqual([
      { key: 'POST pricelist', values: { 'root array': 1 } },
    ]);
    expect(r.shape.flag_vocab).toEqual([
      { key: 'uncatalog', values: { true: 42, '(other)': 1 } },
    ]);
    expect(r.shape.list_separators).toEqual([
      { key: 'modelimages', values: { ';': 3 } },
    ]);
    expect(r.shape.field_varies).toEqual([
      { key: 'composition', values: { CA6502: 1 } },
    ]);
    expect(r.shape.field_case.map((f: Report) => f.key)).toEqual([
      '__proto__',
      'productcode',
    ]);
    expect(Object.keys(r.shape.field_case[0].values)).toEqual(['constructor']);
    expect(({} as Report).constructor).toBe(Object);
    // A topic nothing was measured for is an empty list.
    expect((build(() => undefined).report as Report).shape.flag_vocab).toEqual(
      [],
    );
  });

  it('bounds the measured facts: 80 keys a topic, 12 values a key, 80 characters', () => {
    const stats = emptyRunStats();
    const sink = new RunSink(stats);
    for (let k = 0; k < 200; k++) {
      sink.observe({
        kind: 'fact',
        topic: 'field_varies',
        key: `field_${k}`,
        value: 'x',
      });
    }
    for (let v = 0; v < 50; v++) {
      sink.observe({
        kind: 'fact',
        topic: 'flag_vocab',
        key: 'flag',
        value: `word_${v}`,
      });
    }
    sink.observe({
      kind: 'fact',
      topic: 'envelopes',
      key: 'k'.repeat(500),
      value: 'v'.repeat(500),
    });
    const r = build(() => undefined, stats).report as Report;
    expect(r.shape.field_varies).toHaveLength(80);
    expect(Object.keys(r.shape.flag_vocab[0].values)).toHaveLength(12);
    expect(r.shape.envelopes[0].key).toHaveLength(80);
    expect(Object.keys(r.shape.envelopes[0].values)[0]).toHaveLength(80);
  });

  it('reports unknown fields, absent expected fields and mismatch samples from the shape facts', () => {
    const stats = emptyRunStats();
    const sink = new RunSink(stats);
    sink.observe({
      kind: 'field',
      level: 'item[]',
      field: 'unitspack2',
      known: false,
      count: 3,
      types: ['number'],
    });
    sink.observe({
      kind: 'field',
      level: 'item[]',
      field: 'unitspack2',
      known: false,
      count: 2,
      types: ['string'],
    });
    sink.observe({
      kind: 'field',
      level: 'item[]',
      field: 'itemcode',
      known: true,
      count: 5,
      types: ['string'],
    });
    sink.observe({
      kind: 'level',
      level: 'item[]',
      rows: 5,
      expected: ['ean', 'weight'],
    });
    sink.observe({
      kind: 'level',
      level: 'stock[]',
      rows: 0,
      expected: ['onhand'],
    });
    sink.observe({
      kind: 'row_mismatch',
      group: 'variants',
      skipped: true,
      mismatch: {
        where: 'GET catalog',
        path: 'item[3].itemcode',
        expected: 'string|number',
        actual: 'missing',
      },
    });
    sink.observe({
      kind: 'row_mismatch',
      group: 'variants',
      skipped: false,
      mismatch: {
        where: 'GET catalog',
        path: 'item[4].weight',
        expected: 'string|number|null',
        actual: 'object',
      },
    });
    const r = build(() => undefined, stats).report as Report;
    expect(r.shape.unknown_fields).toEqual([
      {
        level: 'item[]',
        field: 'unitspack2',
        count: 5,
        rows: 5,
        types: ['number', 'string'],
      },
    ]);
    // Only levels that had rows can miss a field.
    expect(r.shape.missing_expected_fields).toEqual([
      { level: 'item[]', field: 'ean' },
      { level: 'item[]', field: 'weight' },
    ]);
    expect(r.shape.row_mismatches.variants).toBe(1);
    expect(r.samples.mismatches).toEqual([
      {
        where: 'GET catalog',
        path: 'item[3].itemcode',
        expected: 'string|number',
        actual: 'missing',
      },
      {
        where: 'GET catalog',
        path: 'item[4].weight',
        expected: 'string|number|null',
        actual: 'object',
      },
    ]);
    expect(r.shape.fatal).toBeNull();
  });

  it('carries the failure code and the fatal shape detail of a failed run', () => {
    const stats = emptyRunStats();
    stats.shape.fatal = {
      where: 'GET catalog',
      path: '$.item',
      expected: 'array',
      actual: 'missing',
      keys_found: ['items'],
    };
    const r = build(() => undefined, stats, {
      ...META,
      complete: false,
      failed_code: 'SUPPLIER_SHAPE_MISMATCH',
    }).report as Report;
    expect(r.complete).toBe(false);
    expect(r.failed_code).toBe('SUPPLIER_SHAPE_MISMATCH');
    expect(r.shape.fatal.path).toBe('$.item');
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
            'en-GB': {
              title_src: 'T'.repeat(5000),
              description: 'd'.repeat(9000),
            },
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
      for (const topic of ['field_varies', 'flag_vocab'] as const) {
        for (let k = 0; k < 80; k++) {
          for (let v = 0; v < 12; v++) {
            sink.observe({
              kind: 'fact',
              topic,
              key: `key_${k}_${'k'.repeat(70)}`,
              value: `value_${v}_${'v'.repeat(70)}`,
            });
          }
        }
      }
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
      expect(r.v).toBe(2);
      // Samples go first, then the unknown-field list is cut.
      expect(r.samples.models).toHaveLength(0);
      expect(r.shape.unknown_fields.length).toBeLessThanOrEqual(200);
      expect(r.shape.field_varies.length).toBeLessThanOrEqual(80);
      expect(r.ledger_diff).toBeDefined();
    });

    it('cuts samples to 10, then 5, then 0, before anything else', () => {
      const big = (n: number) => ({
        v: 2,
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

    it('then cuts the unknown fields, the measured facts and the family list', () => {
      const rows = (n: number) =>
        Array.from({ length: n }, (_x, i) => ({ key: `k${i}`, values: {} }));
      const report = {
        v: 2,
        samples: { models: [] },
        shape: {
          unknown_fields: rows(300),
          missing_expected_fields: rows(300),
          field_varies: rows(80),
          flag_vocab: rows(80),
          list_separators: rows(80),
          envelopes: rows(80),
          field_case: rows(80),
        },
        counts: {
          models: {
            by_family_top: Array.from({ length: 20 }, () => 'f'.repeat(200)),
          },
          blob: 'x'.repeat(300),
        },
      };
      const out = fitReport(report, 8000).report as Report;
      expect(out.shape.unknown_fields).toHaveLength(50);
      expect(out.shape.missing_expected_fields).toHaveLength(50);
      for (const key of [
        'field_varies',
        'flag_vocab',
        'list_separators',
        'envelopes',
        'field_case',
      ]) {
        expect(out.shape[key]).toHaveLength(20);
      }
      expect(out.counts.models.by_family_top).toHaveLength(10);
      expect(out.trimmed).toBe(true);
      expect(out.truncated).toBeUndefined();
    });

    it('falls back to the head when nothing else fits', () => {
      const report = {
        v: 2,
        connector: 'roly',
        environment: 'development',
        brand: 'roly',
        catalog_version: 'v2.4',
        counts: { blob: 'x'.repeat(50_000) },
      };
      const out = fitReport(report, 1000);
      expect(out.bytes).toBeLessThanOrEqual(1000);
      expect(out.report).toMatchObject({
        v: 2,
        connector: 'roly',
        environment: 'development',
        brand: 'roly',
        catalog_version: 'v2.4',
        truncated: true,
      });
      expect('counts' in out.report).toBe(false);
      // Even the head can be too large: the answer is still a valid report.
      const tiny = fitReport({ v: 2, connector: 'x'.repeat(5000) }, 100);
      expect(tiny.report).toEqual({ v: 2, trimmed: true, truncated: true });
      expect(tiny.bytes).toBeLessThanOrEqual(100);
    });
  });

  it('holds no credential, token or header', () => {
    const stats = emptyRunStats();
    stats.calls.by_endpoint['POST login'] = { n: 1, ms_max: 5, bytes_max: 100 };
    const { report } = build((b) => {
      b.addVariant(variant('A', 1, '2'));
      b.addModel(model('A'));
    }, stats);
    expectNoSecrets(report);
    const text = JSON.stringify(report);
    expect(text).not.toMatch(/authorization|password|username|cookie|bearer/i);
  });

  it('keeps amounts out of the issue summary (counts by code and level only)', () => {
    const stats = emptyRunStats();
    stats.issues = {
      total: 3,
      stored: 2,
      by_level: { WARNING: 3 },
      by_code: { PVP_MISMATCH: 2, CURRENCY_UNEXPECTED: 1 },
    };
    const r = build((b) => {
      b.addVariant(variant('A', 1, '7.77', {}, '9.99'));
      b.addModel(model('A'));
    }, stats).report as Report;
    expect(r.issues).toEqual({
      total: 3,
      stored: 2,
      truncated: true,
      by_level: { WARNING: 3 },
      by_code: { PVP_MISMATCH: 2, CURRENCY_UNEXPECTED: 1 },
    });
    expect(JSON.stringify(r.issues)).not.toMatch(/7\.77|9\.99/);
    expect(JSON.stringify(r.shape)).not.toMatch(/7\.77|9\.99/);
  });
});
