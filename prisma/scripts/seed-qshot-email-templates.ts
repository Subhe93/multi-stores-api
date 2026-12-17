/**
 * Order emails of the store `qshot` in English and Arabic
 * (StoreNotificationTemplate rows; plans/qshot-store/PLAN.md 6.4):
 * order_confirmation, order_shipped, order_delivered, order_cancelled,
 * order_refunded and new_order_owner. Store level only: no other store and no
 * platform template is touched.
 *
 * The Arabic bodies are laid out right to left (dir="rtl", no letter-spacing)
 * with order and tracking numbers kept left to right. Products, totals and
 * the address are the pre-rendered variables of the mail service. Seller
 * details are static text taken from the store's trader details, so run this
 * again after they change.
 *
 * The mail service puts the customer's name and email address into the HTML
 * unescaped, and a guest can type any of them. The HTML bodies therefore never
 * print them: the address block (escaped by the mail service) names the
 * buyer, and only the plain text of the owner's email carries both.
 *
 * Offline preview (no database):
 *   npx ts-node prisma/scripts/seed-qshot-email-templates.ts --catalog=<catalog.json> --preview=<dir>
 * Against the database (environment loaded; dry run unless --apply):
 *   npx ts-node prisma/scripts/seed-qshot-email-templates.ts --catalog=<catalog.json> --expect-env=local [--apply]
 *
 * Options:
 *   --expect-env=local|production  required for every run that reads the database.
 *   --preview=<dir>      write rendered samples (html + txt); alone = offline.
 *   --dry-run            the default, accepted for clarity; refused with --apply.
 *   --backup-dir=<dir>   default see scripts/ops/backup-dir.js. Existing rows
 *                        are saved there before they are replaced.
 *
 * --apply is refused while the activation steps or the approval of the texts
 * are undecided in the catalogue, or the store has no trader details.
 */
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { checkBackupDir, resolveBackupDir } from '../../scripts/ops/backup-dir';
import * as lib from '../../scripts/ops/qshot-store-lib';

export const LOCALES = ['en', 'ar'] as const;
export type Locale = (typeof LOCALES)[number];

const TITLE_FONT: Record<Locale, string> = {
  en: "Urbanist,'Helvetica Neue',Helvetica,Arial,sans-serif",
  ar: 'Cairo,Tahoma,Arial,sans-serif',
};
const BODY_FONT: Record<Locale, string> = {
  en: "Manrope,'Helvetica Neue',Helvetica,Arial,sans-serif",
  ar: 'Cairo,Tahoma,Arial,sans-serif',
};
// Same palette as the theme step of qshot-store-setup.js.
const C = {
  ink: '#0d1442',
  muted: '#3c4570',
  link: '#2560cc',
  surface: '#f5f7ff',
  line: '#dde2f3',
};

const TRACKING_EVENT = 'order_shipped';
const ACTIVATION_EVENTS = ['order_shipped', 'order_delivered'];

interface EventCopy {
  subject: string;
  title: string;
  intro: string;
}

interface Copy {
  order: string;
  date: string;
  payment: string;
  yourOrder: string;
  address: string;
  trackingNumber: string;
  track: string;
  reason: string;
  refunded: string;
  customer: string;
  openOrder: string;
  activation: string;
  seller: string;
  orgNumber: string;
  vatNumber: string;
  help: string;
  terms: string;
  returns: string;
  events: Record<string, EventCopy>;
}

const COPY: Record<Locale, Copy> = {
  en: {
    order: 'Order number',
    date: 'Date',
    payment: 'Payment',
    yourOrder: 'Your order',
    address: 'Delivery address',
    trackingNumber: 'Tracking number',
    track: 'Track your package',
    reason: 'Reason',
    refunded: 'Refunded amount',
    customer: 'Customer',
    openOrder: 'Open the order',
    activation: 'Get your card ready',
    seller: 'Seller',
    orgNumber: 'Organisation number',
    vatNumber: 'VAT number',
    help: 'Questions about your order? Contact us with your order number.',
    terms: 'Terms of sale',
    returns: 'Returns policy',
    events: {
      order_confirmation: {
        subject: 'We have received your order {{order_number}}',
        title: 'Thank you for your order',
        intro:
          'We have received your order. {{payment_line}} Please check the details below and contact us as soon as possible if something is wrong. You will get another email when your order has been sent.',
      },
      order_shipped: {
        subject: 'Your order {{order_number}} has been sent',
        title: 'Your order is on its way',
        intro: 'Your order has been sent to the address below.',
      },
      order_delivered: {
        subject: 'Your order {{order_number}} has been delivered',
        title: 'Your order has been delivered',
        intro:
          'Try your card with a compatible phone before you start using it.',
      },
      order_cancelled: {
        subject: 'Your order {{order_number}} has been cancelled',
        title: 'Your order has been cancelled',
        intro: 'If a refund is made, you will get a separate email about it.',
      },
      order_refunded: {
        subject: 'Refund for your order {{order_number}}',
        title: 'We have made a refund',
        intro:
          'When the amount shows on your account depends on your bank or card issuer.',
      },
      new_order_owner: {
        subject: 'New order {{order_number}} - {{total}}',
        title: 'New order',
        intro: 'A new order of {{total}} has been placed in {{store_name}}.',
      },
    },
  },
  ar: {
    order: 'رقم الطلب',
    date: 'التاريخ',
    payment: 'الدفع',
    yourOrder: 'تفاصيل طلبك',
    address: 'عنوان التوصيل',
    trackingNumber: 'رقم التتبع',
    track: 'تتبّع شحنتك',
    reason: 'السبب',
    refunded: 'المبلغ المسترد',
    customer: 'العميل',
    openOrder: 'فتح الطلب',
    activation: 'جهّز بطاقتك للاستخدام',
    seller: 'البائع',
    orgNumber: 'رقم التسجيل',
    vatNumber: 'الرقم الضريبي',
    help: 'لديك سؤال عن طلبك؟ تواصل معنا واذكر رقم الطلب.',
    terms: 'شروط البيع',
    returns: 'سياسة الإرجاع',
    events: {
      order_confirmation: {
        subject: 'استلمنا طلبك {{order_number}}',
        title: 'شكراً لطلبك',
        intro:
          'استلمنا طلبك. {{payment_line}} راجع التفاصيل أدناه، وإن وجدت خطأ فتواصل معنا في أقرب وقت. ستصلك رسالة أخرى عند إرسال الطلب.',
      },
      order_shipped: {
        subject: 'أرسلنا طلبك {{order_number}}',
        title: 'طلبك في الطريق إليك',
        intro: 'أرسلنا طلبك إلى العنوان المذكور أدناه.',
      },
      order_delivered: {
        subject: 'وصل طلبك {{order_number}}',
        title: 'تم توصيل طلبك',
        intro: 'جرّب بطاقتك مع هاتف متوافق قبل أن تبدأ باستخدامها.',
      },
      order_cancelled: {
        subject: 'أُلغي طلبك {{order_number}}',
        title: 'تم إلغاء طلبك',
        intro: 'إذا رددنا لك مبلغاً فستصلك رسالة منفصلة بذلك.',
      },
      order_refunded: {
        subject: 'استرداد مبلغ عن طلبك {{order_number}}',
        title: 'رددنا لك المبلغ',
        intro:
          'يعتمد موعد ظهور المبلغ في حسابك على البنك أو الجهة المصدرة لبطاقتك.',
      },
      new_order_owner: {
        subject: 'طلب جديد {{order_number}} - {{total}}',
        title: 'طلب جديد',
        intro: 'وصل طلب جديد بقيمة {{total}} إلى متجر {{store_name}}.',
      },
    },
  },
};

export const EVENTS = Object.keys(COPY.en.events);

/** Static values the templates are built with. `null` = not known yet. */
export interface TemplateInput {
  storeName: Record<Locale, string>;
  /** Trader details of the store. */
  seller: Record<string, string> | null;
  /** Steps per locale, `[]` = decided: no activation section. */
  activationSteps: Record<Locale, string[]> | null;
}

export interface BuiltTemplate {
  event: string;
  subject: Record<Locale, string>;
  body_html: Record<Locale, string>;
  body_text: Record<Locale, string>;
}

/** Marks a missing value in a preview; --apply refuses before it is stored. */
const missing = (what: string) => `[MISSING: ${what}]`;

const esc = (v: string) =>
  v
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const ltr = (v: string) =>
  `<span dir="ltr" style="unicode-bidi:isolate;">${v}</span>`;

function sellerLines(input: TemplateInput, c: Copy, html: boolean): string[] {
  const s = input.seller;
  if (!s) return [missing('seller details')];
  const num = (v: string) => (html ? ltr(esc(v)) : v);
  const txt = (v: string) => (html ? esc(v) : v);
  return [
    txt(s.legal_name),
    txt([s.address_line1, s.address_line2].filter(Boolean).join(', ')),
    txt(`${s.postal_code} ${s.city}, ${s.country}`),
    `${c.orgNumber}: ${num(s.org_number)}`,
    ...(s.vat_number ? [`${c.vatNumber}: ${num(s.vat_number)}`] : []),
    num(s.support_email),
    num(s.phone),
  ];
}

function legalLinks(locale: Locale, c: Copy): Array<[string, string]> {
  const base = `{{store_url}}${locale === 'en' ? '' : `/${locale}`}/legal`;
  return [
    [c.terms, `${base}/terms`],
    [c.returns, `${base}/refund`],
  ];
}

function stepsFor(input: TemplateInput, locale: Locale): string[] {
  return input.activationSteps
    ? input.activationSteps[locale]
    : [missing('activation steps')];
}

function htmlFor(event: string, input: TemplateInput, locale: Locale): string {
  const c = COPY[locale];
  const e = c.events[event];
  const body = BODY_FONT[locale];
  const p = `margin:12px 0 0;font-family:${body};font-size:14px;line-height:1.7;color:${C.ink};`;
  // Address lines in Latin letters or digits keep their own order in an Arabic
  // email ("11122 Stockholm", "+46 ..."); the block stays right aligned.
  const ownOrder =
    locale === 'ar' ? 'unicode-bidi:plaintext;text-align:right;' : '';
  const heading = (label: string) =>
    `<h2 style="margin:32px 0 0;padding:0 0 8px;border-bottom:1px solid ${C.line};font-family:${TITLE_FONT[locale]};font-size:16px;line-height:1.4;font-weight:700;color:${C.ink};">${label}</h2>`;
  const button = (label: string, href: string) =>
    `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:24px 0 0;"><tr><td style="background:${C.ink};border-radius:8px;"><a href="${href}" style="display:inline-block;padding:13px 28px;font-family:${body};font-size:14px;font-weight:700;color:#ffffff;text-decoration:none;">${label}</a></td></tr></table>`;
  const fact = (label: string, value: string) =>
    `<tr><td style="padding:5px 0;font-family:${body};font-size:13px;line-height:1.5;color:${C.muted};">${label}</td><td style="padding:5px 0;font-family:${body};font-size:13px;line-height:1.5;font-weight:700;color:${C.ink};text-align:end;">${value}</td></tr>`;
  const facts = (rows: string) =>
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:24px 0 0;border-collapse:separate;background:${C.surface};border-radius:8px;"><tr><td style="padding:10px 18px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="width:100%;">${rows}</table></td></tr></table>`;

  const parts: string[] = [
    facts(
      [
        fact(c.order, ltr('{{order_number}}')),
        fact(c.date, '{{order_date}}'),
        event === 'order_refunded'
          ? `{{#if refund_amount}}${fact(c.refunded, ltr('{{refund_amount}}'))}{{/if}}`
          : `{{#if payment_method}}${fact(c.payment, '{{payment_method}}')}{{/if}}`,
        event === TRACKING_EVENT
          ? `{{#if tracking_number}}${fact(c.trackingNumber, ltr('{{tracking_number}}'))}{{/if}}`
          : '',
        event === 'order_cancelled'
          ? `{{#if reason}}${fact(c.reason, '{{reason}}')}{{/if}}`
          : '',
      ].join(''),
    ),
  ];
  if (event === TRACKING_EVENT)
    parts.push(
      `{{#if tracking_url}}${button(c.track, '{{tracking_url}}')}{{/if}}`,
    );
  if (event === 'new_order_owner')
    parts.push(
      `{{#if order_url}}${button(c.openOrder, '{{order_url}}')}{{/if}}`,
    );
  const steps = ACTIVATION_EVENTS.includes(event)
    ? stepsFor(input, locale)
    : [];
  if (steps.length)
    parts.push(
      `${heading(c.activation)}<ol style="margin:12px 0 0;padding:0;padding-inline-start:22px;font-family:${body};font-size:14px;line-height:1.7;color:${C.ink};">${steps.map((s) => `<li style="margin:0 0 6px;">${esc(s)}</li>`).join('')}</ol>`,
    );
  parts.push(
    `${heading(c.yourOrder)}<div style="font-family:${body};">{{items_html}}{{totals_html}}</div>`,
    `{{#if shipping_address_html}}${heading(c.address)}<p style="${p}${ownOrder}">{{shipping_address_html}}</p>{{/if}}`,
    `{{#if company_block_html}}<p style="${p}">{{company_block_html}}</p>{{/if}}`,
  );

  const small = `margin:0;font-family:${body};font-size:12px;line-height:1.7;color:${C.muted};`;
  const owner = event === 'new_order_owner';
  const footer = `${owner ? '' : `<p style="${small}">${c.help}</p>`}
<p style="${small}margin-top:${owner ? 0 : 14}px;${ownOrder}"><strong>${c.seller}</strong><br />${sellerLines(input, c, true).join('<br />')}</p>
<p style="${small}margin-top:14px;">${legalLinks(locale, c)
    .map(
      ([label, href]) =>
        `<a href="${href}" style="color:${C.link};text-decoration:underline;">${label}</a>`,
    )
    .join(' &nbsp;|&nbsp; ')}</p>`;

  return `<!doctype html>
<html lang="${locale}" dir="${locale === 'ar' ? 'rtl' : 'ltr'}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="light" />
</head>
<body style="margin:0;padding:0;background:${C.surface};">
<table role="presentation" dir="${locale === 'ar' ? 'rtl' : 'ltr'}" width="100%" cellpadding="0" cellspacing="0" style="background:${C.surface};">
<tr><td align="center" style="padding:28px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border:1px solid ${C.line};border-radius:12px;text-align:start;">
<tr><td style="padding:24px 28px;border-bottom:1px solid ${C.line};">{{#if store_logo_url}}<img src="{{store_logo_url}}" alt="${esc(input.storeName[locale])}" height="30" style="display:block;height:30px;width:auto;border:0;" />{{/if}}{{#unless store_logo_url}}<span style="font-family:${TITLE_FONT[locale]};font-size:22px;font-weight:700;color:${C.ink};">${esc(input.storeName[locale])}</span>{{/unless}}</td></tr>
<tr><td style="padding:28px;">
<h1 style="margin:0;font-family:${TITLE_FONT[locale]};font-size:24px;line-height:1.35;font-weight:700;color:${C.ink};">${e.title}</h1>
<p style="${p}">${e.intro}</p>
${parts.filter(Boolean).join('\n')}
</td></tr>
<tr><td style="padding:22px 28px;border-top:1px solid ${C.line};">${footer}</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}

function textFor(event: string, input: TemplateInput, locale: Locale): string {
  const c = COPY[locale];
  const e = c.events[event];
  const steps = ACTIVATION_EVENTS.includes(event)
    ? stepsFor(input, locale)
    : [];
  return [
    e.title,
    '',
    e.intro,
    '',
    `${c.order}: {{order_number}}`,
    `${c.date}: {{order_date}}`,
    ...(event === TRACKING_EVENT
      ? [
          `{{#if tracking_number}}${c.trackingNumber}: {{tracking_number}}{{/if}}`,
          `{{#if tracking_url}}${c.track}: {{tracking_url}}{{/if}}`,
        ]
      : []),
    ...(event === 'order_refunded'
      ? [`{{#if refund_amount}}${c.refunded}: {{refund_amount}}{{/if}}`]
      : []),
    ...(event === 'order_cancelled'
      ? [`{{#if reason}}${c.reason}: {{reason}}{{/if}}`]
      : []),
    ...(event === 'new_order_owner'
      ? [`${c.customer}: {{customer_name}} {{customer_email}}`, `{{order_url}}`]
      : []),
    ...(steps.length
      ? ['', c.activation, ...steps.map((s, i) => `${i + 1}. ${s}`)]
      : []),
    '',
    c.yourOrder,
    '{{items_text}}',
    '',
    '{{totals_text}}',
    `{{#if shipping_address_text}}`,
    c.address,
    `{{shipping_address_text}}{{/if}}`,
    `{{#if company_block_text}}`,
    `{{company_block_text}}{{/if}}`,
    '',
    ...(event === 'new_order_owner' ? [] : [c.help, '']),
    c.seller,
    ...sellerLines(input, c, false),
    '',
    ...legalLinks(locale, c).map(([label, href]) => `${label}: ${href}`),
  ].join('\n');
}

const perLocale = <T>(fn: (l: Locale) => T): Record<Locale, T> => ({
  en: fn('en'),
  ar: fn('ar'),
});

export function buildTemplates(input: TemplateInput): BuiltTemplate[] {
  return EVENTS.map((event) => ({
    event,
    subject: perLocale((l) => COPY[l].events[event].subject),
    body_html: perLocale((l) => htmlFor(event, input, l)),
    body_text: perLocale((l) => textFor(event, input, l)),
  }));
}

/** What the catalogue says about the emails, and what is still open. */
export function readEmailCatalog(catalog: Record<string, any>): {
  steps: Record<Locale, string[]> | null;
  problems: string[];
  open: string[];
} {
  const problems: string[] = [];
  const open: string[] = [];
  const raw = catalog.emails?.activation_steps;
  let steps: Record<Locale, string[]> | null = null;
  if (raw === lib.NONE) steps = { en: [], ar: [] };
  else if (!lib.isObj(raw) || LOCALES.some((l) => raw[l] == null)) {
    open.push(
      '[I9] emails.activation_steps (en and ar, or "none"): how is a card activated?',
    );
  } else if (
    LOCALES.some(
      (l) =>
        !Array.isArray(raw[l]) || !raw[l].length || !raw[l].every(lib.isText),
    )
  ) {
    problems.push(
      'emails.activation_steps: each language needs a list of texts',
    );
  } else steps = raw as Record<Locale, string[]>;
  if (catalog.approvals?.email_texts !== true)
    open.push('[I13] approvals.email_texts: approve the previews');
  return { steps, problems, open };
}

/**
 * A made-up order rendered by the real blocks of the mail service. The
 * amounts are placeholders in XXX ("no currency"), never a real price.
 */
export function sampleVars(
  event: string,
  locale: Locale,
  catalog: Record<string, any>,
): Record<string, string> {
  // Required here, not at the top: it loads @prisma/client (see main()).
  const mail =
    require('../../src/modules/mail/order-mail.helpers') as typeof import('../../src/modules/mail/order-mail.helpers');
  const cur = 'XXX';
  const product = catalog.products?.[0]?.texts?.[locale]?.title ?? 'Card';
  const items = mail.renderOrderItems(
    [
      {
        quantity: 2,
        unit_price: 100,
        product: { translations: [{ locale, title: product }] },
      },
    ] as unknown as Parameters<typeof mail.renderOrderItems>[0],
    cur,
    locale,
    'https://example.com',
  );
  const ar = locale === 'ar';
  const totals = mail.renderOrderTotals(
    {
      subtotal: 200,
      discount: 0,
      shipping: 10,
      shippingMethod: ar ? 'طريقة الشحن' : 'Shipping method',
      total: 210,
      taxLines: [
        `${ar ? 'سطر الضريبة' : 'VAT line'}: ${mail.formatMoney(0, cur)}`,
      ],
    },
    cur,
    locale,
  );
  const address = mail.renderShippingAddress(
    {
      full_name: ar ? 'ليلى مثال' : 'Layla Example',
      line1: ar ? 'شارع المثال 1' : 'Example Street 1',
      postal_code: '00000',
      city: ar ? 'مدينة المثال' : 'Example City',
      country_code: 'SE',
    },
    locale,
  );
  return {
    store_name: catalog.store?.name ?? 'Qshot',
    store_url: 'https://example.com',
    store_logo_url: '',
    customer_name: ar ? 'ليلى مثال' : 'Layla Example',
    customer_first_name: ar ? 'ليلى' : 'Layla',
    customer_email: 'layla@example.com',
    order_number: 'ORD-SAMPLE-0001',
    order_date: mail.formatOrderDate(new Date('2026-01-15T12:00:00Z'), locale),
    order_url: event === 'new_order_owner' ? 'https://example.com/order' : '',
    payment_method: ar ? 'بطاقة' : 'Card',
    payment_line: ar ? 'تمّ استلام دفعتك.' : 'Your payment was received.',
    total: mail.formatMoney(210, cur),
    refund_amount: mail.formatMoney(210, cur),
    reason: ar ? 'سبب للمثال' : 'Sample reason',
    tracking_number: 'TRACK-000-123',
    tracking_url: 'https://example.com/track',
    ...items,
    ...totals,
    shipping_address_html: address.html,
    shipping_address_text: address.text,
  };
}

function writePreviews(
  dir: string,
  templates: BuiltTemplate[],
  catalog: Record<string, any>,
): void {
  const { substitute } =
    require('../../src/modules/notification-templates/notification-templates.service') as typeof import('../../src/modules/notification-templates/notification-templates.service');
  mkdirSync(dir, { recursive: true });
  for (const t of templates) {
    for (const locale of LOCALES) {
      const vars = sampleVars(t.event, locale, catalog);
      const file = join(dir, `${t.event}.${locale}`);
      const subject = substitute(t.subject[locale], vars);
      const html = substitute(t.body_html[locale], vars).replace(
        '</head>',
        () => `<title>${esc(subject)}</title>\n</head>`,
      );
      writeFileSync(`${file}.html`, html, 'utf8');
      writeFileSync(
        `${file}.txt`,
        `${subject}\n\n${substitute(t.body_text[locale], vars)}\n`,
        'utf8',
      );
    }
  }
}

export interface Deps {
  // Structural: the CLI passes a PrismaClient, the spec a small fake.
  prisma?: any;
  log?: (line: string) => void;
}

export async function main(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  deps: Deps = {},
): Promise<void> {
  const log = deps.log ?? console.log;
  const args = lib.parseArgs(argv, {
    values: ['catalog', 'expect-env', 'preview', 'backup-dir'],
    flags: ['apply', 'dry-run'],
  }) as Record<string, any>;
  if (args.apply && args['dry-run'])
    throw new Error('--apply and --dry-run exclude each other.');
  const { catalog } = lib.readCatalog(args.catalog) as {
    catalog: Record<string, any>;
  };
  const { steps, problems, open } = readEmailCatalog(catalog);
  if (problems.length) throw new Error(problems.join('; '));
  const name = catalog.store?.name ?? 'Qshot';
  const input: TemplateInput = {
    storeName: { en: name, ar: catalog.store?.name_ar || name },
    seller: lib.readTrader(catalog.store?.trader_details).details as Record<
      string,
      string
    > | null,
    activationSteps: steps,
  };
  for (const o of open) log(`Not decided yet: ${o}`);

  if (!args['expect-env']) {
    if (args.apply || !args.preview)
      throw new Error(
        '--expect-env=local|production is required (only --preview=<dir> alone works without it).',
      );
    if (!input.seller) log('Not decided yet: [I4] seller details');
    writePreviews(args.preview, buildTemplates(input), catalog);
    log(`Previews written to ${args.preview} (offline, sample data).`);
    return;
  }

  // Before @prisma/client is loaded: it reads .env for a missing value.
  const target = lib.assertDatabaseEnv(args['expect-env'], env);
  log(
    `${args.apply ? 'APPLY' : 'DRY RUN'} on ${args['expect-env']} (${target})`,
  );
  const prisma =
    deps.prisma ??
    new (
      require('@prisma/client') as typeof import('@prisma/client')
    ).PrismaClient({
      errorFormat: 'minimal',
      datasourceUrl: env.DATABASE_URL,
    });
  try {
    const store = await prisma.store.findUnique({
      where: { slug: lib.STORE_SLUG },
      select: {
        id: true,
        store_type: true,
        trader_details: true,
        mail_templates: true,
      },
    });
    if (!store) throw new Error(`Store ${lib.STORE_SLUG} does not exist.`);
    if (store.store_type !== 'INDEPENDENT')
      throw new Error(
        `Store ${lib.STORE_SLUG} is ${store.store_type}; only independent stores use their own templates.`,
      );
    // The store is the truth for the seller, not the catalogue.
    const trader = lib.readTrader(store.trader_details);
    input.seller = trader.details as Record<string, string> | null;
    const templates = buildTemplates(input);
    if (args.preview) {
      writePreviews(args.preview, templates, catalog);
      log(`Previews written to ${args.preview} (sample data).`);
    }

    const existing: Array<BuiltTemplate & { enabled: boolean }> =
      store.mail_templates;
    const key = (t: BuiltTemplate) =>
      JSON.stringify(
        (['subject', 'body_html', 'body_text'] as const).map((k) =>
          LOCALES.map((l) => t[k]?.[l]),
        ),
      );
    const todo = templates.filter((t) => {
      const row = existing.find((r) => r.event === t.event);
      const same = !!row && row.enabled && key(row) === key(t);
      log(`  ${t.event}: ${same ? 'unchanged' : row ? 'REPLACE' : 'CREATE'}`);
      return !same;
    });
    if (!input.seller)
      open.push('[I4] the store has no complete trader details');
    if (!args.apply) {
      if (!input.seller) log('Not decided yet: [I4] seller details');
      log('Dry run: nothing written. Re-run with --apply to write.');
      return;
    }
    if (open.length)
      throw new Error(`Nothing written; still open: ${open.join('; ')}`);
    if (!todo.length) {
      log('Nothing to change.');
      return;
    }

    const dir = resolveBackupDir({ argv, env });
    const check = checkBackupDir(dir) as { ok: boolean; error?: string };
    if (!check.ok) throw new Error(check.error);
    const stamp = new Date().toISOString().replace(/[:.]/g, '');
    const file = join(dir, `qshot-email-templates-${stamp}.before.json`);
    writeFileSync(
      file,
      JSON.stringify(
        { store_id: store.id, created: todo.map((t) => t.event), existing },
        null,
        2,
      ),
      { mode: 0o600, flag: 'wx' },
    );
    log(`Existing rows (${existing.length}) saved to ${file}`);
    await prisma.$transaction(
      todo.map(({ event, ...data }) =>
        prisma.storeNotificationTemplate.upsert({
          where: { store_id_event: { store_id: store.id, event } },
          create: { store_id: store.id, event, ...data, enabled: true },
          update: { ...data, enabled: true },
        }),
      ),
    );
    log(`Done: ${todo.length} template(s) written.`);
  } finally {
    if (!deps.prisma) await prisma.$disconnect();
  }
}

// Only when run as a script, so the spec can import the builders.
if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
