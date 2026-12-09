import { compareSizes } from '../../storefront/product-list-facets';
import {
  canonicalJson,
  cutText,
  isAllowedMediaUrl,
  normalizeHex,
} from '../connectors/normalize.util';
import {
  OPTION_STYLE_COLOR,
  OPTION_STYLE_SIZE,
  OPTION_VALUE_MAX,
} from './apply.constants';
import type {
  LedgerVariantView,
  OptionConfig,
  OptionConfigEntry,
  OptionRename,
} from './apply.types';
import { displayName, safeLine } from './text';

// Options of an imported product (PHASE2-DESIGN 3.4, 5.3). Pure.
//
// Two options, colour first. A value is the colour / size name in the text
// language; it is the key the variants carry, so once a value is given to a
// supplier code it stays (AppliedProduct.option_values) until a rename.

export type Axis = 'color' | 'size';
export const AXES = ['color', 'size'] as const satisfies readonly Axis[];

/** Option values by supplier code, per axis. */
export interface OptionValues {
  color: Record<string, string>;
  size: Record<string, string>;
}

/** An own-key-only map (a supplier code may be `constructor` or `__proto__`). */
export function emptyMap<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

export function emptyOptionValues(): OptionValues {
  return { color: emptyMap<string>(), size: emptyMap<string>() };
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const lower = (v: string): string => v.toLocaleLowerCase('en');

const codeOf = (v: LedgerVariantView, axis: Axis): string | null => {
  const code = axis === 'color' ? v.color_code : v.size_code;
  return typeof code === 'string' && code !== '' ? code : null;
};

/** Ledger variants in item-code order (the order every "first" goes by). */
export function sortedVariants(
  variants: readonly LedgerVariantView[],
): LedgerVariantView[] {
  return [...variants].sort((a, b) => byText(a.supplier_sku, b.supplier_sku));
}

/** Distinct codes of an axis over the variants, in code order. */
export function axisCodes(
  variants: readonly LedgerVariantView[],
  axis: Axis,
): string[] {
  const out = new Set<string>();
  for (const v of variants) {
    const code = codeOf(v, axis);
    if (code !== null) out.add(code);
  }
  return [...out].sort(byText);
}

/** The name a supplier code has in a language; null when no variant names it. */
export function sourceValue(
  variants: readonly LedgerVariantView[],
  axis: Axis,
  code: string,
  lang: string,
): string | null {
  for (const v of sortedVariants(variants)) {
    if (codeOf(v, axis) !== code) continue;
    const all = v.raw.text;
    if (!isObject(all) || !Object.hasOwn(all, lang)) continue;
    const entry = all[lang];
    if (!isObject(entry)) continue;
    const name =
      axis === 'color'
        ? displayName(entry.color_src, OPTION_VALUE_MAX)
        : safeLine(entry.size, OPTION_VALUE_MAX);
    if (name !== null) return name;
  }
  return null;
}

/** `name (code)`, cut so the whole value fits the cap. */
function withCode(name: string, code: string): string {
  const suffix = ` (${code})`;
  const room = Math.max(1, OPTION_VALUE_MAX - suffix.length);
  return `${cutText(name, room).trim()}${suffix}`;
}

export interface OptionValuesResult {
  values: OptionValues;
  /** Codes that got the code appended because their name was taken. */
  duplicates: { color: string[]; size: string[] };
}

/**
 * Gives every colour and size code of the variants its value.
 *
 * `known` are values already assigned (they are kept as they are). A new
 * code gets its name in `lang`, or the code itself when it has no name. Two
 * new codes with the same name both get the code appended ("Blue (05)"); so
 * does a new code whose name is already the value of another code or one of
 * `taken` (values the stored option config holds).
 */
export function buildOptionValues(input: {
  variants: readonly LedgerVariantView[];
  lang: string;
  known?: OptionValues;
  taken?: { color: readonly string[]; size: readonly string[] };
}): OptionValuesResult {
  const values = emptyOptionValues();
  const duplicates: OptionValuesResult['duplicates'] = { color: [], size: [] };
  for (const axis of AXES) {
    const known = input.known?.[axis] ?? emptyMap<string>();
    const used = new Set<string>((input.taken?.[axis] ?? []).map(lower));
    const fresh: { code: string; name: string }[] = [];
    for (const code of axisCodes(input.variants, axis)) {
      if (Object.hasOwn(known, code) && typeof known[code] === 'string') {
        values[axis][code] = known[code];
        used.add(lower(known[code]));
        continue;
      }
      const name =
        sourceValue(input.variants, axis, code, input.lang) ??
        safeLine(code, OPTION_VALUE_MAX) ??
        code;
      fresh.push({ code, name });
    }
    const count = new Map<string, number>();
    for (const f of fresh) {
      count.set(lower(f.name), (count.get(lower(f.name)) ?? 0) + 1);
    }
    for (const f of fresh) {
      let value = f.name;
      if ((count.get(lower(f.name)) ?? 0) > 1 || used.has(lower(value))) {
        value = withCode(f.name, f.code);
        duplicates[axis].push(f.code);
      }
      // A value must be unique inside its option: the last resort is a counter.
      for (let n = 2; used.has(lower(value)) && n < 1000; n += 1) {
        value = withCode(f.name, `${f.code}-${n}`);
      }
      used.add(lower(value));
      values[axis][f.code] = value;
    }
  }
  return { values, duplicates };
}

/** Values of an axis in display order: colours by code, sizes by the size rule. */
export function orderedValues(values: OptionValues, axis: Axis): string[] {
  const entries = Object.entries(values[axis]);
  if (axis === 'color') entries.sort((a, b) => byText(a[0], b[0]));
  else {
    entries.sort((a, b) => compareSizes(a[1], b[1]) || byText(a[0], b[0]));
  }
  const out: string[] = [];
  for (const [, value] of entries) if (!out.includes(value)) out.push(value);
  return out;
}

/** What the import wants in the option config of a product. */
export interface OptionSpec {
  color: {
    name: string;
    values: string[];
    colorMap: Record<string, string>;
    dualColorMap: Record<string, [string, string]>;
    /** Empty unless the run may write supplier image addresses. */
    imageMap: Record<string, string>;
  } | null;
  size: { name: string; values: string[] } | null;
}

/**
 * The option spec of a model: the values in order, a swatch per colour that
 * has a hex code (two tones go to `dualColorMap` as well), and, only when
 * `images` is given, the picture of each colour's first variant.
 */
export function buildOptionSpec(input: {
  variants: readonly LedgerVariantView[];
  values: OptionValues;
  names: { color: string | null; size: string | null };
  images?: { media_host_suffixes: readonly string[] } | null;
}): OptionSpec {
  const sorted = sortedVariants(input.variants);
  let color: OptionSpec['color'] = null;
  if (input.names.color !== null && Object.keys(input.values.color).length) {
    color = {
      name: input.names.color,
      values: orderedValues(input.values, 'color'),
      colorMap: emptyMap<string>(),
      dualColorMap: emptyMap<[string, string]>(),
      imageMap: emptyMap<string>(),
    };
    for (const v of sorted) {
      const code = codeOf(v, 'color');
      if (code === null || !Object.hasOwn(input.values.color, code)) continue;
      const value = input.values.color[code];
      const hex = normalizeHex(v.raw.color_hex);
      if (hex !== null && !Object.hasOwn(color.colorMap, value)) {
        color.colorMap[value] = hex;
        const hex2 = normalizeHex(v.raw.color_hex2);
        if (hex2 !== null && hex2 !== hex) {
          color.dualColorMap[value] = [hex, hex2];
        }
      }
      const image = v.raw.image;
      if (
        input.images &&
        typeof image === 'string' &&
        !Object.hasOwn(color.imageMap, value) &&
        isAllowedMediaUrl(image, input.images.media_host_suffixes)
      ) {
        color.imageMap[value] = image;
      }
    }
  }
  const size =
    input.names.size !== null && Object.keys(input.values.size).length
      ? { name: input.names.size, values: orderedValues(input.values, 'size') }
      : null;
  return { color, size };
}

const stringValues = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

/** The entries of a stored option config (untrusted JSON); [] when unusable. */
export function readOptionConfig(stored: unknown): OptionConfig {
  if (!Array.isArray(stored)) return [];
  return stored.filter(
    (e): e is OptionConfigEntry => isObject(e) && typeof e.name === 'string',
  );
}

/** Values the stored config holds for an option name. */
export function storedValues(stored: unknown, name: string | null): string[] {
  if (name === null) return [];
  const entry = readOptionConfig(stored).find((e) => e.name === name);
  return entry ? stringValues(entry.values) : [];
}

function plainMap(v: unknown): Record<string, unknown> {
  const out = emptyMap<unknown>();
  if (isObject(v)) for (const [k, x] of Object.entries(v)) out[k] = x;
  return out;
}

/**
 * The stored option config with what the import wants merged in.
 *
 * Existing entries, their order, their values and every key the dashboard
 * owns are kept as stored. A wanted value that is missing is appended; a new
 * value gets its swatch; a colour without a picture gets one when the spec
 * carries pictures. Nothing is ever removed. A missing entry is added
 * (colour before size).
 *
 * `changed` is false when the result equals what is stored.
 */
export function mergeOptionConfig(
  stored: unknown,
  spec: OptionSpec,
): { config: OptionConfig; changed: boolean } {
  const config: OptionConfig = readOptionConfig(stored).map((e) => ({ ...e }));

  if (spec.color) {
    const want = spec.color;
    let entry = config.find((e) => e.name === want.name);
    const fresh = !entry;
    if (!entry) {
      entry = { name: want.name, style: OPTION_STYLE_COLOR, values: [] };
      const sizeAt = spec.size
        ? config.findIndex((e) => e.name === spec.size!.name)
        : -1;
      if (sizeAt >= 0) config.splice(sizeAt, 0, entry);
      else config.push(entry);
    }
    const values = Array.isArray(entry.values) ? [...entry.values] : [];
    const added: string[] = [];
    for (const value of want.values) {
      if (values.includes(value)) continue;
      values.push(value);
      added.push(value);
    }
    entry.values = values;
    const maps = [
      ['colorMap', want.colorMap, fresh ? want.values : added],
      ['dualColorMap', want.dualColorMap, fresh ? want.values : added],
      // A picture is added to every colour that has none.
      ['imageMap', want.imageMap, want.values],
    ] as const;
    for (const [key, source, forValues] of maps) {
      const next = plainMap(entry[key]);
      let touched = false;
      for (const value of forValues) {
        if (!Object.hasOwn(source, value) || Object.hasOwn(next, value)) {
          continue;
        }
        next[value] = source[value];
        touched = true;
      }
      if (touched) (entry as Record<string, unknown>)[key] = { ...next };
    }
  }

  if (spec.size) {
    const want = spec.size;
    let entry = config.find((e) => e.name === want.name);
    if (!entry) {
      entry = { name: want.name, style: OPTION_STYLE_SIZE, values: [] };
      config.push(entry);
    }
    const values = Array.isArray(entry.values) ? [...entry.values] : [];
    for (const value of want.values) {
      if (!values.includes(value)) values.push(value);
    }
    entry.values = values;
  }

  return {
    config,
    changed: canonicalJson(stored ?? null) !== canonicalJson(config),
  };
}

/** Keys of an option entry that are maps by value. */
const VALUE_KEYED = [
  'colorMap',
  'dualColorMap',
  'imageMap',
  'swatchMap',
  'valueMeta',
] as const;

/**
 * The config after a rename of value keys (what `renameOptionValues` of the
 * writer leaves behind): `values` and every map keyed by value.
 */
export function renameInConfig(
  stored: unknown,
  renames: readonly OptionRename[],
): OptionConfig {
  const config: OptionConfig = readOptionConfig(stored).map((e) => ({ ...e }));
  for (const rename of renames) {
    const entry = config.find((e) => e.name === rename.option);
    if (!entry) continue;
    const to = (value: string): string =>
      Object.hasOwn(rename.map, value) ? rename.map[value] : value;
    if (Array.isArray(entry.values)) {
      const values: unknown[] = [];
      for (const v of entry.values as unknown[]) {
        const next = typeof v === 'string' ? to(v) : v;
        if (!values.includes(next)) values.push(next);
      }
      entry.values = values as string[];
    }
    for (const key of VALUE_KEYED) {
      if (!isObject(entry[key])) continue;
      const next = emptyMap<unknown>();
      for (const [k, x] of Object.entries(entry[key])) {
        if (!Object.hasOwn(next, to(k))) next[to(k)] = x;
      }
      (entry as Record<string, unknown>)[key] = { ...next };
    }
    if (rename.option_to) entry.name = rename.option_to;
  }
  return config;
}

/**
 * The renames that move a product's option values from the values written
 * before to new ones (a change of the text language). A code whose new value
 * is, or was, the value of another code is left as it is: a rename is
 * executed one value after the other and must never merge two values.
 */
export function planRenames(input: {
  names: { color: string | null; size: string | null };
  before: OptionValues;
  after: OptionValues;
  /** Values the stored config holds, per axis. */
  stored: { color: readonly string[]; size: readonly string[] };
}): { renames: OptionRename[]; values: OptionValues } {
  const renames: OptionRename[] = [];
  const values = emptyOptionValues();
  for (const axis of AXES) {
    const name = input.names[axis];
    const before = input.before[axis];
    for (const [code, value] of Object.entries(before))
      values[axis][code] = value;
    if (name === null) continue;
    const olds = new Set(Object.values(before).map(lower));
    for (const v of input.stored[axis]) olds.add(lower(v));
    const map = emptyMap<string>();
    const news = new Set<string>();
    for (const [code, old] of Object.entries(before)) {
      if (!Object.hasOwn(input.after[axis], code)) continue;
      const next = input.after[axis][code];
      if (next === old) continue;
      const clash =
        (olds.has(lower(next)) && lower(next) !== lower(old)) ||
        news.has(lower(next));
      if (clash) continue;
      news.add(lower(next));
      map[old] = next;
      values[axis][code] = next;
    }
    if (Object.keys(map).length)
      renames.push({ option: name, map: { ...map } });
  }
  return { renames, values };
}
