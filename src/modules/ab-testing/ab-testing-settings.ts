// Settings of the `ab_testing` store app (M181), kept in StoreApp.settings.
// Two readers, like the other apps: a lenient parse for the runtime (odd
// values fall back to the default, never throws) and a strict validation for
// the write. Only a platform admin writes them
// (PUT /admin/ab-testing/stores/:storeId/settings); the owner's generic
// app-settings write is refused for this app.

export interface AbTestingSettings {
  /**
   * When true, only visitors with a stored analytics consent get a visitor
   * id, are split and are counted; everyone else sees variant A.
   */
  require_consent: boolean;
}

export const DEFAULT_AB_TESTING_SETTINGS: Readonly<AbTestingSettings> =
  Object.freeze({ require_consent: false });

const KNOWN_KEYS = new Set<string>(['require_consent']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Lenient read: anything but `require_consent: true` is "no consent needed". */
export function normalizeAbTestingSettings(raw: unknown): AbTestingSettings {
  const r = isRecord(raw) ? raw : {};
  return { require_consent: r.require_consent === true };
}

/** Strict validation of a settings write: only `require_consent`, a boolean. */
export function validateAbTestingSettings(raw: unknown): {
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
  if ('require_consent' in raw && typeof raw.require_consent !== 'boolean') {
    errors.push('require_consent must be true or false.');
  }
  return { ok: errors.length === 0, errors };
}
