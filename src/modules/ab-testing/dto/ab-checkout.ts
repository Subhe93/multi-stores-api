import {
  AB_MAX_CHECKOUT_EXPERIMENTS,
  AB_VID_RE,
} from '@multi-stores/core/ab-testing';

/**
 * DTO transform of the optional `ab` field: anything that is not a plain
 * object (a string, an array, a number) becomes undefined BEFORE validation.
 * An analytics field must never be able to fail a checkout with a 400.
 */
export function abCheckoutBodyValue({ value }: { value: unknown }): unknown {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value
    : undefined;
}

/** The cleaned `ab` field of a checkout body. */
export interface AbCheckout {
  vid: string;
  experiments: string[];
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Lenient read of the optional `ab` field of a checkout body
 * (`{ vid, experiments }`). Anything malformed is dropped, never an error: a
 * wrong visitor id answers null, ids that are not UUIDs are skipped, the
 * list is deduplicated and cut to AB_MAX_CHECKOUT_EXPERIMENTS. Null means
 * "nothing to attribute". The checkout itself never depends on the answer.
 */
export function cleanAbCheckout(raw: unknown): AbCheckout | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.vid !== 'string' || !AB_VID_RE.test(r.vid)) return null;
  if (!Array.isArray(r.experiments)) return null;
  const experiments: string[] = [];
  // Bounded scan: a huge list costs nothing beyond its first entries.
  for (const id of r.experiments.slice(0, 100)) {
    if (typeof id !== 'string' || !UUID_RE.test(id)) continue;
    const lower = id.toLowerCase();
    if (!experiments.includes(lower)) experiments.push(lower);
    if (experiments.length >= AB_MAX_CHECKOUT_EXPERIMENTS) break;
  }
  return experiments.length ? { vid: r.vid, experiments } : null;
}
