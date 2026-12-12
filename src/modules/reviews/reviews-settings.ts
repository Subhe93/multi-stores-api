// Settings of the `reviews` store app (M171, M183), kept in StoreApp.settings.
// Two readers, like the other apps: a lenient parse for the runtime (odd
// values fall back to the default, never throws) and a strict validation for
// the dashboard write (PUT /stores/my/apps/reviews -> STORE_APP_SETTINGS_INVALID).
// Every key is optional on write; the write replaces the whole object, so the
// dashboard always sends all four keys.

export const REVIEW_REQUEST_DELAY_MIN = 1;
export const REVIEW_REQUEST_DELAY_MAX = 60;
export const REVIEW_REQUEST_DELAY_DEFAULT = 7;

export interface ReviewsSettings {
  /** Publish a submitted review at once instead of waiting for moderation. */
  auto_publish: boolean;
  /** M183: email the buyer a review request after delivery (default off). */
  request_email: boolean;
  /** M183: days after delivery before the request goes out (1..60). */
  request_delay_days: number;
  /** M183: email the owner about new PENDING reviews (default on). */
  notify_owner: boolean;
}

export const DEFAULT_REVIEWS_SETTINGS: Readonly<ReviewsSettings> =
  Object.freeze({
    auto_publish: false,
    request_email: false,
    request_delay_days: REVIEW_REQUEST_DELAY_DEFAULT,
    notify_owner: true,
  });

const KNOWN_KEYS = new Set<string>([
  'auto_publish',
  'request_email',
  'request_delay_days',
  'notify_owner',
]);

const BOOLEAN_KEYS = ['auto_publish', 'request_email', 'notify_owner'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isValidDelay(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= REVIEW_REQUEST_DELAY_MIN &&
    value <= REVIEW_REQUEST_DELAY_MAX
  );
}

/**
 * Lenient read: only `true` switches auto publish / request email on, only
 * `false` switches the owner notification off, and a delay that is not an
 * integer 1..60 reads as the default.
 */
export function normalizeReviewsSettings(raw: unknown): ReviewsSettings {
  const r = isRecord(raw) ? raw : {};
  return {
    auto_publish: r.auto_publish === true,
    request_email: r.request_email === true,
    request_delay_days: isValidDelay(r.request_delay_days)
      ? r.request_delay_days
      : REVIEW_REQUEST_DELAY_DEFAULT,
    notify_owner: r.notify_owner !== false,
  };
}

/** Strict validation of a settings write: known keys, exact types. */
export function validateReviewsSettings(raw: unknown): {
  ok: boolean;
  errors: string[];
} {
  if (!isRecord(raw)) {
    return { ok: false, errors: ['settings must be an object.'] };
  }
  const errors: string[] = [];
  for (const key of Object.keys(raw)) {
    if (!KNOWN_KEYS.has(key)) errors.push(`Unknown setting "${key}".`);
  }
  for (const key of BOOLEAN_KEYS) {
    if (key in raw && typeof raw[key] !== 'boolean') {
      errors.push(`${key} must be true or false.`);
    }
  }
  if ('request_delay_days' in raw && !isValidDelay(raw.request_delay_days)) {
    errors.push(
      `request_delay_days must be a whole number from ${REVIEW_REQUEST_DELAY_MIN} to ${REVIEW_REQUEST_DELAY_MAX}.`,
    );
  }
  return { ok: errors.length === 0, errors };
}
