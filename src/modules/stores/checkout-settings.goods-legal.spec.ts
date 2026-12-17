import { BadRequestException } from '@nestjs/common';
import {
  DEFAULT_CHECKOUT_SETTINGS,
  EXTERNAL_RETURN_KEYS,
  changedExternalFields,
  compactCheckoutSettings,
  isDefaultCheckoutSettings,
  normalizeCheckoutSettingsInput,
  publicCheckoutSettings,
  readStoredCheckoutSettings,
  withStoredCheckoutSettings,
} from './checkout-settings';

// Look of the focused product page (`focus_product_layout`, an external-site
// key) and the terms line at checkout (`checkout_legal_links`, independent of
// the site). Both exist only when set, so a store that never used them keeps
// byte-identical stored JSON and public payload.

const SITE = 'https://example.se/';
const BASE = {
  after_add_to_cart: 'stay',
  phone_required: false,
  pay_button_label: null,
  coupon_param: ['coupon'],
  coupon_autoapply: false,
};
const SITE_BLOCK = {
  ...BASE,
  external_site_url: SITE,
  return_url: null,
  return_mode: 'button',
  back_label: null,
};

function expectInvalid(body: unknown, message: string) {
  let thrown: unknown;
  try {
    normalizeCheckoutSettingsInput(body);
  } catch (err) {
    thrown = err;
  }
  expect(thrown).toBeInstanceOf(BadRequestException);
  expect((thrown as BadRequestException).getResponse()).toEqual({
    code: 'STORE_CHECKOUT_SETTINGS_INVALID',
    message,
  });
}

it('the DEFAULT object has neither key', () => {
  expect('focus_product_layout' in DEFAULT_CHECKOUT_SETTINGS).toBe(false);
  expect('checkout_legal_links' in DEFAULT_CHECKOUT_SETTINGS).toBe(false);
});

describe('focus_product_layout', () => {
  const stored = { ...SITE_BLOCK, focus_product_layout: 'goods' };

  it('stores goods next to a site; booking / null are accepted and not stored', () => {
    expect(
      normalizeCheckoutSettingsInput({
        external_site_url: SITE,
        focus_product_layout: 'goods',
      }),
    ).toStrictEqual(stored);
    for (const value of ['booking', null, undefined])
      expect(
        normalizeCheckoutSettingsInput({
          external_site_url: SITE,
          focus_product_layout: value,
        }),
      ).toStrictEqual(SITE_BLOCK);
  });

  it('any other value is a 400', () => {
    for (const bad of ['shop', 'GOODS', '', true, 1, {}, []])
      expectInvalid(
        { external_site_url: SITE, focus_product_layout: bad },
        'focus_product_layout must be booking or goods',
      );
  });

  it('without a site it is dropped (write, read and public)', () => {
    const raw = { focus_product_layout: 'goods' };
    expect(normalizeCheckoutSettingsInput(raw)).toBeNull();
    expect(readStoredCheckoutSettings(raw)).toStrictEqual({
      ...DEFAULT_CHECKOUT_SETTINGS,
    });
    expect(publicCheckoutSettings(raw)).toBeUndefined();
  });

  it('read / public expose only the exact value goods', () => {
    expect(publicCheckoutSettings(stored)).toStrictEqual(stored);
    for (const value of ['booking', 'x', true, null])
      expect(
        publicCheckoutSettings({ ...SITE_BLOCK, focus_product_layout: value }),
      ).toStrictEqual(SITE_BLOCK);
  });

  it('is kept when omitted, removed by booking / null, cleared with the site', () => {
    expect(EXTERNAL_RETURN_KEYS).toContain('focus_product_layout');
    const save = (body: unknown) =>
      normalizeCheckoutSettingsInput(withStoredCheckoutSettings(body, stored));
    expect(save({ phone_required: true })).toStrictEqual({
      ...stored,
      phone_required: true,
    });
    expect(save({ external_focus: false })).toStrictEqual(stored);
    for (const value of ['booking', null])
      expect(save({ focus_product_layout: value })).toStrictEqual(SITE_BLOCK);
    for (const site of [null, ''])
      expect(save({ external_site_url: site })).toBeNull();
    expect(save(null)).toBeNull();
  });

  it('a site without the key carries no new key', () => {
    const carried = withStoredCheckoutSettings(
      { phone_required: true },
      SITE_BLOCK,
    );
    expect(carried).not.toHaveProperty('focus_product_layout');
  });
});

describe('checkout_legal_links', () => {
  const stored = { ...BASE, checkout_legal_links: true };

  it('true is stored, with or without a site; false / null remove it', () => {
    expect(
      normalizeCheckoutSettingsInput({ checkout_legal_links: true }),
    ).toStrictEqual(stored);
    expect(
      normalizeCheckoutSettingsInput({
        external_site_url: SITE,
        checkout_legal_links: true,
      }),
    ).toStrictEqual({ ...SITE_BLOCK, checkout_legal_links: true });
    for (const value of [false, null, undefined])
      expect(
        normalizeCheckoutSettingsInput({ checkout_legal_links: value }),
      ).toBeNull();
  });

  it('any other type is a 400', () => {
    for (const bad of ['true', 1, {}, []])
      expectInvalid(
        { checkout_legal_links: bad },
        'checkout_legal_links must be a boolean',
      );
  });

  it('read / isDefault / public / compact expose it only as true', () => {
    const on = readStoredCheckoutSettings(stored);
    expect(on.checkout_legal_links).toBe(true);
    expect(isDefaultCheckoutSettings(on)).toBe(false);
    expect(publicCheckoutSettings(stored)).toStrictEqual(stored);
    for (const value of [false, 'true', 1, null]) {
      const raw = { checkout_legal_links: value };
      expect(readStoredCheckoutSettings(raw)).toStrictEqual({
        ...DEFAULT_CHECKOUT_SETTINGS,
      });
      expect(publicCheckoutSettings(raw)).toBeUndefined();
    }
    expect(
      compactCheckoutSettings({
        ...DEFAULT_CHECKOUT_SETTINGS,
        checkout_legal_links: false,
      }),
    ).toStrictEqual(BASE);
  });

  it('is kept when omitted, also when the site is cleared; false turns it off', () => {
    const withSite = { ...SITE_BLOCK, checkout_legal_links: true };
    expect(
      normalizeCheckoutSettingsInput(
        withStoredCheckoutSettings({ external_site_url: null }, withSite),
      ),
    ).toStrictEqual(stored);
    const off = { checkout_legal_links: false };
    expect(withStoredCheckoutSettings(off, stored)).toBe(off);
    expect(withStoredCheckoutSettings(null, stored)).toBeNull();
  });
});

it('a store without the keys gets the very same body back', () => {
  const body = { phone_required: true };
  expect(withStoredCheckoutSettings(body, null)).toBe(body);
  expect(withStoredCheckoutSettings(body, { ...BASE })).toBe(body);
});

it('neither key is an audited external URL change', () => {
  expect(
    changedExternalFields(
      readStoredCheckoutSettings(SITE_BLOCK),
      readStoredCheckoutSettings({
        ...SITE_BLOCK,
        focus_product_layout: 'goods',
        checkout_legal_links: true,
      }),
    ),
  ).toEqual([]);
});
