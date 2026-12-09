import { randomBytes } from 'crypto';
import { SupplierError } from './supplier-errors';

// Request bodies of form calls (login, price list, stock). The supplier's
// Swagger declares `multipart/form-data`; whether it also takes
// `application/x-www-form-urlencoded` is unknown until the probe, so both
// encoders exist and one constant picks.

export type FormEncoding = 'multipart' | 'urlencoded';

/** The encoding the connectors send. One edit if the probe says otherwise. */
export const FORM_ENCODING: FormEncoding = 'multipart';

export interface EncodedForm {
  body: string;
  contentType: string;
}

const FIELD_NAME = /^[a-z][a-z0-9_]{0,31}$/;

function refuse(field: string, why: string): SupplierError {
  // The field name only: a value may be a password.
  return new SupplierError(
    'SUPPLIER_CALL_NOT_ALLOWED',
    `form field ${FIELD_NAME.test(field) ? field : '(unnamed)'}: ${why}`,
  );
}

function assertFields(fields: Record<string, string>): [string, string][] {
  const entries = Object.entries(fields);
  for (const [name, value] of entries) {
    if (!FIELD_NAME.test(name)) throw refuse(name, 'name not allowed');
    if (typeof value !== 'string') throw refuse(name, 'value is not text');
  }
  return entries;
}

/**
 * `multipart/form-data` of text fields with a random boundary. A value that
 * holds a line break or the boundary is refused: it could start a part of
 * its own.
 */
export function encodeMultipart(
  fields: Record<string, string>,
  boundary = `----sdsync${randomBytes(18).toString('hex')}`,
): EncodedForm {
  if (!/^[A-Za-z0-9-]{16,70}$/.test(boundary)) {
    throw refuse('', 'boundary not allowed');
  }
  const parts: string[] = [];
  for (const [name, value] of assertFields(fields)) {
    if (/[\r\n]/.test(value)) throw refuse(name, 'value holds a line break');
    if (value.includes(boundary))
      throw refuse(name, 'value holds the boundary');
    parts.push(
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
    );
  }
  return {
    body: `${parts.join('')}--${boundary}--\r\n`,
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

/** `application/x-www-form-urlencoded` of the same fields. */
export function encodeUrlencoded(fields: Record<string, string>): EncodedForm {
  return {
    body: new URLSearchParams(assertFields(fields)).toString(),
    contentType: 'application/x-www-form-urlencoded',
  };
}

export function encodeForm(
  fields: Record<string, string>,
  encoding: FormEncoding = FORM_ENCODING,
): EncodedForm {
  return encoding === 'multipart'
    ? encodeMultipart(fields)
    : encodeUrlencoded(fields);
}
