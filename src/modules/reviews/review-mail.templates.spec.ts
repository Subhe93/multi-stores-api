import { PLATFORM_EMAIL_LOCALES } from '../../../prisma/platform-email-templates';
import {
  REVIEW_MAIL_LOCALES,
  REVIEW_OWNER_TEXT,
  REVIEW_REQUEST_TEXT,
  buildReviewOwnerMail,
  buildReviewRequestMail,
  excerpt,
  formatReviewMailDate,
  reviewMailLocaleOf,
  reviewStars,
  type ReviewMailLocale,
} from './review-mail.templates';

// M183: the two bundled review mails exist in every platform email locale
// (Kurdish Kurmanji included), translated, with the English placeholders.

const tokensOf = (s: string): string[] =>
  Array.from(s.match(/\{\{?[a-z_#/ ]+\}?\}/gi) ?? []).sort();

/** Keys that are a pure format string (identical in every language). */
const FORMAT_ONLY = new Set(['item']);

const tables: [string, Record<ReviewMailLocale, Record<string, string>>][] = [
  ['review_request', REVIEW_REQUEST_TEXT as never],
  ['review_pending_owner', REVIEW_OWNER_TEXT as never],
];

const requestInput = (locale: ReviewMailLocale) => ({
  locale,
  storeName: 'Namez',
  logoUrl: 'https://api.example.test/uploads/logo.email.png',
  orderNumber: 'ORD-1042',
  links: [
    {
      title: 'Namnhalsband',
      url: 'https://namez.se/reviews/write#token=aaa.bbb.ccc',
    },
    { title: 'Mugg', url: 'https://namez.se/reviews/write#token=ddd.eee.fff' },
  ],
  expiresAt: '2027-03-12T10:00:00.000Z',
});

const ownerInput = (locale: ReviewMailLocale) => ({
  locale,
  storeName: 'Namez',
  count: 2,
  pending: 5,
  items: [
    { rating: 4, product: 'Mugg', name: 'Anna S.', excerpt: 'Very nice.' },
    { rating: 2, product: 'Ring', name: 'Bo', excerpt: '' },
  ],
  url: 'https://dashboard.example.test/creator/reviews',
});

describe('review mail locales', () => {
  it('REVIEW_MAIL_LOCALES equals PLATFORM_EMAIL_LOCALES', () => {
    expect([...REVIEW_MAIL_LOCALES]).toEqual([...PLATFORM_EMAIL_LOCALES]);
  });

  it.each(tables)(
    '%s: every locale has every key, non-empty, with the English placeholders',
    (_name, table) => {
      const keys = Object.keys(table.en).sort();
      for (const locale of REVIEW_MAIL_LOCALES) {
        expect([locale, Object.keys(table[locale]).sort()]).toEqual([
          locale,
          keys,
        ]);
        for (const key of keys) {
          const value = table[locale][key];
          expect([locale, key, value.trim().length > 0]).toEqual([
            locale,
            key,
            true,
          ]);
          expect([locale, key, tokensOf(value)]).toEqual([
            locale,
            key,
            tokensOf(table.en[key]),
          ]);
        }
      }
    },
  );

  it.each(tables)(
    '%s: no locale is an English copy (format-only keys aside)',
    (_name, table) => {
      for (const locale of REVIEW_MAIL_LOCALES) {
        if (locale === 'en') continue;
        for (const key of Object.keys(table.en)) {
          if (FORMAT_ONLY.has(key)) continue;
          expect([locale, key, table[locale][key] !== table.en[key]]).toEqual([
            locale,
            key,
            true,
          ]);
        }
      }
    },
  );

  it('reviewMailLocaleOf takes the language part, else English', () => {
    expect(reviewMailLocaleOf('sv-SE')).toBe('sv');
    expect(reviewMailLocaleOf('ku')).toBe('ku');
    expect(reviewMailLocaleOf('AR_sa')).toBe('ar');
    expect(reviewMailLocaleOf('xx')).toBe('en');
    expect(reviewMailLocaleOf(null)).toBe('en');
    expect(reviewMailLocaleOf(undefined)).toBe('en');
  });
});

describe('buildReviewRequestMail', () => {
  it.each([...REVIEW_MAIL_LOCALES])(
    '%s: one button per product, the date in the language, rtl only for ar',
    (locale) => {
      const mail = buildReviewRequestMail(requestInput(locale));
      const t = REVIEW_REQUEST_TEXT[locale];
      const buttons = mail.html.split('#token=').length - 1;
      expect(buttons).toBe(2);
      expect(mail.html.includes('dir="rtl"')).toBe(locale === 'ar');
      const date = formatReviewMailDate('2027-03-12T10:00:00.000Z', locale);
      expect(mail.text).toContain(date);
      expect(mail.text).toContain(t.title);
      expect(mail.text).toContain(
        '• Namnhalsband: https://namez.se/reviews/write#token=aaa.bbb.ccc',
      );
      expect(mail.subject).toContain('Namez');
      expect(mail.subject).not.toMatch(/[\r\n]/);
      expect(mail.html).toContain('ORD-1042');
    },
  );

  it('ku is Kurmanji text, ltr', () => {
    const mail = buildReviewRequestMail(requestInput('ku'));
    expect(mail.subject).toBe('Siparîşa we ya ji Namez çawa bû?');
    expect(mail.html).not.toContain('dir="rtl"');
    expect(mail.text).toContain('2027');
  });

  it('escapes the store name, product titles and order number', () => {
    const mail = buildReviewRequestMail({
      ...requestInput('en'),
      storeName: '<script>alert(1)</script>',
      orderNumber: '<b>1</b>',
      links: [
        { title: '<img src=x onerror=alert(2)>', url: 'https://x.test/"a' },
      ],
    });
    expect(mail.html).not.toContain('<script>');
    expect(mail.html).not.toContain('<img src=x');
    expect(mail.html).not.toContain('<b>1</b>');
    expect(mail.html).toContain('&lt;script&gt;');
    expect(mail.html).not.toContain('href="https://x.test/"a"');
  });

  it('the subject is one line of at most 150 characters', () => {
    const mail = buildReviewRequestMail({
      ...requestInput('en'),
      storeName: `Shop\r\nBcc: evil@example.test ${'x'.repeat(300)}`,
    });
    expect(mail.subject).not.toMatch(/[\r\n]/);
    expect(mail.subject.length).toBeLessThanOrEqual(150);
  });

  it('a "$&" in a value is inserted literally', () => {
    const mail = buildReviewRequestMail({
      ...requestInput('en'),
      storeName: 'A$&B',
    });
    expect(mail.subject).toBe('How do you like your order from A$&B?');
  });
});

describe('buildReviewOwnerMail', () => {
  it.each([...REVIEW_MAIL_LOCALES])(
    '%s: counts, stars, button url; rtl only for ar',
    (locale) => {
      const mail = buildReviewOwnerMail(ownerInput(locale));
      expect(mail.subject).toContain('(2)');
      expect(mail.subject).toContain('Namez');
      expect(mail.text).toContain('5');
      expect(mail.text).toContain('★★★★☆ Mugg — Anna S.');
      expect(mail.text).toContain('★★☆☆☆ Ring — Bo');
      expect(mail.text).toContain(
        'https://dashboard.example.test/creator/reviews',
      );
      expect(mail.html).toContain(
        'href="https://dashboard.example.test/creator/reviews"',
      );
      expect(mail.html.includes('dir="rtl"')).toBe(locale === 'ar');
    },
  );

  it('escapes product titles, names, excerpts and the store name', () => {
    const mail = buildReviewOwnerMail({
      ...ownerInput('en'),
      storeName: '<script>s</script>',
      items: [
        {
          rating: 5,
          product: '<script>p</script>',
          name: '<b>n</b>',
          excerpt: '<i>e</i>',
        },
      ],
    });
    for (const raw of ['<script>', '<b>n</b>', '<i>e</i>']) {
      expect(mail.html).not.toContain(raw);
    }
    expect(mail.subject.length).toBeLessThanOrEqual(150);
  });

  it('helpers: stars clamp to 0..5, excerpt cuts on code points', () => {
    expect(reviewStars(5)).toBe('★★★★★');
    expect(reviewStars(9)).toBe('★★★★★');
    expect(reviewStars(0)).toBe('☆☆☆☆☆');
    expect(excerpt('😀'.repeat(150), 140)).toBe(`${'😀'.repeat(140)}…`);
    expect(excerpt('  short\n text ')).toBe('short text');
  });
});
