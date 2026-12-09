import {
  encodeForm,
  encodeMultipart,
  encodeUrlencoded,
  FORM_ENCODING,
} from './form-body';
import { SupplierError } from './supplier-errors';

const SECRET = 'pass word+&%=é"\\';

function refusal(fn: () => unknown): SupplierError {
  try {
    fn();
  } catch (e) {
    if (e instanceof SupplierError) return e;
    throw e;
  }
  throw new Error('expected a refusal');
}

describe('form bodies of the supplier calls', () => {
  it('sends multipart/form-data, as the supplier Swagger declares', () => {
    expect(FORM_ENCODING).toBe('multipart');
    expect(encodeForm({ brand: 'roly' }).contentType).toMatch(
      /^multipart\/form-data; boundary=/,
    );
    expect(encodeForm({ brand: 'roly' }, 'urlencoded').contentType).toBe(
      'application/x-www-form-urlencoded',
    );
  });

  describe('multipart', () => {
    it('writes one part per field with a random boundary, values as they are', () => {
      const a = encodeMultipart({
        username: 'user@example.test',
        password: SECRET,
      });
      const boundary = /boundary=(----sdsync[0-9a-f]{36})$/.exec(
        a.contentType,
      )?.[1];
      expect(boundary).toBeDefined();
      expect(a.body).toBe(
        `--${boundary}\r\nContent-Disposition: form-data; name="username"\r\n\r\nuser@example.test\r\n` +
          `--${boundary}\r\nContent-Disposition: form-data; name="password"\r\n\r\n${SECRET}\r\n` +
          `--${boundary}--\r\n`,
      );
      // Another boundary every time.
      expect(encodeMultipart({ a: 'b' }).contentType).not.toBe(
        encodeMultipart({ a: 'b' }).contentType,
      );
    });

    it('writes an empty form as the closing boundary only', () => {
      expect(encodeMultipart({}, 'fixed-boundary-0123456789').body).toBe(
        '--fixed-boundary-0123456789--\r\n',
      );
    });

    it.each([
      ['a line feed', 'a\nb'],
      ['a carriage return', 'a\rb'],
      [
        'a header injection',
        'x\r\nContent-Disposition: form-data; name="scope"\r\n\r\nall',
      ],
    ])('refuses a value with %s', (_n, value) => {
      const err = refusal(() => encodeMultipart({ password: value }));
      expect(err.code).toBe('SUPPLIER_CALL_NOT_ALLOWED');
      expect(err.message).toContain('form field password');
      // The field name only: the value may be a password.
      expect(err.message).not.toContain('scope');
      expect(err.message).not.toContain(value);
    });

    it('refuses a value that holds the boundary', () => {
      const boundary = 'fixed-boundary-0123456789';
      const err = refusal(() =>
        encodeMultipart({ brand: `x--${boundary}--` }, boundary),
      );
      expect(err.safeMessage).toBe(
        'form field brand: value holds the boundary',
      );
    });

    it.each([
      'short',
      'has space in it 0123456789',
      'x'.repeat(71),
      'quote"0123456789abcdef',
    ])('refuses the boundary %p', (boundary) => {
      expect(refusal(() => encodeMultipart({ a: 'b' }, boundary)).code).toBe(
        'SUPPLIER_CALL_NOT_ALLOWED',
      );
    });
  });

  describe('field names', () => {
    it.each([
      'Name',
      'na me',
      'na"me',
      'name\r\n',
      '',
      '1abc',
      'x'.repeat(33),
      'a-b',
    ])('refuses the field name %p without echoing it', (name) => {
      for (const encode of [encodeMultipart, encodeUrlencoded]) {
        const err = refusal(() => encode({ [name]: 'v' }));
        expect(err.code).toBe('SUPPLIER_CALL_NOT_ALLOWED');
        expect(err.safeMessage).toBe('form field (unnamed): name not allowed');
      }
    });

    it('refuses a value that is not text', () => {
      const err = refusal(() =>
        encodeMultipart({ whscode: 2010 as unknown as string }),
      );
      expect(err.safeMessage).toBe('form field whscode: value is not text');
    });

    it('takes the names the connector sends', () => {
      for (const name of [
        'username',
        'password',
        'brand',
        'includeoutlet',
        'whscode',
      ]) {
        expect(() => encodeMultipart({ [name]: 'v' })).not.toThrow();
      }
    });
  });

  describe('urlencoded', () => {
    it('encodes the same fields the standard way', () => {
      const out = encodeUrlencoded({
        username: 'user@example.test',
        password: SECRET,
      });
      expect(out.contentType).toBe('application/x-www-form-urlencoded');
      const back = new URLSearchParams(out.body);
      expect(back.get('username')).toBe('user@example.test');
      expect(back.get('password')).toBe(SECRET);
      expect(out.body).not.toContain(' ');
      expect(out.body).not.toContain('"');
    });

    it('a value cannot add a field', () => {
      const out = encodeUrlencoded({ brand: 'roly&scope=all' });
      expect([...new URLSearchParams(out.body).keys()]).toEqual(['brand']);
    });
  });
});
