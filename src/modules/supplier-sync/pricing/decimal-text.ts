// Decimal TEXT to scaled integers and back, for the pure pricing files of
// this folder (rule set, planner, guards, margin check). No float is ever
// used on money: every comparison is made on BigInt values of a fixed scale.
//
// Nothing here logs, and no error text carries an amount.

const UNSIGNED = /^(0|[1-9][0-9]{0,11})(?:\.([0-9]{1,12}))?$/;

/**
 * Canonical decimal text ("2", "11.05") to an integer of 1/10^places. Null
 * for anything else: not a string, a sign, an exponent, spaces, leading
 * zeros, a bare dot, or more significant places than `places`. Trailing
 * zeros of the fraction are not significant ("3.4000" has one place).
 */
export function toScaled(text: unknown, places: number): bigint | null {
  if (typeof text !== 'string') return null;
  const m = UNSIGNED.exec(text);
  if (!m) return null;
  const frac = (m[2] ?? '').replace(/0+$/, '');
  if (frac.length > places) return null;
  return BigInt(m[1] + frac.padEnd(places, '0'));
}

/** As `toScaled`, with an optional leading minus. */
export function toSignedScaled(text: unknown, places: number): bigint | null {
  if (typeof text !== 'string') return null;
  const negative = text.startsWith('-');
  const abs = toScaled(negative ? text.slice(1) : text, places);
  if (abs === null) return null;
  return negative ? -abs : abs;
}

/** An integer of 1/10^places to text with exactly `places` places; never "-0.00". */
export function formatScaled(value: bigint, places = 2): string {
  const negative = value < 0n;
  const digits = (negative ? -value : value)
    .toString()
    .padStart(places + 1, '0');
  if (places === 0) return `${negative ? '-' : ''}${digits}`;
  const cut = digits.length - places;
  return `${negative ? '-' : ''}${digits.slice(0, cut)}.${digits.slice(cut)}`;
}

/**
 * The shortest text of a decimal: no trailing zeros, no trailing dot
 * ("2.5000" -> "2.5", "1.00" -> "1"). Null when the text is not a decimal of
 * at most `places` significant places.
 */
export function canonicalDecimal(text: unknown, places: number): string | null {
  if (toScaled(text, places) === null) return null;
  const [int, frac = ''] = (text as string).split('.');
  const kept = frac.replace(/0+$/, '');
  return kept ? `${int}.${kept}` : int;
}

/**
 * round(numerator x 10^places / denominator), half away from zero, as text
 * with `places` places. The denominator must be positive.
 */
export function ratioText(
  numerator: bigint,
  denominator: bigint,
  places = 2,
): string {
  const negative = numerator < 0n;
  const scaled = (negative ? -numerator : numerator) * 10n ** BigInt(places);
  const rounded = (2n * scaled + denominator) / (2n * denominator);
  return formatScaled(negative ? -rounded : rounded, places);
}
