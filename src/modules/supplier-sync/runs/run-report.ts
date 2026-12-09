import {
  REPORT_MAX_BYTES,
  SAMPLE_TEXT_MAX,
  type FetchMode,
  type OutletMode,
  type PriceBase,
  type PriceTier,
} from '../supplier-sync.constants';
import { hasOwn } from '../connectors/normalize.util';
import type { ShapesSource } from '../connectors/supplier-connector';
import type { RunStats, ShapeFacts } from './run-state';

// Dry-run report (design section 4): built once at the end of a run from the
// ledger rows the run wrote (fed row by row, so memory stays small) and the
// run's counters. It holds no credential, no token and no request header.
// It is read by the staff of the store only: it holds supplier prices.
// Hard cap: 256 KB serialized, with a fixed trimming order.

export interface ReportMeta {
  connector: string;
  environment: string;
  brand: string;
  catalog_version: string;
  fetch_mode: FetchMode;
  langs: string[];
  outlet_mode: OutletMode;
  /** Warehouses whose stock the run read (empty: stock was skipped). */
  warehouses: string[];
  price_base: PriceBase;
  price_tier: PriceTier;
  complete: boolean;
  model_limit: number | null;
  shapes_source: ShapesSource;
  currency: string;
  /** Set when the run failed: the error code (never a payload). */
  failed_code?: string | null;
}

export interface ReportModelRow {
  supplier_code: string;
  model_id: string | null;
  origin: string | null;
  gender: string | null;
  family: string | null;
  variant_count: number;
  raw: unknown;
}

export interface ReportVariantRow {
  supplier_sku: string;
  model_code: string;
  ean: string | null;
  /** Decimal as text, null when not usable. */
  cost_amount: string | null;
  /** Decimal as text: the amount the sale price is computed from. */
  price_base_amount: string | null;
  raw: unknown;
}

export interface ReportCategoryRow {
  supplier_cat_id: string;
  parent_cat_id: string | null;
}

interface ModelAgg {
  variants: number;
  zero: number;
  priced: number;
  min: string | null;
  max: string | null;
}

const clip = (v: unknown, max = SAMPLE_TEXT_MAX): string =>
  typeof v === 'string' ? v.slice(0, max) : '';

const asObject = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};

const asStrings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

/**
 * A counter map keyed by supplier text (family, gender, image host). No
 * prototype, so a key like `constructor` or `__proto__` is a plain key.
 */
const counter = (): Record<string, number> =>
  Object.create(null) as Record<string, number>;

function bump(map: Record<string, number>, key: string | null): void {
  const k = (key ?? '(none)').slice(0, 64);
  map[k] = (map[k] ?? 0) + 1;
}

/** The `n` largest entries of a counter map. */
function topEntries(map: Record<string, number>, n: number) {
  return Object.entries(map)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, n);
}

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1);
  return sorted[Math.max(0, i)];
}

/** Lowest, median and highest of amounts kept as text. */
function range(list: { n: number; s: string }[]) {
  const sorted = [...list].sort((a, b) => a.n - b.n);
  return {
    min: sorted[0]?.s ?? null,
    median: sorted.length
      ? sorted[Math.max(0, Math.ceil(sorted.length / 2) - 1)].s
      : null,
    max: sorted[sorted.length - 1]?.s ?? null,
  };
}

/** One topic of the measured facts as a list (key, values seen, times). */
function factList(facts: ShapeFacts, topic: keyof ShapeFacts) {
  return Object.entries(facts[topic] ?? {})
    .map(([key, values]) => ({ key, values }))
    .sort((a, b) => a.key.localeCompare(b.key));
}

/** Reservoir sample of a stream: every item has the same chance. */
class Reservoir<T> {
  readonly items: T[] = [];
  private seen = 0;
  constructor(
    private readonly size: number,
    private readonly random: () => number,
  ) {}
  offer(make: () => T): void {
    this.seen += 1;
    if (this.items.length < this.size) {
      this.items.push(make());
      return;
    }
    const j = Math.floor(this.random() * this.seen);
    if (j < this.size) this.items[j] = make();
  }
}

export interface BuiltReport {
  report: Record<string, unknown>;
  bytes: number;
}

export class ReportBuilder {
  private readonly perModel = new Map<string, ModelAgg>();
  private readonly prices: { n: number; s: string }[] = [];
  private readonly bases: { n: number; s: string }[] = [];
  private readonly byMoq = counter();
  private readonly byStep = counter();
  private packPresent = 0;
  private boxPresent = 0;
  private weightPresent = 0;
  private readonly weightUnits = counter();
  private variantsTotal = 0;
  private eanMissing = 0;
  private zeroVariants = 0;
  private unparsed = 0;
  private priceMissing = 0;
  private outletVariants = 0;
  private variantImages = 0;
  private readonly images = new Set<string>();
  private readonly byHost = counter();

  private modelsTotal = 0;
  private outletModels = 0;
  private modelsWithoutImage = 0;
  private modelsAllZero = 0;
  private linkedModels = 0;
  private galleryImages = 0;
  private measureImages = 0;
  private forChildren = 0;
  private childrenMixed = 0;
  private novelty = 0;
  private uncatalog = 0;
  private withModelId = 0;
  private readonly byImageKind = counter();
  private readonly byOrigin = counter();
  private readonly byGender = counter();
  private readonly byFamily = counter();
  private readonly variantCounts: number[] = [];

  private categoriesTotal = 0;
  private categoriesTop = 0;

  private readonly sampleModels: Reservoir<Record<string, unknown>>;
  private readonly sampleVariants: Reservoir<Record<string, unknown>>;
  private readonly sampleZero: Reservoir<Record<string, unknown>>;
  private readonly sampleOutlet: Reservoir<Record<string, unknown>>;

  constructor(
    private readonly meta: ReportMeta,
    random: () => number = Math.random,
  ) {
    this.sampleModels = new Reservoir(20, random);
    this.sampleVariants = new Reservoir(20, random);
    this.sampleZero = new Reservoir(10, random);
    this.sampleOutlet = new Reservoir(10, random);
  }

  private noteImage(url: string): void {
    if (this.images.has(url)) return;
    this.images.add(url);
    let host = '(unparsed)';
    try {
      host = new URL(url).hostname;
    } catch {
      // Keep the marker.
    }
    bump(this.byHost, host);
  }

  /** Feed every variant of the run BEFORE the models (per-model figures). */
  addVariant(row: ReportVariantRow): void {
    const raw = asObject(row.raw);
    const lang = this.meta.langs[0];
    const text = asObject(asObject(raw.text)[lang]);
    this.variantsTotal += 1;
    if (!row.ean) this.eanMissing += 1;
    if (raw.outlet === true) this.outletVariants += 1;
    if (typeof raw.moq === 'number') bump(this.byMoq, String(raw.moq));
    else bump(this.byMoq, null);
    if (typeof raw.step_qty === 'number') {
      bump(this.byStep, String(raw.step_qty));
    } else bump(this.byStep, null);
    if (typeof raw.pack_units === 'number') this.packPresent += 1;
    if (typeof raw.box_units === 'number') this.boxPresent += 1;
    if (raw.weight !== null && raw.weight !== undefined) {
      this.weightPresent += 1;
      bump(
        this.weightUnits,
        typeof raw.weight_unit === 'string' ? raw.weight_unit : null,
      );
    }
    if (typeof raw.image === 'string' && raw.image) {
      this.variantImages += 1;
      this.noteImage(raw.image);
    }
    const agg = this.perModel.get(row.model_code) ?? {
      variants: 0,
      zero: 0,
      priced: 0,
      min: null,
      max: null,
    };
    agg.variants += 1;
    const amount = row.cost_amount;
    const n = amount === null ? NaN : Number(amount);
    const base = row.price_base_amount;
    if (base !== null && Number.isFinite(Number(base)) && Number(base) > 0) {
      this.bases.push({ n: Number(base), s: base });
    }
    const sample = () => ({
      sku: clip(row.supplier_sku, 64),
      model: clip(row.model_code, 64),
      color: clip(text.color_src),
      size: clip(text.size),
      price: amount,
      price_base: base,
      ean: row.ean,
    });
    // One amount of the row could not be read (the account's price or the
    // base of the sale price): counted even when the other one is usable.
    if (raw.price_state === 'unparsed') this.unparsed += 1;
    if (amount === null || !Number.isFinite(n)) {
      if (raw.price_state === 'empty' || raw.price_state === 'currency') {
        this.priceMissing += 1;
      } else if (raw.price_state !== 'unparsed') this.unparsed += 1;
    } else if (n === 0) {
      this.zeroVariants += 1;
      agg.zero += 1;
      this.sampleZero.offer(sample);
    } else {
      // Range and median are over real prices; zero is reported apart.
      this.prices.push({ n, s: amount });
      agg.priced += 1;
      if (agg.min === null || n < Number(agg.min)) agg.min = amount;
      if (agg.max === null || n > Number(agg.max)) agg.max = amount;
    }
    this.perModel.set(row.model_code, agg);
    this.sampleVariants.offer(sample);
  }

  addModel(row: ReportModelRow): void {
    const raw = asObject(row.raw);
    const lang = this.meta.langs[0];
    const text = asObject(asObject(raw.text)[lang]);
    const images = asStrings(raw.images);
    const measure = asStrings(raw.measure_images);
    const categoryIds = asStrings(raw.category_ids);
    const agg = this.perModel.get(row.supplier_code);
    this.modelsTotal += 1;
    bump(this.byOrigin, row.origin);
    bump(this.byGender, row.gender);
    bump(this.byFamily, row.family);
    this.variantCounts.push(agg?.variants ?? 0);
    this.galleryImages += images.length;
    this.measureImages += measure.length;
    for (const url of images) this.noteImage(url);
    for (const url of measure) this.noteImage(url);
    for (const [kind, list] of Object.entries(asObject(raw.images_by_kind))) {
      const n = asStrings(list).length;
      if (n > 0) this.byImageKind[kind] = (this.byImageKind[kind] ?? 0) + n;
    }
    if (row.model_id) this.withModelId += 1;
    if (raw.is_for_children === true) this.forChildren += 1;
    if (raw.children_mixed === true) this.childrenMixed += 1;
    if (raw.is_novelty === true) this.novelty += 1;
    if (raw.uncatalog === true) this.uncatalog += 1;
    if (images.length === 0) this.modelsWithoutImage += 1;
    if (categoryIds.length > 0) this.linkedModels += 1;
    if (agg && agg.variants > 0 && agg.zero === agg.variants) {
      this.modelsAllZero += 1;
    }
    const outlet = raw.outlet === true;
    const sample = () => ({
      code: clip(row.supplier_code, 64),
      model_id: clip(row.model_id, 32),
      title: clip(text.title_src),
      origin: row.origin,
      gender: clip(row.gender, 64),
      family: clip(row.family, 64),
      variants: agg?.variants ?? 0,
      images: images.length,
      price_min: agg?.min ?? null,
      price_max: agg?.max ?? null,
      zero_price_variants: agg?.zero ?? 0,
      category_ids: categoryIds.slice(0, 10).map((c) => clip(c, 64)),
      description_chars:
        typeof text.description === 'string' ? text.description.length : 0,
      outlet,
    });
    if (outlet) {
      this.outletModels += 1;
      this.sampleOutlet.offer(sample);
    }
    this.sampleModels.offer(sample);
  }

  addCategory(row: ReportCategoryRow): void {
    this.categoriesTotal += 1;
    if (!row.parent_cat_id) this.categoriesTop += 1;
  }

  build(stats: RunStats): BuiltReport {
    const counts = [...this.variantCounts].sort((a, b) => a - b);
    const byCode = stats.issues.by_code;
    const facts = stats.shape.facts;

    const unknownFields: Record<string, unknown>[] = [];
    const missingExpected: { level: string; field: string }[] = [];
    for (const [level, fields] of Object.entries(stats.shape.fields)) {
      for (const [field, stat] of Object.entries(fields)) {
        if (stat.known) continue;
        unknownFields.push({
          level,
          field,
          // Times the field was seen over every row READ. With two
          // languages a row is read more than once, so
          // compare it with `rows` (rows read at this level), not with the
          // number of models or variants.
          count: stat.count,
          rows: stats.shape.levels[level]?.rows ?? 0,
          types: stat.types,
        });
      }
    }
    for (const [level, info] of Object.entries(stats.shape.levels)) {
      if (info.rows === 0) continue;
      const seen = stats.shape.fields[level] ?? {};
      for (const field of info.expected) {
        if (!hasOwn(seen, field)) missingExpected.push({ level, field });
      }
    }
    unknownFields.sort((a, b) => (b.count as number) - (a.count as number));

    const report: Record<string, unknown> = {
      v: 2,
      shapes_source: this.meta.shapes_source,
      connector: this.meta.connector,
      environment: this.meta.environment,
      brand: this.meta.brand,
      catalog_version: this.meta.catalog_version,
      fetch_mode: this.meta.fetch_mode,
      langs: this.meta.langs,
      outlet_mode: this.meta.outlet_mode,
      warehouses: this.meta.warehouses,
      price_base: this.meta.price_base,
      price_tier: this.meta.price_tier,
      complete: this.meta.complete,
      model_limit: this.meta.model_limit,
      failed_code: this.meta.failed_code ?? null,
      calls: stats.calls,
      counts: {
        models: {
          listed: stats.listed,
          detailed: this.modelsTotal,
          not_returned: stats.not_returned,
          with_model_id: this.withModelId,
          // One duplicate id of the model id list raises both the counter
          // and a DUPLICATE_MODEL issue: count it once.
          duplicates: stats.list_duplicates,
          duplicates_in_details: Math.max(
            0,
            (byCode.DUPLICATE_MODEL ?? 0) - stats.list_duplicates,
          ),
          for_children: this.forChildren,
          children_mixed: this.childrenMixed,
          novelty: this.novelty,
          uncatalog: this.uncatalog,
          by_origin: Object.fromEntries(topEntries(this.byOrigin, 10)),
          by_gender: Object.fromEntries(topEntries(this.byGender, 50)),
          by_family_top: topEntries(this.byFamily, 20).map(([family, n]) => ({
            family,
            n,
          })),
        },
        variants: {
          total: this.variantsTotal,
          duplicates: byCode.DUPLICATE_SKU ?? 0,
          per_model: {
            min: counts[0] ?? 0,
            median: percentile(counts, 0.5),
            p95: percentile(counts, 0.95),
            max: counts[counts.length - 1] ?? 0,
          },
          ean_missing: this.eanMissing,
          moq: Object.fromEntries(topEntries(this.byMoq, 10)),
          step_qty: Object.fromEntries(topEntries(this.byStep, 10)),
          pack_units_present: this.packPresent,
          box_units_present: this.boxPresent,
          weight_present: this.weightPresent,
          weight_units: Object.fromEntries(topEntries(this.weightUnits, 10)),
        },
        categories: {
          tree: this.categoriesTotal,
          top_level: this.categoriesTop,
          linked_models: this.linkedModels,
          unknown_links: byCode.CATEGORY_UNKNOWN ?? 0,
        },
        images: {
          distinct: this.images.size,
          model_gallery: this.galleryImages,
          variant: this.variantImages,
          measure: this.measureImages,
          by_kind: Object.fromEntries(topEntries(this.byImageKind, 10)),
          by_host: Object.fromEntries(topEntries(this.byHost, 50)),
          dropped_foreign_host: stats.images_dropped,
          models_without_image: this.modelsWithoutImage,
        },
        price: {
          currency_expected: this.meta.currency,
          list_rows: stats.price.list.rows,
          currencies: stats.price.list.currencies,
          // The account's own price at the chosen tier.
          cost: range(this.prices),
          // The amount the sale price is computed from.
          base: range(this.bases),
          kinds: {
            fixed: stats.price.joined.fixed,
            range: stats.price.joined.range,
          },
          without_price_row: stats.price.joined.without_row,
          price_rows_without_variant: stats.price.rows_without_variant,
          currency_unexpected: stats.price.joined.currency_unexpected,
          pvp_mismatch: stats.price.joined.pvp_mismatch,
          customer_equals_conf: stats.price.joined.customer_equals_conf,
          unparsed: this.unparsed,
          missing: this.priceMissing,
        },
        zero_price: {
          variants: this.zeroVariants,
          models_all_zero: this.modelsAllZero,
        },
        // Outlet items are marked per row: always measured. With outlet
        // mode 'exclude' they are left out of the ledger and counted here.
        outlet: {
          measured: true,
          models: this.outletModels,
          variants: this.outletVariants,
          skipped_variants: stats.outlet_skipped,
        },
        stock: stats.stock,
      },
      ledger_diff: stats.ledger,
      shape: {
        fatal: stats.shape.fatal,
        row_mismatches: stats.shape.row_mismatches,
        unknown_fields: unknownFields,
        missing_expected_fields: missingExpected,
        language_fallback_models: stats.language_fallback_models,
        // What the documentation leaves open, as this run measured it.
        field_varies: factList(facts, 'field_varies'),
        flag_vocab: factList(facts, 'flag_vocab'),
        list_separators: factList(facts, 'list_separators'),
        envelopes: factList(facts, 'envelopes'),
        field_case: factList(facts, 'field_case'),
      },
      samples: {
        models: this.sampleModels.items,
        variants: this.sampleVariants.items,
        zero_price: this.sampleZero.items,
        outlet: this.sampleOutlet.items,
        mismatches: stats.shape.mismatches.slice(0, 20).map((m) => ({
          where: clip(m.where, 40),
          path: clip(m.path, 160),
          expected: clip(m.expected, 80),
          actual: clip(m.actual, 80),
        })),
      },
      issues: {
        total: stats.issues.total,
        stored: stats.issues.stored,
        truncated: stats.issues.stored < stats.issues.total,
        by_level: stats.issues.by_level,
        by_code: stats.issues.by_code,
      },
    };
    return fitReport(report);
  }
}

const sizeOf = (v: unknown) => Buffer.byteLength(JSON.stringify(v), 'utf8');

/**
 * Trims a report until it fits the cap, in a fixed order: samples 20 -> 10
 * -> 5 -> 0, unknown fields to 200 then 50, measured facts to 20, family
 * list to 10. A report can
 * never exceed the cap: the last resort keeps only the scalar head.
 */
export function fitReport(
  report: Record<string, unknown>,
  maxBytes: number = REPORT_MAX_BYTES,
): BuiltReport {
  let bytes = sizeOf(report);
  if (bytes <= maxBytes) return { report, bytes };
  const samples = asObject(report.samples);
  const shape = asObject(report.shape);
  const models = asObject(asObject(report.counts).models);
  const cutSamples = (n: number) => () => {
    for (const key of Object.keys(samples)) {
      const list = samples[key];
      if (Array.isArray(list)) samples[key] = list.slice(0, n);
    }
  };
  const cutUnknown = (n: number) => () => {
    if (Array.isArray(shape.unknown_fields)) {
      shape.unknown_fields = shape.unknown_fields.slice(0, n);
    }
    if (Array.isArray(shape.missing_expected_fields)) {
      shape.missing_expected_fields = shape.missing_expected_fields.slice(0, n);
    }
  };
  const steps: (() => void)[] = [
    cutSamples(10),
    cutSamples(5),
    cutSamples(0),
    cutUnknown(200),
    cutUnknown(50),
    () => {
      for (const key of [
        'field_varies',
        'flag_vocab',
        'list_separators',
        'envelopes',
        'field_case',
      ]) {
        const list = shape[key];
        if (Array.isArray(list)) shape[key] = list.slice(0, 20);
      }
    },
    () => {
      if (Array.isArray(models.by_family_top)) {
        models.by_family_top = models.by_family_top.slice(0, 10);
      }
    },
  ];
  for (const step of steps) {
    step();
    report.trimmed = true;
    bytes = sizeOf(report);
    if (bytes <= maxBytes) return { report, bytes };
  }
  // Last resort: the head only. Reached only by a pathological input.
  const head: Record<string, unknown> = { trimmed: true, truncated: true };
  for (const key of [
    'v',
    'shapes_source',
    'connector',
    'environment',
    'brand',
    'catalog_version',
    'langs',
    'outlet_mode',
    'complete',
    'model_limit',
    'failed_code',
    'ledger_diff',
  ]) {
    head[key] = report[key];
  }
  bytes = sizeOf(head);
  if (bytes <= maxBytes) return { report: head, bytes };
  const minimal = { v: 2, trimmed: true, truncated: true };
  return { report: minimal, bytes: sizeOf(minimal) };
}
