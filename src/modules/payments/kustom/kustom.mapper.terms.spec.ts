import {
  buildKustomCheckoutPayload,
  buildKustomSessionAmounts,
  buildKustomSessionPayload,
  type KustomOrderInput,
} from './kustom.mapper';
import {
  buildTermsContext,
  kustomTermsCheckbox,
} from '../../../common/terms-acceptance/terms-acceptance';

// M190 terms-acceptance checkbox in the Kustom payloads. Without the
// setting both flows produce exactly the payload they always did; with it
// `merchant_urls.terms` is the store's own terms URL and (session-first
// flow only) the iframe shows a required, unticked checkbox.

const order: KustomOrderInput = {
  id: 'order-1',
  order_number: 'MS-0001',
  currency: 'SEK',
  subtotal: 250,
  shipping_cost: 49,
  discount_amount: 0,
  total: 299,
  items: [
    {
      id: 'item-1',
      quantity: 2,
      unit_price: 125,
      total_price: 250,
      product: { translations: [{ locale: 'sv', title: 'Tröja' }] },
      variant: { sku: 'SKU-1', options: { size: 'M' } },
    },
  ],
  address: {
    full_name: 'Anna Svensson',
    line1: 'Sturegatan 6',
    city: 'Stockholm',
    postal_code: '114 35',
    country_code: 'se',
  },
  customer: { user: { email: 'anna@example.com' } },
};

const orderCtx = {
  storeSlug: 'my-shop',
  primaryLocale: 'sv',
  storefrontBase: 'https://shop.example.com/',
  apiBase: 'https://api.example.com/',
  pushToken: 'tok',
};

const sessionCtx = {
  storeSlug: 'my-shop',
  primaryLocale: 'sv',
  storefrontBase: 'https://shop.example.com/',
  apiBase: 'https://api.example.com/',
  sessionId: 'sess-1',
  token: 'tok',
  callbackToken: 'cb-secret',
};

const input = {
  currency: 'SEK',
  shipping_cost: 49,
  discount_amount: 0,
  total: 299,
  items: order.items.map((item) => ({
    ...item,
    tax_rate_bp: 2500,
    tax_amount: 50,
  })),
  tax_pricing_mode: 'INCLUSIVE' as const,
  shipping_tax_rate_bp: 2500,
  shipping_tax_amount: 9.8,
  purchaseCountry: 'se',
  reference: 'sess-1',
  email: 'anna@example.com',
  shippingOptions: [
    {
      id: 'standard',
      name: 'Standardfrakt',
      type: 'delivery' as const,
      cost: 49,
      estimated_days: { min: 2, max: 5 },
    },
  ],
  selectedShippingId: 'standard',
};

const BASE = 'https://shop.example.com/store/my-shop';
const context = (settings: {
  terms_url: string;
  privacy_url: string;
  refund_url?: string | null;
  terms_version?: string;
}) =>
  buildTermsContext({
    settings: { refund_url: null, terms_version: '2026-12', ...settings },
    storeBase: BASE,
    locale: 'sv-SE',
  });

describe('setting off: payloads are byte-identical', () => {
  it('order-first: absent, null and empty termsUrl give the same JSON', () => {
    const baseline = JSON.stringify(
      buildKustomCheckoutPayload(order, orderCtx),
    );
    for (const termsUrl of [undefined, null, ''])
      expect(
        JSON.stringify(
          buildKustomCheckoutPayload(order, { ...orderCtx, termsUrl }),
        ),
      ).toBe(baseline);
    const payload = buildKustomCheckoutPayload(order, orderCtx);
    expect(payload.merchant_urls.terms).toBe(`${BASE}/legal/terms`);
    expect(payload.options).toStrictEqual({
      auto_capture: false,
      allow_separate_shipping_address: true,
      require_validate_callback_success: true,
    });
  });

  it('session-first: absent and null terms keys give the same JSON, no checkbox', () => {
    const baseline = JSON.stringify(
      buildKustomSessionPayload(input, sessionCtx),
    );
    for (const off of [
      {},
      { termsUrl: null, termsCheckbox: null },
      { termsUrl: undefined, termsCheckbox: undefined },
    ])
      expect(
        JSON.stringify(
          buildKustomSessionPayload(input, { ...sessionCtx, ...off }),
        ),
      ).toBe(baseline);
    const payload = buildKustomSessionPayload(input, sessionCtx);
    expect(payload.merchant_urls.terms).toBe(`${BASE}/legal/terms`);
    expect(payload.options).not.toHaveProperty('additional_checkboxes');
    expect(payload.options).toStrictEqual({
      auto_capture: false,
      allow_separate_shipping_address: true,
      require_validate_callback_success: true,
    });
  });

  it('the store terms page (termsPath) still applies without the setting', () => {
    expect(
      buildKustomSessionPayload(input, { ...sessionCtx, termsPath: '/villkor' })
        .merchant_urls.terms,
    ).toBe(`${BASE}/villkor`);
  });
});

describe('setting on', () => {
  it('order-first: merchant_urls.terms is the configured URL, no iframe checkbox', () => {
    const terms = context({
      terms_url: 'https://mollstrands.se/kopvillkor',
      privacy_url: '/legal/privacy',
    });
    const payload = buildKustomCheckoutPayload(order, {
      ...orderCtx,
      termsPath: '/villkor',
      termsUrl: terms.terms_url,
    });
    expect(payload.merchant_urls.terms).toBe(
      'https://mollstrands.se/kopvillkor',
    );
    expect(payload.options).not.toHaveProperty('additional_checkboxes');
    // Nothing else moved.
    const plain = buildKustomCheckoutPayload(order, {
      ...orderCtx,
      termsPath: '/villkor',
    });
    expect({ ...payload, merchant_urls: null }).toStrictEqual({
      ...plain,
      merchant_urls: null,
    });
  });

  it('session-first: the absolute URL and a required, unticked checkbox', () => {
    const terms = context({
      terms_url: 'https://mollstrands.se/kopvillkor',
      privacy_url: 'https://mollstrands.se/integritetspolicy',
    });
    const payload = buildKustomSessionPayload(input, {
      ...sessionCtx,
      termsUrl: terms.terms_url,
      termsCheckbox: kustomTermsCheckbox(terms),
    });
    expect(payload.merchant_urls.terms).toBe(
      'https://mollstrands.se/kopvillkor',
    );
    expect(payload.options?.additional_checkboxes).toStrictEqual([
      {
        id: 'terms_acceptance',
        text: 'Jag godkänner [köpvillkoren](https://mollstrands.se/kopvillkor) och har tagit del av [integritetspolicyn](https://mollstrands.se/integritetspolicy)',
        checked: false,
        required: true,
      },
    ]);
    // The fail-closed validation stays on, and nothing else moved.
    expect(payload.options?.require_validate_callback_success).toBe(true);
    const plain = buildKustomSessionPayload(input, sessionCtx);
    const { additional_checkboxes: _boxes, ...options } = payload.options ?? {};
    void _boxes;
    expect({ ...payload, options, merchant_urls: null }).toStrictEqual({
      ...plain,
      merchant_urls: null,
    });
    expect({
      ...payload.merchant_urls,
      terms: plain.merchant_urls.terms,
    }).toStrictEqual(plain.merchant_urls);
  });

  it('a store-relative setting is sent resolved against the store base', () => {
    const terms = context({
      terms_url: '/kopvillkor',
      privacy_url: '/legal/privacy',
    });
    const payload = buildKustomSessionPayload(input, {
      ...sessionCtx,
      termsUrl: terms.terms_url,
      termsCheckbox: kustomTermsCheckbox(terms),
    });
    expect(payload.merchant_urls.terms).toBe(`${BASE}/kopvillkor`);
    expect(payload.options?.additional_checkboxes?.[0].text).toBe(
      `Jag godkänner [köpvillkoren](${BASE}/kopvillkor) och har tagit del av [integritetspolicyn](${BASE}/legal/privacy)`,
    );
  });

  it('the money part of a session (callback answers) is the same with and without it', () => {
    const terms = context({
      terms_url: '/kopvillkor',
      privacy_url: '/legal/privacy',
    });
    expect(
      buildKustomSessionAmounts(input, {
        ...sessionCtx,
        termsUrl: terms.terms_url,
        termsCheckbox: kustomTermsCheckbox(terms),
      }),
    ).toStrictEqual(buildKustomSessionAmounts(input, sessionCtx));
  });
});
