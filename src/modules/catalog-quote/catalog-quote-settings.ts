// Settings of the `catalog_quote` store app, kept in StoreApp.settings
// (plans/namez-business/PHASE6-DESIGN.md, section 1.2). Three pure readers,
// like the other apps: a strict validation for the write, a lenient parse for
// the runtime (odd values fall back to the default, never throws) and the
// projector of the public storefront payload.
//
// Phase 7 (plans/namez-business/PHASE7-DESIGN.md, section 2) adds `tiers`,
// `tier_scope`, `from_basis`, `stock_display` and `stock_note`. The band
// list is checked and parsed by the shared module the storefront and the
// dashboard use too, so every side reads a stored value the same way.
import {
  DEFAULT_QUOTE_TIERS,
  parseQuoteTiers,
  QUOTE_TIER_MAX_PCT,
  QUOTE_TIER_MAX_PIECES,
  QUOTE_TIERS_MAX_ROWS,
  validateQuoteTiers,
  type QuoteTier,
  type QuoteTierIssue,
  type QuoteTierScope,
} from '@multi-stores/core/quote-bands';

export type FormPhoneMode = 'optional' | 'required' | 'hidden';
export type QuoteMailLocale = 'sv' | 'en';
/** Which price the "from" line of a product page states. */
export type QuoteFromBasis = 'single' | 'best_tier';
export type QuoteStockDisplay = 'exact' | 'banded' | 'hidden';
export const STOCK_NOTE_LOCALES = ['sv', 'en', 'ar', 'tr', 'de', 'fr'] as const;
export type StockNoteLocale = (typeof STOCK_NOTE_LOCALES)[number];

export interface QuoteMailTexts {
  owner_subject?: string;
  owner_intro?: string;
  customer_subject?: string;
  customer_intro?: string;
}

export interface CatalogQuoteSettings {
  /** Only value. Catalog mode = the app is in effect; no second switch. */
  mode: 'catalog';
  /** Only value in this version ('login_only' is a later step). */
  price_visibility: 'public';
  org_number_required: boolean;
  form: {
    phone: FormPhoneMode;
    needed_by: boolean;
    print_choice: boolean;
  };
  /** Link of the privacy line of the form (a path of the store). */
  privacy_path: string;
  /** Prefix of the request number, e.g. 'OF' in 'OF-2026-0001'. */
  number_prefix: string;
  /** Own subject / intro per mail language; absent = built-in text. */
  mail: Partial<Record<QuoteMailLocale, QuoteMailTexts>>;
  /** Quantity bands, lowest first. Empty = no bands (the listed price). */
  tiers: QuoteTier[];
  /** Which pieces choose the band: the whole request, or the same product. */
  tier_scope: QuoteTierScope;
  from_basis: QuoteFromBasis;
  stock_display: QuoteStockDisplay;
  /**
   * Own text of the stock note per page locale. A locale that is absent
   * shows the built-in text; an empty text hides the note in that locale.
   */
  stock_note: Partial<Record<StockNoteLocale, string>>;
}

export const CATALOG_QUOTE_DEFAULTS: CatalogQuoteSettings = {
  mode: 'catalog',
  price_visibility: 'public',
  org_number_required: false,
  form: { phone: 'optional', needed_by: true, print_choice: true },
  privacy_path: '/legal/privacy',
  number_prefix: 'OF',
  mail: {},
  tiers: DEFAULT_QUOTE_TIERS.map((t) => ({ ...t })),
  tier_scope: 'basket',
  from_basis: 'single',
  stock_display: 'exact',
  stock_note: {},
};

/** Keys of the settings that reach the public storefront payload. */
export const CATALOG_QUOTE_PUBLIC_KEYS = [
  'mode',
  'price_visibility',
  'org_number_required',
  'form',
  'privacy_path',
  'tiers',
  'tier_scope',
  'from_basis',
  'stock_display',
  'stock_note',
] as const;

export const MAIL_SUBJECT_MAX = 150;
export const MAIL_INTRO_MAX = 1000;
export const PRIVACY_PATH_MAX = 200;
export const STOCK_NOTE_MAX = 200;

const TOP_KEYS = new Set<string>([
  'mode',
  'price_visibility',
  'org_number_required',
  'form',
  'privacy_path',
  'number_prefix',
  'mail',
  'tiers',
  'tier_scope',
  'from_basis',
  'stock_display',
  'stock_note',
]);
const TIER_SCOPES = new Set<string>(['basket', 'model']);
const FROM_BASES = new Set<string>(['single', 'best_tier']);
const STOCK_DISPLAYS = new Set<string>(['exact', 'banded', 'hidden']);
const STOCK_LOCALES = new Set<string>(STOCK_NOTE_LOCALES);
const FORM_KEYS = new Set<string>(['phone', 'needed_by', 'print_choice']);
const MAIL_LOCALES = new Set<string>(['sv', 'en']);
const MAIL_TEXT_KEYS = [
  'owner_subject',
  'owner_intro',
  'customer_subject',
  'customer_intro',
] as const;
const PHONE_MODES = new Set<string>(['optional', 'required', 'hidden']);
const PLACEHOLDER = /\{([^{}]*)\}/g;
const OWNER_PLACEHOLDERS = new Set(['number', 'store', 'company']);
// The customer mail goes to an address the visitor typed: no text typed by
// the visitor ({company}) may be placed into it.
const CUSTOMER_PLACEHOLDERS = new Set(['number', 'store']);

const isCustomerText = (key: string): boolean => key.startsWith('customer_');

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const isPrefix = (v: unknown): v is string =>
  typeof v === 'string' && /^[A-Z]{1,6}$/.test(v);

/**
 * A path of the store: one leading slash, no scheme, no protocol-relative
 * form, no backslash, no whitespace or control character.
 */
function isPrivacyPath(v: unknown): v is string {
  return (
    typeof v === 'string' &&
    v.length <= PRIVACY_PATH_MAX &&
    /^\/(?!\/)[^\s\\]*$/.test(v) &&
    // No control character (code below 0x20, or DEL).
    ![...v].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)
  );
}

function subjectProblem(v: unknown, customer: boolean): string | null {
  if (typeof v !== 'string') return 'must be text.';
  if (v.length > MAIL_SUBJECT_MAX)
    return `must be at most ${MAIL_SUBJECT_MAX} characters.`;
  if (/[<>\r\n]/.test(v)) return 'must not contain <, > or a line break.';
  return placeholderProblem(v, customer);
}

function introProblem(v: unknown, customer: boolean): string | null {
  if (typeof v !== 'string') return 'must be text.';
  if (v.length > MAIL_INTRO_MAX)
    return `must be at most ${MAIL_INTRO_MAX} characters.`;
  return placeholderProblem(v, customer);
}

function placeholderProblem(v: string, customer: boolean): string | null {
  const known = customer ? CUSTOMER_PLACEHOLDERS : OWNER_PLACEHOLDERS;
  for (const m of v.matchAll(PLACEHOLDER)) {
    if (!known.has(m[1])) {
      return customer
        ? 'may only use the placeholders {number} and {store}.'
        : 'may only use the placeholders {number}, {store} and {company}.';
    }
  }
  return null;
}

/** One line of text: at most 200 characters, no markup, no line break. */
const isStockNote = (v: unknown): v is string =>
  typeof v === 'string' && v.length <= STOCK_NOTE_MAX && !/[<>\r\n]/.test(v);

const TIER_ISSUE_TEXT: Record<QuoteTierIssue['code'], string> = {
  NOT_A_LIST: 'must be a list of bands.',
  TOO_MANY_ROWS: `must hold at most ${QUOTE_TIERS_MAX_ROWS} bands.`,
  ROW_SHAPE: 'must have exactly "min", "max" and "pct".',
  MIN: `"min" must be a whole number from 1 to ${QUOTE_TIER_MAX_PIECES}.`,
  MAX: `"max" must be 0 (and up) or a whole number from "min" to ${QUOTE_TIER_MAX_PIECES}.`,
  PCT: `"pct" must be a number from 0 to ${QUOTE_TIER_MAX_PCT} with at most two decimals.`,
  FIRST_MIN: 'the first band must start at 1.',
  GAP: 'must start right after the band before it (a quantity is left without a band).',
  OVERLAP:
    'must start after the band before it ends (two bands hold the same quantity).',
  OPEN_END_NOT_LAST: 'only the last band may be open ("max": 0).',
  LAST_NOT_OPEN: 'the last band must be open ("max": 0).',
  PCT_ORDER: 'the discount must not be lower than in the band before it.',
};

/**
 * The band problems as error lines. Each line starts with the row (1-based,
 * as an owner counts) and the issue code of the shared validator, so a
 * client can still map it to its own text: `tiers[2] GAP: ...`.
 */
export function tierIssueLines(issues: readonly QuoteTierIssue[]): string[] {
  return issues.map((issue) =>
    issue.row === null
      ? `tiers ${issue.code}: ${TIER_ISSUE_TEXT[issue.code]}`
      : `tiers[${issue.row + 1}] ${issue.code}: ${TIER_ISSUE_TEXT[issue.code]}`,
  );
}

/** Strict validation of a settings write. Unknown keys are refused. */
export function validateCatalogQuoteSettings(raw: unknown): {
  ok: boolean;
  errors: string[];
} {
  if (!isRecord(raw)) {
    return { ok: false, errors: ['settings must be an object.'] };
  }
  const errors: string[] = [];
  for (const key of Object.keys(raw)) {
    if (!TOP_KEYS.has(key)) errors.push(`Unknown setting "${key}".`);
  }
  if ('mode' in raw && raw.mode !== 'catalog') {
    errors.push('mode must be "catalog".');
  }
  if ('price_visibility' in raw && raw.price_visibility !== 'public') {
    errors.push(
      raw.price_visibility === 'login_only'
        ? 'price_visibility "login_only" is not available yet.'
        : 'price_visibility must be "public".',
    );
  }
  if (
    'org_number_required' in raw &&
    typeof raw.org_number_required !== 'boolean'
  ) {
    errors.push('org_number_required must be true or false.');
  }
  if ('form' in raw) {
    if (!isRecord(raw.form)) {
      errors.push('form must be an object.');
    } else {
      for (const key of Object.keys(raw.form)) {
        if (!FORM_KEYS.has(key)) errors.push(`Unknown setting "form.${key}".`);
      }
      const f = raw.form;
      if (
        'phone' in f &&
        !(typeof f.phone === 'string' && PHONE_MODES.has(f.phone))
      ) {
        errors.push('form.phone must be "optional", "required" or "hidden".');
      }
      if ('needed_by' in f && typeof f.needed_by !== 'boolean') {
        errors.push('form.needed_by must be true or false.');
      }
      if ('print_choice' in f && typeof f.print_choice !== 'boolean') {
        errors.push('form.print_choice must be true or false.');
      }
    }
  }
  if ('privacy_path' in raw && !isPrivacyPath(raw.privacy_path)) {
    errors.push(
      `privacy_path must be a path that starts with "/" (at most ${PRIVACY_PATH_MAX} characters).`,
    );
  }
  if ('number_prefix' in raw && !isPrefix(raw.number_prefix)) {
    errors.push('number_prefix must be 1 to 6 capital letters (A-Z).');
  }
  if ('mail' in raw) {
    if (!isRecord(raw.mail)) {
      errors.push('mail must be an object.');
    } else {
      for (const [locale, texts] of Object.entries(raw.mail)) {
        if (!MAIL_LOCALES.has(locale)) {
          errors.push(`Unknown setting "mail.${locale}".`);
          continue;
        }
        if (!isRecord(texts)) {
          errors.push(`mail.${locale} must be an object.`);
          continue;
        }
        for (const [key, value] of Object.entries(texts)) {
          if (!(MAIL_TEXT_KEYS as readonly string[]).includes(key)) {
            errors.push(`Unknown setting "mail.${locale}.${key}".`);
            continue;
          }
          const problem = key.endsWith('_subject')
            ? subjectProblem(value, isCustomerText(key))
            : introProblem(value, isCustomerText(key));
          if (problem) errors.push(`mail.${locale}.${key} ${problem}`);
        }
      }
    }
  }
  if ('tiers' in raw) {
    const checked = validateQuoteTiers(raw.tiers);
    if (!checked.ok) errors.push(...tierIssueLines(checked.issues));
  }
  if (
    'tier_scope' in raw &&
    !(typeof raw.tier_scope === 'string' && TIER_SCOPES.has(raw.tier_scope))
  ) {
    errors.push('tier_scope must be "basket" or "model".');
  }
  if (
    'from_basis' in raw &&
    !(typeof raw.from_basis === 'string' && FROM_BASES.has(raw.from_basis))
  ) {
    errors.push('from_basis must be "single" or "best_tier".');
  }
  if (
    'stock_display' in raw &&
    !(
      typeof raw.stock_display === 'string' &&
      STOCK_DISPLAYS.has(raw.stock_display)
    )
  ) {
    errors.push('stock_display must be "exact", "banded" or "hidden".');
  }
  if ('stock_note' in raw) {
    if (!isRecord(raw.stock_note)) {
      errors.push('stock_note must be an object.');
    } else {
      for (const [locale, text] of Object.entries(raw.stock_note)) {
        if (!STOCK_LOCALES.has(locale)) {
          errors.push(`Unknown setting "stock_note.${locale}".`);
        } else if (!isStockNote(text)) {
          errors.push(
            `stock_note.${locale} must be text of at most ${STOCK_NOTE_MAX} characters without <, > or a line break.`,
          );
        }
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

function parseMailTexts(raw: unknown): QuoteMailTexts | undefined {
  if (!isRecord(raw)) return undefined;
  const out: QuoteMailTexts = {};
  for (const key of MAIL_TEXT_KEYS) {
    const value = raw[key];
    const problem = key.endsWith('_subject')
      ? subjectProblem(value, isCustomerText(key))
      : introProblem(value, isCustomerText(key));
    if (!problem && typeof value === 'string' && value.trim() !== '') {
      out[key] = value;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

/** Lenient read: anything odd is the default. Never throws. */
export function parseCatalogQuoteSettings(raw: unknown): CatalogQuoteSettings {
  const r = isRecord(raw) ? raw : {};
  const f = isRecord(r.form) ? r.form : {};
  const d = CATALOG_QUOTE_DEFAULTS;
  const mail: CatalogQuoteSettings['mail'] = {};
  if (isRecord(r.mail)) {
    for (const locale of ['sv', 'en'] as const) {
      const texts = parseMailTexts(r.mail[locale]);
      if (texts) mail[locale] = texts;
    }
  }
  const stockNote: CatalogQuoteSettings['stock_note'] = {};
  if (isRecord(r.stock_note)) {
    for (const locale of STOCK_NOTE_LOCALES) {
      const text = r.stock_note[locale];
      if (isStockNote(text)) stockNote[locale] = text;
    }
  }
  return {
    mode: 'catalog',
    price_visibility: 'public',
    org_number_required:
      typeof r.org_number_required === 'boolean'
        ? r.org_number_required
        : d.org_number_required,
    form: {
      phone:
        typeof f.phone === 'string' && PHONE_MODES.has(f.phone)
          ? (f.phone as FormPhoneMode)
          : d.form.phone,
      needed_by:
        typeof f.needed_by === 'boolean' ? f.needed_by : d.form.needed_by,
      print_choice:
        typeof f.print_choice === 'boolean'
          ? f.print_choice
          : d.form.print_choice,
    },
    privacy_path: isPrivacyPath(r.privacy_path)
      ? r.privacy_path
      : d.privacy_path,
    number_prefix: isPrefix(r.number_prefix)
      ? r.number_prefix
      : d.number_prefix,
    mail,
    // Absent = the default bands; present and broken = no bands. A broken
    // stored value never invents a discount.
    tiers: parseQuoteTiers(r.tiers),
    tier_scope:
      typeof r.tier_scope === 'string' && TIER_SCOPES.has(r.tier_scope)
        ? (r.tier_scope as QuoteTierScope)
        : d.tier_scope,
    from_basis:
      typeof r.from_basis === 'string' && FROM_BASES.has(r.from_basis)
        ? (r.from_basis as QuoteFromBasis)
        : d.from_basis,
    stock_display:
      typeof r.stock_display === 'string' && STOCK_DISPLAYS.has(r.stock_display)
        ? (r.stock_display as QuoteStockDisplay)
        : d.stock_display,
    stock_note: stockNote,
  };
}

/**
 * Projector of the public storefront payload: the whitelisted keys, parsed
 * leniently with defaults filled. Number prefix and mail texts never leave.
 */
export function catalogQuotePublicSettings(
  picked: Record<string, unknown>,
): Record<string, unknown> {
  const s = parseCatalogQuoteSettings(picked);
  return {
    mode: s.mode,
    price_visibility: s.price_visibility,
    org_number_required: s.org_number_required,
    form: { ...s.form },
    privacy_path: s.privacy_path,
    tiers: s.tiers.map((t) => ({ ...t })),
    tier_scope: s.tier_scope,
    from_basis: s.from_basis,
    stock_display: s.stock_display,
    stock_note: { ...s.stock_note },
  };
}
