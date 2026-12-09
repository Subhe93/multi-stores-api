import 'reflect-metadata';
import { BadRequestException, HttpException, Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { TurnstileService } from '../../common/security/turnstile.service';
import type { MailService } from '../mail/mail.service';
import type { MarketContext } from '../markets/market-context';
import type { MarketsContextService } from '../markets/markets-context.service';
import { MarketPricingService } from '../markets/market-pricing.service';
import type { StoreAppsService } from '../store-apps/store-apps.service';
import { CatalogQuotePricingService } from './catalog-quote-pricing.service';
import { PreviewQuoteDto, SubmitQuoteRequestDto } from './dto/submit-quote.dto';
import { QuoteMailService } from './quote-mail.service';
import { QuoteSubmitService } from './quote-submit.service';
import {
  allStrings,
  appsDouble,
  buildQuoteMemory,
  type MemoryOptions,
  recordingMail,
  STORE_ID,
  V1,
  V2,
  V_DRAFT,
  V_FOREIGN,
  V_INACTIVE,
  V_MISSING,
} from './testing/quote-memory.mockspec';

/*
 * Submit and preview of a quote request on the in-memory tables (design
 * sections 3.3, 3.4 and 8.3): the order of the steps, what is written and
 * when, the protections, the server-side prices, and that neither an answer
 * nor a log line carries a contact value.
 */

const NOW = new Date('2026-12-09T12:00:00Z');
const IP = '203.0.113.7';

const CONTACT = {
  name: 'Anna Andersson',
  company: 'Exempel Bolaget AB',
  org_number: '556036-0793',
  email: 'anna.andersson@kund.example',
  phone: '+46 70 123 45 67',
  needed_by: '2027-02-01',
  print_choice: 'EMBROIDERY',
  message: 'Vi vill ha logga på bröstet.\nTack!',
};
const CONTACT_VALUES = [
  'Anna Andersson',
  'Exempel Bolaget AB',
  '556036-0793',
  'anna.andersson@kund.example',
  '+46 70 123 45 67',
  'logga på bröstet',
  IP,
];

let keySeq = 0;
const newKey = () => `idem-key-${String(++keySeq).padStart(8, '0')}`;

type Body = SubmitQuoteRequestDto;
const body = (over: Partial<Body> = {}): Body =>
  ({
    idempotency_key: newKey(),
    lines: [
      { variant_id: V1, quantity: 5 },
      { variant_id: V2, quantity: 3 },
    ],
    contact: { ...CONTACT },
    locale: 'sv',
    ...over,
  }) as Body;

const settle = async () => {
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

const errorOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (err) {
    if (err instanceof HttpException) {
      return { status: err.getStatus(), ...(err.getResponse() as object) };
    }
    throw err;
  }
  throw new Error('expected an error');
};

const EU_MARKET = {
  id: 'market-eu',
  key: 'eu',
  currency: 'EUR',
  storeCurrency: 'SEK',
  rate: 0.1,
  priceRule: { mode: 'convert', source: 'manual', rate: 0.1 },
  hostnames: ['business.example.eu'],
  primaryHostname: 'business.example.eu',
} as unknown as MarketContext;

function build(
  opts: {
    settings?: Record<string, unknown> | null;
    market?: MarketContext | null;
    mail?: boolean | (() => boolean);
    turnstile?: Partial<TurnstileService> | null;
    memory?: MemoryOptions;
  } = {},
) {
  const mem = buildQuoteMemory(opts.memory);
  // Without settings of its own a test runs with the bands switched off
  // (`tiers: []`): the phase 6 expectations below state listed prices. The
  // bands, and the defaults of an empty settings object, have their own
  // tests in "quantity bands".
  const apps = appsDouble(
    opts.settings === undefined ? { tiers: [] } : opts.settings,
  );
  const markets = {
    resolve: jest.fn((_storeId: string, _key?: string) =>
      Promise.resolve(opts.market ?? null),
    ),
  };
  const mail = recordingMail(opts.mail ?? true);
  const mailService = new QuoteMailService(
    mem.prisma,
    mail as unknown as MailService,
    apps as unknown as StoreAppsService,
    { get: () => 'https://dash.example/' } as unknown as ConfigService,
  );
  class FixedClock extends QuoteSubmitService {
    protected now(): Date {
      return NOW;
    }
  }
  const service = new FixedClock(
    mem.prisma,
    apps as unknown as StoreAppsService,
    markets as unknown as MarketsContextService,
    new CatalogQuotePricingService(
      mem.prisma,
      new MarketPricingService(mem.prisma),
    ),
    mailService,
    (opts.turnstile ?? undefined) as TurnstileService | undefined,
  );
  const submit = (dto = body(), ip: string | null = IP) =>
    service.submit(STORE_ID, dto, { ip });
  return { mem, apps, markets, mail, service, submit };
}

describe('quote request submit', () => {
  const logged: string[] = [];
  let spies: jest.SpyInstance[] = [];
  beforeEach(() => {
    logged.length = 0;
    spies = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map((m) =>
      jest
        .spyOn(Logger.prototype, m)
        .mockImplementation((...args: unknown[]) => {
          logged.push(allStrings(args).join(' '));
        }),
    );
  });
  afterEach(() => {
    // No log line of any test in this file carries a contact value.
    const text = logged.join('\n');
    for (const value of CONTACT_VALUES) expect(text).not.toContain(value);
    spies.forEach((s) => s.mockRestore());
  });

  it('stores the request with server-computed prices and answers number and totals only', async () => {
    const { mem, submit, mail } = build();
    const { answer, created } = await submit();
    expect(created).toBe(true);
    expect(answer).toEqual({
      ok: true,
      number: 'OF-2026-0001',
      created_at: expect.any(Date) as Date,
      currency: 'SEK',
      total_pieces: 8,
      // 5 x 100 + 3 x (100 + 12.50)
      estimated_total: 837.5,
    });
    // The answer holds no contact data.
    const answerText = allStrings(answer).join(' ');
    for (const value of CONTACT_VALUES) expect(answerText).not.toContain(value);

    expect(mem.requests).toHaveLength(1);
    expect(mem.requests[0]).toMatchObject({
      store_id: STORE_ID,
      seq_year: 2026,
      seq_no: 1,
      number: 'OF-2026-0001',
      status: 'NEW',
      name: 'Anna Andersson',
      company: 'Exempel Bolaget AB',
      org_number: '556036-0793',
      email: 'anna.andersson@kund.example',
      phone: '+46 70 123 45 67',
      print_choice: 'EMBROIDERY',
      locale: 'sv',
      market_id: null,
      currency: 'SEK',
      total_pieces: 8,
      estimated_total: 837.5,
      // The store prices without tax (tax_pricing_mode), kept with the request.
      pricing: {
        v: 2,
        band: 'none',
        scope: 'basket',
        tiers: [],
        round_step: 1,
        tax_mode: 'EXCLUSIVE',
      },
    });
    expect((mem.requests[0].needed_by as Date).toISOString()).toBe(
      '2027-02-01T00:00:00.000Z',
    );
    expect(mem.requests[0].ip_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(mem.requests[0].payload_hash).toMatch(/^[0-9a-f]{64}$/);
    // The address is never stored.
    expect(allStrings(mem.requests).join(' ')).not.toContain(IP);

    expect(mem.lines).toEqual([
      expect.objectContaining({
        position: 0,
        product_id: 'p1',
        variant_id: V1,
        title: 'Tröja Beagle',
        product_slug: 'troja-beagle',
        supplier_ref: 'CA65540102',
        model_ref: 'CA6554',
        colour: 'Röd',
        size: 'S',
        image_url: '/uploads/p1-0.webp',
        quantity: 5,
        list_unit_price: 100,
        unit_price: 100,
        tier_label: null,
        tier_pct: 0,
        line_total: 500,
      }),
      expect.objectContaining({
        position: 1,
        variant_id: V2,
        // No supplier reference: the variant sku.
        supplier_ref: 'SKU-V2',
        colour: 'Blå',
        size: 'M',
        // The image of the variant itself.
        image_url: '/uploads/p1-v2.webp',
        quantity: 3,
        list_unit_price: 112.5,
        unit_price: 112.5,
        line_total: 337.5,
      }),
    ]);

    await settle();
    expect(mail.send).toHaveBeenCalledTimes(2);
    expect(mail.sent.map((m) => [m.event, m.to, m.storeId])).toEqual([
      ['quote_request_owner', 'sales@store.example', STORE_ID],
      ['quote_request_customer', 'anna.andersson@kund.example', STORE_ID],
    ]);
    expect(mem.requests[0]).toMatchObject({
      mail_owner_status: 'SENT',
      mail_customer_status: 'SENT',
    });
    expect(mem.events.map((e) => [e.type, e.actor_role, e.data])).toEqual([
      ['CREATED', 'SYSTEM', null],
      ['MAIL_OWNER', 'SYSTEM', { target: 'owner', ok: true }],
      ['MAIL_CUSTOMER', 'SYSTEM', { target: 'customer', ok: true }],
    ]);
    // Events never hold contact data.
    const eventText = allStrings(mem.events).join(' ');
    for (const value of CONTACT_VALUES) expect(eventText).not.toContain(value);
  });

  it('page and mails agree on the VAT note: both follow the tax pricing mode, not the display toggle', async () => {
    // The basket page prints its note from `tax.pricing_mode` of the store
    // payload, which is `tax_pricing_mode` for an independent store.
    const cases = [
      // The display toggle points the other way on purpose.
      ['EXCLUSIVE', true, 'exkl. moms', 'inkl. moms'],
      ['INCLUSIVE', false, 'inkl. moms', 'exkl. moms'],
    ] as const;
    for (const [mode, toggle, expected, wrong] of cases) {
      const { mem, submit, mail } = build({
        memory: {
          store: { tax_pricing_mode: mode, display_prices_incl_tax: toggle },
        },
      });
      await submit();
      await settle();
      expect(mem.requests[0].pricing).toMatchObject({ tax_mode: mode });
      expect(mail.sent).toHaveLength(2);
      for (const m of mail.sent) {
        expect(m.html).toContain(expected);
        expect(m.text).toContain(expected);
        expect(m.html).not.toContain(wrong);
        expect(m.text).not.toContain(wrong);
      }
    }
  });

  it('a store that does not tax its own orders gets no VAT note at all', async () => {
    const { mem, submit, mail } = build({
      memory: { store: { store_type: 'MARKETPLACE' } },
    });
    await submit();
    await settle();
    expect(mem.requests[0].pricing).toMatchObject({ tax_mode: null });
    for (const m of mail.sent) expect(m.html).not.toMatch(/moms|VAT/);
  });

  it('hands the company and the name to the mail service as sensitive, so its logs mask them', async () => {
    const { submit, mail } = build();
    await submit();
    await settle();
    for (const m of mail.sent as unknown as { sensitive?: string[] }[]) {
      expect(m.sensitive).toEqual(['Exempel Bolaget AB', 'Anna Andersson']);
    }
  });

  it('writes in one order: counter row, then number + request + lines + event in one transaction, then the mail results', async () => {
    const { mem, submit } = build();
    await submit();
    expect(mem.writes).toEqual([
      'QuoteCounter.insert',
      'QuoteCounter.update',
      'QuoteRequest.insert',
      'QuoteRequestLine.insert',
      'QuoteRequestEvent.insert',
    ]);
    await settle();
    expect(mem.writes.slice(5)).toEqual([
      'QuoteRequest.update',
      'QuoteRequestEvent.insert',
      'QuoteRequest.update',
      'QuoteRequestEvent.insert',
    ]);
    // Only the four tables of the app are ever written.
    expect([...new Set(mem.writes.map((w) => w.split('.')[0]))].sort()).toEqual(
      ['QuoteCounter', 'QuoteRequest', 'QuoteRequestEvent', 'QuoteRequestLine'],
    );
  });

  it('numbers follow each other per store and year', async () => {
    const { submit, mem } = build();
    const numbers: (string | null)[] = [];
    for (let i = 0; i < 3; i++) numbers.push((await submit()).answer.number);
    expect(numbers).toEqual(['OF-2026-0001', 'OF-2026-0002', 'OF-2026-0003']);
    expect(mem.counters).toHaveLength(1);
    expect(mem.counters[0].last_no).toBe(3);
  });

  it('uses the number prefix of the settings', async () => {
    const { submit } = build({ settings: { number_prefix: 'NB' } });
    expect((await submit()).answer.number).toBe('NB-2026-0001');
  });

  it('20 submits at once get 20 consecutive numbers', async () => {
    const { submit, mem } = build();
    const answers = await Promise.all(
      Array.from({ length: 20 }, (_, i) => submit(body(), `198.51.100.${i}`)),
    );
    expect(answers.map((a) => a.answer.number).sort()).toEqual(
      Array.from(
        { length: 20 },
        (_, i) => `OF-2026-${String(i + 1).padStart(4, '0')}`,
      ),
    );
    expect(mem.requests).toHaveLength(20);
  });

  describe('honeypot', () => {
    it('a filled hidden field gets a normal-looking 201 and nothing is read, stored or sent', async () => {
      const turnstile = { customersEnabled: true, verifyCustomer: jest.fn() };
      const { mem, submit, mail, apps } = build({ turnstile });
      const { answer, created } = await submit(body({ website: 'http://x' }));
      expect(answer).toEqual({ ok: true, number: null });
      expect(created).toBe(true);
      await settle();
      expect(mem.calls).toEqual([]);
      expect(mem.writes).toEqual([]);
      expect(apps.getSettings).not.toHaveBeenCalled();
      expect(turnstile.verifyCustomer).not.toHaveBeenCalled();
      expect(mail.send).not.toHaveBeenCalled();
    });

    it('whitespace only is not a filled field', async () => {
      const { submit } = build();
      expect((await submit(body({ website: '  ' }))).answer.number).toBe(
        'OF-2026-0001',
      );
    });
  });

  describe('Turnstile (the platform check of storefront forms)', () => {
    it('switched on: the token is verified with the client address and the hosts of the store', async () => {
      const turnstile = {
        customersEnabled: true,
        verifyCustomer: jest.fn(() => Promise.resolve()),
      };
      const { submit } = build({ turnstile });
      await submit(body({ turnstile_token: 'tok-1' }));
      expect(turnstile.verifyCustomer).toHaveBeenCalledTimes(1);
      const [token, ip, hosts] = turnstile.verifyCustomer.mock
        .calls[0] as unknown as [string, string, string[]];
      expect([token, ip]).toEqual(['tok-1', IP]);
      expect(hosts).toContain('business.example.se');
    });

    it('a rejected token stops the submit before anything is written', async () => {
      const turnstile = {
        customersEnabled: true,
        verifyCustomer: jest.fn(() =>
          Promise.reject(
            new BadRequestException({
              code: 'AUTH_CAPTCHA_FAILED',
              message: 'The security check failed. Please try again.',
            }),
          ),
        ),
      };
      const { mem, submit, mail } = build({ turnstile });
      expect(await errorOf(submit())).toMatchObject({
        status: 400,
        code: 'AUTH_CAPTCHA_FAILED',
      });
      await settle();
      expect(mem.writes).toEqual([]);
      expect(mail.send).not.toHaveBeenCalled();
    });

    it('switched off platform-wide: not called', async () => {
      const turnstile = { customersEnabled: false, verifyCustomer: jest.fn() };
      const { submit } = build({ turnstile });
      expect((await submit()).created).toBe(true);
      expect(turnstile.verifyCustomer).not.toHaveBeenCalled();
    });

    it('a form error comes before the captcha, so it does not burn the answer', async () => {
      const turnstile = { customersEnabled: true, verifyCustomer: jest.fn() };
      const { submit } = build({ turnstile });
      await errorOf(submit(body({ contact: { ...CONTACT, email: 'nope' } })));
      expect(turnstile.verifyCustomer).not.toHaveBeenCalled();
    });
  });

  describe('contact rules', () => {
    it('422 QUOTE_CONTACT_INVALID with field keys only, nothing read or written', async () => {
      const { mem, submit } = build();
      const error = await errorOf(
        submit(
          body({
            contact: {
              ...CONTACT,
              name: ' ',
              email: 'inte-en-adress-zzz',
              org_number: '556036-0794',
              needed_by: '2020-01-01',
            },
          }),
        ),
      );
      expect(error).toEqual({
        status: 422,
        code: 'QUOTE_CONTACT_INVALID',
        message: 'Some contact fields are missing or not valid.',
        fields: {
          name: 'REQUIRED',
          email: 'FORMAT',
          org_number: 'CHECKSUM',
          needed_by: 'RANGE',
        },
      });
      expect(JSON.stringify(error)).not.toContain('inte-en-adress-zzz');
      expect(mem.calls).toEqual([]);
    });

    it('a body without a contact object: refused by the body rules, and 422 (never a 500) if it got through', async () => {
      const opts = { whitelist: true, forbidNonWhitelisted: true };
      for (const contact of [undefined, null, 'x', []]) {
        const dto = { ...body(), contact } as unknown as Body;
        const errors = await validate(
          plainToInstance(SubmitQuoteRequestDto, dto),
          opts,
        );
        expect(errors.map((e) => e.property)).toContain('contact');
      }
      const { mem, submit } = build();
      const dto = { ...body(), contact: undefined } as unknown as Body;
      expect(await errorOf(submit(dto))).toEqual({
        status: 422,
        code: 'QUOTE_CONTACT_INVALID',
        message: 'Some contact fields are missing or not valid.',
        fields: { name: 'REQUIRED', company: 'REQUIRED', email: 'REQUIRED' },
      });
      expect(mem.writes).toEqual([]);
    });

    it('the organisation number is optional by default and required by the setting', async () => {
      const without = { ...CONTACT, org_number: undefined };
      expect((await build().submit(body({ contact: without }))).created).toBe(
        true,
      );
      expect(
        await errorOf(
          build({ settings: { org_number_required: true } }).submit(
            body({ contact: without }),
          ),
        ),
      ).toMatchObject({ status: 422, fields: { org_number: 'REQUIRED' } });
    });

    it('fields the form hides are not stored even when a client sends them', async () => {
      const { mem, submit } = build({
        settings: {
          form: { phone: 'hidden', needed_by: false, print_choice: false },
        },
      });
      await submit();
      expect(mem.requests[0]).toMatchObject({
        phone: null,
        needed_by: null,
        print_choice: null,
      });
    });
  });

  describe('idempotency', () => {
    it('the same key and body is the first answer again: no second request, no second mail, no captcha', async () => {
      const turnstile = {
        customersEnabled: true,
        verifyCustomer: jest.fn(() => Promise.resolve()),
      };
      const { mem, submit, mail } = build({ turnstile });
      const dto = body();
      const first = await submit(dto);
      await settle();
      const again = await submit({ ...dto, turnstile_token: 'used-up' });
      await settle();
      expect(again.created).toBe(false);
      expect(again.answer).toEqual(first.answer);
      expect(mem.requests).toHaveLength(1);
      expect(mail.send).toHaveBeenCalledTimes(2);
      expect(turnstile.verifyCustomer).toHaveBeenCalledTimes(1);
    });

    it('line order and duplicate lines do not make it another body', async () => {
      const { submit } = build();
      const dto = body();
      const first = await submit(dto);
      const again = await submit({
        ...dto,
        lines: [
          { variant_id: V2, quantity: 3 },
          { variant_id: V1, quantity: 2 },
          { variant_id: V1, quantity: 3 },
        ],
      } as Body);
      expect(again.created).toBe(false);
      expect(again.answer.number).toBe(first.answer.number);
    });

    it('the same key with another body is 409 QUOTE_IDEMPOTENCY_CONFLICT', async () => {
      const { mem, submit } = build();
      const dto = body();
      await submit(dto);
      for (const other of [
        { ...dto, lines: [{ variant_id: V1, quantity: 6 }] },
        { ...dto, contact: { ...CONTACT, company: 'Annat Bolag AB' } },
      ]) {
        expect(await errorOf(submit(other as Body))).toMatchObject({
          status: 409,
          code: 'QUOTE_IDEMPOTENCY_CONFLICT',
        });
      }
      expect(mem.requests).toHaveLength(1);
    });

    it('two tabs at the same moment: one request, both get its number', async () => {
      const { mem, submit, mail } = build();
      const dto = body();
      const [a, b] = await Promise.all([submit(dto), submit(dto)]);
      await settle();
      expect(mem.requests).toHaveLength(1);
      expect([a.created, b.created].sort()).toEqual([false, true]);
      expect(a.answer.number).toBe('OF-2026-0001');
      expect(b.answer.number).toBe('OF-2026-0001');
      // The losing transaction rolled its number back: no gap.
      expect(mem.counters[0].last_no).toBe(1);
      expect(mail.send).toHaveBeenCalledTimes(2);
    });
  });

  describe('daily caps', () => {
    it('10 requests per address and day, the 11th is 429 QUOTE_DAILY_LIMIT; another address still passes', async () => {
      const { mem, submit } = build();
      for (let i = 0; i < 10; i++) await submit();
      expect(await errorOf(submit())).toMatchObject({
        status: 429,
        code: 'QUOTE_DAILY_LIMIT',
      });
      expect(mem.requests).toHaveLength(10);
      expect((await submit(body(), '198.51.100.99')).created).toBe(true);
    });

    it('requests of earlier days do not count', async () => {
      const { mem, submit } = build();
      for (let i = 0; i < 10; i++) await submit();
      for (const r of mem.requests) {
        r.created_at = new Date('2026-12-08T23:59:59Z');
      }
      expect((await submit()).created).toBe(true);
    });

    it('an unknown address has no per-address cap, the store cap of 300 still applies', async () => {
      const { mem, submit } = build();
      for (let i = 0; i < 12; i++) await submit(body(), null);
      expect(mem.requests).toHaveLength(12);
      expect(mem.requests.every((r) => r.ip_hash === null)).toBe(true);
      for (let i = 0; i < 288; i++) {
        mem.requests.push({
          id: `seed-${i}`,
          store_id: STORE_ID,
          ip_hash: null,
          idempotency_key: `seed-${i}`,
          status: 'NEW',
          created_at: new Date('2026-12-09T08:00:00Z'),
        });
      }
      expect(await errorOf(submit(body(), null))).toMatchObject({
        status: 429,
        code: 'QUOTE_DAILY_LIMIT',
      });
      expect(await errorOf(submit(body(), '198.51.100.1'))).toMatchObject({
        status: 429,
      });
    });
  });

  describe('daily caps, hardening', () => {
    it('addresses of one IPv6 /64 share the cap; the next /64 has its own', async () => {
      const { mem, submit } = build();
      for (let i = 0; i < 10; i++) {
        await submit(body(), `2001:db8:12:3400::${(i + 1).toString(16)}`);
      }
      expect(new Set(mem.requests.map((r) => r.ip_hash)).size).toBe(1);
      expect(
        await errorOf(submit(body(), '2001:db8:12:3400:aaaa:bbbb:cccc:dddd')),
      ).toMatchObject({ status: 429, code: 'QUOTE_DAILY_LIMIT' });
      expect((await submit(body(), '2001:db8:12:3401::1')).created).toBe(true);
    });

    it('requests marked SPAM free the store cap, not the cap of their address', async () => {
      const { mem, submit } = build();
      const seed = (n: number, status: string) => {
        for (let i = 0; i < n; i++) {
          mem.requests.push({
            id: `seed-${status}-${i}`,
            store_id: STORE_ID,
            ip_hash: null,
            idempotency_key: `seed-${status}-${i}`,
            status,
            created_at: new Date('2026-12-09T08:00:00Z'),
          });
        }
      };
      seed(300, 'NEW');
      expect(await errorOf(submit())).toMatchObject({ status: 429 });
      for (const r of mem.requests.slice(0, 50)) r.status = 'SPAM';
      expect((await submit()).created).toBe(true);
      // Its own address: nine more, all marked SPAM, still close it.
      for (let i = 0; i < 9; i++) await submit();
      for (const r of mem.requests) r.status = 'SPAM';
      expect(await errorOf(submit())).toMatchObject({
        status: 429,
        code: 'QUOTE_DAILY_LIMIT',
      });
    });

    it('the caps are checked again under the counter lock: a submit that slipped past the first check is refused and gives its number back', async () => {
      const { mem, submit } = build();
      for (let i = 0; i < 10; i++) await submit();
      await settle();
      const writesBefore = mem.writes.length;
      // Parallel submits all pass the first check before any of them is
      // stored: the first check sees nothing here, the one in the
      // transaction sees the truth.
      const raw = mem.raw.quoteRequest as unknown as {
        count: (args: unknown) => Promise<number>;
      };
      const real = raw.count;
      let calls = 0;
      raw.count = (args: unknown) =>
        ++calls <= 2 ? Promise.resolve(0) : real(args);
      expect(await errorOf(submit())).toMatchObject({
        status: 429,
        code: 'QUOTE_DAILY_LIMIT',
      });
      expect(calls).toBe(4);
      expect(mem.requests).toHaveLength(10);
      expect(mem.writes.slice(writesBefore)).toEqual(['ROLLBACK']);
      expect(mem.counters[0].last_no).toBe(10);
      raw.count = real;
    });
  });

  describe('limits', () => {
    const uuid = (i: number) =>
      `bbbbbbbb-0000-4000-8000-${String(i).padStart(12, '0')}`;

    it('duplicate variants are merged into one line', async () => {
      const { mem, submit } = build();
      await submit(
        body({
          lines: [
            { variant_id: V1, quantity: 2 },
            { variant_id: V2, quantity: 1 },
            { variant_id: V1, quantity: 3 },
          ],
        }),
      );
      expect(mem.lines.map((l) => [l.variant_id, l.quantity])).toEqual([
        [V1, 5],
        [V2, 1],
      ]);
    });

    it('more than 200 lines, 100,000 per line or 1,000,000 pieces: 422 QUOTE_LIMIT_EXCEEDED before any read', async () => {
      const cases: [string, { variant_id: string; quantity: number }[]][] = [
        [
          'lines',
          Array.from({ length: 201 }, (_, i) => ({
            variant_id: uuid(i),
            quantity: 1,
          })),
        ],
        ['quantity', [{ variant_id: V1, quantity: 100_001 }]],
        [
          // Merged duplicates count as one line.
          'quantity',
          [
            { variant_id: V1, quantity: 60_000 },
            { variant_id: V1, quantity: 60_000 },
          ],
        ],
        [
          'total_pieces',
          Array.from({ length: 11 }, (_, i) => ({
            variant_id: uuid(i),
            quantity: 100_000,
          })),
        ],
      ];
      for (const [limit, lines] of cases) {
        const { mem, submit } = build();
        expect(await errorOf(submit(body({ lines })))).toMatchObject({
          status: 422,
          code: 'QUOTE_LIMIT_EXCEEDED',
          limit,
        });
        expect(mem.calls).toEqual([]);
      }
    });

    it('a total the amount columns cannot hold is 422 QUOTE_LIMIT_EXCEEDED (amount), in preview and submit, nothing stored', async () => {
      const memory: MemoryOptions = {
        products: [{ id: 'p1', base_price: 99_999_999 }],
        variants: [{ id: V1, product_id: 'p1' }],
      };
      const lines = [{ variant_id: V1, quantity: 100_000 }];
      const { mem, submit, service, mail } = build({ memory });
      const expected = {
        status: 422,
        code: 'QUOTE_LIMIT_EXCEEDED',
        limit: 'amount',
      };
      expect(await errorOf(submit(body({ lines })))).toMatchObject(expected);
      expect(
        await errorOf(service.preview(STORE_ID, { lines } as PreviewQuoteDto)),
      ).toMatchObject(expected);
      expect(mem.requests).toEqual([]);
      expect(mail.send).not.toHaveBeenCalled();
      // Just below the column limit it is stored.
      const ok = build({
        memory: {
          products: [{ id: 'p1', base_price: 9_999_999 }],
          variants: [{ id: V1, product_id: 'p1' }],
        },
      });
      const { answer } = await ok.submit(body({ lines }));
      expect(answer.estimated_total).toBe(999_999_900_000);
    });

    it('exactly 200 lines pass the limit', async () => {
      const { submit } = build();
      const lines = Array.from({ length: 200 }, (_, i) => ({
        variant_id: uuid(i),
        quantity: 1,
      }));
      // They do not exist: the answer is "unavailable", not "too large".
      expect(await errorOf(submit(body({ lines })))).toMatchObject({
        status: 422,
        code: 'QUOTE_LINES_UNAVAILABLE',
      });
    });
  });

  describe('server recompute', () => {
    it('refuses variants that are missing, inactive, not published or of another creator', async () => {
      const { mem, submit, mail } = build();
      const error = await errorOf(
        submit(
          body({
            lines: [
              { variant_id: V1, quantity: 1 },
              { variant_id: V_INACTIVE, quantity: 1 },
              { variant_id: V_DRAFT, quantity: 1 },
              { variant_id: V_FOREIGN, quantity: 1 },
              { variant_id: V_MISSING, quantity: 1 },
            ],
          }),
        ),
      );
      expect(error).toMatchObject({
        status: 422,
        code: 'QUOTE_LINES_UNAVAILABLE',
        unavailable: [V_INACTIVE, V_DRAFT, V_FOREIGN, V_MISSING],
      });
      await settle();
      // No request row; only the store's own counter row exists.
      expect(mem.requests).toEqual([]);
      expect(mem.writes).toEqual(['QuoteCounter.insert']);
      expect(mail.send).not.toHaveBeenCalled();
    });

    it('a price sent by the client is refused by the body rules and never read', async () => {
      const opts = { whitelist: true, forbidNonWhitelisted: true };
      const forged = {
        idempotency_key: newKey(),
        contact: CONTACT,
        lines: [{ variant_id: V1, quantity: 1, unit_price: 1, title: 'x' }],
        estimated_total: 1,
        currency: 'EUR',
      };
      const errors = await validate(
        plainToInstance(SubmitQuoteRequestDto, forged),
        opts,
      );
      const flat = JSON.stringify(errors);
      expect(flat).toContain('property estimated_total should not exist');
      expect(flat).toContain('property currency should not exist');
      expect(flat).toContain('property unit_price should not exist');
      expect(flat).toContain('property title should not exist');
      // A clean body passes; the preview body too.
      expect(
        await validate(plainToInstance(SubmitQuoteRequestDto, body()), opts),
      ).toEqual([]);
      expect(
        await validate(
          plainToInstance(PreviewQuoteDto, {
            lines: [{ variant_id: V1, quantity: 2 }],
          }),
          opts,
        ),
      ).toEqual([]);
    });

    it('the messages of the body rules never echo a typed value', async () => {
      const errors = await validate(
        plainToInstance(SubmitQuoteRequestDto, {
          idempotency_key: 'short-key-zzz',
          contact: { ...CONTACT, email: 'e'.repeat(300), name: 7 },
          lines: [{ variant_id: 'not-a-uuid-zzz', quantity: 0 }],
        }),
        { whitelist: true, forbidNonWhitelisted: true },
      );
      const messages: string[] = [];
      const collect = (list: typeof errors) => {
        for (const e of list) {
          messages.push(...Object.values(e.constraints ?? {}));
          collect(e.children ?? []);
        }
      };
      collect(errors);
      expect(messages.length).toBeGreaterThanOrEqual(5);
      const text = messages.join(' ');
      expect(text).not.toContain('not-a-uuid-zzz');
      expect(text).not.toContain('short-key-zzz');
      expect(text).not.toContain('eeeee');
    });

    it('titles and option labels follow the request locale; canonical values in the primary locale', async () => {
      const en = build();
      await en.submit(body({ locale: 'en' }));
      expect(en.mem.lines[0]).toMatchObject({
        title: 'Beagle sweater',
        product_slug: 'beagle-sweater',
        colour: 'Red',
        size: 'S',
      });
      expect(en.mem.lines[0].options).toEqual([
        {
          name: 'Färg',
          value: 'Röd',
          name_label: 'Colour',
          value_label: 'Red',
        },
        { name: 'Storlek', value: 'S', name_label: 'Size', value_label: 'S' },
      ]);
      expect(en.mem.requests[0].locale).toBe('en');

      const odd = build();
      await odd.submit(body({ locale: '<x>' }));
      expect(odd.mem.requests[0].locale).toBe('sv');
      expect(odd.mem.lines[0].title).toBe('Tröja Beagle');
    });

    it('with a market: market currency and market prices, the market id is stored', async () => {
      const { mem, submit, markets } = build({ market: EU_MARKET });
      const { answer } = await submit(
        body({ market_key: 'eu', hostname: 'Business.Example.EU' }),
      );
      expect(markets.resolve).toHaveBeenCalledWith(STORE_ID, 'eu');
      expect(answer).toMatchObject({
        currency: 'EUR',
        // 5 x 10.00 + 3 x 11.25
        estimated_total: 83.75,
      });
      expect(mem.requests[0]).toMatchObject({
        market_id: 'market-eu',
        currency: 'EUR',
        host: 'business.example.eu',
      });
      expect(mem.lines.map((l) => l.unit_price)).toEqual([10, 11.25]);
    });

    it('a product hidden in the market cannot be requested', async () => {
      const { mem, submit } = build({ market: EU_MARKET });
      (mem.raw.productMarketPrice as { findMany: unknown }).findMany = jest.fn(
        () =>
          Promise.resolve([
            {
              product_id: 'p1',
              market_id: 'market-eu',
              variant_id: null,
              price: null,
              compare_at_price: null,
              available: false,
            },
          ]),
      );
      expect(await errorOf(submit())).toMatchObject({
        code: 'QUOTE_LINES_UNAVAILABLE',
        unavailable: [V1, V2],
      });
    });

    it("the host is kept only when it is one of the store's own", async () => {
      const own = build();
      await own.submit(body({ hostname: 'business.example.se' }));
      expect(own.mem.requests[0].host).toBe('business.example.se');
      const foreign = build();
      await foreign.submit(body({ hostname: 'evil.example' }));
      expect(foreign.mem.requests[0].host).toBeNull();
    });
  });

  describe('failures', () => {
    it('the app went off after the guard: the neutral 404, nothing written', async () => {
      const { mem, submit } = build({ settings: null });
      expect(await errorOf(submit())).toEqual({
        status: 404,
        code: 'QUOTE_REQUESTS_NOT_AVAILABLE',
        message: 'Not available.',
      });
      expect(mem.writes).toEqual([]);
    });

    it('a mail that fails or is not configured leaves the answer untouched and is recorded', async () => {
      for (const failing of [
        false,
        () => {
          throw new Error('SMTP 550 for anna.andersson@kund.example');
        },
      ]) {
        const { mem, submit } = build({ mail: failing });
        const { answer, created } = await submit();
        expect(created).toBe(true);
        expect(answer.number).toBe('OF-2026-0001');
        await settle();
        expect(mem.requests[0]).toMatchObject({
          mail_owner_status: 'FAILED',
          mail_customer_status: 'FAILED',
        });
        expect(mem.events.slice(1).map((e) => e.data)).toEqual([
          { target: 'owner', ok: false },
          { target: 'customer', ok: false },
        ]);
      }
    });

    it('a failing write answers 500 QUOTE_SUBMIT_FAILED, gives the number back and logs no row content', async () => {
      const { mem, submit, mail } = build();
      const requestTable = mem.raw.quoteRequest as { create: unknown };
      const create = requestTable.create as (args: unknown) => Promise<unknown>;
      let fail = true;
      requestTable.create = (args: unknown) =>
        fail
          ? Promise.reject(
              new Error(
                'Invalid `prisma.quoteRequest.create()` invocation: email anna.andersson@kund.example',
              ),
            )
          : create(args);
      expect(await errorOf(submit())).toEqual({
        status: 500,
        code: 'QUOTE_SUBMIT_FAILED',
        message: 'The request could not be saved. Please try again.',
      });
      await settle();
      expect(mem.requests).toEqual([]);
      expect(mem.counters[0].last_no).toBe(0);
      expect(mail.send).not.toHaveBeenCalled();
      expect(logged.join('\n')).toContain(STORE_ID);
      // The next request takes the number the failed one gave back.
      fail = false;
      expect((await submit()).answer.number).toBe('OF-2026-0001');
    });
  });

  describe('quantity bands (phase 7)', () => {
    const DEFAULT_TIERS = [
      { min: 1, max: 7, pct: 0 },
      { min: 8, max: 23, pct: 10 },
      { min: 24, max: 71, pct: 20 },
      { min: 72, max: 143, pct: 25 },
      { min: 144, max: 0, pct: 30 },
    ];
    // Two products, so the two scopes differ: 6 + 2 pieces of p1, 4 of p2.
    const V3 = 'aaaaaaaa-0000-4000-8000-000000000006';
    const twoProducts: MemoryOptions = {
      products: [
        { id: 'p1', base_price: 100 },
        { id: 'p2', base_price: 70 },
      ],
      variants: [
        { id: V1, product_id: 'p1' },
        { id: V2, product_id: 'p1', price_adjustment: 12.5 },
        { id: V3, product_id: 'p2' },
      ],
    };
    const twelve = [
      { variant_id: V1, quantity: 6 },
      { variant_id: V2, quantity: 2 },
      { variant_id: V3, quantity: 4 },
    ];
    // `object`: the preview lines are an interface type without an index
    // signature, the memory rows are records; both are read by key here.
    const priceColumns = (rows: readonly object[]) =>
      (rows as readonly Record<string, unknown>[]).map((l) => [
        l.variant_id,
        l.quantity,
        l.list_unit_price,
        l.unit_price,
        l.tier_label,
        l.tier_pct,
        l.line_total,
      ]);

    it('settings without tiers mean the default bands: 8 pieces get 10 %, rounded up to a whole krona', async () => {
      const { mem, submit } = build({ settings: {} });
      const { answer } = await submit();
      expect(priceColumns(mem.lines)).toEqual([
        // 100 x 0.9 = 90
        [V1, 5, 100, 90, '8-23', 10, 450],
        // 112.50 x 0.9 = 101.25 -> 102
        [V2, 3, 112.5, 102, '8-23', 10, 306],
      ]);
      expect(answer).toMatchObject({ total_pieces: 8, estimated_total: 756 });
      expect(mem.requests[0]).toMatchObject({
        total_pieces: 8,
        estimated_total: 756,
        pricing: {
          v: 2,
          band: 'tiers',
          scope: 'basket',
          tiers: DEFAULT_TIERS,
          round_step: 1,
          tax_mode: 'EXCLUSIVE',
        },
      });
    });

    it('below the first discount band the listed price stays, and the band is still named', async () => {
      const { mem, submit } = build({ settings: {} });
      await submit(body({ lines: [{ variant_id: V1, quantity: 7 }] }));
      expect(priceColumns(mem.lines)).toEqual([
        [V1, 7, 100, 100, '1-7', 0, 700],
      ]);
      expect(mem.requests[0].pricing).toMatchObject({ v: 2, band: 'tiers' });
    });

    it('basket scope counts the whole request, model scope each product alone', async () => {
      const basket = build({ settings: {}, memory: twoProducts });
      await basket.submit(body({ lines: twelve }));
      // 12 pieces: every line gets 10 %.
      expect(priceColumns(basket.mem.lines)).toEqual([
        [V1, 6, 100, 90, '8-23', 10, 540],
        [V2, 2, 112.5, 102, '8-23', 10, 204],
        [V3, 4, 70, 63, '8-23', 10, 252],
      ]);
      expect(basket.mem.requests[0].estimated_total).toBe(996);

      const model = build({
        settings: { tier_scope: 'model' },
        memory: twoProducts,
      });
      await model.submit(body({ lines: twelve }));
      // p1 has 8 pieces (10 %), p2 has 4 (first band, 0 %).
      expect(priceColumns(model.mem.lines)).toEqual([
        [V1, 6, 100, 90, '8-23', 10, 540],
        [V2, 2, 112.5, 102, '8-23', 10, 204],
        [V3, 4, 70, 70, '1-7', 0, 280],
      ]);
      expect(model.mem.requests[0]).toMatchObject({
        estimated_total: 1024,
        pricing: { v: 2, band: 'tiers', scope: 'model' },
      });
    });

    it('preview and submit give the same lines, totals and band description', async () => {
      for (const settings of [{}, { tier_scope: 'model' }, { tiers: [] }]) {
        const { mem, service, submit } = build({
          settings,
          memory: twoProducts,
        });
        const preview = await service.preview(STORE_ID, { lines: twelve });
        expect(mem.writes).toEqual([]);
        const { answer } = await submit(body({ lines: twelve }));
        expect(priceColumns(preview.lines)).toEqual(priceColumns(mem.lines));
        expect(preview.total_pieces).toBe(answer.total_pieces);
        expect(preview.estimated_total).toBe(answer.estimated_total);
        expect(preview.estimated_total).toBe(mem.requests[0].estimated_total);
        expect(mem.requests[0].pricing).toEqual({
          ...preview.pricing,
          tax_mode: 'EXCLUSIVE',
        });
      }
    });

    it("the store's own bands are used, with their own percentages", async () => {
      const tiers = [
        { min: 1, max: 4, pct: 0 },
        { min: 5, max: 0, pct: 12.5 },
      ];
      const { mem, submit } = build({ settings: { tiers } });
      await submit();
      expect(priceColumns(mem.lines)).toEqual([
        // 100 x 0.875 = 87.5 -> 88
        [V1, 5, 100, 88, '5+', 12.5, 440],
        // 112.50 x 0.875 = 98.4375 -> 99
        [V2, 3, 112.5, 99, '5+', 12.5, 297],
      ]);
      expect(mem.requests[0].pricing).toMatchObject({ tiers });
    });

    it('an empty band list switches the bands off; the snapshot says so', async () => {
      const { mem, submit } = build({ settings: { tiers: [] } });
      await submit(body({ lines: [{ variant_id: V1, quantity: 500 }] }));
      expect(priceColumns(mem.lines)).toEqual([
        [V1, 500, 100, 100, null, 0, 50000],
      ]);
      expect(mem.requests[0].pricing).toEqual({
        v: 2,
        band: 'none',
        scope: 'basket',
        tiers: [],
        round_step: 1,
        tax_mode: 'EXCLUSIVE',
      });
    });

    it('a broken stored band list gives no discount at all (never the defaults)', async () => {
      for (const tiers of [
        'x',
        [{ min: 1, max: 0, pct: 95 }],
        [{ min: 1, max: 7, pct: 50 }],
        [
          { min: 1, max: 7, pct: 0 },
          { min: 9, max: 0, pct: 50 },
        ],
      ]) {
        const { mem, submit } = build({ settings: { tiers } });
        await submit(body({ lines: [{ variant_id: V1, quantity: 500 }] }));
        expect(priceColumns(mem.lines)).toEqual([
          [V1, 500, 100, 100, null, 0, 50000],
        ]);
        expect(mem.requests[0].pricing).toMatchObject({ band: 'none' });
      }
    });

    it('nothing of the body changes a price or a band: forged fields are refused by the pipe and ignored by the service', async () => {
      const forged = {
        ...body(),
        tiers: [{ min: 1, max: 0, pct: 90 }],
        tier_scope: 'model',
        pricing: { v: 2, band: 'none' },
        lines: [
          {
            variant_id: V1,
            quantity: 5,
            unit_price: 1,
            list_unit_price: 1,
            tier_pct: 90,
            tier_label: '1+',
            line_total: 5,
          },
          { variant_id: V2, quantity: 3, pct: 90 },
        ],
      };
      // The global pipe (whitelist + forbidNonWhitelisted) refuses the body.
      const errors = await validate(
        plainToInstance(SubmitQuoteRequestDto, forged),
        { whitelist: true, forbidNonWhitelisted: true },
      );
      const refused = allStrings(errors).join(' ');
      for (const field of ['tiers', 'tier_scope', 'pricing']) {
        expect(refused).toContain(`property ${field} should not exist`);
      }
      expect(JSON.stringify(errors)).toMatch(/unit_price|tier_pct/);
      const previewErrors = await validate(
        plainToInstance(PreviewQuoteDto, {
          lines: forged.lines,
          tiers: forged.tiers,
        }),
        { whitelist: true, forbidNonWhitelisted: true },
      );
      expect(previewErrors.length).toBeGreaterThan(0);

      // Even handed to the service as is, the numbers are the server's own.
      const { mem, submit, service, apps } = build({ settings: {} });
      const preview = await service.preview(
        STORE_ID,
        forged as unknown as PreviewQuoteDto,
      );
      await submit(forged as unknown as SubmitQuoteRequestDto);
      const expected = [
        [V1, 5, 100, 90, '8-23', 10, 450],
        [V2, 3, 112.5, 102, '8-23', 10, 306],
      ];
      expect(priceColumns(preview.lines)).toEqual(expected);
      expect(priceColumns(mem.lines)).toEqual(expected);
      expect(mem.requests[0]).toMatchObject({
        estimated_total: 756,
        pricing: { band: 'tiers', scope: 'basket', tiers: DEFAULT_TIERS },
      });
      // The bands were read from the store's settings on the server.
      expect(apps.getSettings).toHaveBeenCalledWith(STORE_ID, 'catalog_quote');
    });

    it('with a market: the band rounds to the step of the market currency (EUR 0.05)', async () => {
      const { mem, submit } = build({ settings: {}, market: EU_MARKET });
      const { answer } = await submit(body({ market_key: 'eu' }));
      expect(priceColumns(mem.lines)).toEqual([
        // 10.00 x 0.9 = 9.00
        [V1, 5, 10, 9, '8-23', 10, 45],
        // 11.25 x 0.9 = 10.125 -> 10.15
        [V2, 3, 11.25, 10.15, '8-23', 10, 30.45],
      ]);
      expect(answer).toMatchObject({ currency: 'EUR', estimated_total: 75.45 });
      expect(mem.requests[0].pricing).toMatchObject({ round_step: 0.05 });
    });

    it('both mails print the stored band prices: the same amounts as the request rows, with the band named', async () => {
      const { mem, submit, mail } = build({ settings: {} });
      await submit();
      await settle();
      expect(mail.sent).toHaveLength(2);
      const [owner, customer] = mail.sent;
      // Owner mail in the store language (sv), customer mail in the request's (sv).
      for (const m of [owner, customer]) {
        const text = m.text ?? '';
        for (const amount of [
          '90,00 kr',
          '102,00 kr',
          '450,00 kr',
          '306,00 kr',
        ]) {
          expect(m.html).toContain(amount);
          expect(text).toContain(amount);
        }
        // Listed prices and the band of the lines.
        expect(m.html).toContain('Ordinarie pris: <s>100,00 kr</s>');
        expect(m.html).toContain('Ordinarie pris: <s>112,50 kr</s>');
        expect(m.html).toContain('Mängdrabatt 8-23 st: -10 %');
        expect(text).toContain(
          '90,00 kr (Ordinarie pris: 100,00 kr, Mängdrabatt 8-23 st: -10 %) = 450,00 kr',
        );
        // Totals block: pieces, band, estimated total.
        expect(text).toContain(
          'Antal totalt: 8\nMängdrabatt: 8-23 st, -10 %\nUppskattad summa: 756,00 kr (exkl. moms)',
        );
        expect(m.html).toContain(
          '<strong>Mängdrabatt:</strong> 8-23 st, -10 %',
        );
        expect(m.html).toContain('756,00 kr (exkl. moms)');
      }
      expect(mem.requests[0].estimated_total).toBe(756);

      // English customer mail for an English request.
      const en = build({ settings: {} });
      await en.submit(body({ locale: 'en' }));
      await settle();
      const mailEn = en.mail.sent[1];
      expect(mailEn.text).toContain(
        'SEK 90.00 (List price: SEK 100.00, Quantity discount 8-23 pcs: -10 %) = SEK 450.00',
      );
      expect(mailEn.text).toContain('Quantity discount: 8-23 pcs, -10 %');
      expect(mailEn.html).toContain('List price: <s>SEK 112.50</s>');
      expect(mailEn.text).toContain('Estimated total: SEK 756.00 (excl. VAT)');
    });

    it('without a discount the mails look as before: no band line, no listed price', async () => {
      for (const settings of [{ tiers: [] }, {}]) {
        const { submit, mail } = build({ settings });
        // 7 pieces: first band of the defaults, 0 %.
        await submit(body({ lines: [{ variant_id: V1, quantity: 7 }] }));
        await settle();
        for (const m of mail.sent) {
          expect(m.html).not.toMatch(/Mängdrabatt|Ordinarie pris|<s>/);
          expect(m.text).not.toMatch(/Mängdrabatt|Ordinarie pris/);
          expect(m.text).toContain('Uppskattad summa: 700,00 kr (exkl. moms)');
        }
      }
    });

    it('reads the settings once per preview and once per submit, and nothing more from the database', async () => {
      const off = build({ settings: { tiers: [] } });
      await off.service.preview(STORE_ID, { lines: twelve.slice(0, 1) });
      const on = build({ settings: {} });
      await on.service.preview(STORE_ID, { lines: twelve.slice(0, 1) });
      // Bands on or off: the same database reads.
      expect(on.mem.calls).toEqual(off.mem.calls);
      expect(on.apps.getSettings).toHaveBeenCalledTimes(1);
    });

    it('a preview of a store whose app went off between the guard and the read is the neutral 404', async () => {
      const { service } = build({ settings: null });
      expect(
        await errorOf(
          service.preview(STORE_ID, {
            lines: [{ variant_id: V1, quantity: 1 }],
          }),
        ),
      ).toMatchObject({ status: 404, code: 'QUOTE_REQUESTS_NOT_AVAILABLE' });
    });
  });

  describe('preview', () => {
    it('answers priced lines and the unavailable ids, and writes nothing', async () => {
      const { mem, service, mail } = build();
      const answer = await service.preview(STORE_ID, {
        lines: [
          { variant_id: V1, quantity: 5 },
          { variant_id: V_INACTIVE, quantity: 2 },
          { variant_id: V2, quantity: 3 },
          { variant_id: V1, quantity: 5 },
        ],
        locale: 'sv',
      });
      expect(answer).toMatchObject({
        currency: 'SEK',
        unavailable: [V_INACTIVE],
        total_pieces: 13,
        estimated_total: 1337.5,
        pricing: {
          v: 2,
          band: 'none',
          scope: 'basket',
          tiers: [],
          round_step: 1,
        },
      });
      expect(
        answer.lines.map((l) => [
          l.variant_id,
          l.quantity,
          l.unit_price,
          l.line_total,
        ]),
      ).toEqual([
        [V1, 10, 100, 1000],
        [V2, 3, 112.5, 337.5],
      ]);
      await settle();
      expect(mem.writes).toEqual([]);
      expect(mem.calls).toEqual([
        'store.findUnique',
        'productVariant.findMany',
        'platformConfig.findFirst',
      ]);
      expect(mail.send).not.toHaveBeenCalled();
    });

    it('issues the same reads for one line and for 150 lines', async () => {
      const one = build();
      await one.service.preview(STORE_ID, {
        lines: [{ variant_id: V1, quantity: 1 }],
      });
      const many = build({ market: EU_MARKET });
      const ids = Array.from(
        { length: 150 },
        (_, i) => `cccccccc-0000-4000-8000-${String(i).padStart(12, '0')}`,
      );
      const answer = await many.service.preview(STORE_ID, {
        lines: [
          { variant_id: V1, quantity: 1 },
          { variant_id: V2, quantity: 1 },
          ...ids.map((id) => ({ variant_id: id, quantity: 2 })),
        ],
      });
      expect(answer.lines).toHaveLength(2);
      expect(answer.unavailable).toHaveLength(150);
      // With a market: exactly one more read (the price rows), not one per line.
      expect(many.mem.calls).toEqual([
        ...one.mem.calls,
        'productMarketPrice.findMany',
      ]);
    });

    it('the limits apply to a preview too', async () => {
      const { service } = build();
      expect(
        await errorOf(
          service.preview(STORE_ID, {
            lines: [{ variant_id: V1, quantity: 100_001 }],
          }),
        ),
      ).toMatchObject({ status: 422, code: 'QUOTE_LIMIT_EXCEEDED' });
    });
  });
});
