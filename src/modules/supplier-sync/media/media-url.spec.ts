import { checkMediaUrl, hostOnly, mediaFileName } from './media-url';
import {
  assertStoreKey,
  blobAddress,
  ladderWidths,
  mediaKeyBase,
  mediaKeyFor,
  parseMediaAddress,
} from './media-keys';

// T-U2: every address rule of PHASE5-DESIGN 5.1, plus the key rules of 6.2.

const HOSTS = ['static.gorfactory.es'];
const API = ['clientsws.gorfactory.es:2096', 'devclientsws.gorfactory.es:2096'];
const GOOD = 'https://static.gorfactory.es/images/models/6424/model/large/6424_01_1_1.jpg';
const check = (url: unknown) => checkMediaUrl(url, { hosts: HOSTS, apiHosts: API });

describe('checkMediaUrl (T-U2)', () => {
  it('accepts the real address pattern and names its file only', () => {
    const r = check(GOOD);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.host).toBe('static.gorfactory.es');
      expect(r.file).toBe('6424_01_1_1.jpg');
    }
  });

  it.each([
    ['http://static.gorfactory.es/a.jpg', 'scheme'],
    ['ftp://static.gorfactory.es/a.jpg', 'scheme'],
    ['//static.gorfactory.es/a.jpg', 'scheme'],
    ['https://static.gorfactory.es:443/a.jpg', 'port'],
    ['https://static.gorfactory.es:8443/a.jpg', 'port'],
    ['https://user:pw@static.gorfactory.es/a.jpg', 'userinfo'],
    ['https://user@static.gorfactory.es/a.jpg', 'userinfo'],
    ['https://static.gorfactory.es/a.jpg#x', 'fragment'],
    ['https://static.gorfactory.es/a.jpg?w=100', 'query'],
    ['https://static.gorfactory.es/a b.jpg', 'characters'],
    ['https://static.gorfactory.es/a\\b.jpg', 'characters'],
    ['https://static.gorfactory.es/a\u0000.jpg', 'characters'],
    ['https://static.gorfactory.es/a/../b.jpg', 'path'],
    ['https://static.gorfactory.es/a/%2e%2e/b.jpg', 'path'],
    ['https://static.gorfactory.es/a%2fb.jpg', 'path'],
    ['https://static.gorfactory.es/a%5cb.jpg', 'path'],
    ['https://static.gorfactory.es/a%00.jpg', 'path'],
    ['https://static.gorfactory.es/a.gif', 'extension'],
    ['https://static.gorfactory.es/a.svg', 'extension'],
    ['https://static.gorfactory.es/a', 'extension'],
    ['https://static.gorfactory.es/', 'extension'],
  ])('refuses %s (%s)', (url, reason) => {
    expect(check(url)).toEqual({ ok: false, reason });
  });

  it.each([
    'https://static.gorfactory.es.evil.test/a.jpg',
    'https://evilstatic.gorfactory.es/a.jpg',
    'https://static.gorfactory.es./a.jpg',
    'https://img.gorfactory.es/a.jpg',
    'https://xn--static-9ya.gorfactory.es/a.jpg',
    'https://statіc.gorfactory.es/a.jpg',
    'https://127.0.0.1/a.jpg',
  ])('refuses the look-alike host %s', (url) => {
    const r = check(url);
    expect(r.ok).toBe(false);
  });

  it('accepts the host in upper case (DNS is case-insensitive)', () => {
    expect(check('https://STATIC.Gorfactory.ES/a.JPG').ok).toBe(true);
  });

  it('never accepts an API host, even when listed as a media host', () => {
    const r = checkMediaUrl('https://clientsws.gorfactory.es/a.jpg', {
      hosts: ['clientsws.gorfactory.es'],
      apiHosts: API,
    });
    expect(r).toEqual({ ok: false, reason: 'api_host' });
  });

  it('refuses addresses longer than 1,024 characters and non-strings', () => {
    expect(check(`https://static.gorfactory.es/${'a'.repeat(1100)}.jpg`)).toEqual({
      ok: false,
      reason: 'length',
    });
    expect(check(null).ok).toBe(false);
    expect(check('').ok).toBe(false);
  });

  it('hostOnly strips the port and lower-cases', () => {
    expect(hostOnly('ClientsWS.gorfactory.es:2096')).toBe('clientsws.gorfactory.es');
    expect(hostOnly('static.gorfactory.es')).toBe('static.gorfactory.es');
  });

  it('mediaFileName keeps a safe file name only', () => {
    expect(mediaFileName(GOOD)).toBe('6424_01_1_1.jpg');
    expect(mediaFileName('https://h/a/b c<d>.jpg?x=1')).toBe('b_c_d_.jpg');
  });
});

describe('media keys (6.2)', () => {
  const SHA = 'ab'.repeat(32);
  it('builds the content-addressed key under the store prefix', () => {
    expect(mediaKeyBase('store-1', SHA)).toBe(
      `uploads/presized/store-1/${'ab'.repeat(20)}-p1`,
    );
    const key = mediaKeyFor('store-1', SHA, 640);
    expect(key).toBe(`uploads/presized/store-1/${'ab'.repeat(20)}-p1_w640.webp`);
    expect(() => assertStoreKey('store-1', key)).not.toThrow();
  });

  it('refuses keys of another store, nested or foreign names', () => {
    const key = mediaKeyFor('store-1', SHA, 640);
    expect(() => assertStoreKey('store-2', key)).toThrow();
    expect(() => assertStoreKey('store-1', 'uploads/presized/store-1/x/y.webp')).toThrow();
    expect(() => assertStoreKey('store-1', 'uploads/products/a.webp')).toThrow();
    expect(() => mediaKeyBase('../x', SHA)).toThrow();
    expect(() => mediaKeyBase('a/b', SHA)).toThrow();
    expect(() => mediaKeyBase('store-1', 'nothex')).toThrow();
  });

  it.each([
    [300, 'gallery', [300]],
    [500, 'gallery', [320, 500]],
    [1000, 'gallery', [320, 640, 960, 1000]],
    [1600, 'gallery', [320, 640, 960, 1600]],
    [4000, 'gallery', [320, 640, 960, 1600]],
    [4000, 'size_chart', [960, 1600]],
    [800, 'size_chart', [800]],
  ] as const)('widths for a %i px source (%s)', (w, role, expected) => {
    expect(ladderWidths(w, role)).toEqual(expected);
  });

  it('the product address is the largest stored file and parses back', () => {
    const base = mediaKeyBase('store-1', SHA);
    const address = blobAddress({ key_base: base, widths: [320, 640, 960] });
    expect(address).toBe(`/${base}_w960.webp`);
    expect(parseMediaAddress(address!)).toEqual({ key_base: base, width: 960 });
    expect(parseMediaAddress(`https://api.example.test${address}`)).toEqual({
      key_base: base,
      width: 960,
    });
    expect(parseMediaAddress('/uploads/products/a.webp')).toBeNull();
  });
});
