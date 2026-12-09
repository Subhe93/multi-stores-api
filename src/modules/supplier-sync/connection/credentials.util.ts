import type { CryptoService } from '../../../common/crypto/crypto.service';
import type { SupplierCredentials } from '../connectors/supplier-connector';

// Supplier login at rest (design 1.4). The user name and password are packed
// as JSON and encrypted with the platform's CryptoService (AES-256-GCM, key
// from KMS or env): the mechanism of StoreStripeKeys.restricted_key_enc. No
// new crypto here.

type Crypto = Pick<CryptoService, 'encrypt' | 'decrypt'>;

/** Ciphertext for SupplierConnection.credentials_enc. */
export function packCredentials(
  crypto: Crypto,
  creds: SupplierCredentials,
): string {
  const enc = crypto.encrypt(
    JSON.stringify({ v: 1, u: creds.username, p: creds.password }),
  );
  if (!enc) throw new Error('Supplier credentials could not be encrypted');
  return enc;
}

/** The login of a stored ciphertext; null when absent or unreadable. */
export function unpackCredentials(
  crypto: Crypto,
  enc: string | null | undefined,
): SupplierCredentials | null {
  if (!enc) return null;
  let parsed: unknown;
  try {
    const plain = crypto.decrypt(enc);
    if (!plain) return null;
    parsed = JSON.parse(plain);
  } catch {
    return null;
  }
  const o = parsed as { v?: unknown; u?: unknown; p?: unknown } | null;
  if (!o || o.v !== 1 || typeof o.u !== 'string' || typeof o.p !== 'string') {
    return null;
  }
  return { username: o.u, password: o.p };
}

/**
 * Masked user name for the dashboard: first two characters, `***`, last
 * character of the part before `@` (the domain is kept). A name of four
 * characters or fewer becomes `***`.
 */
export function maskUser(username: string): string {
  const at = username.lastIndexOf('@');
  const local = at > 0 ? username.slice(0, at) : username;
  const domain = at > 0 ? username.slice(at) : '';
  const chars = [...local];
  const masked =
    chars.length <= 4
      ? '***'
      : `${chars.slice(0, 2).join('')}***${chars[chars.length - 1]}`;
  return `${masked}${domain}`.slice(0, 64);
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Removes every known secret from a text: the raw value, its URL-encoded
 * forms, its JSON-escaped form, its base64 form and any `Bearer ...` value
 * (the approach of the probe script). Used on every error text that could
 * carry request data.
 */
export function redactSupplierSecrets(
  text: string,
  secrets: (string | null | undefined)[],
): string {
  const forms = new Set<string>();
  for (const value of secrets) {
    if (!value) continue;
    forms.add(value);
    forms.add(encodeURIComponent(value));
    forms.add(encodeURIComponent(value).replace(/%20/g, '+'));
    forms.add(JSON.stringify(value).slice(1, -1));
    forms.add(Buffer.from(value, 'utf8').toString('base64'));
  }
  let out = String(text);
  for (const form of [...forms].sort((a, b) => b.length - a.length)) {
    if (form) out = out.replace(new RegExp(escapeRe(form), 'gi'), '[REDACTED]');
  }
  out = out.replace(
    /Bearer\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{8,}/gi,
    'Bearer [REDACTED]',
  );
  return out;
}
