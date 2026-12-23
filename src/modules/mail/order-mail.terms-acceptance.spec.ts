import type { ConfigService } from '@nestjs/config';
import type { PrismaClient } from '@prisma/client';
import { MailService } from './mail.service';
import type { PrismaService } from '../../prisma/prisma.service';
import type { CryptoService } from '../../common/crypto/crypto.service';
import type { NotificationTemplatesService } from '../notification-templates/notification-templates.service';
import {
  formatOrderDateTime,
  loadOrderForEmail,
  renderTermsAcceptance,
  type OrderEmailEvent,
} from './order-mail.helpers';

// M190 terms-acceptance line of the customer's order confirmation: "You
// accepted the purchase terms (version X) on <date time>." plus links to the
// terms and the privacy policy, in the email's language. Only for an order
// that carries an acceptance; never the IP, the user agent or the hash.

type Internals = Record<string, (...args: unknown[]) => Promise<unknown>>;

const LOCALES = ['en', 'ar', 'tr', 'de', 'fr', 'sv', 'ku'] as const;
const ACCEPTED_AT = new Date('2026-12-22T10:15:30.000Z');
const ACCEPTED = {
  accepted_at: ACCEPTED_AT.toISOString(),
  terms_url: 'https://mollstrands.se/kopvillkor',
  privacy_url: 'https://mollstrands.se/integritetspolicy?a=1&b=2',
  refund_url: null,
  terms_version: '2026-12',
  text: 'Jag godkänner köpvillkoren och har tagit del av integritetspolicyn',
  locale: 'sv',
  source: 'kustom',
  hash: 'abc123hash',
  ip: '203.0.113.7',
  user_agent: 'Mozilla/5.0 (X11)',
};
const SECRETS = ['203.0.113.7', 'Mozilla', 'abc123hash', 'user_agent'];
const ORDER_URL = 'http://localhost:3003/store/prima/account/orders/o1';

const PHRASES: Record<(typeof LOCALES)[number], [string, string, string]> = {
  en: [
    'You accepted the purchase terms (version 2026-12) on ',
    'Purchase terms',
    'Privacy policy',
  ],
  ar: [
    'وافقتَ على شروط الشراء (الإصدار 2026-12) بتاريخ ',
    'شروط الشراء',
    'سياسة الخصوصية',
  ],
  tr: [
    ' tarihinde satın alma koşullarını (sürüm 2026-12) kabul ettiniz.',
    'Satın alma koşulları',
    'Gizlilik politikası',
  ],
  de: [
    'Sie haben die Kaufbedingungen (Version 2026-12) am ',
    'Kaufbedingungen',
    'Datenschutzerklärung',
  ],
  fr: [
    'Vous avez accepté les conditions d’achat (version 2026-12) le ',
    'Conditions d’achat',
    'Politique de confidentialité',
  ],
  sv: [
    'Du godkände köpvillkoren (version 2026-12) den ',
    'Köpvillkor',
    'Integritetspolicy',
  ],
  ku: [
    'We mercên kirînê (guhertoya 2026-12) di ',
    'Mercên kirînê',
    'Siyaseta nepenîtiyê',
  ],
};

function emailOrder(termsAcceptance: unknown) {
  return {
    id: 'o1',
    order_number: 'MS-1',
    store_id: 's1',
    hostname: null,
    currency: 'SEK',
    total: 100,
    subtotal: 100,
    discount_amount: 0,
    shipping_cost: 0,
    shipping_tax_amount: 0,
    shipping_method_name: null,
    tax_lines: null,
    tax_rate_bp: 0,
    tax_amount: 0,
    tax_pricing_mode: 'INCLUSIVE',
    created_at: new Date('2026-12-22T10:15:00Z'),
    payment_method: 'KUSTOM',
    payment_status: 'paid',
    card_brand: null,
    card_last4: null,
    customer_type: null,
    customer: {
      id: 'c1',
      first_name: 'Anna',
      last_name: 'Lind',
      user: { email: 'anna@example.com' },
    },
    address: null,
    items: [],
    // Absent for a store that never had the column value (default omit).
    ...(termsAcceptance !== undefined && { terms_acceptance: termsAcceptance }),
  };
}

function build(
  opts: {
    terms?: unknown;
    locale?: string;
    settings?: unknown;
    /** DB template body, rendered by a minimal `{{var}}` replacer. */
    template?: { html: string; text: string } | null;
  } = {},
) {
  const prisma = {
    order: {
      findUnique: jest.fn((_args: unknown) =>
        Promise.resolve(emailOrder(opts.terms)),
      ),
    },
    store: {
      findUnique: jest.fn(() =>
        Promise.resolve({
          id: 's1',
          slug: 'prima',
          name: 'Prima',
          custom_domain: null,
          logo_url: null,
          notification_email: null,
          currency: 'SEK',
          checkout_settings: opts.settings ?? null,
          language_config: { primary_locale: opts.locale ?? 'sv' },
          creator: { user: { email: 'owner@example.com' } },
        }),
      ),
    },
    customer: {
      findUnique: jest.fn(() =>
        Promise.resolve({ first_name: 'Anna', last_name: 'Lind' }),
      ),
    },
    platformConfig: {
      findFirst: jest.fn(() =>
        Promise.resolve({ platform_name: 'Namez AB', default_currency: 'SEK' }),
      ),
    },
  };
  const template =
    opts.template === undefined
      ? {
          html: '{{items_html}}{{total}}{{order_button}}',
          text: 'T{{order_url_text}}',
        }
      : opts.template;
  const fill = (body: string, vars: Record<string, string>) =>
    body.replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, key: string) => vars[key] ?? '');
  const templates = {
    render: jest.fn(
      (_event: string, _locale: string, vars: Record<string, string>) =>
        Promise.resolve(
          template
            ? {
                subject: 'Subject',
                html: fill(template.html, vars),
                text: fill(template.text, vars),
              }
            : null,
        ),
    ),
  };
  const service = new MailService(
    { get: () => undefined } as unknown as ConfigService,
    prisma as unknown as PrismaService,
    {} as CryptoService,
    templates as unknown as NotificationTemplatesService,
  );
  const sendMail = jest.fn(
    (_message: { to: string; html: string; text: string }) =>
      Promise.resolve({}),
  );
  const internals = service as unknown as Internals;
  jest.spyOn(internals, 'resolveStoreConfig').mockResolvedValue(null);
  jest.spyOn(internals, 'resolveConfig').mockResolvedValue({
    host: 'smtp.test',
    port: 587,
    secure: false,
    from: 'shop@example.com',
  });
  jest
    .spyOn(
      service as unknown as Record<string, () => unknown>,
      'transporterFor',
    )
    .mockReturnValue({ sendMail });
  jest.spyOn(internals, 'logDelivery').mockResolvedValue(undefined);
  return { service, prisma, templates, sendMail };
}

const renderedVars = (templates: { render: jest.Mock }) =>
  (templates.render.mock.calls[0] as unknown[])[2] as Record<string, string>;

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

describe('formatOrderDateTime', () => {
  it('states date, time and zone (Europe/Stockholm by default)', () => {
    const sv = formatOrderDateTime(ACCEPTED_AT, 'sv');
    expect(sv).toContain('22 december 2026');
    expect(sv).toContain('11:15');
    expect(sv).toMatch(/CET|GMT\+1/);
    const en = formatOrderDateTime(ACCEPTED_AT, 'en');
    expect(en).toContain('December 22, 2026');
    expect(en).toMatch(/11:15/);
    // Summer time is the zone's, not a fixed offset.
    expect(
      formatOrderDateTime(new Date('2026-07-01T10:15:00Z'), 'sv'),
    ).toContain('12:15');
    expect(formatOrderDateTime(ACCEPTED_AT, 'sv', 'UTC')).toContain('10:15');
  });

  it('never throws: an unknown zone falls back to an ISO stamp', () => {
    expect(formatOrderDateTime(ACCEPTED_AT, 'sv', 'Not/AZone')).toBe(
      '2026-12-22 10:15 UTC',
    );
  });
});

describe('renderTermsAcceptance', () => {
  it.each(LOCALES)(
    '%s: the line with version and date, both links, no IP',
    (locale) => {
      const { html, text } = renderTermsAcceptance(
        { terms_acceptance: ACCEPTED },
        locale,
      );
      const [sentence, termsLabel, privacyLabel] = PHRASES[locale];
      const date = formatOrderDateTime(ACCEPTED_AT, locale);
      for (const out of [html, text]) {
        expect(out).toContain(
          sentence.includes('’') && out === html ? esc(sentence) : sentence,
        );
        expect(out).toContain('2026-12');
        expect(out).toContain(out === html ? esc(date) : date);
        expect(out).not.toMatch(/\{version\}|\{date\}/);
        for (const secret of SECRETS) expect(out).not.toContain(secret);
      }
      expect(html).toContain(
        `<a href="https://mollstrands.se/kopvillkor" style="color:#52525b;text-decoration:underline;">${esc(termsLabel)}</a>`,
      );
      expect(html).toContain(
        `<a href="https://mollstrands.se/integritetspolicy?a=1&amp;b=2" style="color:#52525b;text-decoration:underline;">${esc(privacyLabel)}</a>`,
      );
      expect(text).toContain(
        `\n${termsLabel}: https://mollstrands.se/kopvillkor`,
      );
      expect(text).toContain(
        `\n${privacyLabel}: https://mollstrands.se/integritetspolicy?a=1&b=2`,
      );
    },
  );

  it('an unknown locale falls back to English', () => {
    expect(
      renderTermsAcceptance({ terms_acceptance: ACCEPTED }, 'pt').text,
    ).toContain('You accepted the purchase terms (version 2026-12) on ');
  });

  it('is empty for an order without an acceptance (or a broken one)', () => {
    for (const value of [
      undefined,
      null,
      {},
      'x',
      { ...ACCEPTED, accepted_at: 'never' },
      { ...ACCEPTED, terms_url: '' },
    ])
      expect(
        renderTermsAcceptance({ terms_acceptance: value }, 'sv'),
      ).toStrictEqual({ html: '', text: '' });
  });

  it('escapes every stored value and never links to a non-http target', () => {
    const { html, text } = renderTermsAcceptance(
      {
        terms_acceptance: {
          ...ACCEPTED,
          terms_version: '<b>v1</b>"',
          terms_url: 'javascript:alert(1)',
          privacy_url: 'https://x.se/p?"><script>alert(1)</script>',
        },
      },
      'en',
    );
    expect(html).not.toContain('<b>');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;b&gt;v1&lt;/b&gt;');
    expect(html).not.toContain('javascript:');
    expect(text).not.toContain('javascript:');
    // One link left: the privacy policy, with its quote escaped.
    expect(html.match(/<a /g)).toHaveLength(1);
    expect(html).toContain('href="https://x.se/p?&quot;&gt;&lt;script&gt;');
  });
});

describe('loadOrderForEmail', () => {
  it('opts the omitted column in and keeps the public projection only', async () => {
    const { prisma } = build({ terms: ACCEPTED });
    const order = await loadOrderForEmail(
      prisma as unknown as PrismaClient,
      'o1',
    );
    expect(prisma.order.findUnique.mock.calls[0][0]).toMatchObject({
      omit: { terms_acceptance: false },
    });
    const { ip: _i, user_agent: _u, hash: _h, ...publicView } = ACCEPTED;
    void _i;
    void _u;
    void _h;
    expect(order?.terms_acceptance).toStrictEqual(publicView);
    for (const secret of SECRETS)
      expect(JSON.stringify(order)).not.toContain(secret);
  });

  it('an order without one carries null', async () => {
    const { prisma } = build({ terms: null });
    const order = await loadOrderForEmail(
      prisma as unknown as PrismaClient,
      'o1',
    );
    expect(order?.terms_acceptance).toBeNull();
  });
});

describe('order confirmation email', () => {
  it.each(LOCALES)(
    '%s: a stored template that only prints {{order_button}} shows the line',
    async (locale) => {
      const { service, templates, sendMail } = build({
        terms: ACCEPTED,
        locale,
      });
      await service.dispatchOrderEmail('o1', 'order_confirmation');
      expect(sendMail).toHaveBeenCalledTimes(1);
      const message = sendMail.mock.calls[0][0];
      expect(message.to).toBe('anna@example.com');
      const expected = renderTermsAcceptance(
        { terms_acceptance: ACCEPTED },
        locale,
      );
      expect(expected.html).not.toBe('');
      expect(message.html).toContain(expected.html);
      expect(message.text).toContain(expected.text);
      expect(message.html).toContain(
        'href="https://mollstrands.se/kopvillkor"',
      );
      for (const secret of SECRETS) {
        expect(message.html).not.toContain(secret);
        expect(message.text).not.toContain(secret);
      }
      const vars = renderedVars(templates);
      expect(vars.terms_acceptance_html).toBe(expected.html);
      expect(vars.terms_acceptance_text).toBe(expected.text);
      // After the button, in the same placeholder.
      expect(vars.order_button.endsWith(expected.html)).toBe(true);
      expect(vars.order_button).toContain(`href="${ORDER_URL}"`);
      expect(vars.order_url_text.endsWith(expected.text)).toBe(true);
      for (const secret of SECRETS)
        expect(JSON.stringify(vars)).not.toContain(secret);
    },
  );

  it('is shown even when the email has no order link (store without customer accounts)', async () => {
    const { service, templates, sendMail } = build({
      terms: ACCEPTED,
      settings: { no_customer_accounts: true },
    });
    await service.dispatchOrderEmail('o1', 'order_confirmation');
    const expected = renderTermsAcceptance(
      { terms_acceptance: ACCEPTED },
      'sv',
    );
    expect(renderedVars(templates).order_button).toBe(expected.html);
    expect(renderedVars(templates).order_url_text).toBe(expected.text);
    expect(sendMail.mock.calls[0][0].html).toContain(expected.html);
  });

  it('the bundled fallback (no template) prints it too', async () => {
    const { service, sendMail } = build({ terms: ACCEPTED, template: null });
    await service.dispatchOrderEmail('o1', 'order_confirmation');
    const expected = renderTermsAcceptance(
      { terms_acceptance: ACCEPTED },
      'sv',
    );
    const message = sendMail.mock.calls[0][0];
    expect(message.html).toContain(expected.html);
    expect(message.text).toContain(expected.text);
    expect(message.text).toContain(
      'Du godkände köpvillkoren (version 2026-12)',
    );
    for (const secret of SECRETS) {
      expect(message.html).not.toContain(secret);
      expect(message.text).not.toContain(secret);
    }
  });

  it.each([
    ['a null column', null],
    ['no column value', undefined],
    ['a broken value', { terms_url: 'x' }],
  ])('%s: no line, no variables, the output of today', async (_name, terms) => {
    const button = `<p style="margin:20px 0;"><a href="${ORDER_URL}" style="display:inline-block;background:#18181b;color:#ffffff;text-decoration:none;font-size:14px;font-weight:600;padding:12px 20px;border-radius:8px;">Visa din beställning</a></p>`;
    const { service, templates, sendMail } = build({ terms });
    await service.dispatchOrderEmail('o1', 'order_confirmation');
    const vars = renderedVars(templates);
    expect(vars).not.toHaveProperty('terms_acceptance_html');
    expect(vars).not.toHaveProperty('terms_acceptance_text');
    expect(vars.order_button).toBe(button);
    expect(vars.order_url_text).toBe(`\n\nVisa din beställning: ${ORDER_URL}`);
    expect(sendMail.mock.calls[0][0].html).not.toContain('köpvillkoren');

    // Bundled fallback: byte-identical to an order that never had the column.
    const withValue = build({ terms, template: null });
    await withValue.service.dispatchOrderEmail('o1', 'order_confirmation');
    const never = build({ template: null });
    await never.service.dispatchOrderEmail('o1', 'order_confirmation');
    expect(withValue.sendMail.mock.calls[0][0].html).toBe(
      never.sendMail.mock.calls[0][0].html,
    );
    expect(withValue.sendMail.mock.calls[0][0].text).toBe(
      never.sendMail.mock.calls[0][0].text,
    );
  });

  it('only the customer confirmation carries it: not the owner email, not the later status emails', async () => {
    const others: OrderEmailEvent[] = [
      'new_order_owner',
      'order_shipped',
      'order_delivered',
      'order_cancelled',
      'order_refunded',
    ];
    for (const event of others) {
      const { service, templates, sendMail } = build({ terms: ACCEPTED });
      await service.dispatchOrderEmail('o1', event, {
        trackingNumber: 'SE1',
        reason: 'x',
        refundAmount: 10,
      });
      expect(sendMail).toHaveBeenCalled();
      const vars = renderedVars(templates);
      expect(vars).not.toHaveProperty('terms_acceptance_html');
      expect(vars.order_button).not.toContain('köpvillkoren');
      expect(sendMail.mock.calls[0][0].html).not.toContain('köpvillkoren');
    }
  });
});
