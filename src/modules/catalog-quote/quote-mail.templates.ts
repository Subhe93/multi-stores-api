// The two mails of a quote request (plans/namez-business/PHASE6-DESIGN.md,
// section 4). Pure: a request snapshot in, subject + HTML + plain text out.
// Swedish and English. Every value typed by the visitor is HTML-escaped,
// subjects are stripped of line breaks and cut at 150 characters.
//
// The customer mail never echoes text typed by the visitor (the message, the
// company or the contact name), so the form cannot be used to send chosen
// text to a third party's address: its subject and intro fill {number} and
// {store} only.
//
// Phase 7: a line priced with a quantity band prints the band unit price,
// the listed price and the band; the totals block names the band. Every
// amount is a stored value of the request, nothing is recomputed here.
import type { QuoteMailLocale, QuoteMailTexts } from './catalog-quote-settings';

export const SUBJECT_MAX = 150;

export interface QuoteMailLine {
  title: string;
  model_ref: string | null;
  supplier_ref: string | null;
  colour: string | null;
  size: string | null;
  quantity: number;
  unit_price: number;
  line_total: number;
  /** Listed unit price before the band (absent = the unit price). */
  list_unit_price?: number;
  /** Band of the line as stored: '8-23', '144+'; null / absent without one. */
  tier_label?: string | null;
  /** Discount of the band in percent (0 / absent = none). */
  tier_pct?: number;
}

export interface QuoteMailRequest {
  id: string;
  number: string;
  name: string;
  company: string;
  org_number: string | null;
  email: string;
  phone: string | null;
  needed_by: Date | null;
  print_choice: string | null;
  message: string | null;
  currency: string;
  total_pieces: number;
  estimated_total: number;
  host: string | null;
  /**
   * Whether the listed prices held tax when the request was sent (snapshot
   * of the store's tax pricing mode, the value the basket page showed).
   * Null when unknown: the total is then printed without a VAT note.
   */
  tax_mode: 'INCLUSIVE' | 'EXCLUSIVE' | null;
  /**
   * Set when the request was priced with quantity bands (snapshot of the
   * request): which pieces chose the band. Null / absent without bands.
   */
  band?: { scope: 'basket' | 'model' } | null;
  lines: QuoteMailLine[];
}

export interface QuoteMailStore {
  name: string;
  /** Address the store answers on, shown to the customer when set. */
  contact_email: string | null;
}

export interface BuiltMail {
  subject: string;
  html: string;
  text: string;
}

export function esc(value: string | number | null | undefined): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** One line, no control characters, at most 150 characters. */
export function cleanSubject(value: string): string {
  return (
    value
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, SUBJECT_MAX)
  );
}

/** Mail language of a locale: Swedish for `sv`, English for everything else. */
export function mailLocaleOf(
  locale: string | null | undefined,
): QuoteMailLocale {
  return (locale ?? '').toLowerCase().split(/[-_]/)[0] === 'sv' ? 'sv' : 'en';
}

const TEXT = {
  sv: {
    ownerSubject: 'Ny offertförfrågan {number} – {company}',
    ownerIntro: 'En ny offertförfrågan har kommit in via {store}.',
    customerSubject: 'Vi har tagit emot din förfrågan {number}',
    customerIntro:
      'Tack för din förfrågan till {store}. Vi återkommer med en offert så snart vi kan.',
    number: 'Förfrågan',
    contact: 'Kontakt',
    name: 'Namn',
    company: 'Företag',
    orgNumber: 'Organisationsnummer',
    email: 'E-post',
    phone: 'Telefon',
    neededBy: 'Önskat leveransdatum',
    print: 'Tryck',
    message: 'Meddelande',
    lines: 'Rader',
    model: 'Modell',
    article: 'Artikelnr',
    colour: 'Färg',
    size: 'Storlek',
    quantity: 'Antal',
    unitPrice: 'Uppskattat styckpris',
    lineTotal: 'Radsumma',
    totalPieces: 'Antal totalt',
    estimatedTotal: 'Uppskattad summa',
    listPrice: 'Ordinarie pris',
    band: 'Mängdrabatt',
    pieces: 'st',
    bandPerModel: 'räknas per modell',
    exclVat: 'exkl. moms',
    inclVat: 'inkl. moms',
    estimateNote:
      'Priserna är uppskattningar och gäller först när du har fått vår offert.',
    reply: 'Svara kunden',
    open: 'Öppna förfrågan i kontrollpanelen',
    storeContact: 'Kontakta oss',
    companiesOnly: 'Vi säljer endast till företag.',
    printChoice: {
      NONE: 'Inget tryck',
      PRINT: 'Tryck',
      EMBROIDERY: 'Brodyr',
      UNSURE: 'Vet inte ännu',
    } as Record<string, string>,
  },
  en: {
    ownerSubject: 'New quote request {number} – {company}',
    ownerIntro: 'A new quote request has come in through {store}.',
    customerSubject: 'We received your request {number}',
    customerIntro:
      'Thank you for your request to {store}. We will get back to you with an offer as soon as we can.',
    number: 'Request',
    contact: 'Contact',
    name: 'Name',
    company: 'Company',
    orgNumber: 'Organisation number',
    email: 'Email',
    phone: 'Phone',
    neededBy: 'Needed by',
    print: 'Print',
    message: 'Message',
    lines: 'Lines',
    model: 'Model',
    article: 'Article no.',
    colour: 'Colour',
    size: 'Size',
    quantity: 'Quantity',
    unitPrice: 'Estimated unit price',
    lineTotal: 'Line total',
    totalPieces: 'Total pieces',
    estimatedTotal: 'Estimated total',
    listPrice: 'List price',
    band: 'Quantity discount',
    pieces: 'pcs',
    bandPerModel: 'counted per model',
    exclVat: 'excl. VAT',
    inclVat: 'incl. VAT',
    estimateNote:
      'Prices are estimates and become binding only with our offer.',
    reply: 'Reply to customer',
    open: 'Open the request in the dashboard',
    storeContact: 'Contact us',
    companiesOnly: 'We sell to companies only.',
    printChoice: {
      NONE: 'No print',
      PRINT: 'Print',
      EMBROIDERY: 'Embroidery',
      UNSURE: 'Not sure yet',
    } as Record<string, string>,
  },
} as const;

type Phrases = (typeof TEXT)[QuoteMailLocale];

/**
 * Fills the placeholders that `vars` names ({number}, {store} and, for the
 * owner mail only, {company}); anything else stays as typed.
 */
function fill(
  template: string,
  vars: { number: string; store: string; company?: string },
): string {
  return template.replace(/\{(number|store|company)\}/g, (m, key: string) => {
    const value = vars[key as keyof typeof vars];
    return value === undefined ? m : String(value);
  });
}

function money(amount: number, currency: string, locale: QuoteMailLocale) {
  try {
    return new Intl.NumberFormat(locale === 'sv' ? 'sv-SE' : 'en-GB', {
      style: 'currency',
      currency,
    })
      .format(amount)
      .replace(/[\u00a0\u202f]/g, ' ');
  } catch {
    return `${amount.toFixed(2)} ${currency}`;
  }
}

/** A discount percent as text: '20', '12,5' (sv), '12.5' (en). */
function pctText(pct: number, locale: QuoteMailLocale): string {
  return new Intl.NumberFormat(locale === 'sv' ? 'sv-SE' : 'en-GB', {
    maximumFractionDigits: 2,
  }).format(pct);
}

/** Whether a band lowered the price of the line (stored values only). */
function isBanded(l: QuoteMailLine): boolean {
  return (
    typeof l.tier_pct === 'number' &&
    l.tier_pct > 0 &&
    typeof l.list_unit_price === 'number' &&
    l.list_unit_price > l.unit_price
  );
}

/** 'Mängdrabatt 24-71 st: -20 %' / 'Quantity discount 24-71 pcs: -20 %'. */
function bandText(
  label: string | null | undefined,
  pct: number,
  t: Phrases,
  locale: QuoteMailLocale,
): string {
  const range = label ? ` ${label} ${t.pieces}` : '';
  return `${t.band}${range}: -${pctText(pct, locale)} %`;
}

const dateText = (d: Date | null): string =>
  d ? d.toISOString().slice(0, 10) : '';

/** Escaped text with its line breaks kept. */
const multiline = (value: string): string => esc(value).replace(/\n/g, '<br>');

const CELL =
  'padding:6px 10px;border-bottom:1px solid #e5e7eb;text-align:left;';
const NUM = `${CELL}text-align:right;white-space:nowrap;`;

function linesTable(
  r: QuoteMailRequest,
  t: Phrases,
  locale: QuoteMailLocale,
): string {
  const head = [
    [t.model, CELL],
    [t.article, CELL],
    [t.colour, CELL],
    [t.size, CELL],
    [t.quantity, NUM],
    [t.unitPrice, NUM],
    [t.lineTotal, NUM],
  ]
    .map(([label, style]) => `<th style="${style}">${esc(label)}</th>`)
    .join('');
  const unitCell = (l: QuoteMailLine): string => {
    const unit = esc(money(l.unit_price, r.currency, locale));
    if (!isBanded(l)) return unit;
    return `${unit}<br><small style="color:#6b7280;">${esc(t.listPrice)}: <s>${esc(
      money(l.list_unit_price as number, r.currency, locale),
    )}</s><br>${esc(bandText(l.tier_label, l.tier_pct as number, t, locale))}</small>`;
  };
  const rows = r.lines
    .map(
      (l) =>
        `<tr><td style="${CELL}">${esc(l.title)}${
          l.model_ref ? `<br><small>${esc(l.model_ref)}</small>` : ''
        }</td><td style="${CELL}">${esc(l.supplier_ref ?? '')}</td><td style="${CELL}">${esc(
          l.colour ?? '',
        )}</td><td style="${CELL}">${esc(l.size ?? '')}</td><td style="${NUM}">${
          l.quantity
        }</td><td style="${NUM}">${unitCell(l)}</td><td style="${NUM}">${esc(
          money(l.line_total, r.currency, locale),
        )}</td></tr>`,
    )
    .join('');
  return `<table style="border-collapse:collapse;width:100%;font-size:14px;"><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>`;
}

function linesText(
  r: QuoteMailRequest,
  t: Phrases,
  locale: QuoteMailLocale,
): string {
  return r.lines
    .map((l) =>
      [
        `- ${l.quantity} x ${l.title}`,
        [l.supplier_ref, l.colour, l.size].filter(Boolean).join(' / '),
        `${money(l.unit_price, r.currency, locale)}${
          isBanded(l)
            ? ` (${t.listPrice}: ${money(l.list_unit_price as number, r.currency, locale)}, ${bandText(l.tier_label, l.tier_pct as number, t, locale)})`
            : ''
        } = ${money(l.line_total, r.currency, locale)}`,
      ]
        .filter(Boolean)
        .join(' | '),
    )
    .join('\n');
}

function totals(
  r: QuoteMailRequest,
  t: Phrases,
  locale: QuoteMailLocale,
): { html: string; text: string } {
  const vat =
    r.tax_mode === 'EXCLUSIVE'
      ? t.exclVat
      : r.tax_mode === 'INCLUSIVE'
        ? t.inclVat
        : null;
  const amount = money(r.estimated_total, r.currency, locale);
  const total = vat ? `${amount} (${vat})` : amount;
  const band = bandSummary(r, t, locale);
  return {
    html: `<p style="font-size:14px;"><strong>${esc(t.totalPieces)}:</strong> ${
      r.total_pieces
    }${
      band ? `<br><strong>${esc(t.band)}:</strong> ${esc(band)}` : ''
    }<br><strong>${esc(t.estimatedTotal)}:</strong> ${esc(total)}</p>`,
    text: [
      `${t.totalPieces}: ${r.total_pieces}`,
      ...(band ? [`${t.band}: ${band}`] : []),
      `${t.estimatedTotal}: ${total}`,
    ].join('\n'),
  };
}

/**
 * The band line of the totals block, from the stored rows. Whole-request
 * bands: the one band every line got ('24-71 st, -20 %'), nothing when it
 * gives no discount. Bands per model: a note, the lines name their own.
 */
function bandSummary(
  r: QuoteMailRequest,
  t: Phrases,
  locale: QuoteMailLocale,
): string | null {
  if (!r.band) return null;
  const banded = r.lines.filter(isBanded);
  if (banded.length === 0) return null;
  if (r.band.scope === 'model') return t.bandPerModel;
  const first = banded[0];
  const same = banded.every(
    (l) => l.tier_label === first.tier_label && l.tier_pct === first.tier_pct,
  );
  if (!same || !first.tier_label) return null;
  return `${first.tier_label} ${t.pieces}, -${pctText(first.tier_pct as number, locale)} %`;
}

const wrap = (body: string): string =>
  `<div style="font-family:Arial,Helvetica,sans-serif;color:#111827;max-width:720px;">${body}</div>`;

const button = (href: string, label: string): string =>
  `<a href="${esc(href)}" style="display:inline-block;padding:10px 16px;margin:4px 8px 4px 0;background:#111827;color:#ffffff;text-decoration:none;border-radius:6px;font-size:14px;">${esc(label)}</a>`;

/** Mail to the store owner: contact block, lines, totals, reply and dashboard links. */
export function buildOwnerMail(input: {
  request: QuoteMailRequest;
  store: QuoteMailStore;
  locale: QuoteMailLocale;
  texts?: QuoteMailTexts;
  /** Absolute link of the request in the dashboard. */
  dashboardUrl: string;
}): BuiltMail {
  const { request: r, store, locale } = input;
  const t = TEXT[locale];
  const vars = { number: r.number, store: store.name, company: r.company };
  const subject = cleanSubject(
    fill(input.texts?.owner_subject || t.ownerSubject, vars),
  );
  const intro = fill(input.texts?.owner_intro || t.ownerIntro, vars);
  const contact: [string, string][] = [
    [t.name, r.name],
    [t.company, r.company],
    [t.orgNumber, r.org_number ?? ''],
    [t.email, r.email],
    [t.phone, r.phone ?? ''],
    [t.neededBy, dateText(r.needed_by)],
    [t.print, r.print_choice ? (t.printChoice[r.print_choice] ?? '') : ''],
  ].filter(([, v]) => v !== '') as [string, string][];
  const sum = totals(r, t, locale);
  const mailto = `mailto:${encodeURIComponent(r.email).replace(/%40/g, '@')}?subject=${encodeURIComponent(`Re: ${r.number}`)}`;
  const html = wrap(
    [
      `<p>${multiline(intro)}</p>`,
      `<h2 style="font-size:16px;">${esc(t.number)} ${esc(r.number)}</h2>`,
      `<h3 style="font-size:14px;">${esc(t.contact)}</h3>`,
      `<table style="border-collapse:collapse;font-size:14px;">${contact
        .map(
          ([k, v]) =>
            `<tr><td style="padding:2px 12px 2px 0;color:#6b7280;">${esc(k)}</td><td style="padding:2px 0;">${esc(v)}</td></tr>`,
        )
        .join('')}</table>`,
      r.message
        ? `<h3 style="font-size:14px;">${esc(t.message)}</h3><p style="font-size:14px;">${multiline(r.message)}</p>`
        : '',
      `<h3 style="font-size:14px;">${esc(t.lines)}</h3>`,
      linesTable(r, t, locale),
      sum.html,
      `<p>${button(mailto, t.reply)}${button(input.dashboardUrl, t.open)}</p>`,
    ].join(''),
  );
  const text = [
    intro,
    '',
    `${t.number} ${r.number}`,
    '',
    ...contact.map(([k, v]) => `${k}: ${v}`),
    ...(r.message ? ['', `${t.message}:`, r.message] : []),
    '',
    linesText(r, t, locale),
    '',
    sum.text,
    '',
    `${t.open}: ${input.dashboardUrl}`,
  ].join('\n');
  return { subject, html, text };
}

/** Confirmation to the customer: number, lines, totals, the store's contact. */
export function buildCustomerMail(input: {
  request: QuoteMailRequest;
  store: QuoteMailStore;
  locale: QuoteMailLocale;
  texts?: QuoteMailTexts;
}): BuiltMail {
  const { request: r, store, locale } = input;
  const t = TEXT[locale];
  // No {company}: see the note at the top of the file.
  const vars = { number: r.number, store: store.name };
  const subject = cleanSubject(
    fill(input.texts?.customer_subject || t.customerSubject, vars),
  );
  const intro = fill(input.texts?.customer_intro || t.customerIntro, vars);
  const sum = totals(r, t, locale);
  const contactLine = store.contact_email
    ? `${t.storeContact}: ${store.contact_email}`
    : '';
  const html = wrap(
    [
      `<p>${multiline(intro)}</p>`,
      `<h2 style="font-size:16px;">${esc(t.number)} ${esc(r.number)}</h2>`,
      linesTable(r, t, locale),
      sum.html,
      `<p style="font-size:13px;color:#6b7280;">${esc(t.estimateNote)}</p>`,
      `<p style="font-size:14px;"><strong>${esc(store.name)}</strong>${
        store.contact_email
          ? `<br>${esc(t.storeContact)}: <a href="mailto:${esc(store.contact_email)}">${esc(store.contact_email)}</a>`
          : ''
      }</p>`,
      `<p style="font-size:13px;color:#6b7280;">${esc(t.companiesOnly)}</p>`,
    ].join(''),
  );
  const text = [
    intro,
    '',
    `${t.number} ${r.number}`,
    '',
    linesText(r, t, locale),
    '',
    sum.text,
    t.estimateNote,
    '',
    store.name,
    contactLine,
    t.companiesOnly,
  ]
    .filter((line, i, all) => !(line === '' && all[i - 1] === ''))
    .join('\n');
  return { subject, html, text };
}
