import {
  changedExternalFields,
  normalizeCheckoutSettingsInput,
  publicCheckoutSettings,
  readStoredCheckoutSettings,
  withStoredCheckoutSettings,
} from './checkout-settings';
import { ExternalUrlRejected } from './external-site-hosts';

// `external_revalidate_url`: the cache endpoint of the store's external site
// (the platform POSTs to it when the store's data changes). Stored next to
// `external_site_url`, bound to that site's host, owner-only.

const SITE = 'https://mollstrands.se/';
const HOOK = 'https://mollstrands.se/api/revalidate';

function rejection(body: unknown): { field: string; reason: string } {
  try {
    normalizeCheckoutSettingsInput(body);
  } catch (err) {
    expect(err).toBeInstanceOf(ExternalUrlRejected);
    const e = err as ExternalUrlRejected;
    expect(e.getResponse()).toMatchObject({
      code: 'CHECKOUT_EXTERNAL_URL_NOT_ALLOWED',
      field: e.field,
      reason: e.reason,
    });
    return { field: e.field, reason: e.reason };
  }
  throw new Error('expected a rejection');
}

describe('checkout_settings.external_revalidate_url: save', () => {
  it('is stored next to the external site, on its host or the www twin', () => {
    expect(
      normalizeCheckoutSettingsInput({
        external_site_url: SITE,
        external_revalidate_url: ` ${HOOK} `,
      }),
    ).toMatchObject({ external_site_url: SITE, external_revalidate_url: HOOK });
    expect(
      normalizeCheckoutSettingsInput({
        external_site_url: SITE,
        external_revalidate_url: 'https://www.mollstrands.se/api/revalidate',
      }),
    ).toMatchObject({
      external_revalidate_url: 'https://www.mollstrands.se/api/revalidate',
    });
  });

  it('an empty string or null clears it; a store without it is unchanged', () => {
    for (const empty of ['', null, undefined]) {
      const out = normalizeCheckoutSettingsInput({
        external_site_url: SITE,
        external_revalidate_url: empty,
      });
      expect(out).not.toHaveProperty('external_revalidate_url');
      expect(out).toEqual(
        normalizeCheckoutSettingsInput({ external_site_url: SITE }),
      );
    }
    expect(
      normalizeCheckoutSettingsInput({ external_revalidate_url: '' }),
    ).toBeNull();
  });

  it('http:// is rejected', () => {
    expect(
      rejection({
        external_site_url: SITE,
        external_revalidate_url: 'http://mollstrands.se/api/revalidate',
      }),
    ).toEqual({ field: 'external_revalidate_url', reason: 'https_required' });
  });

  it.each([
    ['https://user:pw@mollstrands.se/api/revalidate', 'userinfo_not_allowed'],
    ['https://mollstrands.se:8443/api/revalidate', 'port_not_allowed'],
    ['https://127.0.0.1/api/revalidate', 'host_not_allowed'],
    ['https://169.254.169.254/latest', 'host_not_allowed'],
    ['https://[::1]/api/revalidate', 'host_not_allowed'],
    ['https://localhost/api/revalidate', 'host_not_allowed'],
    ['https://evil.example/api/revalidate', 'host_not_allowed'],
    ['https://mollstrands.se.evil.example/x', 'host_not_allowed'],
    ['https://api.mollstrands.se/revalidate', 'host_not_allowed'],
    ['https://mollstrands.se/api?o={order_number}', 'placeholder_not_allowed'],
    [`https://mollstrands.se/${'a'.repeat(500)}`, 'too_long'],
    ['not a url', 'invalid_url'],
    [42, 'invalid_url'],
  ])('%s is rejected (%s)', (value, reason) => {
    expect(
      rejection({ external_site_url: SITE, external_revalidate_url: value }),
    ).toEqual({ field: 'external_revalidate_url', reason });
  });

  it('needs an external site', () => {
    expect(rejection({ external_revalidate_url: HOOK })).toEqual({
      field: 'external_revalidate_url',
      reason: 'external_site_url_required',
    });
  });
});

describe('checkout_settings.external_revalidate_url: stored value', () => {
  const stored = { external_site_url: SITE, external_revalidate_url: HOOK };

  it('is read back for the owner', () => {
    expect(readStoredCheckoutSettings(stored).external_revalidate_url).toBe(
      HOOK,
    );
  });

  it('a hand-edited value is dropped on read', () => {
    for (const bad of [
      'http://mollstrands.se/api/revalidate',
      'https://evil.example/api/revalidate',
      'https://10.0.0.1/x',
      7,
    ])
      expect(
        readStoredCheckoutSettings({
          external_site_url: SITE,
          external_revalidate_url: bad,
        }),
      ).not.toHaveProperty('external_revalidate_url');
    expect(
      readStoredCheckoutSettings({ external_revalidate_url: HOOK }),
    ).not.toHaveProperty('external_revalidate_url');
  });

  it('never travels in the public storefront projection', () => {
    const pub = publicCheckoutSettings(stored);
    expect(pub).toBeDefined();
    expect(pub).not.toHaveProperty('external_revalidate_url');
    expect(JSON.stringify(pub)).not.toContain('api/revalidate');
    // The block is exactly the one of a store without the endpoint.
    expect(pub).toStrictEqual(
      publicCheckoutSettings({ external_site_url: SITE }),
    );
  });

  it('a body that omits the key keeps it; an explicit empty value clears it', () => {
    const kept = normalizeCheckoutSettingsInput(
      withStoredCheckoutSettings({ phone_required: true }, stored),
    );
    expect(kept).toMatchObject({
      phone_required: true,
      external_site_url: SITE,
      external_revalidate_url: HOOK,
    });
    for (const empty of ['', null]) {
      const cleared = normalizeCheckoutSettingsInput(
        withStoredCheckoutSettings({ external_revalidate_url: empty }, stored),
      );
      expect(cleared).toMatchObject({ external_site_url: SITE });
      expect(cleared).not.toHaveProperty('external_revalidate_url');
    }
  });

  it('is cleared with the site, and does not follow a site on another host', () => {
    expect(
      normalizeCheckoutSettingsInput(
        withStoredCheckoutSettings({ external_site_url: '' }, stored),
      ),
    ).toBeNull();
    const moved = normalizeCheckoutSettingsInput(
      withStoredCheckoutSettings(
        { external_site_url: 'https://other.example/' },
        stored,
      ),
    );
    expect(moved).toMatchObject({
      external_site_url: 'https://other.example/',
    });
    expect(moved).not.toHaveProperty('external_revalidate_url');
    // The www twin of the same site keeps it.
    expect(
      normalizeCheckoutSettingsInput(
        withStoredCheckoutSettings(
          { external_site_url: 'https://www.mollstrands.se' },
          stored,
        ),
      ),
    ).toMatchObject({ external_revalidate_url: HOOK });
  });

  it('a change is an audited external-site change', () => {
    const none = readStoredCheckoutSettings({ external_site_url: SITE });
    const set = readStoredCheckoutSettings(stored);
    expect(changedExternalFields(none, set)).toEqual([
      'external_revalidate_url',
    ]);
    expect(changedExternalFields(set, none)).toEqual([
      'external_revalidate_url (cleared)',
    ]);
    expect(changedExternalFields(set, set)).toEqual([]);
  });
});
