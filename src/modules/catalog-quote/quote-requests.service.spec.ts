import { HttpException, Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { MailService } from '../mail/mail.service';
import type { StoreAppsService } from '../store-apps/store-apps.service';
import { QuoteMailService } from './quote-mail.service';
import { QuoteRequestsService, csvCell } from './quote-requests.service';
import {
  allStrings,
  appsDouble,
  buildQuoteMemory,
  OTHER_STORE_ID,
  recordingMail,
  STORE_ID,
} from './testing/quote-memory.mockspec';

/*
 * Owner side on the in-memory tables (design 7.1): scoping by store, the
 * status and note events, resend rules, erasure and the CSV export.
 */

const NOW = new Date('2026-12-09T12:00:00Z');
const OWNER = 'user-owner';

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

function build(opts: { mail?: boolean } = {}) {
  const mem = buildQuoteMemory();
  const mail = recordingMail(opts.mail ?? true);
  const mailService = new QuoteMailService(
    mem.prisma,
    mail as unknown as MailService,
    appsDouble({
      mail: { sv: { owner_subject: 'Eget ämne {number}' } },
    }) as unknown as StoreAppsService,
    { get: () => undefined } as unknown as ConfigService,
  );
  class FixedClock extends QuoteRequestsService {
    protected now(): Date {
      return NOW;
    }
  }
  const service = new FixedClock(mem.prisma, mailService);
  let n = 0;
  const seed = (over: Record<string, unknown> = {}) => {
    n += 1;
    const id = `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    mem.requests.push({
      id,
      store_id: STORE_ID,
      seq_year: 2026,
      seq_no: n,
      number: `OF-2026-${String(n).padStart(4, '0')}`,
      status: 'NEW',
      name: `Kontakt ${n}`,
      company: `Bolag ${n} AB`,
      org_number: null,
      email: `kund${n}@kund.example`,
      phone: null,
      message: null,
      needed_by: null,
      print_choice: null,
      locale: 'sv',
      host: null,
      market_id: null,
      currency: 'SEK',
      total_pieces: 4,
      estimated_total: 400,
      pricing: { v: 1, band: 'none' },
      ip_hash: null,
      idempotency_key: `key-${n}`,
      payload_hash: 'x',
      mail_owner_status: 'SENT',
      mail_owner_at: new Date('2026-12-09T11:00:00Z'),
      mail_customer_status: 'SENT',
      mail_customer_at: new Date('2026-12-09T11:00:00Z'),
      internal_note: null,
      created_at: new Date(Date.UTC(2026, 11, 9, 9, n)),
      updated_at: new Date(Date.UTC(2026, 11, 9, 9, n)),
      ...over,
    });
    mem.lines.push({
      id: `line-${n}`,
      request_id: id,
      store_id: STORE_ID,
      position: 0,
      product_id: 'p1',
      variant_id: 'v1',
      title: 'Tröja',
      product_slug: 'troja',
      supplier_ref: 'CA65540102',
      model_ref: 'CA6554',
      colour: 'Röd',
      size: 'S',
      options: [],
      image_url: null,
      quantity: 4,
      list_unit_price: 100,
      unit_price: 100,
      tier_label: null,
      tier_pct: 0,
      line_total: 400,
    });
    return id;
  };
  return { mem, mail, service, seed };
}

describe('owner quote requests', () => {
  let spies: jest.SpyInstance[] = [];
  const logged: string[] = [];
  beforeEach(() => {
    logged.length = 0;
    spies = (['log', 'warn', 'error'] as const).map((m) =>
      jest
        .spyOn(Logger.prototype, m)
        .mockImplementation((...args: unknown[]) => {
          logged.push(allStrings(args).join(' '));
        }),
    );
  });
  afterEach(() => {
    expect(logged.join('\n')).not.toMatch(/kund\.example|Bolag \d|Kontakt \d/);
    spies.forEach((s) => s.mockRestore());
  });

  describe('list', () => {
    it('newest first, paged, with the counts per status of the whole store', async () => {
      const { service, seed } = build();
      seed();
      seed({ status: 'QUOTED' });
      seed({ status: 'SPAM' });
      seed({ store_id: OTHER_STORE_ID, status: 'NEW' });
      const page = await service.list(STORE_ID, { limit: 2 });
      expect(page).toMatchObject({ total: 3, page: 1, limit: 2 });
      expect(page.items.map((i) => i.number)).toEqual([
        'OF-2026-0003',
        'OF-2026-0002',
      ]);
      expect(page.counts).toEqual({
        NEW: 1,
        IN_PROGRESS: 0,
        QUOTED: 1,
        WON: 0,
        LOST: 0,
        SPAM: 1,
      });
      const second = await service.list(STORE_ID, { limit: 2, page: 2 });
      expect(second.items.map((i) => i.number)).toEqual(['OF-2026-0001']);
    });

    it('filters by status and searches number, company, email and name', async () => {
      const { service, seed } = build();
      seed();
      seed({ status: 'QUOTED', company: 'Nordbygg AB' });
      seed({ email: 'inkop@nordbygg.example' });
      expect(
        (await service.list(STORE_ID, { status: 'QUOTED' })).items,
      ).toHaveLength(1);
      expect((await service.list(STORE_ID, { q: 'NORDBYGG' })).total).toBe(2);
      expect((await service.list(STORE_ID, { q: '2026-0001' })).total).toBe(1);
      expect((await service.list(STORE_ID, { q: 'kontakt 3' })).total).toBe(1);
      // The counts stay those of the whole store.
      expect((await service.list(STORE_ID, { q: 'zzz' })).counts.NEW).toBe(2);
    });

    it('a mail still PENDING ten minutes after the request is listed as not sent', async () => {
      const { service, seed } = build();
      seed({
        mail_owner_status: 'PENDING',
        mail_owner_at: null,
        created_at: new Date('2026-12-09T11:49:00Z'),
      });
      seed({
        mail_owner_status: 'PENDING',
        mail_owner_at: null,
        created_at: new Date('2026-12-09T11:55:00Z'),
      });
      const { items } = await service.list(STORE_ID, {});
      expect(items.map((i) => i.mail_owner)).toEqual(['PENDING', 'NOT_SENT']);
    });

    it('new-count counts NEW requests of the store only', async () => {
      const { service, seed } = build();
      seed();
      seed();
      seed({ status: 'WON' });
      seed({ store_id: OTHER_STORE_ID });
      expect(await service.newCount(STORE_ID)).toEqual({ count: 2 });
      expect(await service.newCount(OTHER_STORE_ID)).toEqual({ count: 1 });
    });
  });

  describe('detail', () => {
    it('answers contact, lines, events and mail states', async () => {
      const { service, seed } = build();
      const id = seed({ needed_by: new Date('2027-02-01T00:00:00Z') });
      const detail = await service.detail(STORE_ID, id, OWNER);
      expect(detail).toMatchObject({
        id,
        number: 'OF-2026-0001',
        contact: {
          company: 'Bolag 1 AB',
          email: 'kund1@kund.example',
          needed_by: '2027-02-01',
        },
        estimated_total: 400,
        mail: {
          owner: { status: 'SENT', stale: false, resends: 0 },
          customer: { status: 'SENT', stale: false, resends: 0 },
        },
      });
      expect(detail.lines).toEqual([
        expect.objectContaining({
          supplier_ref: 'CA65540102',
          quantity: 4,
          unit_price: 100,
          line_total: 400,
        }),
      ]);
    });

    it("a request of another store is 404, for every route's method", async () => {
      const { service, seed, mem } = build();
      const foreign = seed({ store_id: OTHER_STORE_ID });
      const notFound = { status: 404, code: 'QUOTE_REQUEST_NOT_FOUND' };
      expect(
        await errorOf(service.detail(STORE_ID, foreign, OWNER)),
      ).toMatchObject(notFound);
      expect(
        await errorOf(service.setStatus(STORE_ID, foreign, 'WON', OWNER)),
      ).toMatchObject(notFound);
      expect(
        await errorOf(service.setNote(STORE_ID, foreign, 'x', OWNER)),
      ).toMatchObject(notFound);
      expect(
        await errorOf(service.resend(STORE_ID, foreign, 'both', OWNER)),
      ).toMatchObject(notFound);
      expect(await errorOf(service.remove(STORE_ID, foreign))).toMatchObject(
        notFound,
      );
      expect(mem.writes).toEqual([]);
      expect(mem.requests[0].status).toBe('NEW');
    });
  });

  describe('status and note', () => {
    it('any state may follow any other; each change is an event with the actor', async () => {
      const { service, seed, mem } = build();
      const id = seed();
      await service.setStatus(STORE_ID, id, 'QUOTED', OWNER);
      const detail = await service.setStatus(STORE_ID, id, 'NEW', OWNER);
      expect(detail.status).toBe('NEW');
      expect(
        mem.events.map((e) => [e.type, e.actor_id, e.actor_role, e.data]),
      ).toEqual([
        ['STATUS', OWNER, 'OWNER', { from: 'NEW', to: 'QUOTED' }],
        ['STATUS', OWNER, 'OWNER', { from: 'QUOTED', to: 'NEW' }],
      ]);
      expect(detail.events.every((e) => e.by_me)).toBe(true);
    });

    it('the same status again writes nothing', async () => {
      const { service, seed, mem } = build();
      const id = seed();
      await service.setStatus(STORE_ID, id, 'NEW', OWNER);
      expect(mem.writes).toEqual([]);
    });

    it('the note is stored on the request; its event never holds the text', async () => {
      const { service, seed, mem } = build();
      const id = seed();
      const detail = await service.setNote(
        STORE_ID,
        id,
        '  Ring kunden på torsdag  ',
        OWNER,
      );
      expect(detail.internal_note).toBe('Ring kunden på torsdag');
      expect(mem.events.map((e) => [e.type, e.data])).toEqual([
        ['NOTE', { cleared: false }],
      ]);
      expect(allStrings(mem.events).join(' ')).not.toContain('torsdag');
      const cleared = await service.setNote(STORE_ID, id, '  ', OWNER);
      expect(cleared.internal_note).toBeNull();
      expect(mem.events[1].data).toEqual({ cleared: true });
    });
  });

  describe('resend', () => {
    it('sends the chosen mails again and records a RESEND event with the actor', async () => {
      const { service, seed, mem, mail } = build();
      const id = seed();
      const detail = await service.resend(STORE_ID, id, 'both', OWNER);
      expect(mail.sent.map((m) => [m.event, m.to])).toEqual([
        ['quote_request_owner', 'sales@store.example'],
        ['quote_request_customer', 'kund1@kund.example'],
      ]);
      // The subject of the settings is used.
      expect(mail.sent[0].subject).toBe('Eget ämne OF-2026-0001');
      expect(
        mem.events.map((e) => [e.type, e.actor_id, e.actor_role, e.data]),
      ).toEqual([
        ['RESEND', OWNER, 'OWNER', { target: 'owner', ok: true }],
        ['RESEND', OWNER, 'OWNER', { target: 'customer', ok: true }],
      ]);
      expect(detail.mail.owner.resends).toBe(1);
      expect(detail.mail.customer.resends).toBe(1);
    });

    it('at most five resends per target and request', async () => {
      const { service, seed, mail } = build();
      const id = seed();
      for (let i = 0; i < 5; i++) {
        await service.resend(STORE_ID, id, 'owner', OWNER);
      }
      expect(
        await errorOf(service.resend(STORE_ID, id, 'owner', OWNER)),
      ).toMatchObject({
        status: 409,
        code: 'QUOTE_RESEND_LIMIT',
        target: 'owner',
      });
      expect(
        await errorOf(service.resend(STORE_ID, id, 'both', OWNER)),
      ).toMatchObject({ status: 409, target: 'owner' });
      expect(mail.send).toHaveBeenCalledTimes(5);
      // The other target has its own count.
      await service.resend(STORE_ID, id, 'customer', OWNER);
      expect(mail.send).toHaveBeenCalledTimes(6);
    });

    it('never to the customer of a request marked as spam', async () => {
      const { service, seed, mail } = build();
      const id = seed({ status: 'SPAM' });
      for (const target of ['customer', 'both'] as const) {
        expect(
          await errorOf(service.resend(STORE_ID, id, target, OWNER)),
        ).toMatchObject({ status: 400, code: 'QUOTE_RESEND_SPAM' });
      }
      expect(mail.send).not.toHaveBeenCalled();
      await service.resend(STORE_ID, id, 'owner', OWNER);
      expect(mail.sent.map((m) => m.event)).toEqual(['quote_request_owner']);
    });

    it('a failed resend is recorded as FAILED and does not throw', async () => {
      const { service, seed, mem } = build({ mail: false });
      const id = seed();
      const detail = await service.resend(STORE_ID, id, 'owner', OWNER);
      expect(detail.mail.owner.status).toBe('FAILED');
      expect(mem.events[0].data).toEqual({ target: 'owner', ok: false });
    });
  });

  describe('delete', () => {
    it('removes the request with its lines and events, and nothing of another request', async () => {
      const { service, seed, mem } = build();
      const id = seed();
      const other = seed();
      await service.setStatus(STORE_ID, id, 'LOST', OWNER);
      await service.remove(STORE_ID, id);
      expect(mem.requests.map((r) => r.id)).toEqual([other]);
      expect(mem.lines.map((l) => l.request_id)).toEqual([other]);
      expect(mem.events).toEqual([]);
      expect(logged.join(' ')).toContain(id);
    });
  });

  describe('CSV export', () => {
    it('one header row, newest first, with a formula guard on every cell', async () => {
      const { service, seed } = build();
      seed({ company: '=HYPERLINK("http://x","y")', name: '+46 Anna' });
      seed({ message: 'Rad 1\nRad 2, "citat"', status: 'WON' });
      const csv = await service.exportCsv(STORE_ID, {});
      const rows = csv.trimEnd().split('\r\n');
      expect(rows[0]).toBe(
        'number,created_at,status,company,name,org_number,email,phone,needed_by,print_choice,total_pieces,estimated_total,currency,locale,message',
      );
      expect(csv).toContain('"\'=HYPERLINK(""http://x"",""y"")"');
      expect(csv).toContain("'+46 Anna");
      expect(csv).toContain('"Rad 1\nRad 2, ""citat"""');
      expect(csv.indexOf('OF-2026-0002')).toBeLessThan(
        csv.indexOf('OF-2026-0001'),
      );
      expect(csv).toContain(',400.00,SEK,sv,');
    });

    it('filters by status and time, and never holds another store', async () => {
      const { service, seed } = build();
      seed();
      seed({ status: 'WON' });
      seed({ store_id: OTHER_STORE_ID, company: 'Annan Butik AB' });
      const won = await service.exportCsv(STORE_ID, { status: 'WON' });
      expect(won.trimEnd().split('\r\n')).toHaveLength(2);
      const windowed = await service.exportCsv(STORE_ID, {
        from: '2026-12-09T09:01:30Z',
        to: '2026-12-09T09:02:30Z',
      });
      expect(windowed).toContain('OF-2026-0002');
      expect(windowed).not.toContain('OF-2026-0001');
      expect(await service.exportCsv(STORE_ID, {})).not.toContain(
        'Annan Butik',
      );
    });

    it('csvCell', () => {
      expect(csvCell(null)).toBe('');
      expect(csvCell(12)).toBe('12');
      expect(csvCell('a;b')).toBe('"a;b"');
      for (const start of ['=', '+', '-', '@', '\t']) {
        expect(csvCell(`${start}1`).replace(/^"/, '').startsWith("'")).toBe(
          true,
        );
      }
    });
  });
});
