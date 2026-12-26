import { validateStoreAppSettings } from '../../common/store-apps/settings-validators';
import {
  STORE_APP_KEYS,
  STORE_APPS,
  storeAppDependents,
} from '../../common/store-apps/store-apps.registry';
import { SMART_SEARCH_APP_KEY as PORT_APP_KEY } from '../../common/ports/product-search.port';
import { buildStorefrontApps } from '../store-apps/storefront-apps';
import {
  DEFAULT_SMART_SEARCH_SETTINGS,
  normalizeSmartSearchSettings,
  SMART_SEARCH_APP_KEY,
  validateSmartSearchSettings,
} from './smart-search-settings';

describe('smart_search registry entry', () => {
  it('is an app for any store type that exposes two settings only', () => {
    expect(SMART_SEARCH_APP_KEY).toBe('smart_search');
    expect(PORT_APP_KEY).toBe('smart_search');
    expect(STORE_APP_KEYS).toContain('smart_search');
    expect(STORE_APP_KEYS[STORE_APP_KEYS.indexOf('blog') + 1]).toBe(
      'smart_search',
    );
    expect(STORE_APPS.smart_search).toEqual({
      key: 'smart_search',
      name_key: 'smart_search.name',
      description_key: 'smart_search.description',
      requires_independent: false,
      depends_on: [],
      expose_settings_to_storefront: true,
      public_settings_keys: ['suggest', 'min_chars'],
    });
    expect(storeAppDependents('smart_search')).toEqual([]);
  });

  it('reaches the storefront payload only when available and enabled', () => {
    const row = (available: boolean, enabled: boolean) => ({
      app_key: 'smart_search',
      available,
      enabled,
      settings: { suggest: false, min_chars: 3, private_note: 'x' },
      enabled_at: null,
    });
    expect(buildStorefrontApps([row(true, true)])).toEqual({
      smart_search: {
        enabled: true,
        settings: { suggest: false, min_chars: 3 },
      },
    });
    expect(buildStorefrontApps([row(true, false)])).toEqual({});
    expect(buildStorefrontApps([row(false, true)])).toEqual({});
    expect(buildStorefrontApps([])).toEqual({});
  });
});

describe('smart_search settings', () => {
  it('normalises leniently', () => {
    expect(normalizeSmartSearchSettings(null)).toEqual(
      DEFAULT_SMART_SEARCH_SETTINGS,
    );
    expect(
      normalizeSmartSearchSettings({ suggest: 'no', min_chars: 9 }),
    ).toEqual({ suggest: true, min_chars: 2 });
    expect(
      normalizeSmartSearchSettings({ suggest: false, min_chars: 4 }),
    ).toEqual({ suggest: false, min_chars: 4 });
  });

  it('validates strictly', () => {
    expect(validateSmartSearchSettings({})).toEqual({ ok: true, errors: [] });
    expect(
      validateSmartSearchSettings({ suggest: true, min_chars: 5 }).ok,
    ).toBe(true);
    expect(validateSmartSearchSettings([]).ok).toBe(false);
    expect(validateSmartSearchSettings({ suggest: 1 }).errors).toEqual([
      'suggest must be true or false.',
    ]);
    for (const bad of [1, 6, 2.5, '3', null]) {
      expect(validateSmartSearchSettings({ min_chars: bad }).ok).toBe(false);
    }
    expect(validateSmartSearchSettings({ other: 1 }).errors).toEqual([
      'Unknown setting "other".',
    ]);
  });

  it('is the validator of the store-apps write', () => {
    expect(validateStoreAppSettings('smart_search', { min_chars: 3 })).toEqual(
      [],
    );
    expect(
      validateStoreAppSettings('smart_search', { min_chars: 99 }),
    ).toHaveLength(1);
  });
});
