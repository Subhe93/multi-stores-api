import {
  DEFAULT_REVIEWS_SETTINGS,
  normalizeReviewsSettings,
  validateReviewsSettings,
} from './reviews-settings';
import { validateStoreAppSettings } from '../../common/store-apps/settings-validators';
import {
  STORE_APPS,
  STORE_APP_KEYS,
  isStoreAppKey,
} from '../../common/store-apps/store-apps.registry';
import { buildStorefrontApps } from '../store-apps/storefront-apps';

describe('reviews app settings', () => {
  it('accepts {} and { auto_publish: boolean }', () => {
    expect(validateReviewsSettings({})).toEqual({ ok: true, errors: [] });
    expect(validateReviewsSettings({ auto_publish: true }).ok).toBe(true);
    expect(validateReviewsSettings({ auto_publish: false }).ok).toBe(true);
  });

  it.each([
    [{ auto_publish: 'yes' }],
    [{ auto_publish: 1 }],
    [{ auto_publish: null }],
    [{ auto_publish: true, extra: 1 }],
    [{ moderation: false }],
    [null],
    [[]],
    ['on'],
    [undefined],
  ])('rejects %p', (raw) => {
    const res = validateReviewsSettings(raw);
    expect(res.ok).toBe(false);
    expect(res.errors.length).toBeGreaterThan(0);
  });

  it('is the registered validator of the app', () => {
    expect(validateStoreAppSettings('reviews', { auto_publish: true })).toEqual(
      [],
    );
    expect(
      validateStoreAppSettings('reviews', { auto_publish: 'x' }),
    ).toHaveLength(1);
    expect(validateStoreAppSettings('reviews', { other: 1 })).toHaveLength(1);
  });

  it('lenient read: moderation first unless auto_publish is exactly true', () => {
    const defaults = {
      auto_publish: false,
      request_email: false,
      request_delay_days: 7,
      notify_owner: true,
    };
    expect(DEFAULT_REVIEWS_SETTINGS).toEqual(defaults);
    expect(normalizeReviewsSettings(null)).toEqual(defaults);
    expect(normalizeReviewsSettings({})).toEqual(defaults);
    expect(normalizeReviewsSettings({ auto_publish: 'true' })).toEqual(
      defaults,
    );
    expect(normalizeReviewsSettings({ auto_publish: true })).toEqual({
      ...defaults,
      auto_publish: true,
    });
  });

  it('lenient read (M183): request email only when exactly true, notify owner unless exactly false', () => {
    expect(
      normalizeReviewsSettings({ request_email: 'true' }).request_email,
    ).toBe(false);
    expect(
      normalizeReviewsSettings({ request_email: true }).request_email,
    ).toBe(true);
    expect(normalizeReviewsSettings({}).notify_owner).toBe(true);
    expect(normalizeReviewsSettings({ notify_owner: 0 }).notify_owner).toBe(
      true,
    );
    expect(normalizeReviewsSettings({ notify_owner: false }).notify_owner).toBe(
      false,
    );
  });

  it.each([['7'], [0], [61], [7.5], [null], [-3]])(
    'lenient read (M183): delay %p falls back to 7',
    (delay) => {
      expect(
        normalizeReviewsSettings({ request_delay_days: delay })
          .request_delay_days,
      ).toBe(7);
    },
  );

  it('lenient read (M183): delay 1..60 is kept', () => {
    expect(
      normalizeReviewsSettings({ request_delay_days: 1 }).request_delay_days,
    ).toBe(1);
    expect(
      normalizeReviewsSettings({ request_delay_days: 60 }).request_delay_days,
    ).toBe(60);
  });

  it('strict write (M183): each key alone and all four together are valid', () => {
    for (const body of [
      { request_email: true },
      { request_email: false },
      { notify_owner: false },
      { request_delay_days: 1 },
      { request_delay_days: 60 },
      {
        auto_publish: false,
        request_email: true,
        request_delay_days: 14,
        notify_owner: true,
      },
    ]) {
      expect([body, validateReviewsSettings(body).ok]).toEqual([body, true]);
    }
  });

  it.each([
    [{ request_delay_days: 0 }],
    [{ request_delay_days: 61 }],
    [{ request_delay_days: 7.5 }],
    [{ request_delay_days: '7' }],
    [{ request_delay_days: null }],
    [{ request_email: 'yes' }],
    [{ request_email: null }],
    [{ notify_owner: 1 }],
    [{ notify_owner: true, unknown_key: true }],
  ])('strict write (M183): rejects %p', (raw) => {
    expect(validateReviewsSettings(raw).ok).toBe(false);
  });
});

describe('reviews app registration', () => {
  it('is a registry key for every store type, without dependencies', () => {
    expect(STORE_APP_KEYS).toContain('reviews');
    expect(isStoreAppKey('reviews')).toBe(true);
    expect(STORE_APPS.reviews).toEqual({
      key: 'reviews',
      name_key: 'reviews.name',
      description_key: 'reviews.description',
      requires_independent: false,
      depends_on: [],
      expose_settings_to_storefront: false,
    });
  });

  it('storefront payload: apps.reviews = { enabled: true }, never the settings', () => {
    const row = {
      app_key: 'reviews',
      available: true,
      enabled: true,
      settings: { auto_publish: true },
    };
    expect(buildStorefrontApps([row])).toEqual({ reviews: { enabled: true } });
  });

  it('storefront payload: nothing while the app is off (byte-identical store payload)', () => {
    const base = { app_key: 'reviews', settings: { auto_publish: true } };
    expect(
      buildStorefrontApps([{ ...base, available: true, enabled: false }]),
    ).toEqual({});
    expect(
      buildStorefrontApps([{ ...base, available: false, enabled: true }]),
    ).toEqual({});
    expect(buildStorefrontApps([])).toEqual({});
  });
});
