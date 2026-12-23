import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import {
  ORDER_TERMS_ACCEPTANCE_OPT_IN,
  buildTermsAcceptance,
  buildTermsContext,
  kustomTermsCheckbox,
  kustomTermsChecked,
  publicTermsAcceptance,
  readTermsAcceptance,
  readTermsContext,
  resolveTermsLink,
  termsAcceptanceFromContext,
  termsNotAccepted,
  withPublicTermsAcceptance,
  withoutTermsAcceptance,
  termsContextMatches,
} from './terms-acceptance';
import { forBuyer } from '../../modules/orders/buyer-order-view';
import { forGuest } from '../../modules/orders/guest-order-view';
import { forProvider } from '../../modules/orders/provider-order-view';
import { PRISMA_GLOBAL_OMIT } from '../../prisma/prisma.service';

// M190 terms-acceptance checkbox: the value stored on the order, its public
// projection, the order views and the Kustom iframe checkbox.

const SETTINGS = {
  terms_url: 'https://mollstrands.se/kopvillkor',
  privacy_url: '/legal/privacy',
  refund_url: null,
  terms_version: '2026-12',
};
const BASE = 'https://stores.example.com/store/mollstrands';
const NOW = new Date('2026-12-22T10:15:30.000Z');
const META = { ip: '203.0.113.7', userAgent: 'Mozilla/5.0 (X11)' };
const SV = 'Jag godkänner köpvillkoren och har tagit del av integritetspolicyn';

const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

function accepted(extra: Record<string, unknown> = {}) {
  return {
    ...buildTermsAcceptance({
      settings: SETTINGS,
      storeBase: BASE,
      locale: 'sv',
      source: 'checkbox',
      meta: META,
      now: NOW,
    }),
    ...extra,
  };
}

describe('buildTermsAcceptance', () => {
  it('builds the stored value: absolute urls, text of the locale, hash, meta', () => {
    expect(accepted()).toStrictEqual({
      accepted_at: '2026-12-22T10:15:30.000Z',
      terms_url: 'https://mollstrands.se/kopvillkor',
      privacy_url: `${BASE}/legal/privacy`,
      refund_url: null,
      terms_version: '2026-12',
      text: SV,
      locale: 'sv',
      source: 'checkbox',
      hash: sha(
        [
          'https://mollstrands.se/kopvillkor',
          `${BASE}/legal/privacy`,
          '',
          '2026-12',
          SV,
        ].join('\n'),
      ),
      ip: '203.0.113.7',
      user_agent: 'Mozilla/5.0 (X11)',
    });
  });

  it('the hash changes with the version, a url or the text', () => {
    const base = accepted().hash;
    const other = (settings: typeof SETTINGS, locale = 'sv') =>
      buildTermsContext({ settings, storeBase: BASE, locale }).hash;
    expect(other(SETTINGS)).toBe(base);
    expect(other({ ...SETTINGS, terms_version: '2027-01' })).not.toBe(base);
    expect(other({ ...SETTINGS, terms_url: '/kopvillkor' })).not.toBe(base);
    expect(
      other({ ...SETTINGS, refund_url: '/legal/returns' } as never),
    ).not.toBe(base);
    expect(other(SETTINGS, 'en')).not.toBe(base);
    expect(base).toMatch(/^[0-9a-f]{64}$/);
  });

  it('the locale falls back from a region tag to the language, then en', () => {
    const of = (locale: string | null) =>
      buildTermsContext({ settings: SETTINGS, storeBase: BASE, locale });
    expect(of('sv-SE')).toMatchObject({ locale: 'sv', text: SV });
    expect(of('pt-BR')).toMatchObject({
      locale: 'en',
      text: 'I accept the purchase terms and have read the privacy policy',
    });
    expect(of(null).locale).toBe('en');
    for (const locale of ['en', 'ar', 'tr', 'de', 'fr', 'sv', 'ku'])
      expect(of(locale)).toMatchObject({ locale });
  });

  it('no meta gives null ip / user agent; the user agent is cut to 300', () => {
    expect(
      buildTermsContext({ settings: SETTINGS, storeBase: BASE, locale: 'sv' }),
    ).toMatchObject({ ip: null, user_agent: null });
    const long = buildTermsContext({
      settings: SETTINGS,
      storeBase: BASE,
      locale: 'sv',
      meta: { ip: '', userAgent: 'x'.repeat(400) },
    });
    expect(long.ip).toBeNull();
    expect(long.user_agent).toHaveLength(300);
  });

  it('the refund url is stored absolute when configured', () => {
    expect(
      buildTermsContext({
        settings: { ...SETTINGS, refund_url: '/legal/returns' },
        storeBase: `${BASE}/`,
        locale: 'sv',
      }).refund_url,
    ).toBe(`${BASE}/legal/returns`);
  });

  it('resolveTermsLink keeps an absolute url and joins a path once', () => {
    expect(resolveTermsLink('https://a.se/t', BASE)).toBe('https://a.se/t');
    expect(resolveTermsLink('/t', 'https://shop.se/')).toBe(
      'https://shop.se/t',
    );
  });
});

describe('session snapshot', () => {
  it('termsAcceptanceFromContext stamps the time and the source', () => {
    const context = buildTermsContext({
      settings: SETTINGS,
      storeBase: BASE,
      locale: 'sv',
      meta: META,
    });
    expect(termsAcceptanceFromContext(context, 'kustom', NOW)).toStrictEqual({
      ...accepted(),
      source: 'kustom',
    });
  });

  it('readTermsContext survives a JSON round trip and refuses a broken row', () => {
    const context = buildTermsContext({
      settings: SETTINGS,
      storeBase: BASE,
      locale: 'sv',
      meta: META,
    });
    expect(readTermsContext(JSON.parse(JSON.stringify(context)))).toStrictEqual(
      context,
    );
    for (const broken of [
      null,
      'x',
      [],
      {},
      { ...context, terms_url: '' },
      { ...context, privacy_url: 5 },
      { ...context, terms_version: null },
      { ...context, text: undefined },
      { ...context, hash: '' },
    ])
      expect(readTermsContext(broken)).toBeNull();
  });
});

describe('publicTermsAcceptance', () => {
  it('drops ip, user agent and hash, keeps the rest', () => {
    const { ip: _i, user_agent: _u, hash: _h, ...rest } = accepted();
    void _i;
    void _u;
    void _h;
    expect(publicTermsAcceptance(accepted())).toStrictEqual(rest);
  });

  it('is idempotent and never passes unknown keys through', () => {
    const once = publicTermsAcceptance(accepted({ secret: 'x' }));
    expect(once).not.toHaveProperty('secret');
    expect(publicTermsAcceptance(once)).toStrictEqual(once);
  });

  it('null for an order without one or a broken value', () => {
    for (const raw of [
      null,
      undefined,
      {},
      'x',
      accepted({ accepted_at: 'not a date' }),
      accepted({ terms_url: '' }),
    ])
      expect(publicTermsAcceptance(raw)).toBeNull();
    expect(readTermsAcceptance(null)).toBeNull();
    expect(readTermsAcceptance(accepted())).toStrictEqual(accepted());
  });
});

describe('order views', () => {
  const order = () => ({
    id: 'o1',
    items: [],
    customer: { id: 'c1' },
    terms_acceptance: accepted(),
  });
  const leaks = (value: unknown) => {
    const json = JSON.stringify(value);
    return (
      json.includes('203.0.113.7') ||
      json.includes('Mozilla') ||
      json.includes('"hash"') ||
      json.includes('user_agent')
    );
  };

  it('the column is omitted from every read by default', () => {
    expect(PRISMA_GLOBAL_OMIT.order.terms_acceptance).toBe(true);
    expect(ORDER_TERMS_ACCEPTANCE_OPT_IN).toEqual({ terms_acceptance: false });
  });

  it('buyer and guest get the public projection', () => {
    for (const view of [forBuyer(order()), forGuest(forBuyer(order()))]) {
      expect(leaks(view)).toBe(false);
      expect(
        (view as { terms_acceptance: unknown }).terms_acceptance,
      ).toStrictEqual(publicTermsAcceptance(accepted()));
    }
  });

  it('the provider gets no key at all', () => {
    const view = forProvider(order(), 'prov1', null);
    expect(view).not.toHaveProperty('terms_acceptance');
    expect(leaks(view)).toBe(false);
  });

  it('an order without an acceptance keeps its shape', () => {
    const plain = { id: 'o1', items: [] };
    expect(forBuyer(plain)).not.toHaveProperty('terms_acceptance');
    expect(withPublicTermsAcceptance(plain)).toBe(plain);
    expect(withoutTermsAcceptance(plain)).toBe(plain);
    // A null column disappears rather than travelling as null.
    expect(
      forBuyer({ id: 'o1', items: [], terms_acceptance: null }),
    ).not.toHaveProperty('terms_acceptance');
  });
});

describe('Kustom iframe checkbox', () => {
  const context = buildTermsContext({
    settings: SETTINGS,
    storeBase: BASE,
    locale: 'sv-SE',
  });

  it('is required, never pre-ticked, with Markdown links to the session urls', () => {
    expect(kustomTermsCheckbox(context)).toStrictEqual({
      id: 'terms_acceptance',
      text: `Jag godkänner [köpvillkoren](https://mollstrands.se/kopvillkor) och har tagit del av [integritetspolicyn](${BASE}/legal/privacy)`,
      checked: false,
      required: true,
    });
  });

  it('kustomTermsChecked reads merchant_requested.additional_checkboxes', () => {
    const body = (boxes: unknown) => ({
      merchant_requested: { additional_checkboxes: boxes },
    });
    expect(
      kustomTermsChecked(body([{ id: 'terms_acceptance', checked: true }])),
    ).toBe(true);
    expect(
      kustomTermsChecked(
        body([
          { id: 'newsletter', checked: false },
          { id: 'terms_acceptance', checked: true },
        ]),
      ),
    ).toBe(true);
    for (const bad of [
      null,
      {},
      { merchant_requested: null },
      { merchant_requested: {} },
      body(null),
      body([]),
      body([{ id: 'terms_acceptance', checked: false }]),
      body([{ id: 'terms_acceptance', checked: 'true' }]),
      body([{ id: 'terms_acceptance' }]),
      body([{ id: 'other', checked: true }]),
      body({ id: 'terms_acceptance', checked: true }),
      // The older singular checkbox carries no id: not ours.
      { merchant_requested: { additional_checkbox: true } },
    ])
      expect(kustomTermsChecked(bad)).toBe(false);
  });
});

it('termsNotAccepted is a 400 with the contract code', () => {
  const err = termsNotAccepted();
  expect(err).toBeInstanceOf(BadRequestException);
  expect(err.getResponse()).toEqual({
    code: 'CHECKOUT_TERMS_NOT_ACCEPTED',
    message: 'You must accept the purchase terms to place this order.',
  });
});

describe('termsContextMatches', () => {
  const base = 'https://shop.example.com';
  const store = {
    terms_url: '/legal/terms',
    privacy_url: 'https://example.com/privacy',
    refund_url: null,
    terms_version: 'v2',
  };
  const snapshot = buildTermsContext({
    settings: store,
    storeBase: base,
    locale: 'sv',
    meta: { ip: '203.0.113.7', userAgent: 'UA' },
  });

  it('true for the settings the snapshot was built from, whatever the locale or visitor', () => {
    expect(termsContextMatches(snapshot, store, base)).toBe(true);
    expect(termsContextMatches(snapshot, store, `${base}/`)).toBe(true);
  });

  it.each([
    ['terms_url', '/legal/terms-2'],
    ['privacy_url', 'https://example.com/privacy-2'],
    ['refund_url', '/legal/refund'],
    ['terms_version', 'v3'],
  ])('false when %s changed', (key, value) => {
    expect(
      termsContextMatches(snapshot, { ...store, [key]: value }, base),
    ).toBe(false);
  });

  it('false when a relative link now resolves on another store base', () => {
    expect(termsContextMatches(snapshot, store, 'https://other.example')).toBe(
      false,
    );
  });
});
