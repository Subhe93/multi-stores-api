// Error taxonomy of the supplier connectors (design 2.5). One class; the
// message is always safe to store and show: it never holds a payload value,
// a credential or a token.

export const SUPPLIER_ERROR_CODES = [
  'SUPPLIER_AUTH_REJECTED',
  'SUPPLIER_AUTH_EXPIRED',
  'SUPPLIER_FORBIDDEN',
  'SUPPLIER_RATE_LIMITED',
  'SUPPLIER_UNAVAILABLE',
  'SUPPLIER_TIMEOUT',
  'SUPPLIER_TLS',
  'SUPPLIER_REDIRECT',
  'SUPPLIER_HOST_NOT_ALLOWED',
  'SUPPLIER_CALL_NOT_ALLOWED',
  'SUPPLIER_PRIVATE_ADDRESS',
  'SUPPLIER_TOO_LARGE',
  'SUPPLIER_NOT_JSON',
  'SUPPLIER_SHAPE_MISMATCH',
  'SUPPLIER_BUDGET_EXCEEDED',
  'SUPPLIER_CANCELLED',
] as const;
export type SupplierErrorCode = (typeof SUPPLIER_ERROR_CODES)[number];

export const ISSUE_CODES = [
  'ROW_SHAPE',
  'MODEL_NOT_RETURNED',
  'DUPLICATE_MODEL',
  'DUPLICATE_SKU',
  'ORPHAN_VARIANT',
  'ZERO_PRICE',
  'PRICE_UNPARSED',
  'IMAGE_HOST_UNKNOWN',
  'MISSING_IMAGE',
  'EMPTY_TITLE',
  'CATEGORY_UNKNOWN',
  'LANG_FALLBACK',
  'STOCK_NOT_RETURNED',
] as const;
export type IssueCode = (typeof ISSUE_CODES)[number];

export interface SupplierErrorOptions {
  /** HTTP status of the answer, when there was one. */
  status?: number;
  /** The budget may try the call again. */
  retryable?: boolean;
  /** Upper bound of retries for this error (default: the budget's). */
  maxRetries?: number;
  /** Parsed Retry-After of the answer, in ms. */
  retryAfterMs?: number | null;
  /** Internal: a data call answered 401 (one new token is tried). */
  unauthorized?: boolean;
  /** Internal: shutdown of the runner, not a user cancel. */
  shutdown?: boolean;
}

export class SupplierError extends Error {
  readonly status?: number;
  readonly retryable: boolean;
  readonly maxRetries?: number;
  readonly retryAfterMs: number | null;
  readonly unauthorized: boolean;
  readonly shutdown: boolean;

  constructor(
    readonly code: SupplierErrorCode,
    /** Safe text: no payload value, no credential, no token. */
    readonly safeMessage: string,
    opts: SupplierErrorOptions = {},
  ) {
    super(`${code}: ${safeMessage}`);
    this.name = 'SupplierError';
    this.status = opts.status;
    this.retryable = opts.retryable ?? false;
    this.maxRetries = opts.maxRetries;
    this.retryAfterMs = opts.retryAfterMs ?? null;
    this.unauthorized = opts.unauthorized ?? false;
    this.shutdown = opts.shutdown ?? false;
  }
}

export interface ShapeMismatch {
  /** The call, e.g. 'POST model'. */
  where: string;
  /** e.g. 'products[3].PRICE' or '$.data'. */
  path: string;
  expected: string;
  actual: string;
}

export const KEYS_FOUND_MAX = 20;
export const KEYS_FOUND_KEY_MAX = 80;

/** Envelope-tier mismatch, or too many bad rows: the run fails. */
export class SupplierShapeError extends SupplierError {
  readonly detail: ShapeMismatch & { keys_found?: string[] };

  constructor(detail: ShapeMismatch & { keys_found?: string[] }) {
    // Supplier key names end up in the run's stats and report: bounded here,
    // once, in count and in length.
    if (detail.keys_found) {
      detail = {
        ...detail,
        keys_found: detail.keys_found
          .slice(0, KEYS_FOUND_MAX)
          .map((k) => String(k).slice(0, KEYS_FOUND_KEY_MAX)),
      };
    }
    super(
      'SUPPLIER_SHAPE_MISMATCH',
      `${detail.where}: ${detail.path} expected ${detail.expected}, got ${detail.actual}` +
        (detail.keys_found
          ? ` (top-level keys: ${detail.keys_found.slice(0, 20).join(', ') || 'none'})`
          : ''),
    );
    this.detail = detail;
    this.name = 'SupplierShapeError';
  }
}

export function isSupplierError(e: unknown): e is SupplierError {
  return e instanceof SupplierError;
}

/** Parses Retry-After (seconds or an HTTP date) into ms; null when absent. */
export function parseRetryAfter(
  value: string | undefined,
  now: number = Date.now(),
): number | null {
  if (!value) return null;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.max(0, Math.round(secs * 1000));
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

/**
 * The error of a non-2xx answer. `isToken` marks the login call: there a
 * 400 / 401 is a rejected login, which is never retried (lock-out risk).
 */
export function errorForStatus(
  where: string,
  status: number,
  headers: Record<string, string>,
  isToken: boolean,
): SupplierError {
  const base = `${where} answered ${status}`;
  if (status >= 300 && status < 400) {
    return new SupplierError('SUPPLIER_REDIRECT', base, { status });
  }
  if (isToken && (status === 400 || status === 401)) {
    return new SupplierError('SUPPLIER_AUTH_REJECTED', base, { status });
  }
  // A 429 / 5xx of the login call is retried like any other call: the
  // supplier did not judge the password, so it is not a failed login.
  if (status === 401) {
    return new SupplierError('SUPPLIER_AUTH_EXPIRED', base, {
      status,
      unauthorized: true,
    });
  }
  if (status === 403) {
    return new SupplierError('SUPPLIER_FORBIDDEN', base, { status });
  }
  const retryAfterMs = parseRetryAfter(headers['retry-after']);
  if (status === 429) {
    return new SupplierError('SUPPLIER_RATE_LIMITED', base, {
      status,
      retryable: true,
      retryAfterMs,
    });
  }
  if ([408, 500, 502, 503, 504].includes(status)) {
    return new SupplierError('SUPPLIER_UNAVAILABLE', base, {
      status,
      retryable: true,
      retryAfterMs,
    });
  }
  return new SupplierError('SUPPLIER_UNAVAILABLE', base, { status });
}
