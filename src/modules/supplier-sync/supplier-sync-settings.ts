// Settings of the `supplier_sync` store app, kept in StoreApp.settings. Two
// readers, like the other apps: a lenient parse for the runtime (odd values
// fall back to the default, never throws) and a strict validation for the
// write. Only a platform admin writes them; the owner's generic app-settings
// write is refused for this app (ADMIN_ONLY_SETTINGS_APPS).

/** Highest cap an admin may set (the list `limit` maximum, LIST_LIMIT_MAX). */
export const LISTING_UNPAGED_CAP_MAX = 100;
/** Cap of the unpaged product list when the setting is absent. */
export const LISTING_UNPAGED_CAP_DEFAULT = 100;

export interface SupplierSyncSettings {
  /**
   * Most products the unpaged product list (no `page`, no `limit`) of the
   * store answers. 1..LISTING_UNPAGED_CAP_MAX.
   *
   * Scope: only a request without both parameters. A request that names a
   * `limit` (every storefront request does, at most LIST_LIMIT_MAX) is not
   * reduced by a lower cap. No route writes the setting yet: until the
   * admin action exists the default applies (or a row edit, see the
   * deploy run-book).
   */
  listing_unpaged_cap: number;
}

const KNOWN_KEYS = new Set<string>(['listing_unpaged_cap']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const isCap = (v: unknown): v is number =>
  typeof v === 'number' &&
  Number.isInteger(v) &&
  v >= 1 &&
  v <= LISTING_UNPAGED_CAP_MAX;

/** Lenient read: anything but a valid cap is the default. */
export function normalizeSupplierSyncSettings(
  raw: unknown,
): SupplierSyncSettings {
  const r = isRecord(raw) ? raw : {};
  return {
    listing_unpaged_cap: isCap(r.listing_unpaged_cap)
      ? r.listing_unpaged_cap
      : LISTING_UNPAGED_CAP_DEFAULT,
  };
}

/** Strict validation of a settings write: `{}` or a valid cap, nothing else. */
export function validateSupplierSyncSettings(raw: unknown): {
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
  if ('listing_unpaged_cap' in raw && !isCap(raw.listing_unpaged_cap)) {
    errors.push(
      `listing_unpaged_cap must be a whole number from 1 to ${LISTING_UNPAGED_CAP_MAX}.`,
    );
  }
  return { ok: errors.length === 0, errors };
}
