// Constants of the `catalog_quote` store app (plans/namez-business/
// PHASE6-DESIGN.md, section 1.2). Platform decisions, deliberately not
// settings: nothing in this app is admin-only.

export { CATALOG_QUOTE_APP_KEY } from '../../common/ports/catalog-mode.port';

/** Most lines one request may hold (after merging duplicate variants). */
export const MAX_LINES = 200;
/** Highest quantity of one line. */
export const MAX_QTY_PER_LINE = 100_000;
/** Highest total quantity of one request. */
export const MAX_TOTAL_PIECES = 1_000_000;
/** Requests per IP hash and store per UTC day. */
export const DAILY_CAP_PER_IP = 10;
/** Requests per store per UTC day. */
export const DAILY_CAP_PER_STORE = 300;
/** Submits per minute per client address. */
export const SUBMIT_THROTTLE = { default: { limit: 5, ttl: 60_000 } };
/** Price previews per minute per client address. */
export const PREVIEW_THROTTLE = { default: { limit: 30, ttl: 60_000 } };
/** Owner mail resends and CSV exports per minute per signed-in user. */
export const RESEND_THROTTLE = { default: { limit: 10, ttl: 60_000 } };
export const EXPORT_THROTTLE = { default: { limit: 5, ttl: 60_000 } };
/** A request is deleted this long after it was sent. */
export const RETENTION_MONTHS = 24;
/**
 * `ip_hash` of a request is cleared this long after it was sent. It is only
 * compared within one UTC day, so nothing needs it after that.
 */
export const IP_HASH_RETENTION_HOURS = 48;
/**
 * Highest line total and estimated total a request may reach: the columns
 * are Decimal(14,2).
 */
export const MAX_AMOUNT = 999_999_999_999.99;
/** A request marked SPAM is deleted this long after it was sent. */
export const SPAM_RETENTION_DAYS = 30;
/** Manual resends of one mail (owner or customer) per request. */
export const MAX_RESENDS_PER_TARGET = 5;
/** Rows of one CSV export. */
export const EXPORT_MAX_ROWS = 5000;
/** Page size limit of the owner list. */
export const LIST_LIMIT_MAX = 50;
/** `needed_by` may lie at most this many years ahead. */
export const NEEDED_BY_MAX_YEARS = 3;
/** A mail still PENDING after this long is shown as not sent. */
export const MAIL_PENDING_STALE_MS = 10 * 60 * 1000;
/** Key of the retention task. */
export const QUOTE_RETENTION_KEY = 'catalog_quote.requests';

export const QUOTE_STATUSES = [
  'NEW',
  'IN_PROGRESS',
  'QUOTED',
  'WON',
  'LOST',
  'SPAM',
] as const;
export type QuoteStatus = (typeof QUOTE_STATUSES)[number];

export const PRINT_CHOICES = ['NONE', 'PRINT', 'EMBROIDERY', 'UNSURE'] as const;
export type PrintChoice = (typeof PRINT_CHOICES)[number];

export const MAIL_STATUSES = ['PENDING', 'SENT', 'FAILED'] as const;
export type QuoteMailStatus = (typeof MAIL_STATUSES)[number];

export const QUOTE_EVENT_TYPES = [
  'CREATED',
  'STATUS',
  'NOTE',
  'MAIL_OWNER',
  'MAIL_CUSTOMER',
  'RESEND',
] as const;
export type QuoteEventType = (typeof QUOTE_EVENT_TYPES)[number];

/** Mail event keys (delivery log only; not part of EVENT_CATALOG). */
export const MAIL_EVENT_OWNER = 'quote_request_owner';
export const MAIL_EVENT_CUSTOMER = 'quote_request_customer';

// -- Error bodies --------------------------------------------------------------

/** The one answer of the public routes when the app is not in effect. */
export const QUOTE_REQUESTS_NOT_AVAILABLE = {
  code: 'QUOTE_REQUESTS_NOT_AVAILABLE',
  message: 'Not available.',
} as const;

export const QUOTE_IDEMPOTENCY_CONFLICT = {
  code: 'QUOTE_IDEMPOTENCY_CONFLICT',
  message: 'This request key was already used for another request.',
} as const;

export const QUOTE_DAILY_LIMIT = {
  code: 'QUOTE_DAILY_LIMIT',
  message: 'Too many requests today. Please try again tomorrow.',
} as const;

export const QUOTE_REQUEST_NOT_FOUND = {
  code: 'QUOTE_REQUEST_NOT_FOUND',
  message: 'Quote request not found.',
} as const;

export const QUOTE_RESEND_LIMIT = {
  code: 'QUOTE_RESEND_LIMIT',
  message: 'This mail was already resent the maximum number of times.',
} as const;

export const QUOTE_RESEND_SPAM = {
  code: 'QUOTE_RESEND_SPAM',
  message: 'A request marked as spam gets no mail to the customer.',
} as const;
