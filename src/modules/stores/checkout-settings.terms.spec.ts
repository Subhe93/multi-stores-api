import { BadRequestException } from '@nestjs/common';
import {
  DEFAULT_CHECKOUT_SETTINGS,
  TERMS_CHECKBOX_KEYS,
  compactCheckoutSettings,
  isDefaultCheckoutSettings,
  normalizeCheckoutSettingsInput,
  parseTermsLink,
  parseTermsVersion,
  publicCheckoutSettings,
  readStoredCheckoutSettings,
  termsCheckboxOf,
  withStoredCheckoutSettings,
} from './checkout-settings';

// M190 terms-acceptance checkbox: five keys of `checkout_settings`
// (terms_checkbox, terms_url, privacy_url, refund_url, terms_version). They
// exist only when set, so a store that never used them keeps byte-identical
// stored JSON and public payload.

const BASE = {
  after_add_to_cart: 'stay',
  phone_required: false,
  pay_button_label: null,
  coupon_param: ['coupon'],
  coupon_autoapply: false,
};
const TERMS = {
  terms_checkbox: true,
  terms_url: 'https://mollstrands.se/kopvillkor',
  privacy_url: 'https://mollstrands.se/integritetspolicy',
  terms_version: '2026-12',
};
const STORED = { ...BASE, ...TERMS };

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

it('the DEFAULT object has none of the keys', () => {
  for (const key of TERMS_CHECKBOX_KEYS)
    expect(key in DEFAULT_CHECKOUT_SETTINGS).toBe(false);
});

describe('normalizeCheckoutSettingsInput', () => {
  it('stores the five keys, trimmed', () => {
    expect(normalizeCheckoutSettingsInput(TERMS)).toStrictEqual(STORED);
    expect(
      normalizeCheckoutSettingsInput({
        terms_checkbox: true,
        terms_url: '  https://mollstrands.se/kopvillkor ',
        privacy_url: '/legal/privacy',
        refund_url: ' /legal/returns ',
        terms_version: '  v3 ',
      }),
    ).toStrictEqual({
      ...BASE,
      terms_checkbox: true,
      terms_url: 'https://mollstrands.se/kopvillkor',
      privacy_url: '/legal/privacy',
      refund_url: '/legal/returns',
      terms_version: 'v3',
    });
  });

  it('the switch needs both links and the version (400 names the key)', () => {
    const { terms_url: _t, ...noTerms } = TERMS;
    const { privacy_url: _p, ...noPrivacy } = TERMS;
    const { terms_version: _v, ...noVersion } = TERMS;
    void _t;
    void _p;
    void _v;
    expectInvalid(noTerms, 'terms_checkbox requires terms_url');
    expectInvalid(noPrivacy, 'terms_checkbox requires privacy_url');
    expectInvalid(noVersion, 'terms_checkbox requires terms_version');
    expectInvalid(
      { ...TERMS, terms_version: '   ' },
      'terms_version must be 1 to 40 characters',
    );
    expectInvalid(
      { ...TERMS, terms_url: '' },
      'terms_checkbox requires terms_url',
    );
    expectInvalid(
      { terms_checkbox: true },
      'terms_checkbox requires terms_url',
    );
  });

  it('refund_url is optional; an empty value removes it', () => {
    for (const empty of ['', null, undefined])
      expect(
        normalizeCheckoutSettingsInput({ ...TERMS, refund_url: empty }),
      ).toStrictEqual(STORED);
  });

  it.each([
    'http://mollstrands.se/kopvillkor',
    '//evil.example/terms',
    'javascript:alert(1)',
    'data:text/html,x',
    'https://user:pass@mollstrands.se/kopvillkor',
    'https://user@mollstrands.se/kopvillkor',
    'mollstrands.se/kopvillkor',
    'legal/terms',
    '/legal/terms?x=1',
    '/legal/ter ms',
    'https://mollstrands.se/kop villkor',
    'https://',
    `https://mollstrands.se/${'a'.repeat(500)}`,
    `/${'a'.repeat(200)}`,
    42,
    {},
  ])('refuses the link %p', (bad) => {
    for (const key of ['terms_url', 'privacy_url', 'refund_url'])
      expectInvalid(
        { ...TERMS, [key]: bad },
        `${key} must be an https:// URL or a path starting with "/" (max 500 characters)`,
      );
  });

  it.each([
    'https://mollstrands.se/kopvillkor',
    'https://mollstrands.se/kopvillkor?v=2#top',
    'HTTPS://Mollstrands.se/Villkor',
    '/legal/terms',
    '/kopvillkor',
    '/sv/legal/terms-2026.html',
  ])('accepts the link %p', (good) => {
    expect(parseTermsLink(good)).toBe(good);
    expect(
      normalizeCheckoutSettingsInput({ ...TERMS, terms_url: good }),
    ).toMatchObject({ terms_url: good });
  });

  it('the version is 1-40 characters without control characters', () => {
    expect(parseTermsVersion(' 2026-12 ')).toBe('2026-12');
    expect(parseTermsVersion('a'.repeat(40))).toBe('a'.repeat(40));
    for (const bad of ['a'.repeat(41), 'v1\nv2', 'v\u0000', 7, {}])
      expectInvalid(
        { ...TERMS, terms_version: bad },
        'terms_version must be 1 to 40 characters',
      );
  });

  it('terms_checkbox must be a boolean', () => {
    for (const bad of ['true', 1, {}, []])
      expectInvalid(
        { ...TERMS, terms_checkbox: bad },
        'terms_checkbox must be a boolean',
      );
  });

  it('links and version stay stored while the switch is off', () => {
    const { terms_checkbox: _on, ...rest } = TERMS;
    void _on;
    for (const off of [false, null, undefined])
      expect(
        normalizeCheckoutSettingsInput({ ...rest, terms_checkbox: off }),
      ).toStrictEqual({ ...BASE, ...rest });
    // A version alone is storable too (the owner fills the form in steps).
    expect(
      normalizeCheckoutSettingsInput({ terms_version: 'v1' }),
    ).toStrictEqual({ ...BASE, terms_version: 'v1' });
  });

  it('a store with nothing set still stores NULL', () => {
    expect(normalizeCheckoutSettingsInput({})).toBeNull();
    expect(
      normalizeCheckoutSettingsInput({
        terms_checkbox: false,
        terms_url: '',
        privacy_url: null,
        refund_url: '',
        terms_version: '',
      }),
    ).toBeNull();
  });
});

describe('withStoredCheckoutSettings (carry-over)', () => {
  const full = { ...STORED, refund_url: '/legal/returns' };

  it('a body that omits the keys keeps all five', () => {
    expect(
      normalizeCheckoutSettingsInput(
        withStoredCheckoutSettings({ phone_required: true }, full),
      ),
    ).toStrictEqual({ ...full, phone_required: true });
  });

  it('an explicit false / empty value clears that key only', () => {
    expect(
      normalizeCheckoutSettingsInput(
        withStoredCheckoutSettings({ terms_checkbox: false }, full),
      ),
    ).toStrictEqual({
      ...BASE,
      terms_url: full.terms_url,
      privacy_url: full.privacy_url,
      refund_url: full.refund_url,
      terms_version: full.terms_version,
    });
    expect(
      normalizeCheckoutSettingsInput(
        withStoredCheckoutSettings({ refund_url: '' }, full),
      ),
    ).toStrictEqual(STORED);
    expect(
      normalizeCheckoutSettingsInput(
        withStoredCheckoutSettings({ terms_version: '2027-01' }, full),
      ),
    ).toStrictEqual({ ...full, terms_version: '2027-01' });
  });

  it('clearing a required key while the switch stays on is refused', () => {
    expect(() =>
      normalizeCheckoutSettingsInput(
        withStoredCheckoutSettings({ terms_url: '' }, full),
      ),
    ).toThrow(BadRequestException);
  });

  it('null as the whole body clears everything', () => {
    expect(
      normalizeCheckoutSettingsInput(withStoredCheckoutSettings(null, full)),
    ).toBeNull();
  });

  it('returns the same reference when the store has none of the keys', () => {
    const body = { phone_required: true };
    expect(withStoredCheckoutSettings(body, BASE)).toBe(body);
    expect(withStoredCheckoutSettings(body, null)).toBe(body);
  });
});

describe('readStoredCheckoutSettings / termsCheckboxOf (defensive read)', () => {
  it('a complete row is on', () => {
    const read = readStoredCheckoutSettings(STORED);
    expect(read).toMatchObject(TERMS);
    expect(isDefaultCheckoutSettings(read)).toBe(false);
    expect(termsCheckboxOf(STORED)).toStrictEqual({
      terms_url: TERMS.terms_url,
      privacy_url: TERMS.privacy_url,
      refund_url: null,
      terms_version: TERMS.terms_version,
    });
    expect(
      termsCheckboxOf({ ...STORED, refund_url: '/legal/returns' }),
    ).toMatchObject({ refund_url: '/legal/returns' });
  });

  it.each([
    ['no terms_url', { ...STORED, terms_url: undefined }],
    ['an http terms_url', { ...STORED, terms_url: 'http://x.se/t' }],
    ['a javascript privacy_url', { ...STORED, privacy_url: 'javascript:1' }],
    ['a protocol-relative link', { ...STORED, terms_url: '//evil.example' }],
    ['no version', { ...STORED, terms_version: '' }],
    ['a non-boolean switch', { ...STORED, terms_checkbox: 'true' }],
    ['the switch off', { ...STORED, terms_checkbox: false }],
  ])('a broken row (%s) is off', (_name, raw) => {
    expect(readStoredCheckoutSettings(raw).terms_checkbox).toBeUndefined();
    expect(termsCheckboxOf(raw)).toBeNull();
    const pub = publicCheckoutSettings(raw);
    for (const key of TERMS_CHECKBOX_KEYS)
      expect(pub === undefined || !(key in pub)).toBe(true);
  });

  it('a broken optional refund_url is dropped, the checkbox stays on', () => {
    const raw = { ...STORED, refund_url: 'http://x.se/r' };
    expect(termsCheckboxOf(raw)).toMatchObject({ refund_url: null });
    expect(publicCheckoutSettings(raw)).toStrictEqual(STORED);
  });

  it('null / non-object rows are off', () => {
    for (const raw of [null, undefined, 'x', 3, []])
      expect(termsCheckboxOf(raw)).toBeNull();
  });
});

describe('publicCheckoutSettings', () => {
  it('emits the keys exactly as stored while the checkbox is on', () => {
    expect(publicCheckoutSettings(STORED)).toStrictEqual(STORED);
    const full = { ...STORED, refund_url: '/legal/returns' };
    expect(publicCheckoutSettings(full)).toStrictEqual(full);
  });

  it('emits none of them while it is off, even when links are stored', () => {
    const { terms_checkbox: _on, ...off } = STORED;
    void _on;
    // Nothing else is overridden: the `checkout` block is absent, as for a
    // store that never opened the card.
    expect(publicCheckoutSettings(off)).toBeUndefined();
    expect(
      publicCheckoutSettings({ ...off, phone_required: true }),
    ).toStrictEqual({ ...BASE, phone_required: true });
  });

  it('byte-identical guard: stores without the keys are unchanged', () => {
    expect(publicCheckoutSettings(null)).toBeUndefined();
    expect(publicCheckoutSettings({})).toBeUndefined();
    expect(publicCheckoutSettings(BASE)).toBeUndefined();
    const legal = { ...BASE, checkout_legal_links: true };
    expect(publicCheckoutSettings(legal)).toStrictEqual(legal);
    expect(JSON.stringify(publicCheckoutSettings(legal))).toBe(
      JSON.stringify(legal),
    );
    expect(
      compactCheckoutSettings({ ...DEFAULT_CHECKOUT_SETTINGS }),
    ).toStrictEqual(BASE);
  });
});
