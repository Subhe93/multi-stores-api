import {
  STORE_APPS,
  STORE_APP_KEYS,
} from '../../common/store-apps/store-apps.registry';
import { validateStoreAppSettings } from '../../common/store-apps/settings-validators';
import {
  buildStorefrontApps,
  publicAppSettings,
} from '../store-apps/storefront-apps';
import {
  CATALOG_QUOTE_DEFAULTS,
  CATALOG_QUOTE_PUBLIC_KEYS,
  catalogQuotePublicSettings,
  parseCatalogQuoteSettings,
  validateCatalogQuoteSettings,
} from './catalog-quote-settings';

const errors = (raw: unknown) => validateCatalogQuoteSettings(raw).errors;

describe('catalog_quote registry entry', () => {
  it('is the last key, independent-only, with exactly the public keys of the settings file', () => {
    expect(STORE_APP_KEYS[STORE_APP_KEYS.length - 1]).toBe('catalog_quote');
    expect(STORE_APPS.catalog_quote).toEqual({
      key: 'catalog_quote',
      name_key: 'catalog_quote.name',
      description_key: 'catalog_quote.description',
      requires_independent: true,
      depends_on: [],
      expose_settings_to_storefront: true,
      public_settings_keys: [...CATALOG_QUOTE_PUBLIC_KEYS],
    });
  });

  it('the generic settings write runs the strict validator', () => {
    expect(validateStoreAppSettings('catalog_quote', {})).toEqual([]);
    expect(validateStoreAppSettings('catalog_quote', { tiers: [] })).toEqual([
      'Unknown setting "tiers".',
    ]);
  });
});

describe('validateCatalogQuoteSettings (strict, used on save)', () => {
  it('accepts an empty object and a full valid one', () => {
    expect(validateCatalogQuoteSettings({})).toEqual({ ok: true, errors: [] });
    expect(
      errors({
        mode: 'catalog',
        price_visibility: 'public',
        org_number_required: true,
        form: { phone: 'required', needed_by: false, print_choice: false },
        privacy_path: '/sv/legal/integritet',
        number_prefix: 'NB',
        mail: {
          sv: {
            owner_subject: 'Ny förfrågan {number} från {company}',
            owner_intro: 'Hej!\nNy förfrågan via {store}.',
          },
          en: { customer_subject: 'Thanks', customer_intro: 'Hello' },
        },
      }),
    ).toEqual([]);
  });

  it('refuses anything that is not an object', () => {
    for (const bad of [null, [], 'x', 3, undefined]) {
      expect(validateCatalogQuoteSettings(bad).ok).toBe(false);
    }
  });

  it('refuses unknown keys, including the phase 7 keys', () => {
    for (const key of ['tiers', 'tier_scope', 'from_basis', 'stock_display']) {
      expect(errors({ [key]: 1 })).toEqual([`Unknown setting "${key}".`]);
    }
    expect(errors({ form: { fax: true } })).toEqual([
      'Unknown setting "form.fax".',
    ]);
    expect(errors({ mail: { de: {} } })).toEqual([
      'Unknown setting "mail.de".',
    ]);
    expect(errors({ mail: { sv: { footer: 'x' } } })).toEqual([
      'Unknown setting "mail.sv.footer".',
    ]);
  });

  it('knows one mode and one price visibility; login_only is "not yet"', () => {
    expect(errors({ mode: 'shop' })).toEqual(['mode must be "catalog".']);
    expect(errors({ price_visibility: 'login_only' })).toEqual([
      'price_visibility "login_only" is not available yet.',
    ]);
    expect(errors({ price_visibility: 'hidden' })).toEqual([
      'price_visibility must be "public".',
    ]);
  });

  it('checks the types of the form options', () => {
    expect(errors({ org_number_required: 'yes' })).toHaveLength(1);
    expect(errors({ form: [] })).toEqual(['form must be an object.']);
    expect(
      errors({ form: { phone: 'maybe', needed_by: 1, print_choice: 'x' } }),
    ).toHaveLength(3);
  });

  it('the privacy link is a path of the store, never another site', () => {
    for (const ok of ['/', '/legal/privacy', '/sv/integritet?x=1#top']) {
      expect(errors({ privacy_path: ok })).toEqual([]);
    }
    for (const bad of [
      'legal/privacy',
      'https://evil.example/',
      '//evil.example/x',
      '/a b',
      '/a\\b',
      '/a\nb',
      'javascript:alert(1)',
      `/${'a'.repeat(200)}`,
      7,
    ]) {
      expect(errors({ privacy_path: bad })).toHaveLength(1);
    }
  });

  it('the number prefix is 1 to 6 capital letters', () => {
    for (const ok of ['O', 'OF', 'ABCDEF']) {
      expect(errors({ number_prefix: ok })).toEqual([]);
    }
    for (const bad of ['', 'of', 'ABCDEFG', 'O-F', 'Ö', 12]) {
      expect(errors({ number_prefix: bad })).toHaveLength(1);
    }
  });

  it('mail texts: plain text, limited length, only the three placeholders', () => {
    expect(
      errors({ mail: { sv: { owner_subject: 'a'.repeat(151) } } }),
    ).toHaveLength(1);
    expect(
      errors({ mail: { sv: { owner_intro: 'a'.repeat(1001) } } }),
    ).toHaveLength(1);
    for (const bad of ['<b>Hi</b>', 'a\nb', 'a\rb', 'x > y']) {
      expect(errors({ mail: { en: { customer_subject: bad } } })).toHaveLength(
        1,
      );
    }
    // An intro may hold line breaks and angle brackets (it is escaped).
    expect(errors({ mail: { en: { customer_intro: 'a\n<b>' } } })).toEqual([]);
    expect(errors({ mail: { en: { owner_intro: 'Hi {email}' } } })).toEqual([
      'mail.en.owner_intro may only use the placeholders {number}, {store} and {company}.',
    ]);
    // {company} is typed by the visitor: owner texts only.
    expect(
      errors({ mail: { sv: { owner_subject: '{number} {store} {company}' } } }),
    ).toEqual([]);
    expect(
      errors({ mail: { sv: { customer_subject: 'Tack {company}' } } }),
    ).toEqual([
      'mail.sv.customer_subject may only use the placeholders {number} and {store}.',
    ]);
    expect(
      errors({ mail: { en: { customer_intro: 'Hi {company}' } } }),
    ).toEqual([
      'mail.en.customer_intro may only use the placeholders {number} and {store}.',
    ]);
    expect(
      errors({ mail: { en: { customer_intro: '{number} {store}' } } }),
    ).toEqual([]);
    // A stored customer text with {company} is dropped at run time.
    expect(
      parseCatalogQuoteSettings({
        mail: {
          sv: {
            customer_subject: 'Tack {company}',
            owner_subject: '{company}',
          },
        },
      }).mail,
    ).toEqual({ sv: { owner_subject: '{company}' } });
    expect(errors({ mail: { en: { owner_subject: 5 } } })).toEqual([
      'mail.en.owner_subject must be text.',
    ]);
    expect(errors({ mail: 'x' })).toEqual(['mail must be an object.']);
    expect(errors({ mail: { sv: 'x' } })).toEqual([
      'mail.sv must be an object.',
    ]);
  });
});

describe('parseCatalogQuoteSettings (lenient, used at run time)', () => {
  it('fills the defaults for nothing, null and rubbish', () => {
    for (const raw of [undefined, null, 'x', [], {}, { form: 'x', mail: 3 }]) {
      expect(parseCatalogQuoteSettings(raw)).toEqual(CATALOG_QUOTE_DEFAULTS);
    }
    expect(CATALOG_QUOTE_DEFAULTS).toEqual({
      mode: 'catalog',
      price_visibility: 'public',
      org_number_required: false,
      form: { phone: 'optional', needed_by: true, print_choice: true },
      privacy_path: '/legal/privacy',
      number_prefix: 'OF',
      mail: {},
    });
  });

  it('keeps valid values and drops each invalid one on its own', () => {
    expect(
      parseCatalogQuoteSettings({
        mode: 'shop',
        price_visibility: 'login_only',
        org_number_required: true,
        form: { phone: 'hidden', needed_by: 'no', print_choice: false },
        privacy_path: 'https://evil.example',
        number_prefix: 'NB',
        mail: {
          sv: { owner_subject: 'Hej {number}', owner_intro: '<b>' },
          en: { customer_subject: 'bad\nsubject', customer_intro: '  ' },
          de: { owner_subject: 'x' },
        },
        tiers: [1, 2],
      }),
    ).toEqual({
      mode: 'catalog',
      price_visibility: 'public',
      org_number_required: true,
      form: { phone: 'hidden', needed_by: true, print_choice: false },
      privacy_path: '/legal/privacy',
      number_prefix: 'NB',
      mail: { sv: { owner_subject: 'Hej {number}', owner_intro: '<b>' } },
    });
  });

  it('never throws', () => {
    const hostile = Object.create(null) as Record<string, unknown>;
    hostile.form = { phone: { toString: null } };
    hostile.mail = { sv: { owner_subject: { length: 3 } } };
    expect(() => parseCatalogQuoteSettings(hostile)).not.toThrow();
  });
});

describe('public storefront payload', () => {
  const stored = {
    org_number_required: true,
    form: { phone: 'required' },
    privacy_path: '/p',
    number_prefix: 'NB',
    mail: { sv: { owner_subject: 'Hemligt ämne' } },
  };

  it('exposes only the public keys, with defaults filled', () => {
    const projected = publicAppSettings(
      'catalog_quote',
      stored,
      STORE_APPS.catalog_quote,
    );
    expect(projected).toEqual({
      mode: 'catalog',
      price_visibility: 'public',
      org_number_required: true,
      form: { phone: 'required', needed_by: true, print_choice: true },
      privacy_path: '/p',
    });
    expect(Object.keys(projected).sort()).toEqual(
      [...CATALOG_QUOTE_PUBLIC_KEYS].sort(),
    );
    expect(JSON.stringify(projected)).not.toMatch(/NB|Hemligt|number_prefix/);
  });

  it('the projector alone never passes a private key through', () => {
    expect(
      Object.keys(catalogQuotePublicSettings(stored as never)).sort(),
    ).toEqual([...CATALOG_QUOTE_PUBLIC_KEYS].sort());
  });

  it('appears in the apps object only when available and enabled', () => {
    const row = (available: boolean, enabled: boolean) => ({
      app_key: 'catalog_quote',
      available,
      enabled,
      settings: stored,
    });
    expect(buildStorefrontApps([])).toEqual({});
    expect(buildStorefrontApps([row(true, false)])).toEqual({});
    expect(buildStorefrontApps([row(false, true)])).toEqual({});
    expect(buildStorefrontApps([row(true, true)])).toEqual({
      catalog_quote: {
        enabled: true,
        settings: {
          mode: 'catalog',
          price_visibility: 'public',
          org_number_required: true,
          form: { phone: 'required', needed_by: true, print_choice: true },
          privacy_path: '/p',
        },
      },
    });
  });
});
