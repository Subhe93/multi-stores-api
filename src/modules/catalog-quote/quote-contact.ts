// Contact rules of a quote request (plans/namez-business/PHASE6-DESIGN.md,
// section 3.3 step 5). Pure: the form settings and the typed values in, the
// cleaned values or a list of field keys out. An error names fields and
// reasons only, never a typed value.
import { isEmail } from 'class-validator';
import { validateOrgNumber } from '../b2b/org-number.util';
import {
  NEEDED_BY_MAX_YEARS,
  PRINT_CHOICES,
  type PrintChoice,
} from './catalog-quote.constants';
import type { CatalogQuoteSettings } from './catalog-quote-settings';
import { utcDayStart } from './quote-number';

export type ContactFieldReason =
  | 'REQUIRED'
  | 'FORMAT'
  | 'CHECKSUM'
  | 'RANGE'
  | 'INVALID';

export interface CleanContact {
  name: string;
  company: string;
  org_number: string | null;
  email: string;
  phone: string | null;
  needed_by: Date | null;
  print_choice: PrintChoice | null;
  message: string | null;
}

export interface RawContact {
  name?: string;
  company?: string;
  org_number?: string;
  email?: string;
  phone?: string;
  needed_by?: string;
  print_choice?: string;
  message?: string;
}

export type ContactResult =
  | { ok: true; contact: CleanContact }
  | { ok: false; fields: Record<string, ContactFieldReason> };

/** One line of text: trimmed, inner whitespace runs and control characters collapsed. */
const oneLine = (v: string | undefined): string =>
  (v ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** Free text: trimmed, control characters other than line breaks removed. */
const freeText = (v: string | undefined): string =>
  (v ?? '')
    .replace(/\r\n?/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ')
    .trim();

const PHONE = /^[+0-9][0-9 ()./-]{4,38}$/;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function parseIsoDate(raw: string): Date | null {
  const m = ISO_DATE.exec(raw);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  // Rejects 2026-02-31 and the like (Date would roll it over).
  return date.getUTCFullYear() === y &&
    date.getUTCMonth() === mo - 1 &&
    date.getUTCDate() === d
    ? date
    : null;
}

/**
 * Organisation number: a value of 10 or 12 digits (separators stripped) must
 * pass the Swedish rule and is kept in its pretty form; anything else must
 * match the generic format and is kept as typed.
 */
function checkOrgNumber(
  raw: string,
): { ok: true; value: string } | { ok: false; reason: ContactFieldReason } {
  const digits = raw.replace(/[\s\-.]/g, '');
  const swedish = /^\d{10}$|^\d{12}$/.test(digits);
  const result = validateOrgNumber(
    swedish ? 'SE' : null,
    raw,
    swedish ? { strictCountries: ['SE'] } : {},
  );
  if (result.ok) return { ok: true, value: result.normalized };
  return {
    ok: false,
    reason: result.reason === 'CHECKSUM' ? 'CHECKSUM' : 'FORMAT',
  };
}

export function checkContact(
  input: RawContact | null | undefined,
  settings: Pick<CatalogQuoteSettings, 'org_number_required' | 'form'>,
  now: Date,
): ContactResult {
  // A body without a contact object is a form with every field empty.
  const raw: RawContact = input && typeof input === 'object' ? input : {};
  const fields: Record<string, ContactFieldReason> = {};

  const name = oneLine(raw.name);
  if (!name) fields.name = 'REQUIRED';

  const company = oneLine(raw.company);
  if (!company) fields.company = 'REQUIRED';

  const email = oneLine(raw.email).toLowerCase();
  if (!email) fields.email = 'REQUIRED';
  else if (!isEmail(email)) fields.email = 'FORMAT';

  let orgNumber: string | null = null;
  const orgRaw = oneLine(raw.org_number);
  if (!orgRaw) {
    if (settings.org_number_required) fields.org_number = 'REQUIRED';
  } else {
    const checked = checkOrgNumber(orgRaw);
    if (checked.ok) orgNumber = checked.value;
    else fields.org_number = checked.reason;
  }

  // A hidden field is ignored even when a client sends it.
  let phone: string | null = null;
  if (settings.form.phone !== 'hidden') {
    const p = oneLine(raw.phone);
    if (!p) {
      if (settings.form.phone === 'required') fields.phone = 'REQUIRED';
    } else if (!PHONE.test(p)) fields.phone = 'FORMAT';
    else phone = p;
  }

  let neededBy: Date | null = null;
  if (settings.form.needed_by) {
    const d = oneLine(raw.needed_by);
    if (d) {
      const date = parseIsoDate(d);
      const today = utcDayStart(now);
      const latest = new Date(today);
      latest.setUTCFullYear(latest.getUTCFullYear() + NEEDED_BY_MAX_YEARS);
      if (!date) fields.needed_by = 'FORMAT';
      else if (date < today || date > latest) fields.needed_by = 'RANGE';
      else neededBy = date;
    }
  }

  let printChoice: PrintChoice | null = null;
  if (settings.form.print_choice) {
    const c = oneLine(raw.print_choice);
    if (c) {
      if ((PRINT_CHOICES as readonly string[]).includes(c)) {
        printChoice = c as PrintChoice;
      } else fields.print_choice = 'INVALID';
    }
  }

  const message = freeText(raw.message);

  if (Object.keys(fields).length) return { ok: false, fields };
  return {
    ok: true,
    contact: {
      name,
      company,
      org_number: orgNumber,
      email,
      phone,
      needed_by: neededBy,
      print_choice: printChoice,
      message: message || null,
    },
  };
}
