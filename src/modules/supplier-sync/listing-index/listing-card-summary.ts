/**
 * Card summary of a trimmed product card (`card=2`). Pure: no Prisma, no
 * Nest.
 *
 * The rules are the ones the storefront applies to a full list row in the
 * browser (multi-stores-web/src/lib/productCard/options.ts, stock.ts,
 * lib/swatches.ts, lib/optionKeys.ts): the same option order, the same
 * colour / size option detection, the same swatch resolution, at most 5
 * swatches and 8 sizes, a stock count only from 1 to 10. Here they run on
 * aggregates read from the database (one row per option value, one stock
 * row per product), so the variant rows never enter the API process.
 * Keep in step with those web files; the spec next to this file carries
 * their test vectors.
 */
import {
  optionValueLabel,
  type VariantOptionLabels,
} from '../../../common/catalog/variant-option-labels';
import type {
  CardSummary,
  CardSummaryColor,
  CardSummarySize,
} from '../../../common/ports/listing-index.port';

export const CARD_SWATCH_MAX = 5;
export const CARD_SIZE_MAX = 8;
export const LOW_STOCK_CAP = 10;

/** Words that mark a colour option on the storefront (lib/optionKeys.ts). */
const COLOR_KEYWORDS = ['color', 'colour', 'لون', 'farbe', 'couleur', 'renk'];
/** Words that mark a size option on the storefront (lib/optionKeys.ts). */
const SIZE_KEYWORDS = [
  'size',
  'storlek',
  'größe',
  'groesse',
  'grosse',
  'taille',
  'beden',
  'talla',
  'مقاس',
  'قياس',
];

export const isCardColorOption = (key: string) =>
  COLOR_KEYWORDS.some((kw) => key.toLowerCase().includes(kw));
export const isCardSizeOption = (key: string) =>
  SIZE_KEYWORDS.some((kw) => key.toLowerCase().includes(kw));

/** Named colours the storefront draws without a seller colour (lib/swatches.ts). */
const COLOR_MAP: Record<string, string> = {
  black: '#000000',
  white: '#ffffff',
  red: '#ef4444',
  blue: '#3b82f6',
  green: '#22c55e',
  yellow: '#eab308',
  orange: '#f97316',
  purple: '#a855f7',
  pink: '#ec4899',
  gray: '#9ca3af',
  grey: '#9ca3af',
  brown: '#92400e',
  navy: '#1e3a5f',
  beige: '#f5f5dc',
  gold: '#d97706',
  silver: '#c0c0c0',
  teal: '#14b8a6',
  cyan: '#06b6d4',
  coral: '#f97171',
  cream: '#fffdd0',
  ivory: '#fffff0',
  khaki: '#c3b091',
  lavender: '#c4b5fd',
  maroon: '#7f1d1d',
  olive: '#65a30d',
  turquoise: '#2dd4bf',
  wine: '#722f37',
  charcoal: '#374151',
  mint: '#6ee7b7',
  peach: '#fdba74',
  rose: '#fb7185',
  salmon: '#fa8072',
  tan: '#d2b48c',
  أسود: '#000000',
  أبيض: '#ffffff',
  أحمر: '#ef4444',
  أزرق: '#3b82f6',
  أخضر: '#22c55e',
  أصفر: '#eab308',
  برتقالي: '#f97316',
  بنفسجي: '#a855f7',
  وردي: '#ec4899',
  رمادي: '#9ca3af',
  بني: '#92400e',
};

/** CSS colour of a value by its name or literal (hex / rgb / hsl), or null. */
export function resolveCardColor(value: string): string | null {
  const mapped = Object.hasOwn(COLOR_MAP, value.toLowerCase())
    ? COLOR_MAP[value.toLowerCase()]
    : undefined;
  if (mapped) return mapped;
  if (/^#([0-9a-f]{3,8})$/i.test(value)) return value;
  if (/^(rgb|hsl)/i.test(value)) return value;
  return null;
}

/** One distinct option value of a product's active variants. */
export interface CardOptionValueRow {
  name: string;
  value: string;
  /** A variant with this value can be bought. */
  available: boolean;
  /** Smallest variant id that carries the value (discovery order). */
  first_id: string;
}

/** Stock and price aggregate of a product's active variants. */
export interface CardVariantAggregate {
  /** Active variants. */
  n: number;
  /** One of them can be bought (unknown stock counts as in stock). */
  any_ok: boolean;
  /** One of them is untracked (null) or holds 999 or more. */
  any_untracked: boolean;
  /** Sum of the tracked stocks, negatives as 0. */
  total: number;
}

export interface CardSummarySource {
  variant_option_config: unknown;
  track_inventory: boolean | null | undefined;
  stock_quantity: number | null | undefined;
  /** Absent = the product has no active variant. */
  aggregate?: CardVariantAggregate;
  values: CardOptionValueRow[];
  labels: VariantOptionLabels | null;
  price_from: number;
  price_to: number;
}

interface OptionConfig {
  name: string;
  style?: unknown;
  values?: unknown;
  colorMap?: unknown;
  dualColorMap?: unknown;
  imageMap?: unknown;
  swatchMap?: unknown;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The option display config as an ordered list (array or keyed object). */
function readConfigs(raw: unknown): OptionConfig[] {
  const out: OptionConfig[] = [];
  if (Array.isArray(raw)) {
    for (const c of raw) {
      if (isRecord(c) && typeof c.name === 'string' && c.name) {
        out.push(c as unknown as OptionConfig);
      }
    }
  } else if (isRecord(raw)) {
    for (const [name, c] of Object.entries(raw)) {
      if (isRecord(c)) out.push({ ...(c as object), name } as OptionConfig);
    }
  }
  return out;
}

interface OptionGroup {
  name: string;
  values: string[];
  config?: OptionConfig;
}

/**
 * The options of the product's active variants, arranged as the seller set
 * them up: the config drives the order of the options and of their values;
 * whatever it does not mention is appended in discovery order.
 */
function optionGroups(src: CardSummarySource): OptionGroup[] {
  const rows = [...src.values]
    .filter((r) => typeof r.value === 'string' && r.value !== '')
    .sort((a, b) =>
      a.first_id < b.first_id
        ? -1
        : a.first_id > b.first_id
          ? 1
          : a.name < b.name
            ? -1
            : a.name > b.name
              ? 1
              : 0,
    );
  const discovered = new Map<string, string[]>();
  for (const r of rows) {
    const list = discovered.get(r.name) ?? [];
    if (!list.includes(r.value)) list.push(r.value);
    discovered.set(r.name, list);
  }
  const groups: OptionGroup[] = [];
  const placed = new Set<string>();
  for (const config of readConfigs(src.variant_option_config)) {
    const values = discovered.get(config.name);
    if (!values || placed.has(config.name)) continue;
    placed.add(config.name);
    const configured = Array.isArray(config.values)
      ? (config.values as unknown[]).filter(
          (v): v is string => typeof v === 'string',
        )
      : [];
    groups.push({
      name: config.name,
      config,
      values: [
        ...configured.filter((v) => values.includes(v)),
        ...values.filter((v) => !configured.includes(v)),
      ],
    });
  }
  for (const [name, values] of discovered) {
    if (!placed.has(name)) groups.push({ name, values });
  }
  return groups;
}

const mapValue = (map: unknown, value: string): unknown =>
  isRecord(map) && Object.hasOwn(map, value) ? map[value] : undefined;

/** How one colour value is drawn, or null when nothing resolves. */
function toSwatch(
  config: OptionConfig | undefined,
  value: string,
): CardSummaryColor | null {
  if (config?.style === 'image') {
    const image =
      mapValue(config.swatchMap, value) ?? mapValue(config.imageMap, value);
    if (typeof image === 'string' && image) return { value, image };
  }
  const dual = mapValue(config?.dualColorMap, value);
  if (
    Array.isArray(dual) &&
    typeof dual[0] === 'string' &&
    dual[0] &&
    typeof dual[1] === 'string' &&
    dual[1]
  ) {
    return { value, css: dual[0], css2: dual[1] };
  }
  const own = mapValue(config?.colorMap, value);
  const css = (typeof own === 'string' && own) || resolveCardColor(value);
  return css ? { value, css } : null;
}

const labelOf = (
  labels: VariantOptionLabels | null,
  name: string,
  value: string,
): { label?: string } => {
  const label = optionValueLabel(labels, name, value);
  return label !== value ? { label } : {};
};

function countOf(total: number): number | null {
  return Number.isInteger(total) && total >= 1 && total <= LOW_STOCK_CAP
    ? total
    : null;
}

/** Stock as a card may show it; null = untracked or unknown. */
export function cardSummaryStock(
  src: Pick<
    CardSummarySource,
    'aggregate' | 'track_inventory' | 'stock_quantity'
  >,
): CardSummary['stock'] {
  const a = src.aggregate;
  if (a && a.n > 0) {
    if (!a.any_ok) return { sold_out: true, count: null };
    if (a.any_untracked) return { sold_out: false, count: null };
    return { sold_out: false, count: countOf(a.total) };
  }
  if (src.track_inventory !== true) return null;
  const qty = src.stock_quantity;
  if (typeof qty !== 'number' || !Number.isFinite(qty)) return null;
  if (qty <= 0) return { sold_out: true, count: null };
  return { sold_out: false, count: countOf(qty) };
}

export function buildCardSummary(src: CardSummarySource): CardSummary {
  const groups = optionGroups(src);

  // The colour option as the product page sees it: styled as colours by
  // the seller, or named like one.
  const colorGroup =
    groups.find((g) => g.config?.style === 'color') ??
    groups.find((g) => isCardColorOption(g.name));
  let colors: CardSummary['colors'] = null;
  if (colorGroup && colorGroup.values.length > 0) {
    const total = colorGroup.values.length;
    const resolved = colorGroup.values.map((v) =>
      toSwatch(colorGroup.config, v),
    );
    // One value without a colour or image: the card prints "N colours".
    colors = resolved.some((s) => s === null)
      ? { total, items: [] }
      : {
          total,
          items: (resolved as CardSummaryColor[])
            .slice(0, CARD_SWATCH_MAX)
            .map((s) => ({
              ...s,
              ...labelOf(src.labels, colorGroup.name, s.value),
            })),
        };
  }

  const sizeGroup = groups.find((g) => isCardSizeOption(g.name));
  let sizes: CardSummary['sizes'] = null;
  if (sizeGroup && sizeGroup.values.length > 0) {
    const available = new Set(
      src.values
        .filter((r) => r.name === sizeGroup.name && r.available)
        .map((r) => r.value),
    );
    const all: CardSummarySize[] = sizeGroup.values.map((value) => ({
      value,
      available: available.has(value),
      ...labelOf(src.labels, sizeGroup.name, value),
    }));
    sizes = { total: all.length, items: all.slice(0, CARD_SIZE_MAX) };
  }

  return {
    v: 2,
    price_from: src.price_from,
    price_to: src.price_to,
    has_variants: (src.aggregate?.n ?? 0) > 0,
    stock: cardSummaryStock(src),
    colors,
    sizes,
  };
}
