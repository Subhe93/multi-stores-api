import { testCrypto } from '../testing/supplier-harness.mockspec';
import {
  maskUser,
  packCredentials,
  redactSupplierSecrets,
  unpackCredentials,
} from './credentials.util';

describe('supplier credentials at rest', () => {
  const crypto = testCrypto();
  const creds = { username: 'api-user@example.test', password: 'p&ss w+rd%1' };

  it('round-trips through the platform CryptoService and stores no plaintext', () => {
    const enc = packCredentials(crypto, creds);
    expect(crypto.isEncrypted(enc)).toBe(true);
    expect(enc).not.toContain(creds.username);
    expect(enc).not.toContain(creds.password);
    expect(unpackCredentials(crypto, enc)).toEqual(creds);
  });

  it('gives a different ciphertext each time (random IV)', () => {
    expect(packCredentials(crypto, creds)).not.toBe(
      packCredentials(crypto, creds),
    );
  });

  it('answers null for an absent, foreign or damaged value', () => {
    expect(unpackCredentials(crypto, null)).toBeNull();
    expect(unpackCredentials(crypto, '')).toBeNull();
    expect(unpackCredentials(crypto, crypto.encrypt('not json'))).toBeNull();
    expect(
      unpackCredentials(crypto, crypto.encrypt(JSON.stringify({ v: 2 }))),
    ).toBeNull();
    const other = testCrypto();
    expect(unpackCredentials(other, packCredentials(crypto, creds))).toBeNull();
  });
});

describe('maskUser', () => {
  it.each([
    ['api-user@example.test', 'ap***r@example.test'],
    ['namez_api', 'na***i'],
    ['abcd', '***'],
    ['ab@x.se', '***@x.se'],
    ['a', '***'],
    ['åäöüñ', 'åä***ñ'],
    ['first.last@sub.example.test', 'fi***t@sub.example.test'],
  ])('%s -> %s', (input, masked) => {
    expect(maskUser(input)).toBe(masked);
  });

  it('never returns the full name and stays within the column', () => {
    const long = `${'x'.repeat(120)}@example.test`;
    expect(maskUser(long).length).toBeLessThanOrEqual(64);
    expect(maskUser('abcdef')).not.toBe('abcdef');
  });
});

describe('redactSupplierSecrets', () => {
  const user = 'api-user@example.test';
  const pass = 'p&ss w+rd%1';
  const token = 'tok_ABCdef0123456789';

  it('removes the raw, URL-encoded, JSON and base64 forms', () => {
    const text = [
      `user=${user}`,
      `u=${encodeURIComponent(user)}`,
      `p=${encodeURIComponent(pass)}`,
      `p=${encodeURIComponent(pass).replace(/%20/g, '+')}`,
      `b=${Buffer.from(pass).toString('base64')}`,
      `j=${JSON.stringify(pass)}`,
      `t=${token}`,
    ].join(' ');
    const out = redactSupplierSecrets(text, [user, pass, token]);
    expect(out).not.toContain(user);
    expect(out).not.toContain(pass);
    expect(out).not.toContain(encodeURIComponent(pass));
    expect(out).not.toContain(Buffer.from(pass).toString('base64'));
    expect(out).not.toContain(token);
    expect(out).toContain('[REDACTED]');
  });

  it('is case-insensitive and removes any Bearer value, known or not', () => {
    expect(redactSupplierSecrets('API-USER@EXAMPLE.TEST', [user])).toBe(
      '[REDACTED]',
    );
    expect(
      redactSupplierSecrets('Authorization: Bearer abcDEF123456.xyz', []),
    ).toBe('Authorization: Bearer [REDACTED]');
  });

  it('leaves other text alone and ignores empty secrets', () => {
    expect(redactSupplierSecrets('POST token answered 400', [null, ''])).toBe(
      'POST token answered 400',
    );
  });
});
