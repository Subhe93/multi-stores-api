// Settings of the `smart_search` store app (plans/smart-search/PLAN.md),
// kept in StoreApp.settings. Two readers, like the other apps: a lenient
// parse for the runtime (odd values fall back to defaults, never throws) and
// a strict validation for the dashboard write (PUT /stores/my/apps/smart_search
// -> STORE_APP_SETTINGS_INVALID). `suggest` and `min_chars` reach the
// storefront payload (public_settings_keys in the registry); `semantic`
// (stage 2) stays private.

export const SMART_SEARCH_APP_KEY = 'smart_search' as const;

export interface SmartSearchSettings {
  /** Instant suggestions while typing (stage 1c surface; stored from 1a on). */
  suggest: boolean;
  /** Shortest query (characters) the storefront sends for suggestions. */
  min_chars: number;
  /**
   * Stage 2: add "near / related" products from the local embedding layer
   * when the words find nothing or too little. Private (never in the
   * storefront payload). Off by default.
   */
  semantic: boolean;
}

export const SMART_SEARCH_LIMITS = {
  min_chars_min: 2,
  min_chars_max: 5,
} as const;

export const DEFAULT_SMART_SEARCH_SETTINGS: Readonly<SmartSearchSettings> =
  Object.freeze({
    suggest: true,
    min_chars: 2,
    semantic: false,
  });

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isMinChars(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= SMART_SEARCH_LIMITS.min_chars_min &&
    value <= SMART_SEARCH_LIMITS.min_chars_max
  );
}

/** Lenient read: defaults merged, invalid keys replaced by their default. */
export function normalizeSmartSearchSettings(
  raw: unknown,
): SmartSearchSettings {
  const d = DEFAULT_SMART_SEARCH_SETTINGS;
  const r = isRecord(raw) ? raw : {};
  return {
    suggest: typeof r.suggest === 'boolean' ? r.suggest : d.suggest,
    min_chars: isMinChars(r.min_chars) ? r.min_chars : d.min_chars,
    semantic: typeof r.semantic === 'boolean' ? r.semantic : d.semantic,
  };
}

const KNOWN_KEYS: ReadonlySet<string> = new Set(
  Object.keys(DEFAULT_SMART_SEARCH_SETTINGS),
);

/**
 * Strict write validation. Every key is optional, a present known key must
 * be valid, an unknown key is an error.
 */
export function validateSmartSearchSettings(raw: unknown): {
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
  if ('suggest' in raw && typeof raw.suggest !== 'boolean') {
    errors.push('suggest must be true or false.');
  }
  if ('min_chars' in raw && !isMinChars(raw.min_chars)) {
    errors.push(
      `min_chars must be a whole number from ${SMART_SEARCH_LIMITS.min_chars_min} to ${SMART_SEARCH_LIMITS.min_chars_max}.`,
    );
  }
  if ('semantic' in raw && typeof raw.semantic !== 'boolean') {
    errors.push('semantic must be true or false.');
  }
  return { ok: errors.length === 0, errors };
}
