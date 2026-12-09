/*
 * Database specs of the catalog_quote app (plans/namez-business/
 * PHASE6-DESIGN.md, section 8.3: Q1 migration, Q2 submit, Q3 retention).
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database (testing/loadtest-db.mockspec.ts refuses anything else), with the
 * migration 20261214120000_catalog_quote_requests applied to it
 * (`npx prisma migrate deploy`). Run with --runInBand. Without the flag the
 * whole file is skipped.
 *
 * It seeds one small store (fixed ids), switches the app on for it, and
 * writes only the four Quote* tables. No order is placed and no mail leaves
 * the process (MailService is a recording double).
 */
import type { ConfigService } from '@nestjs/config';
import type { PrismaClient } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import type { MailService } from '../mail/mail.service';
import { MarketPricingService } from '../markets/market-pricing.service';
import type { MarketsContextService } from '../markets/markets-context.service';
import type { RevalidationService } from '../../common/revalidation/revalidation.service';
import { StoreAppsService } from '../store-apps/store-apps.service';
import {
  enableEdgeApp,
  seedEdgeStore,
  type EdgeStore,
} from '../supplier-sync/listing-index/testing/edge-store.mockspec';
import {
  listingDbSpecsEnabled,
  openGuardedPrisma,
} from '../supplier-sync/listing-index/testing/loadtest-db.mockspec';
import { CatalogQuotePricingService } from './catalog-quote-pricing.service';
import { CatalogQuoteRetentionService } from './catalog-quote-retention.service';
import type { SubmitQuoteRequestDto } from './dto/submit-quote.dto';
import { QuoteMailService } from './quote-mail.service';
import { QuoteSubmitService } from './quote-submit.service';
import { recordingMail } from './testing/quote-memory.mockspec';

const enabled = listingDbSpecsEnabled();
const maybe = enabled ? describe : describe.skip;

const SLUG = 'nb-quote-it';
const TABLES = [
  'QuoteRequest',
  'QuoteRequestLine',
  'QuoteRequestEvent',
  'QuoteCounter',
];
const UNTOUCHED = [
  'Order',
  'OrderItem',
  'Product',
  'ProductVariant',
  'User',
  'Customer',
  'Address',
];

maybe('catalog_quote on the load-test database', () => {
  let prisma: PrismaClient;
  let store: EdgeStore;
  let variants: { id: string; price: number }[];
  let mail: ReturnType<typeof recordingMail>;
  let submit: QuoteSubmitService;
  let seq = 0;

  const countAll = async () => {
    const out: Record<string, number> = {};
    for (const table of UNTOUCHED) {
      const [{ n }] = await prisma.$queryRawUnsafe<{ n: bigint }[]>(
        `SELECT count(*) AS n FROM "${table}"`,
      );
      out[table] = Number(n);
    }
    return out;
  };

  const clean = async () => {
    await prisma.quoteRequest.deleteMany({
      where: { store_id: store.storeId },
    });
    await prisma.quoteCounter.deleteMany({
      where: { store_id: store.storeId },
    });
  };

  const body = (over: Partial<SubmitQuoteRequestDto> = {}) =>
    ({
      idempotency_key: `db-spec-key-${String(++seq).padStart(6, '0')}`,
      lines: [
        { variant_id: variants[0].id, quantity: 5 },
        { variant_id: variants[1].id, quantity: 3 },
      ],
      contact: {
        name: 'Spec Person',
        company: 'Spec Bolaget AB',
        email: 'spec.person@example.invalid',
      },
      locale: 'sv',
      ...over,
    }) as SubmitQuoteRequestDto;

  beforeAll(async () => {
    ({ prisma } = await openGuardedPrisma());
    store = await seedEdgeStore(prisma, { slug: SLUG, markets: false });
    // Bands off: these specs assert the listed price of each line. The
    // quantity bands have their own file (catalog-quote.bands.db.spec.ts).
    await enableEdgeApp(prisma, store.storeId, 'catalog_quote', { tiers: [] });
    await clean();
    const rows = await prisma.productVariant.findMany({
      where: {
        is_active: true,
        product: { creator_id: store.creatorId, status: 'PUBLISHED' },
      },
      select: {
        id: true,
        price_adjustment: true,
        product: { select: { base_price: true } },
      },
      orderBy: { id: 'asc' },
      take: 2,
    });
    variants = rows.map((v) => ({
      id: v.id,
      price:
        Math.round(
          (Number(v.product.base_price) + Number(v.price_adjustment ?? 0)) *
            100,
        ) / 100,
    }));
    expect(variants).toHaveLength(2);

    const db = prisma as unknown as PrismaService;
    const storeApps = new StoreAppsService(
      db,
      {} as unknown as RevalidationService,
    );
    mail = recordingMail(true);
    submit = new QuoteSubmitService(
      db,
      storeApps,
      {
        resolve: () => Promise.resolve(null),
      } as unknown as MarketsContextService,
      new CatalogQuotePricingService(db, new MarketPricingService(db)),
      new QuoteMailService(db, mail as unknown as MailService, storeApps, {
        get: () => undefined,
      } as unknown as ConfigService),
    );
  }, 120_000);

  afterAll(async () => {
    if (!prisma) return;
    await clean();
    await prisma.$disconnect();
  });

  describe('Q1 migration', () => {
    it('the four tables exist', async () => {
      const rows = await prisma.$queryRawUnsafe<{ table_name: string }[]>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = current_schema() AND table_name LIKE 'Quote%'`,
      );
      expect(rows.map((r) => r.table_name).sort()).toEqual([...TABLES].sort());
    });

    it('indexes, with the three unique ones', async () => {
      const rows = await prisma.$queryRawUnsafe<
        { indexname: string; indexdef: string }[]
      >(
        `SELECT indexname, indexdef FROM pg_indexes
         WHERE schemaname = current_schema() AND tablename LIKE 'Quote%'`,
      );
      const names = rows.map((r) => r.indexname).sort();
      expect(names).toEqual(
        [
          'QuoteCounter_pkey',
          'QuoteCounter_store_id_year_key',
          'QuoteRequestEvent_pkey',
          'QuoteRequestEvent_request_id_created_at_idx',
          'QuoteRequestLine_pkey',
          'QuoteRequestLine_request_id_position_idx',
          'QuoteRequest_created_at_idx',
          'QuoteRequest_pkey',
          'QuoteRequest_store_id_created_at_idx',
          'QuoteRequest_store_id_idempotency_key_key',
          'QuoteRequest_store_id_ip_hash_created_at_idx',
          'QuoteRequest_store_id_seq_year_seq_no_key',
          'QuoteRequest_store_id_status_created_at_idx',
        ].sort(),
      );
      const unique = rows
        .filter((r) => /CREATE UNIQUE/.test(r.indexdef))
        .map((r) => r.indexname)
        .filter((n) => !/_pkey$/.test(n))
        .sort();
      expect(unique).toEqual([
        'QuoteCounter_store_id_year_key',
        'QuoteRequest_store_id_idempotency_key_key',
        'QuoteRequest_store_id_seq_year_seq_no_key',
      ]);
    });

    it('no foreign key points at an existing table, in either direction', async () => {
      const rows = await prisma.$queryRawUnsafe<
        { from_table: string; to_table: string }[]
      >(
        `SELECT c.conrelid::regclass::text AS from_table,
                c.confrelid::regclass::text AS to_table
         FROM pg_constraint c
         WHERE c.contype = 'f'
           AND (c.conrelid::regclass::text LIKE '%Quote%'
             OR c.confrelid::regclass::text LIKE '%Quote%')`,
      );
      expect(
        rows
          .map((r) => `${r.from_table}->${r.to_table}`.replace(/"/g, ''))
          .sort(),
      ).toEqual([
        'QuoteRequestEvent->QuoteRequest',
        'QuoteRequestLine->QuoteRequest',
      ]);
    });
  });

  describe('Q2 submit', () => {
    it('a full submit writes the request with server prices and snapshots, two mails, and nothing else', async () => {
      const before = await countAll();
      const { answer, created } = await submit.submit(store.storeId, body(), {
        ip: '203.0.113.1',
      });
      expect(created).toBe(true);
      const number = (answer as { number: string }).number;
      expect(number).toMatch(/^OF-\d{4}-0001$/);

      const row = await prisma.quoteRequest.findFirstOrThrow({
        where: { store_id: store.storeId, number },
        include: { lines: { orderBy: { position: 'asc' } }, events: true },
      });
      expect(row.status).toBe('NEW');
      expect(row.total_pieces).toBe(8);
      expect(row.lines.map((l) => [l.variant_id, l.quantity])).toEqual([
        [variants[0].id, 5],
        [variants[1].id, 3],
      ]);
      // Server prices: the catalogue price of each variant, never the body.
      expect(row.lines.map((l) => Number(l.unit_price))).toEqual(
        variants.map((v) => v.price),
      );
      expect(Number(row.estimated_total)).toBeCloseTo(
        variants[0].price * 5 + variants[1].price * 3,
        2,
      );
      for (const line of row.lines) {
        expect(line.title.length).toBeGreaterThanOrEqual(0);
        expect(line.store_id).toBe(store.storeId);
      }
      expect(row.events.map((e) => e.type)).toContain('CREATED');
      // The address is stored as a salted hash only.
      expect(row.ip_hash).toMatch(/^[0-9a-f]{64}$/);

      // Both mails were handed to the (recording) mail service.
      for (let i = 0; i < 100 && mail.sent.length < 2; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(mail.sent.map((m) => m.event).sort()).toEqual([
        'quote_request_customer',
        'quote_request_owner',
      ]);
      expect(await countAll()).toEqual(before);
    });

    it('the same key and body again: the first answer, no second row, no second mail', async () => {
      const dto = body();
      const mailsBefore = mail.sent.length;
      const first = await submit.submit(store.storeId, dto, {
        ip: '203.0.113.2',
      });
      // Mails go out after the commit and are not awaited: wait for both
      // mails of the first submit before taking the count to compare with.
      for (let i = 0; i < 100 && mail.sent.length < mailsBefore + 2; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const mails = mail.sent.length;
      const rows = await prisma.quoteRequest.count({
        where: { store_id: store.storeId },
      });
      const again = await submit.submit(store.storeId, dto, {
        ip: '203.0.113.2',
      });
      expect(again.created).toBe(false);
      expect(again.answer).toEqual(first.answer);
      expect(
        await prisma.quoteRequest.count({ where: { store_id: store.storeId } }),
      ).toBe(rows);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(mail.sent.length).toBe(mails);
    });

    it('20 concurrent submits get 20 consecutive numbers', async () => {
      const start = await prisma.quoteRequest.count({
        where: { store_id: store.storeId },
      });
      const before = await countAll();
      const results = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          submit.submit(store.storeId, body(), { ip: `198.51.100.${i + 1}` }),
        ),
      );
      const numbers = results
        .map((r) => Number((r.answer as { number: string }).number.slice(-4)))
        .sort((a, b) => a - b);
      expect(numbers).toEqual(
        Array.from({ length: 20 }, (_, i) => start + i + 1),
      );
      const counter = await prisma.quoteCounter.findFirstOrThrow({
        where: { store_id: store.storeId },
      });
      expect(counter.last_no).toBe(start + 20);
      expect(await countAll()).toEqual(before);
    }, 120_000);
  });

  describe('Q3 retention', () => {
    const NOW = new Date();
    const insert = (label: string, created_at: Date, status = 'NEW') =>
      prisma.quoteRequest.create({
        data: {
          store_id: store.storeId,
          seq_year: 1990,
          seq_no: ++seq,
          number: `RT-${label}`,
          status,
          name: 'Retention',
          company: 'Retention AB',
          email: 'retention@example.invalid',
          locale: 'sv',
          currency: 'SEK',
          total_pieces: 1,
          estimated_total: 1,
          idempotency_key: `retention-${label}-${seq}`,
          payload_hash: 'x',
          created_at,
          lines: {
            create: {
              store_id: store.storeId,
              position: 0,
              product_id: 'p',
              title: 't',
              quantity: 1,
              list_unit_price: 1,
              unit_price: 1,
              line_total: 1,
            },
          },
          events: { create: { store_id: store.storeId, type: 'CREATED' } },
        },
        select: { id: true },
      });

    it('deletes after 24 months and spam after 30 days, with lines and events; younger rows stay', async () => {
      const day = 24 * 60 * 60 * 1000;
      const old = await insert('old', new Date(NOW.getTime() - 800 * day));
      const spam = await insert(
        'spam',
        new Date(NOW.getTime() - 31 * day),
        'SPAM',
      );
      const young = await insert('young', new Date(NOW.getTime() - 700 * day));
      const youngSpam = await insert(
        'yspam',
        new Date(NOW.getTime() - 5 * day),
        'SPAM',
      );
      const others = await prisma.quoteRequest.count({
        where: { store_id: store.storeId, seq_year: { not: 1990 } },
      });

      const service = new CatalogQuoteRetentionService(
        prisma as unknown as PrismaService,
      );
      const dry = await service.purge(NOW, { limit: 1000, dryRun: true });
      expect(dry.purged).toBeGreaterThanOrEqual(2);
      expect(
        await prisma.quoteRequest.count({
          where: { id: { in: [old.id, spam.id] } },
        }),
      ).toBe(2);

      const result = await service.purge(NOW, { limit: 1000, dryRun: false });
      expect(result.errors).toBe(0);
      const left = await prisma.quoteRequest.findMany({
        where: { id: { in: [old.id, spam.id, young.id, youngSpam.id] } },
        select: { id: true },
      });
      expect(left.map((r) => r.id).sort()).toEqual(
        [young.id, youngSpam.id].sort(),
      );
      for (const gone of [old.id, spam.id]) {
        expect(
          await prisma.quoteRequestLine.count({ where: { request_id: gone } }),
        ).toBe(0);
        expect(
          await prisma.quoteRequestEvent.count({ where: { request_id: gone } }),
        ).toBe(0);
      }
      // The requests of the submit tests are untouched.
      expect(
        await prisma.quoteRequest.count({
          where: { store_id: store.storeId, seq_year: { not: 1990 } },
        }),
      ).toBe(others);
    });
  });
});

if (!enabled) {
  it('database specs are skipped without LISTING_DB_IT=1 on nb_loadtest', () => {
    expect(listingDbSpecsEnabled()).toBe(false);
  });
}
