import {
  optionNameLabel,
  optionValueLabel,
  type VariantOptionLabels,
} from '../../common/catalog/variant-option-labels';

// "Single unit only" filter of the feeds app. Some stores model the pack
// quantity as a variant option ("1 produkt / 2 produkter / 3 produkter").
// Listed per variant, the 2- and 3-packs reach Google as separate items and
// get compared with competitors' single-piece prices. The merchant names the
// options that mean pack quantity (settings.single_unit_options) and the
// feed then lists only the variants of the smallest quantity.
//
// Deliberately no auto-detection: "1 Inskription / 2 Inskriptioner" also
// starts with a number but is one necklace with several names.
//
// Pure (no Prisma / Nest).

export interface SingleUnitVariant {
  id: string;
  /** ProductVariant.options: `{ "<option name>": "<value>" }`. */
  options: unknown;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const fold = (s: string) => s.trim().toLowerCase();

/** The integer a value starts with ("2 flaskor" -> 2), else null. */
export function leadingInteger(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value !== 'string') return null;
  const m = /^\s*(\d{1,9})/.exec(value);
  return m ? Number(m[1]) : null;
}

/**
 * The option keys of these variants that are configured as pack quantity:
 * the stored key, or its label in the feed locale, equals a configured name
 * (trimmed, case-insensitive). In first-seen order.
 */
export function singleUnitKeys(
  variants: readonly SingleUnitVariant[],
  names: readonly string[],
  labels?: VariantOptionLabels | null,
): string[] {
  const wanted = new Set(names.map(fold).filter(Boolean));
  if (wanted.size === 0) return [];
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const v of variants) {
    if (!isPlainObject(v.options)) continue;
    for (const key of Object.keys(v.options)) {
      if (seen.has(key)) continue;
      seen.add(key);
      if (
        wanted.has(fold(key)) ||
        wanted.has(fold(optionNameLabel(labels, key)))
      ) {
        keys.push(key);
      }
    }
  }
  return keys;
}

/**
 * Ids of the variants to leave out of the feed as multi-packs.
 *
 * Per matching option key: the quantity of a variant is the leading integer
 * of its value (the stored value, else its label in the feed locale). Only
 * the variants of the smallest quantity stay. Rules that keep items:
 *  - no configured name, or no matching key on the product: nothing dropped;
 *  - no value of the key parses to a number: nothing dropped for that key;
 *  - a variant that does not carry the key at all is never dropped by it.
 * A variant that carries the key with a value without a number IS dropped
 * once another variant gives a number (it is not the single piece). At least
 * one variant always stays, since the smallest quantity is held by one.
 */
export function multiPackVariantIds(
  variants: readonly SingleUnitVariant[],
  names: readonly string[],
  labels?: VariantOptionLabels | null,
): Set<string> {
  const dropped = new Set<string>();
  if (names.length === 0 || variants.length < 2) return dropped;
  const keys = singleUnitKeys(variants, names, labels);
  if (keys.length === 0) return dropped;
  let alive = variants.slice();
  for (const key of keys) {
    // undefined = the variant has no such option; null = no number in it.
    const quantities = alive.map((v) => {
      if (!isPlainObject(v.options) || !Object.hasOwn(v.options, key)) {
        return undefined;
      }
      const raw = v.options[key];
      if (raw === null || raw === undefined) return undefined;
      const own = leadingInteger(raw);
      if (own !== null || typeof raw !== 'string') return own;
      return leadingInteger(optionValueLabel(labels, key, raw));
    });
    const numbers = quantities.filter(
      (q): q is number => typeof q === 'number',
    );
    if (numbers.length === 0) continue;
    const smallest = Math.min(...numbers);
    alive = alive.filter((v, i) => {
      const q = quantities[i];
      if (q === undefined || q === smallest) return true;
      dropped.add(v.id);
      return false;
    });
  }
  return dropped;
}
