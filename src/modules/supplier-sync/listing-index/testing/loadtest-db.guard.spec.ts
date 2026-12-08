import {
  assertLoadtestUrl,
  listingDbSpecsEnabled,
} from './loadtest-db.mockspec';

// Test B6: nothing that writes listing test data can point at the developer
// database (5432) or at a remote host. The URLs below are made up.
const url = (host: string, port: string, db: string) =>
  `postgresql://u:p@${host}:${port}/${db}?schema=public`;

describe('load-test database guard', () => {
  it('accepts only the throwaway database on the local port 5544', () => {
    expect(() =>
      assertLoadtestUrl(url('127.0.0.1', '5544', 'nb_loadtest')),
    ).not.toThrow();
    expect(() =>
      assertLoadtestUrl(url('localhost', '5544', 'nb_loadtest')),
    ).not.toThrow();
  });

  it.each([
    [url('127.0.0.1', '5432', 'nb_loadtest'), /port/],
    [url('127.0.0.1', '5432', 'multi_stores'), /port/],
    [url('127.0.0.1', '5544', 'multi_stores'), /database/],
    [url('db.example.com', '5544', 'nb_loadtest'), /not local/],
    ['postgresql://u:p@127.0.0.1/nb_loadtest', /port/],
    ['not a url', /not a URL/],
    [undefined, /not set/],
  ])('refuses %s', (raw, why) => {
    expect(() => assertLoadtestUrl(raw)).toThrow(/REFUSED/);
    expect(() => assertLoadtestUrl(raw)).toThrow(why);
  });

  it('database specs stay off without the opt-in flag or with another database', () => {
    const before = { ...process.env };
    try {
      process.env.LISTING_DB_IT = '1';
      process.env.DATABASE_URL = url('127.0.0.1', '5432', 'multi_stores');
      expect(listingDbSpecsEnabled()).toBe(false);
      process.env.DATABASE_URL = url('127.0.0.1', '5544', 'nb_loadtest');
      expect(listingDbSpecsEnabled()).toBe(true);
      delete process.env.LISTING_DB_IT;
      expect(listingDbSpecsEnabled()).toBe(false);
    } finally {
      process.env = before;
    }
  });
});
