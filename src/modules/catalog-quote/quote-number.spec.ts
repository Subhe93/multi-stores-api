import {
  capAddressOf,
  formatQuoteNumber,
  ipHashOf,
  payloadHashOf,
  quoteYear,
  utcDay,
  utcDayStart,
} from './quote-number';

describe('quote number', () => {
  it('is <prefix>-<year>-<four digits>, five digits after 9999', () => {
    expect(formatQuoteNumber('OF', 2026, 1)).toBe('OF-2026-0001');
    expect(formatQuoteNumber('OF', 2026, 9999)).toBe('OF-2026-9999');
    expect(formatQuoteNumber('NB', 2027, 10000)).toBe('NB-2027-10000');
    // Longest possible number fits the column (VARCHAR(24)).
    expect(formatQuoteNumber('ABCDEF', 2026, 2147483647).length).toBeLessThan(
      25,
    );
  });

  it('the year and the day are UTC', () => {
    const lastSecond = new Date('2026-12-31T23:59:59.000Z');
    const firstSecond = new Date('2027-01-01T00:00:00.000Z');
    expect(quoteYear(lastSecond)).toBe(2026);
    expect(quoteYear(firstSecond)).toBe(2027);
    expect(utcDay(lastSecond)).toBe('2026-12-31');
    expect(
      utcDayStart(new Date('2026-12-09T17:45:10.123Z')).toISOString(),
    ).toBe('2026-12-09T00:00:00.000Z');
  });
});

describe('ip hash', () => {
  const day = new Date('2026-12-09T10:00:00Z');
  it('is a 64 character hex digest that never contains the address', () => {
    const hash = ipHashOf('salt-a', day, '203.0.113.7');
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain('203');
  });
  it('is stable within a day, and differs per day, per store salt and per address', () => {
    const h = ipHashOf('salt-a', day, '203.0.113.7');
    expect(
      ipHashOf('salt-a', new Date('2026-12-09T23:59:59Z'), '203.0.113.7'),
    ).toBe(h);
    expect(
      ipHashOf('salt-a', new Date('2026-12-10T00:00:00Z'), '203.0.113.7'),
    ).not.toBe(h);
    expect(ipHashOf('salt-b', day, '203.0.113.7')).not.toBe(h);
    expect(ipHashOf('salt-a', day, '203.0.113.8')).not.toBe(h);
  });
  it('an IPv6 address counts as its /64 network, an IPv4 address as itself', () => {
    expect(capAddressOf('203.0.113.7')).toBe('203.0.113.7');
    expect(capAddressOf('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(capAddressOf('::FFFF:cb00:7107')).toBe('::ffff:cb00:7107');
    expect(capAddressOf('2001:db8:12:3400:1:2:3:4')).toBe(
      '2001:db8:12:3400::/64',
    );
    expect(capAddressOf('2001:DB8:12:3400::9%eth0')).toBe(
      '2001:db8:12:3400::/64',
    );
    expect(capAddressOf('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(capAddressOf('::1')).toBe('0:0:0:0::/64');
    expect(capAddressOf('not an address')).toBe('not an address');
    // Same /64: one hash. Next /64: another.
    const h = ipHashOf('salt-a', day, '2001:db8:12:3400::1');
    expect(
      ipHashOf('salt-a', day, '2001:db8:12:3400:ffff:ffff:ffff:ffff'),
    ).toBe(h);
    expect(ipHashOf('salt-a', day, '2001:db8:12:3401::1')).not.toBe(h);
    expect(ipHashOf('salt-a', day, '::ffff:203.0.113.7')).toBe(
      ipHashOf('salt-a', day, '203.0.113.7'),
    );
  });
  it('is null without an address', () => {
    for (const ip of [null, undefined, '', '  ']) {
      expect(ipHashOf('salt-a', day, ip)).toBeNull();
    }
  });
});

describe('payload hash', () => {
  it('does not depend on key order, and undefined equals absent', () => {
    expect(payloadHashOf({ a: 1, b: { c: 2, d: undefined } })).toBe(
      payloadHashOf({ b: { c: 2 }, a: 1 }),
    );
  });
  it('depends on every value and on array order', () => {
    const base = payloadHashOf({
      lines: [
        { v: 'a', q: 1 },
        { v: 'b', q: 2 },
      ],
    });
    expect(
      payloadHashOf({
        lines: [
          { v: 'a', q: 1 },
          { v: 'b', q: 3 },
        ],
      }),
    ).not.toBe(base);
    expect(
      payloadHashOf({
        lines: [
          { v: 'b', q: 2 },
          { v: 'a', q: 1 },
        ],
      }),
    ).not.toBe(base);
    expect(base).toMatch(/^[0-9a-f]{64}$/);
  });
});
