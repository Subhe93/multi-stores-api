import { luhnValid } from '../b2b/org-number.util';
import { CATALOG_QUOTE_DEFAULTS } from './catalog-quote-settings';
import { checkContact, type RawContact } from './quote-contact';

const NOW = new Date('2026-12-09T12:00:00Z');
const BASE: RawContact = {
  name: ' Anna  Andersson ',
  company: 'Exempel AB',
  email: ' Anna@Example.SE ',
};
const settings = (over: Partial<typeof CATALOG_QUOTE_DEFAULTS> = {}) => ({
  ...CATALOG_QUOTE_DEFAULTS,
  ...over,
});
const fieldsOf = (raw: RawContact, s = settings()) => {
  const r = checkContact(raw, s, NOW);
  return r.ok ? {} : r.fields;
};

// A Swedish organisation number that passes the Luhn check.
const SE_VALID = '5560360793';

describe('checkContact', () => {
  it('the sample organisation number is valid', () => {
    expect(luhnValid(SE_VALID)).toBe(true);
  });

  it('cleans the minimal contact', () => {
    expect(checkContact(BASE, settings(), NOW)).toEqual({
      ok: true,
      contact: {
        name: 'Anna Andersson',
        company: 'Exempel AB',
        org_number: null,
        email: 'anna@example.se',
        phone: null,
        needed_by: null,
        print_choice: null,
        message: null,
      },
    });
  });

  it('name, company and email are required; the email must look like one', () => {
    expect(fieldsOf({ name: ' ', company: '', email: '' })).toEqual({
      name: 'REQUIRED',
      company: 'REQUIRED',
      email: 'REQUIRED',
    });
    expect(fieldsOf({ ...BASE, email: 'anna@' })).toEqual({ email: 'FORMAT' });
    expect(fieldsOf({ ...BASE, email: 'a@b.se\nBcc: x@y.se' })).toEqual({
      email: 'FORMAT',
    });
  });

  describe('organisation number', () => {
    it('is optional by default and required by the setting', () => {
      expect(fieldsOf(BASE)).toEqual({});
      expect(fieldsOf(BASE, settings({ org_number_required: true }))).toEqual({
        org_number: 'REQUIRED',
      });
    });

    it('10 or 12 digits must pass the Swedish rule and are stored in the pretty form', () => {
      for (const typed of [
        SE_VALID,
        '556036-0793',
        '16 556036-0793',
        '556036 0793',
      ]) {
        const r = checkContact({ ...BASE, org_number: typed }, settings(), NOW);
        expect(r.ok && r.contact.org_number).toBe('556036-0793');
      }
      expect(fieldsOf({ ...BASE, org_number: '556036-0794' })).toEqual({
        org_number: 'CHECKSUM',
      });
      // 12 digits without the "16" prefix are not a Swedish number.
      expect(fieldsOf({ ...BASE, org_number: '195560360793' })).toEqual({
        org_number: 'FORMAT',
      });
    });

    it('other formats are accepted as text when they match the generic format', () => {
      const r = checkContact(
        { ...BASE, org_number: 'DE 123456789' },
        settings(),
        NOW,
      );
      expect(r.ok && r.contact.org_number).toBe('DE 123456789');
      expect(fieldsOf({ ...BASE, org_number: 'x' })).toEqual({
        org_number: 'FORMAT',
      });
      expect(fieldsOf({ ...BASE, org_number: '<script>' })).toEqual({
        org_number: 'FORMAT',
      });
    });
  });

  describe('phone', () => {
    const form = (phone: 'optional' | 'required' | 'hidden') =>
      settings({ form: { ...CATALOG_QUOTE_DEFAULTS.form, phone } });
    it('optional: kept when it looks like a number', () => {
      const r = checkContact(
        { ...BASE, phone: '+46 (0)70-123 45 67' },
        form('optional'),
        NOW,
      );
      expect(r.ok && r.contact.phone).toBe('+46 (0)70-123 45 67');
      expect(fieldsOf({ ...BASE, phone: 'call me' })).toEqual({
        phone: 'FORMAT',
      });
    });
    it('required: missing is an error', () => {
      expect(fieldsOf(BASE, form('required'))).toEqual({ phone: 'REQUIRED' });
    });
    it('hidden: ignored even when sent', () => {
      const r = checkContact(
        { ...BASE, phone: 'anything <b>' },
        form('hidden'),
        NOW,
      );
      expect(r.ok && r.contact.phone).toBeNull();
    });
  });

  describe('needed by', () => {
    const ok = (d: string) => {
      const r = checkContact({ ...BASE, needed_by: d }, settings(), NOW);
      return r.ok ? r.contact.needed_by?.toISOString().slice(0, 10) : null;
    };
    it('today up to three years ahead', () => {
      expect(ok('2026-12-09')).toBe('2026-12-09');
      expect(ok('2029-12-09')).toBe('2029-12-09');
      expect(fieldsOf({ ...BASE, needed_by: '2026-12-08' })).toEqual({
        needed_by: 'RANGE',
      });
      expect(fieldsOf({ ...BASE, needed_by: '2029-12-10' })).toEqual({
        needed_by: 'RANGE',
      });
    });
    it('must be a real ISO date', () => {
      for (const bad of ['2027-02-31', '27-01-01', '2027/01/01', 'soon']) {
        expect(fieldsOf({ ...BASE, needed_by: bad })).toEqual({
          needed_by: 'FORMAT',
        });
      }
    });
    it('ignored when the form does not show it', () => {
      const r = checkContact(
        { ...BASE, needed_by: 'soon' },
        settings({
          form: { ...CATALOG_QUOTE_DEFAULTS.form, needed_by: false },
        }),
        NOW,
      );
      expect(r.ok && r.contact.needed_by).toBeNull();
    });
  });

  describe('print choice', () => {
    it('one of the four fixed keys', () => {
      for (const c of ['NONE', 'PRINT', 'EMBROIDERY', 'UNSURE']) {
        const r = checkContact({ ...BASE, print_choice: c }, settings(), NOW);
        expect(r.ok && r.contact.print_choice).toBe(c);
      }
      expect(fieldsOf({ ...BASE, print_choice: 'LASER' })).toEqual({
        print_choice: 'INVALID',
      });
    });
    it('ignored when the form does not show it', () => {
      const r = checkContact(
        { ...BASE, print_choice: 'LASER' },
        settings({
          form: { ...CATALOG_QUOTE_DEFAULTS.form, print_choice: false },
        }),
        NOW,
      );
      expect(r.ok && r.contact.print_choice).toBeNull();
    });
  });

  it('the message keeps its line breaks and loses other control characters', () => {
    const r = checkContact(
      { ...BASE, message: '  Hej!\r\nRad två\u0007\u0000 ' },
      settings(),
      NOW,
    );
    expect(r.ok && r.contact.message).toBe('Hej!\nRad två');
  });

  it('a missing contact object is a form with every required field empty, not a crash', () => {
    for (const raw of [undefined, null, 'x', 7]) {
      expect(
        checkContact(raw as unknown as RawContact, settings(), NOW),
      ).toEqual({
        ok: false,
        fields: { name: 'REQUIRED', company: 'REQUIRED', email: 'REQUIRED' },
      });
    }
  });

  it('an error names fields and reasons only, never a typed value', () => {
    const typed = {
      name: '',
      company: 'Hemligt Bolag AB',
      email: 'not-an-email-zzz',
      org_number: '556036-0794',
      phone: 'ring-mig-zzz',
    };
    const r = checkContact(typed, settings(), NOW);
    expect(r.ok).toBe(false);
    const text = JSON.stringify(r);
    for (const value of Object.values(typed).filter(Boolean)) {
      expect(text).not.toContain(value);
    }
  });
});
