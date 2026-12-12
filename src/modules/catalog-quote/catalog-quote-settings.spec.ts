import { DEFAULT_QUOTE_TIERS } from '@multi-stores/core/quote-bands';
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

/** The five bands of the plan, as plain objects. */
const DEFAULT_TIERS = [
  { min: 1, max: 7, pct: 0 },
  { min: 8, max: 23, pct: 10 },
  { min: 24, max: 71, pct: 20 },
  { min: 72, max: 143, pct: 25 },
  { min: 144, max: 0, pct: 30 },
];

describe('catalog_quote registry entry', () => {
  it('follows supplier_sync (blog was added after it in M184), independent-only, with exactly the public keys of the settings file', () => {
    expect(STORE_APP_KEYS[STORE_APP_KEYS.indexOf('supplier_sync') + 1]).toBe('catalog_quote');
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
    expect(validateStoreAppSettings('catalog_quote', { tiers: [] })).toEqual(
      [],
    );
    expect(validateStoreAppSettings('catalog_quote', { bands: [] })).toEqual([
      'Unknown setting "bands".',
    ]);
    expect(
      validateStoreAppSettings('catalog_quote', {
        tiers: [{ min: 2, max: 0, pct: 5 }],
      }),
    ).toEqual(['tiers[1] FIRST_MIN: the first band must start at 1.']);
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

  it('refuses unknown keys', () => {
    for (const key of ['round_step', 'bands', 'stock', 'tier']) {
      expect(errors({ [key]: 1 })).toEqual([`Unknown setting "${key}".`]);
    }
    expect(errors({ stock_note: { nl: 'x' } })).toEqual([
      'Unknown setting "stock_note.nl".',
    ]);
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
      tiers: DEFAULT_TIERS,
      tier_scope: 'basket',
      from_basis: 'single',
      stock_display: 'exact',
      stock_note: {},
    });
    expect(CATALOG_QUOTE_DEFAULTS.tiers).toEqual(
      DEFAULT_QUOTE_TIERS.map((t) => ({ ...t })),
    );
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
      // A broken stored band list: no bands, never the defaults.
      tiers: [],
      tier_scope: 'basket',
      from_basis: 'single',
      stock_display: 'exact',
      stock_note: {},
    });
  });

  it('never throws', () => {
    const hostile = Object.create(null) as Record<string, unknown>;
    hostile.form = { phone: { toString: null } };
    hostile.mail = { sv: { owner_subject: { length: 3 } } };
    hostile.tiers = [Object.create(null), { min: { valueOf: null } }];
    hostile.stock_note = { sv: { length: 3 } };
    hostile.tier_scope = { toString: null };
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
      tiers: DEFAULT_TIERS,
      tier_scope: 'basket',
      from_basis: 'single',
      stock_display: 'exact',
      stock_note: {},
    });
    // Exactly ten keys reach the storefront.
    expect(Object.keys(projected)).toHaveLength(10);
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
          tiers: DEFAULT_TIERS,
          tier_scope: 'basket',
          from_basis: 'single',
          stock_display: 'exact',
          stock_note: {},
        },
      },
    });
  });

  it('projects the stored band settings, parsed: own bands, scope, basis, stock display and note', () => {
    const own = [
      { min: 1, max: 9, pct: 0 },
      { min: 10, max: 0, pct: 12.5 },
    ];
    const projected = publicAppSettings(
      'catalog_quote',
      {
        ...stored,
        tiers: own,
        tier_scope: 'model',
        from_basis: 'best_tier',
        stock_display: 'banded',
        stock_note: { sv: 'Lager hos oss.', en: '', nl: 'x', de: '<b>' },
      },
      STORE_APPS.catalog_quote,
    );
    expect(projected).toMatchObject({
      tiers: own,
      tier_scope: 'model',
      from_basis: 'best_tier',
      stock_display: 'banded',
      // An empty text is kept (it hides the note); odd entries are dropped.
      stock_note: { sv: 'Lager hos oss.', en: '' },
    });
    expect(Object.keys(projected).sort()).toEqual(
      [...CATALOG_QUOTE_PUBLIC_KEYS].sort(),
    );
    expect(JSON.stringify(projected)).not.toMatch(/NB|Hemligt|number_prefix/);
  });

  it('a broken stored band list reaches the storefront as "no bands"', () => {
    for (const tiers of [
      'x',
      [{ min: 1, max: 0, pct: 95 }],
      [{ min: 1, max: 7, pct: 0 }],
    ]) {
      expect(
        publicAppSettings('catalog_quote', { tiers }, STORE_APPS.catalog_quote)
          .tiers,
      ).toEqual([]);
    }
  });

  it('the answer never shares an object with the defaults', () => {
    const a = catalogQuotePublicSettings({}) as { tiers: { pct: number }[] };
    a.tiers[1].pct = 99;
    expect(CATALOG_QUOTE_DEFAULTS.tiers[1].pct).toBe(10);
    expect(
      (catalogQuotePublicSettings({}) as { tiers: { pct: number }[] }).tiers[1]
        .pct,
    ).toBe(10);
    expect(parseCatalogQuoteSettings({}).tiers[1].pct).toBe(10);
  });
});

describe('phase 7 keys: strict validation', () => {
  it('accepts the defaults, an empty band list and every allowed value', () => {
    expect(
      errors({
        tiers: DEFAULT_TIERS,
        tier_scope: 'basket',
        from_basis: 'single',
        stock_display: 'exact',
        stock_note: {},
      }),
    ).toEqual([]);
    expect(errors({ tiers: [] })).toEqual([]);
    for (const tier_scope of ['basket', 'model']) {
      expect(errors({ tier_scope })).toEqual([]);
    }
    for (const from_basis of ['single', 'best_tier']) {
      expect(errors({ from_basis })).toEqual([]);
    }
    for (const stock_display of ['exact', 'banded', 'hidden']) {
      expect(errors({ stock_display })).toEqual([]);
    }
    expect(
      errors({
        stock_note: {
          sv: 'Lager hos leverantör. Leveranstid enligt offert.',
          en: '',
          ar: 'المخزون لدى المورّد',
          tr: 'x',
          de: 'x',
          fr: 'x'.repeat(200),
        },
      }),
    ).toEqual([]);
  });

  it('tiers: every rule of the shared validator comes back with its row (1-based) and code', () => {
    const cases: [unknown, string[]][] = [
      [1, ['tiers NOT_A_LIST: must be a list of bands.']],
      [{}, ['tiers NOT_A_LIST: must be a list of bands.']],
      [
        Array.from({ length: 9 }, () => ({ min: 1, max: 0, pct: 0 })),
        ['tiers TOO_MANY_ROWS: must hold at most 8 bands.'],
      ],
      [
        [{ min: 1, max: 0 }],
        ['tiers[1] ROW_SHAPE: must have exactly "min", "max" and "pct".'],
      ],
      [
        [{ min: 1, max: 0, pct: 0, label: 'x' }],
        ['tiers[1] ROW_SHAPE: must have exactly "min", "max" and "pct".'],
      ],
      [
        [{ min: 0, max: 0, pct: 0 }],
        ['tiers[1] MIN: "min" must be a whole number from 1 to 1000000.'],
      ],
      [
        [{ min: 1, max: 1_000_001, pct: 0 }],
        [
          'tiers[1] MAX: "max" must be 0 (and up) or a whole number from "min" to 1000000.',
        ],
      ],
      [
        [{ min: 1, max: 0, pct: 90.5 }],
        [
          'tiers[1] PCT: "pct" must be a number from 0 to 90 with at most two decimals.',
        ],
      ],
      [
        [{ min: 1, max: 0, pct: 10.125 }],
        [
          'tiers[1] PCT: "pct" must be a number from 0 to 90 with at most two decimals.',
        ],
      ],
      [
        [{ min: 2, max: 0, pct: 0 }],
        ['tiers[1] FIRST_MIN: the first band must start at 1.'],
      ],
      [
        [
          { min: 1, max: 7, pct: 0 },
          { min: 9, max: 0, pct: 10 },
        ],
        [
          'tiers[2] GAP: must start right after the band before it (a quantity is left without a band).',
        ],
      ],
      [
        [
          { min: 1, max: 7, pct: 0 },
          { min: 7, max: 0, pct: 10 },
        ],
        [
          'tiers[2] OVERLAP: must start after the band before it ends (two bands hold the same quantity).',
        ],
      ],
      [
        [
          { min: 1, max: 0, pct: 0 },
          { min: 8, max: 0, pct: 10 },
        ],
        [
          'tiers[1] OPEN_END_NOT_LAST: only the last band may be open ("max": 0).',
        ],
      ],
      [
        [{ min: 1, max: 7, pct: 0 }],
        ['tiers[1] LAST_NOT_OPEN: the last band must be open ("max": 0).'],
      ],
      [
        [
          { min: 1, max: 7, pct: 20 },
          { min: 8, max: 0, pct: 10 },
        ],
        [
          'tiers[2] PCT_ORDER: the discount must not be lower than in the band before it.',
        ],
      ],
    ];
    for (const [tiers, expected] of cases) {
      expect(errors({ tiers })).toEqual(expected);
    }
  });

  it('tier_scope, from_basis and stock_display take their listed values only', () => {
    for (const bad of ['line', '', 1, null, ['basket']]) {
      expect(errors({ tier_scope: bad })).toEqual([
        'tier_scope must be "basket" or "model".',
      ]);
      expect(errors({ from_basis: bad })).toEqual([
        'from_basis must be "single" or "best_tier".',
      ]);
      expect(errors({ stock_display: bad })).toEqual([
        'stock_display must be "exact", "banded" or "hidden".',
      ]);
    }
  });

  it('stock_note: an object of the six locales, one line of at most 200 characters without markup', () => {
    expect(errors({ stock_note: 'x' })).toEqual([
      'stock_note must be an object.',
    ]);
    expect(errors({ stock_note: [] })).toEqual([
      'stock_note must be an object.',
    ]);
    const problem = (locale: string) =>
      `stock_note.${locale} must be text of at most 200 characters without <, > or a line break.`;
    expect(errors({ stock_note: { sv: 'x'.repeat(201) } })).toEqual([
      problem('sv'),
    ]);
    expect(errors({ stock_note: { en: '<b>stock</b>' } })).toEqual([
      problem('en'),
    ]);
    expect(errors({ stock_note: { de: 'a\nb' } })).toEqual([problem('de')]);
    expect(errors({ stock_note: { fr: 5 } })).toEqual([problem('fr')]);
  });
});

describe('phase 7 keys: lenient read', () => {
  it('tiers: absent = the defaults, valid = itself, empty = off, broken = off', () => {
    expect(parseCatalogQuoteSettings({}).tiers).toEqual(DEFAULT_TIERS);
    expect(parseCatalogQuoteSettings({ tiers: null }).tiers).toEqual(
      DEFAULT_TIERS,
    );
    const own = [
      { min: 1, max: 9, pct: 0 },
      { min: 10, max: 0, pct: 15 },
    ];
    expect(parseCatalogQuoteSettings({ tiers: own }).tiers).toEqual(own);
    expect(parseCatalogQuoteSettings({ tiers: [] }).tiers).toEqual([]);
    for (const tiers of [
      'x',
      5,
      {},
      [{ min: 1, max: 7, pct: 10 }],
      [{ min: 1, max: 0, pct: 91 }],
      [
        { min: 1, max: 7, pct: 30 },
        { min: 8, max: 0, pct: 10 },
      ],
    ]) {
      expect(parseCatalogQuoteSettings({ tiers }).tiers).toEqual([]);
    }
  });

  it('what the strict validator accepts, the lenient read returns unchanged', () => {
    const settings = {
      tiers: [
        { min: 1, max: 4, pct: 0 },
        { min: 5, max: 0, pct: 7.25 },
      ],
      tier_scope: 'model',
      from_basis: 'best_tier',
      stock_display: 'hidden',
      stock_note: { sv: 'Lager hos oss', en: '' },
    };
    expect(errors(settings)).toEqual([]);
    expect(parseCatalogQuoteSettings(settings)).toMatchObject(settings);
  });

  it('unknown scope, basis and stock display fall back to their default', () => {
    expect(
      parseCatalogQuoteSettings({
        tier_scope: 'line',
        from_basis: 7,
        stock_display: null,
      }),
    ).toMatchObject({
      tier_scope: 'basket',
      from_basis: 'single',
      stock_display: 'exact',
    });
  });

  it('stock_note keeps only valid entries', () => {
    expect(
      parseCatalogQuoteSettings({
        stock_note: {
          sv: 'Lager hos oss',
          en: '',
          de: '<i>x</i>',
          fr: 'x'.repeat(201),
          tr: 4,
          nl: 'x',
        },
      }).stock_note,
    ).toEqual({ sv: 'Lager hos oss', en: '' });
    expect(parseCatalogQuoteSettings({ stock_note: 'x' }).stock_note).toEqual(
      {},
    );
  });
});
