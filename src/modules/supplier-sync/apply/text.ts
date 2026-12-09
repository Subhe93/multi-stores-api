import { sanitizeTitle } from '@multi-stores/core/slug';
import {
  cleanText,
  cutText,
  pgSafeText,
  titleCase,
} from '../connectors/normalize.util';
import {
  COMPOSITION_SOURCE_MAX,
  compositionLabelFor,
  DESCRIPTION_SOURCE_MAX,
  TITLE_MAX,
} from './apply.constants';
import type { LedgerModelText, LedgerModelView } from './apply.types';

// Text of the import writer (PHASE2-DESIGN 3.2, R5). Pure.
//
// Every supplier string that reaches a shop column passes `cleanText` (no
// control, bidi or zero-width character, no literal "NULL") and `pgSafeText`
// (nothing PostgreSQL refuses). A description is text: every character is
// escaped, the only markup in the result is written by this file.

// Line breaks, with the Unicode line and paragraph separators.
const LINE_BREAKS = new RegExp(
  `\r\n|\r|\n|${String.fromCharCode(0x2028)}|${String.fromCharCode(0x2029)}`,
);

/** One line of supplier text, cleaned and bounded; null when empty. */
export function safeLine(v: unknown, max?: number): string | null {
  const text = cleanText(v, max);
  if (text === null) return null;
  const out = pgSafeText(text).trim();
  return out === '' ? null : out;
}

/**
 * Supplier text that may hold line breaks: at most `max` characters of the
 * source are read, every line is cleaned on its own, empty lines are
 * dropped. Returns the lines.
 */
export function safeLines(v: unknown, max: number): string[] {
  if (typeof v !== 'string') {
    const one = safeLine(v, max);
    return one === null ? [] : [one];
  }
  const out: string[] = [];
  for (const line of cutText(v, max).split(LINE_BREAKS)) {
    const clean = safeLine(line);
    if (clean !== null) out.push(clean);
  }
  return out;
}

/**
 * A name for display. A name sent all in capitals ("ROCK WOMAN") becomes
 * title case; a name that already has a small letter is kept as sent.
 */
export function displayName(v: unknown, max: number): string | null {
  const text = safeLine(v, max);
  if (text === null) return null;
  return /\p{Ll}/u.test(text) ? text : (titleCase(text) ?? text);
}

const ESCAPES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** Every markup character of `text` as an entity. */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => ESCAPES[ch]);
}

/** Safe HTML of plain text: one paragraph per line, every character escaped. */
export function textToSafeHtml(lines: readonly string[]): string {
  return lines.map((line) => `<p>${escapeHtml(line)}</p>`).join('');
}

/** The text of a model in one source language; an empty object when absent. */
export function modelText(
  model: LedgerModelView,
  lang: string,
): LedgerModelText {
  const all = model.raw.text;
  if (!all || typeof all !== 'object' || !Object.hasOwn(all, lang)) return {};
  const entry = all[lang];
  return entry && typeof entry === 'object' ? entry : {};
}

/** The model name of a language, title case, bounded; null when it has none. */
export function modelName(model: LedgerModelView, lang: string): string | null {
  const text = safeLine(modelText(model, lang).title_src, TITLE_MAX);
  return text === null ? null : (titleCase(text) ?? text);
}

/**
 * Title of the product: the model name in title case, then the family name
 * of the language when there is one and the name does not hold it already
 * ("Beagle T-Shirt"). Null when the model has no name in the language.
 * The recipe is this one function (corrected once the probe shows the real
 * field content).
 */
export function buildTitle(
  model: LedgerModelView,
  lang: string,
): string | null {
  const name = modelName(model, lang);
  if (name === null) return null;
  const family = displayName(modelText(model, lang).family, TITLE_MAX);
  if (
    family === null ||
    name.toLocaleLowerCase('en').includes(family.toLocaleLowerCase('en'))
  ) {
    return name;
  }
  return cutText(`${name} ${family}`, TITLE_MAX).trim();
}

/**
 * Description of the product as safe HTML: the supplier's description, one
 * paragraph per line, then one paragraph with the composition behind a label
 * of the store's primary locale. '' when the model has neither.
 */
export function buildDescription(
  model: LedgerModelView,
  lang: string,
  primaryLocale: string,
): string {
  const text = modelText(model, lang);
  let html = textToSafeHtml(
    safeLines(text.description, DESCRIPTION_SOURCE_MAX),
  );
  const composition = safeLines(text.composition, COMPOSITION_SOURCE_MAX).join(
    ' ',
  );
  if (composition !== '') {
    const label = escapeHtml(compositionLabelFor(primaryLocale));
    html += `<p><strong>${label}:</strong> ${escapeHtml(composition)}</p>`;
  }
  return pgSafeText(html);
}

/**
 * Base of the product slug: `<slug of the model name>-<model code>` in lower
 * case ("beagle-ca6554"). The writer makes it unique; then it never changes.
 */
export function buildSlugBase(
  model: LedgerModelView,
  lang: string,
  primaryLocale: string,
): string {
  const locale = primaryLocale || 'en';
  const name = sanitizeTitle(modelName(model, lang) ?? '', { locale });
  const code = sanitizeTitle(pgSafeText(model.supplier_code), { locale });
  const whole = sanitizeTitle([name, code].filter(Boolean).join('-'), {
    locale,
  });
  return whole || code || name;
}

/** Slug base of a collection name; '' when nothing is left of the name. */
export function buildCollectionSlugBase(
  name: string,
  primaryLocale: string,
): string {
  return sanitizeTitle(name, { locale: primaryLocale || 'en' });
}
