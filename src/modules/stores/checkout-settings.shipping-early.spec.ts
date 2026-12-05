import { BadRequestException } from '@nestjs/common';
import {
  DEFAULT_CHECKOUT_SETTINGS,
  compactCheckoutSettings,
  isDefaultCheckoutSettings,
  normalizeCheckoutSettingsInput,
  publicCheckoutSettings,
  readStoredCheckoutSettings,
  withStoredCheckoutSettings,
} from './checkout-settings';

// "Show shipping early" (`show_shipping_early`): present only as `true`, so a
// store that never used it keeps byte-identical stored JSON and payload.

const BASE = {
  after_add_to_cart: 'stay',
  phone_required: false,
  pay_button_label: null,
  coupon_param: ['coupon'],
  coupon_autoapply: false,
};

describe('show_shipping_early (settings model)', () => {
  it('true is stored as the default object plus the key; false / null remove it', () => {
    expect(
      normalizeCheckoutSettingsInput({ show_shipping_early: true }),
    ).toStrictEqual({ ...BASE, show_shipping_early: true });
    expect(
      normalizeCheckoutSettingsInput({ show_shipping_early: false }),
    ).toBeNull();
    expect(
      normalizeCheckoutSettingsInput({ show_shipping_early: null }),
    ).toBeNull();
    expect(
      normalizeCheckoutSettingsInput({
        phone_required: true,
        show_shipping_early: false,
      }),
    ).toStrictEqual({ ...BASE, phone_required: true });
  });

  it('any other type is a 400', () => {
    for (const bad of ['true', 1, {}, []]) {
      let thrown: unknown;
      try {
        normalizeCheckoutSettingsInput({ show_shipping_early: bad });
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(BadRequestException);
      expect((thrown as BadRequestException).getResponse()).toEqual({
        code: 'STORE_CHECKOUT_SETTINGS_INVALID',
        message: 'show_shipping_early must be a boolean',
      });
    }
  });

  it('read / isDefault / public / compact expose it only as true', () => {
    const on = readStoredCheckoutSettings({ show_shipping_early: true });
    expect(on.show_shipping_early).toBe(true);
    expect(isDefaultCheckoutSettings(on)).toBe(false);
    for (const raw of [
      { show_shipping_early: false },
      { show_shipping_early: 'true' },
      { show_shipping_early: 1 },
      {},
    ]) {
      const off = readStoredCheckoutSettings(raw);
      expect('show_shipping_early' in off).toBe(false);
      expect(off).toStrictEqual({ ...DEFAULT_CHECKOUT_SETTINGS });
      expect(publicCheckoutSettings(raw)).toBeUndefined();
    }
    expect(publicCheckoutSettings({ show_shipping_early: true })).toStrictEqual(
      { ...BASE, show_shipping_early: true },
    );
    expect(
      compactCheckoutSettings({
        ...DEFAULT_CHECKOUT_SETTINGS,
        show_shipping_early: false,
      }),
    ).toStrictEqual(BASE);
  });

  it('the DEFAULT object does not have the key', () => {
    expect('show_shipping_early' in DEFAULT_CHECKOUT_SETTINGS).toBe(false);
  });

  it('is carried when omitted; an explicit false clears it', () => {
    const stored = { ...BASE, show_shipping_early: true };
    expect(
      withStoredCheckoutSettings({ phone_required: true }, stored),
    ).toEqual({ phone_required: true, show_shipping_early: true });
    const off = { show_shipping_early: false };
    expect(withStoredCheckoutSettings(off, stored)).toBe(off);
    expect(
      normalizeCheckoutSettingsInput(withStoredCheckoutSettings(off, stored)),
    ).toBeNull();
  });

  it('a store without the key gets the very same body back', () => {
    const body = { phone_required: true };
    expect(withStoredCheckoutSettings(body, null)).toBe(body);
    expect(withStoredCheckoutSettings(body, { ...BASE })).toBe(body);
  });
});
