// M178: the delivery time a customer sees is ONE figure, the handling days of
// the store (merchant policies) plus the transit days of the shipping method.
// Structured data keeps the two apart (handlingTime / transitTime); every
// customer-visible text uses this sum. The web has a copy of this rule in
// src/lib/deliveryDays.ts: keep both identical. Pure module, no imports.

export interface DayRange {
  min: number;
  max: number;
}

function isValidRange(v: unknown): v is DayRange {
  if (typeof v !== 'object' || v === null) return false;
  const { min, max } = v as { min?: unknown; max?: unknown };
  return (
    typeof min === 'number' &&
    typeof max === 'number' &&
    Number.isInteger(min) &&
    Number.isInteger(max) &&
    min >= 0 &&
    min <= max
  );
}

/**
 * Customer-visible total: transit + handling (min+min, max+max).
 * Returns `transit` itself (same reference) when handling is absent or not a
 * valid range (integers, 0 <= min <= max); null when transit is null/undefined.
 */
export function totalDeliveryDays(
  transit: DayRange | null | undefined,
  handling: DayRange | null | undefined,
): DayRange | null {
  if (!transit) return null;
  if (!isValidRange(handling)) return transit;
  return { min: transit.min + handling.min, max: transit.max + handling.max };
}
