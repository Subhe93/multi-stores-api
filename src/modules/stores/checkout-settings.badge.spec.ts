import {
  normalizeCheckoutSettingsInput,
  publicCheckoutSettings,
  withStoredCheckoutSettings,
} from './checkout-settings';

// Kustom checkout heading logo (`checkout_badge`): Klarna is the default and
// never stored; `swish` and `none` are stored and served only when chosen.

describe('checkout_badge', () => {
  it('stores swish and none, drops klarna and missing values', () => {
    expect(
      normalizeCheckoutSettingsInput({ checkout_badge: 'swish' }),
    ).toMatchObject({ checkout_badge: 'swish' });
    expect(
      normalizeCheckoutSettingsInput({ checkout_badge: 'none' }),
    ).toMatchObject({ checkout_badge: 'none' });
    // Default values store nothing at all (null) or no badge key.
    for (const body of [
      { checkout_badge: 'klarna' },
      { checkout_badge: null },
      {},
    ]) {
      expect(
        normalizeCheckoutSettingsInput(body)?.checkout_badge,
      ).toBeUndefined();
    }
  });

  it('rejects any other value', () => {
    expect(() =>
      normalizeCheckoutSettingsInput({ checkout_badge: 'paypal' }),
    ).toThrow();
    expect(() =>
      normalizeCheckoutSettingsInput({ checkout_badge: true }),
    ).toThrow();
  });

  it('reaches the storefront only when not the default', () => {
    expect(publicCheckoutSettings({ checkout_badge: 'swish' })).toMatchObject({
      checkout_badge: 'swish',
    });
    // Default (or a hand-edited unknown value): no checkout block at all.
    expect(
      publicCheckoutSettings({ checkout_badge: 'klarna' }),
    ).toBeUndefined();
    expect(publicCheckoutSettings({ checkout_badge: 'x' })).toBeUndefined();
  });

  it('a body that omits the key keeps the stored choice; an explicit value replaces it', () => {
    const stored = { checkout_badge: 'none' };
    expect(
      withStoredCheckoutSettings({ phone_required: true }, stored),
    ).toMatchObject({ checkout_badge: 'none' });
    expect(
      withStoredCheckoutSettings({ checkout_badge: 'klarna' }, stored),
    ).toEqual({ checkout_badge: 'klarna' });
    expect(withStoredCheckoutSettings({ phone_required: true }, null)).toEqual({
      phone_required: true,
    });
  });

  it('checkout_note: one line per locale, up to 140 characters, kept when omitted', () => {
    const line = 'Betala med kort eller delbetala med Resurs Bank.';
    expect(
      normalizeCheckoutSettingsInput({
        checkout_note: { sv: ` ${line} `, en: '' },
      }),
    ).toMatchObject({ checkout_note: { sv: line } });
    expect(() =>
      normalizeCheckoutSettingsInput({
        checkout_note: { sv: 'x'.repeat(141) },
      }),
    ).toThrow();
    expect(
      publicCheckoutSettings({ checkout_note: { sv: line } }),
    ).toMatchObject({
      checkout_note: { sv: line },
    });
    expect(
      withStoredCheckoutSettings(
        { phone_required: true },
        { checkout_note: { sv: line } },
      ),
    ).toMatchObject({ checkout_note: { sv: line } });
  });
});
