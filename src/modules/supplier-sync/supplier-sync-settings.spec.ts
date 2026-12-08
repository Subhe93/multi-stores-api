import { validateStoreAppSettings } from '../../common/store-apps/settings-validators';
import {
  LISTING_UNPAGED_CAP_DEFAULT,
  normalizeSupplierSyncSettings,
  validateSupplierSyncSettings,
} from './supplier-sync-settings';

describe('supplier_sync settings', () => {
  it('reads the cap leniently: anything odd is the default', () => {
    expect(LISTING_UNPAGED_CAP_DEFAULT).toBe(100);
    for (const raw of [
      undefined,
      null,
      'x',
      [],
      {},
      { listing_unpaged_cap: 0 },
      { listing_unpaged_cap: 500 },
      { listing_unpaged_cap: '50' },
      { listing_unpaged_cap: 2.5 },
    ]) {
      expect(normalizeSupplierSyncSettings(raw)).toEqual({
        listing_unpaged_cap: 100,
      });
    }
    expect(normalizeSupplierSyncSettings({ listing_unpaged_cap: 1 })).toEqual({
      listing_unpaged_cap: 1,
    });
    expect(normalizeSupplierSyncSettings({ listing_unpaged_cap: 60 })).toEqual({
      listing_unpaged_cap: 60,
    });
  });

  it('accepts {} and a cap from 1 to 100', () => {
    expect(validateSupplierSyncSettings({})).toEqual({ ok: true, errors: [] });
    expect(validateSupplierSyncSettings({ listing_unpaged_cap: 1 }).ok).toBe(
      true,
    );
    expect(validateSupplierSyncSettings({ listing_unpaged_cap: 100 }).ok).toBe(
      true,
    );
  });

  it('B5: refuses a cap of 0 or 500, a fraction, text and unknown keys', () => {
    for (const cap of [0, 500, 101, -1, 2.5, '50', null]) {
      const r = validateSupplierSyncSettings({ listing_unpaged_cap: cap });
      expect(r.ok).toBe(false);
      expect(r.errors[0]).toContain('listing_unpaged_cap');
    }
    expect(validateSupplierSyncSettings({ other: 1 })).toEqual({
      ok: false,
      errors: ['Unknown setting "other".'],
    });
    expect(validateSupplierSyncSettings([]).ok).toBe(false);
    expect(validateSupplierSyncSettings(null).ok).toBe(false);
  });

  it('is the validator the store-apps write runs for the key', () => {
    expect(validateStoreAppSettings('supplier_sync', {}).length).toBe(0);
    expect(
      validateStoreAppSettings('supplier_sync', { listing_unpaged_cap: 500 })
        .length,
    ).toBeGreaterThan(0);
  });
});
