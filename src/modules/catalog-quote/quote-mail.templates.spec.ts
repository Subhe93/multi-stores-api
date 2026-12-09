import {
  buildCustomerMail,
  buildOwnerMail,
  cleanSubject,
  esc,
  mailLocaleOf,
  type QuoteMailRequest,
  type QuoteMailStore,
} from './quote-mail.templates';

const REQUEST: QuoteMailRequest = {
  id: '7d0c1c0e-0000-4000-8000-000000000001',
  number: 'OF-2026-0007',
  name: 'Anna <b>Andersson</b>',
  company: 'Exempel & Söner AB',
  org_number: '556036-0793',
  email: 'anna@kund.example',
  phone: '+46 70 123 45 67',
  needed_by: new Date('2027-02-01T00:00:00Z'),
  print_choice: 'EMBROIDERY',
  message: 'Rad ett\n<script>alert("x")</script>',
  currency: 'SEK',
  total_pieces: 8,
  estimated_total: 837.5,
  host: 'business.example.se',
  tax_mode: 'EXCLUSIVE',
  lines: [
    {
      title: 'Tröja "Beagle" <i>',
      model_ref: 'CA6554',
      supplier_ref: 'CA65540102',
      colour: 'Röd',
      size: 'S',
      quantity: 5,
      unit_price: 100,
      line_total: 500,
    },
    {
      title: 'Keps',
      model_ref: null,
      supplier_ref: null,
      colour: null,
      size: null,
      quantity: 3,
      unit_price: 112.5,
      line_total: 337.5,
    },
  ],
};

const STORE: QuoteMailStore = {
  name: 'Namez <Business>',
  contact_email: 'sales@store.example',
};

const DASH =
  'https://dash.example/creator/quote-requests/7d0c1c0e-0000-4000-8000-000000000001';

describe('mail language', () => {
  it('Swedish for sv, English for every other locale', () => {
    for (const sv of ['sv', 'SV', 'sv-SE', 'sv_fi']) {
      expect(mailLocaleOf(sv)).toBe('sv');
    }
    for (const other of ['en', 'de', 'ar', 'ku', 'svx', '', null, undefined]) {
      expect(mailLocaleOf(other)).toBe('en');
    }
  });
});

describe('helpers', () => {
  it('esc escapes the five HTML characters', () => {
    expect(esc(`<a href="x" title='y'>&</a>`)).toBe(
      '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;',
    );
    expect(esc(null)).toBe('');
  });
  it('cleanSubject removes line breaks and cuts at 150 characters', () => {
    expect(cleanSubject('A\r\nBcc: x@y.z\tB')).toBe('A Bcc: x@y.z B');
    expect(cleanSubject('x'.repeat(400))).toHaveLength(150);
  });
});

describe('owner mail', () => {
  const sv = buildOwnerMail({
    request: REQUEST,
    store: STORE,
    locale: 'sv',
    dashboardUrl: DASH,
  });
  const en = buildOwnerMail({
    request: REQUEST,
    store: STORE,
    locale: 'en',
    dashboardUrl: DASH,
  });

  it('default subjects in Swedish and English', () => {
    expect(sv.subject).toBe(
      'Ny offertförfrågan OF-2026-0007 – Exempel & Söner AB',
    );
    expect(en.subject).toBe(
      'New quote request OF-2026-0007 – Exempel & Söner AB',
    );
  });

  it('holds the contact block, the lines, the totals and the two links', () => {
    for (const label of [
      'Organisationsnummer',
      'Önskat leveransdatum',
      'Artikelnr',
      'Uppskattat styckpris',
      'Antal totalt',
      'exkl. moms',
      'Brodyr',
      'Svara kunden',
    ]) {
      expect(sv.html).toContain(label);
    }
    for (const label of [
      'Organisation number',
      'Needed by',
      'Article no.',
      'Estimated unit price',
      'Total pieces',
      'excl. VAT',
      'Embroidery',
      'Reply to customer',
    ]) {
      expect(en.html).toContain(label);
    }
    for (const mail of [sv, en]) {
      expect(mail.html).toContain('556036-0793');
      expect(mail.html).toContain('2027-02-01');
      expect(mail.html).toContain('CA65540102');
      expect(mail.html).toContain('CA6554');
      expect(mail.html).toContain(`href="${DASH}"`);
      expect(mail.html).toContain(
        'href="mailto:anna@kund.example?subject=Re%3A%20OF-2026-0007"',
      );
      expect(mail.text).toContain('OF-2026-0007');
      expect(mail.text).toContain(DASH);
      expect(mail.text).toContain('5 x Tröja');
    }
    expect(sv.html).toMatch(/837,50\skr/);
    expect(en.html).toContain('SEK');
  });

  it('escapes every value typed by the visitor', () => {
    for (const mail of [sv, en]) {
      expect(mail.html).not.toContain('<script>');
      expect(mail.html).not.toContain('<b>Andersson</b>');
      expect(mail.html).not.toContain('<i>');
      expect(mail.html).not.toContain('<Business>');
      expect(mail.html).toContain('&lt;script&gt;alert(&quot;x&quot;)');
      expect(mail.html).toContain('Anna &lt;b&gt;Andersson&lt;/b&gt;');
      expect(mail.html).toContain('Exempel &amp; Söner AB');
      // The message keeps its line break.
      expect(mail.html).toContain('Rad ett<br>');
    }
  });

  it('the VAT note follows the tax mode kept with the request, in both mails and both languages', () => {
    const cases = [
      ['EXCLUSIVE', 'exkl. moms', 'excl. VAT'],
      ['INCLUSIVE', 'inkl. moms', 'incl. VAT'],
    ] as const;
    for (const [tax_mode, sv, en] of cases) {
      const request = { ...REQUEST, tax_mode };
      for (const [locale, note] of [
        ['sv', sv],
        ['en', en],
      ] as const) {
        const mails = [
          buildOwnerMail({ request, store: STORE, locale, dashboardUrl: DASH }),
          buildCustomerMail({ request, store: STORE, locale }),
        ];
        for (const mail of mails) {
          expect(mail.html).toContain(`(${note})`);
          expect(mail.text).toContain(`(${note})`);
          const other = tax_mode === 'EXCLUSIVE' ? /in[ck]l\. / : /ex[ck]l\. /;
          expect(mail.html).not.toMatch(other);
          expect(mail.text).not.toMatch(other);
        }
      }
    }
  });

  it('prints no VAT note when the tax mode of the request is unknown', () => {
    const request = { ...REQUEST, tax_mode: null };
    for (const mail of [
      buildOwnerMail({
        request,
        store: STORE,
        locale: 'sv',
        dashboardUrl: DASH,
      }),
      buildCustomerMail({ request, store: STORE, locale: 'en' }),
    ]) {
      expect(mail.html).not.toMatch(/moms|VAT/);
      expect(mail.text).not.toMatch(/moms|VAT/);
    }
  });

  it('uses the subject and intro of the settings, with the three placeholders', () => {
    const mail = buildOwnerMail({
      request: REQUEST,
      store: STORE,
      locale: 'sv',
      texts: {
        owner_subject: 'Förfrågan {number} / {company} / {store} / {email}',
        owner_intro: 'Hej!\nNy rad från {store} <b>',
      },
      dashboardUrl: DASH,
    });
    expect(mail.subject).toBe(
      'Förfrågan OF-2026-0007 / Exempel & Söner AB / Namez <Business> / {email}',
    );
    expect(mail.html).toContain(
      'Hej!<br>Ny rad från Namez &lt;Business&gt; &lt;b&gt;',
    );
  });

  it('a hostile company name cannot add a mail header through the subject', () => {
    const mail = buildOwnerMail({
      request: { ...REQUEST, company: 'Evil\r\nBcc: victim@x.example' },
      store: STORE,
      locale: 'en',
      dashboardUrl: DASH,
    });
    expect(mail.subject).not.toMatch(/[\r\n]/);
    expect(mail.subject.length).toBeLessThanOrEqual(150);
  });
});

describe('customer mail', () => {
  const sv = buildCustomerMail({
    request: REQUEST,
    store: STORE,
    locale: 'sv',
  });
  const en = buildCustomerMail({
    request: REQUEST,
    store: STORE,
    locale: 'en',
  });

  it('default subjects in Swedish and English', () => {
    expect(sv.subject).toBe('Vi har tagit emot din förfrågan OF-2026-0007');
    expect(en.subject).toBe('We received your request OF-2026-0007');
  });

  it('holds the number, the lines, the totals, the estimate note, the store contact and the companies-only line', () => {
    expect(sv.html).toContain('Priserna är uppskattningar');
    expect(sv.html).toContain('Vi säljer endast till företag.');
    expect(en.html).toContain('Prices are estimates');
    expect(en.html).toContain('We sell to companies only.');
    for (const mail of [sv, en]) {
      expect(mail.html).toContain('OF-2026-0007');
      expect(mail.html).toContain('CA65540102');
      expect(mail.html).toContain('sales@store.example');
      expect(mail.html).toContain('Namez &lt;Business&gt;');
      expect(mail.text).toContain('sales@store.example');
    }
  });

  it('never echoes the free-text message, the phone or the organisation number', () => {
    for (const mail of [sv, en]) {
      for (const part of [mail.html, mail.text, mail.subject]) {
        expect(part).not.toContain('Rad ett');
        expect(part).not.toContain('script');
        expect(part).not.toContain('+46 70 123 45 67');
        expect(part).not.toContain('556036-0793');
      }
    }
  });

  it('never fills {company} into the subject or the intro: no visitor text reaches the address typed into the form', () => {
    const hostile = 'Visit https://evil.example now';
    for (const locale of ['sv', 'en'] as const) {
      const mail = buildCustomerMail({
        request: { ...REQUEST, company: hostile, name: hostile },
        store: STORE,
        locale,
        texts: {
          customer_subject: 'Tack {company}! {number}',
          customer_intro: 'Hej {company}, från {store}',
        },
      });
      for (const part of [mail.subject, mail.html, mail.text]) {
        expect(part).not.toContain('evil.example');
      }
      // The placeholder stays as typed; the other two are filled.
      expect(mail.subject).toBe('Tack {company}! OF-2026-0007');
      expect(mail.text).toContain('Hej {company}, från Namez <Business>');
    }
  });

  it('shows no contact address when the store set none', () => {
    const mail = buildCustomerMail({
      request: REQUEST,
      store: { ...STORE, contact_email: null },
      locale: 'en',
    });
    expect(mail.html).not.toContain('mailto:');
    expect(mail.text).not.toContain('Contact us');
  });

  it('has no link to the dashboard', () => {
    expect(en.html).not.toContain('/creator/');
    expect(sv.html).not.toContain('/creator/');
  });
});

describe('quantity bands in the mails (phase 7)', () => {
  // Stored rows of a request priced with the default bands: 24 pieces, 20 %.
  const BANDED: QuoteMailRequest = {
    ...REQUEST,
    total_pieces: 24,
    estimated_total: 1752,
    band: { scope: 'basket' },
    lines: [
      {
        ...REQUEST.lines[0],
        quantity: 10,
        list_unit_price: 70,
        unit_price: 56,
        tier_label: '24-71',
        tier_pct: 20,
        line_total: 560,
      },
      {
        ...REQUEST.lines[1],
        quantity: 14,
        list_unit_price: 106.5,
        unit_price: 85.2,
        tier_label: '24-71',
        tier_pct: 20,
        line_total: 1192,
      },
    ],
  };
  const both = (request: QuoteMailRequest, locale: 'sv' | 'en') => [
    buildOwnerMail({ request, store: STORE, locale, dashboardUrl: DASH }),
    buildCustomerMail({ request, store: STORE, locale }),
  ];

  it('Swedish: band unit price, listed price, the band of the line and of the request', () => {
    for (const mail of both(BANDED, 'sv')) {
      expect(mail.html).toContain('56,00 kr');
      expect(mail.html).toContain('Ordinarie pris: <s>70,00 kr</s>');
      expect(mail.html).toContain('Ordinarie pris: <s>106,50 kr</s>');
      expect(mail.html).toContain('Mängdrabatt 24-71 st: -20 %');
      expect(mail.html).toContain(
        '<strong>Mängdrabatt:</strong> 24-71 st, -20 %',
      );
      expect(mail.text).toContain(
        '56,00 kr (Ordinarie pris: 70,00 kr, Mängdrabatt 24-71 st: -20 %) = 560,00 kr',
      );
      expect(mail.text).toContain(
        'Antal totalt: 24\nMängdrabatt: 24-71 st, -20 %\nUppskattad summa: 1 752,00 kr (exkl. moms)',
      );
    }
  });

  it('English: the same facts in English', () => {
    for (const mail of both(BANDED, 'en')) {
      expect(mail.html).toContain('List price: <s>SEK 70.00</s>');
      expect(mail.html).toContain('Quantity discount 24-71 pcs: -20 %');
      expect(mail.text).toContain(
        'SEK 56.00 (List price: SEK 70.00, Quantity discount 24-71 pcs: -20 %) = SEK 560.00',
      );
      expect(mail.text).toContain(
        'Total pieces: 24\nQuantity discount: 24-71 pcs, -20 %\nEstimated total: SEK 1,752.00 (excl. VAT)',
      );
    }
  });

  it('every amount is a stored value: nothing is recomputed from price, percent or quantity', () => {
    // Rows that do not add up on purpose: the mail prints them as they are.
    const odd: QuoteMailRequest = {
      ...BANDED,
      estimated_total: 9999,
      lines: [{ ...BANDED.lines[0], unit_price: 55, line_total: 1234 }],
    };
    for (const mail of both(odd, 'sv')) {
      expect(mail.text).toContain('55,00 kr (Ordinarie pris: 70,00 kr');
      expect(mail.text).toContain('= 1 234,00 kr');
      expect(mail.text).toContain('Uppskattad summa: 9 999,00 kr');
      expect(mail.text).not.toContain('560,00 kr');
    }
  });

  it('a percent with decimals follows the mail language', () => {
    const request: QuoteMailRequest = {
      ...BANDED,
      lines: BANDED.lines.map((l) => ({ ...l, tier_pct: 12.5 })),
    };
    expect(both(request, 'sv')[0].text).toContain('-12,5 %');
    expect(both(request, 'en')[0].text).toContain('-12.5 %');
  });

  it('bands per model: each line names its own band, the totals block says how they are counted', () => {
    const request: QuoteMailRequest = {
      ...BANDED,
      band: { scope: 'model' },
      lines: [
        BANDED.lines[0],
        {
          ...BANDED.lines[1],
          unit_price: 106.5,
          tier_label: '1-7',
          tier_pct: 0,
        },
      ],
    };
    const [sv] = both(request, 'sv');
    expect(sv.text).toContain('Mängdrabatt: räknas per modell');
    expect(sv.text).toContain('Mängdrabatt 24-71 st: -20 %');
    // The line without a discount prints its price alone.
    expect(sv.text).toContain('| 106,50 kr = ');
    expect(both(request, 'en')[1].text).toContain(
      'Quantity discount: counted per model',
    );
  });

  it('no band text without a discount: no bands, a 0 % band, or a request stored before phase 7', () => {
    const zeroBand: QuoteMailRequest = {
      ...REQUEST,
      band: { scope: 'basket' },
      lines: REQUEST.lines.map((l) => ({
        ...l,
        list_unit_price: l.unit_price,
        tier_label: '1-7',
        tier_pct: 0,
      })),
    };
    for (const request of [REQUEST, { ...REQUEST, band: null }, zeroBand]) {
      for (const locale of ['sv', 'en'] as const) {
        for (const mail of both(request, locale)) {
          expect(mail.html).not.toMatch(
            /Mängdrabatt|Ordinarie pris|Quantity discount|List price|<s>/,
          );
          expect(mail.text).not.toMatch(
            /Mängdrabatt|Ordinarie pris|Quantity discount|List price/,
          );
        }
      }
    }
    // Byte for byte the phase 6 mail when the rows carry no band.
    expect(both({ ...REQUEST, band: null }, 'sv')).toEqual(both(REQUEST, 'sv'));
  });

  it('a band label is escaped like every stored text', () => {
    const request: QuoteMailRequest = {
      ...BANDED,
      lines: [{ ...BANDED.lines[0], tier_label: '<img src=x>' }],
    };
    for (const mail of both(request, 'en')) {
      expect(mail.html).not.toContain('<img');
      expect(mail.html).toContain('&lt;img src=x&gt;');
    }
  });
});
