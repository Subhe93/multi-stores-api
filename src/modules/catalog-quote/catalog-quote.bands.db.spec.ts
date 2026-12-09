/*
 * Database spec of the quantity bands (plans/namez-business/
 * PHASE7-DESIGN.md, section 9: "totals equal: page, basket, stored request,
 * mail").
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database (testing/loadtest-db.mockspec.ts refuses anything else), with the
 * migrations applied. Run with --runInBand. Without the flag the whole file
 * is skipped.
 *
 * It seeds one small store (fixed ids) with a 160-variant product (20
 * colours x 8 sizes) and a two-variant product, switches the app on for it
 * and writes only the four Quote* tables. No order is placed and no mail
 * leaves the process (MailService is a recording double).
 *
 * The chain it checks, once per band scope and once with a market price:
 *   prices of the public product payload -> the shared band function
 *   (what the product page shows) == the preview answer (what the basket
 *   shows) == the stored request rows == the amounts printed in both mails.
 */
import type { ConfigService } from '@nestjs/config';
import type { Prisma, PrismaClient } from '@prisma/client';
import {
  DEFAULT_QUOTE_TIERS,
  priceWithBands,
  type BandedBasket,
  type QuoteTierScope,
} from '@multi-stores/core/quote-bands';
import type { MailService } from '../mail/mail.service';
import {
  edgeId,
  enableEdgeApp,
  seedEdgeStore,
  type EdgeStore,
} from '../supplier-sync/listing-index/testing/edge-store.mockspec';
import { buildListingServices } from '../supplier-sync/listing-index/testing/listing-harness.mockspec';
import {
  listingDbSpecsEnabled,
  openGuardedPrisma,
} from '../supplier-sync/listing-index/testing/loadtest-db.mockspec';
import { CatalogQuotePricingService } from './catalog-quote-pricing.service';
import type { SubmitQuoteRequestDto } from './dto/submit-quote.dto';
import { QuoteMailService } from './quote-mail.service';
import { QuoteSubmitService } from './quote-submit.service';
import { recordingMail } from './testing/quote-memory.mockspec';

const enabled = listingDbSpecsEnabled();
const maybe = enabled ? describe : describe.skip;

const SLUG = 'nb-bands-it';
const GRID_ID = edgeId(SLUG, 'product:grid160');
const PAIR_ID = edgeId(SLUG, 'product:pair');
const GRID_SLUG = 'nb-bands-grid160';
const PAIR_SLUG = 'nb-bands-pair';
const COLOURS = 20;
const SIZES = ['XS', 'S', 'M', 'L', 'XL', '2XL', '3XL', '4XL'];
const UNTOUCHED = [
  'Order',
  'OrderItem',
  'Product',
  'ProductVariant',
  'User',
  'Customer',
  'Address',
];

/** The amount as the mail templates print it. */
function mailMoney(amount: number, currency: string, locale: 'sv' | 'en') {
  return new Intl.NumberFormat(locale === 'sv' ? 'sv-SE' : 'en-GB', {
    style: 'currency',
    currency,
  })
    .format(amount)
    .replace(/[\u00a0\u202f]/g, ' ');
}

interface PayloadVariant {
  id: string;
  price: number;
}

maybe('quantity bands on the load-test database', () => {
  let prisma: PrismaClient;
  let store: EdgeStore;
  let gridVariants: string[];
  let pairVariants: string[];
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

  const cleanRequests = async () => {
    await prisma.quoteRequest.deleteMany({
      where: { store_id: store.storeId },
    });
    await prisma.quoteCounter.deleteMany({
      where: { store_id: store.storeId },
    });
  };

  const removeProducts = () =>
    prisma.product.deleteMany({ where: { id: { in: [GRID_ID, PAIR_ID] } } });

  /** A fresh service graph: every cache is empty, the settings are re-read. */
  function build() {
    const services = buildListingServices(prisma);
    const mail = recordingMail(true);
    const submit = new QuoteSubmitService(
      services.prisma,
      services.storeApps,
      services.markets,
      new CatalogQuotePricingService(services.prisma, services.marketPricing),
      new QuoteMailService(
        services.prisma,
        mail as unknown as MailService,
        services.storeApps,
        { get: () => undefined } as unknown as ConfigService,
      ),
    );
    return { ...services, mail, submit };
  }

  /** Listed price of every variant as the public product page receives it. */
  async function payloadPrices(
    services: ReturnType<typeof build>,
    marketKey?: string,
  ): Promise<Map<string, { price: number; productId: string }>> {
    const out = new Map<string, { price: number; productId: string }>();
    for (const [slug, productId] of [
      [`${GRID_SLUG}-sv`, GRID_ID],
      [`${PAIR_SLUG}-sv`, PAIR_ID],
    ] as const) {
      const product = (await services.storefront.getProduct(
        SLUG,
        slug,
        'sv',
        marketKey,
      )) as unknown as { id: string; variants: PayloadVariant[] };
      expect(product.id).toBe(productId);
      for (const v of product.variants) {
        out.set(v.id, { price: v.price, productId });
      }
    }
    return out;
  }

  const body = (
    lines: { variant_id: string; quantity: number }[],
    over: Partial<SubmitQuoteRequestDto> = {},
  ) =>
    ({
      idempotency_key: `bands-db-key-${String(++seq).padStart(6, '0')}`,
      lines,
      contact: {
        name: 'Band Person',
        company: 'Band Bolaget AB',
        email: 'band.person@example.invalid',
      },
      locale: 'sv',
      ...over,
    }) as SubmitQuoteRequestDto;

  /**
   * The whole chain for one basket: page maths, preview, stored rows, mails.
   * Returns the page-side result for extra assertions.
   */
  async function checkChain(opts: {
    scope: QuoteTierScope;
    lines: { variant_id: string; quantity: number }[];
    currency: string;
    marketKey?: string;
    ip: string;
  }): Promise<BandedBasket> {
    const s = build();
    const prices = await payloadPrices(s, opts.marketKey);

    // 1. What the product page computes: payload prices + the shared function.
    const page = priceWithBands(
      opts.lines.map((l) => ({
        key: l.variant_id,
        group: prices.get(l.variant_id)!.productId,
        quantity: l.quantity,
        listPrice: prices.get(l.variant_id)!.price,
      })),
      {
        tiers: DEFAULT_QUOTE_TIERS,
        scope: opts.scope,
        currency: opts.currency,
      },
    );

    // 2. What the basket shows: the server preview.
    const preview = await s.submit.preview(store.storeId, {
      lines: opts.lines,
      locale: 'sv',
      market_key: opts.marketKey,
    });
    expect(preview.currency).toBe(opts.currency);
    expect(preview.unavailable).toEqual([]);
    expect(
      preview.lines.map((l) => [
        l.variant_id,
        l.quantity,
        l.list_unit_price,
        l.unit_price,
        l.tier_pct,
        l.tier_label,
        l.line_total,
      ]),
    ).toEqual(
      page.lines.map((l) => [
        l.key,
        l.quantity,
        l.listPrice,
        l.unitPrice,
        l.pct,
        l.label,
        l.lineTotal,
      ]),
    );
    expect(preview.total_pieces).toBe(page.totalPieces);
    expect(preview.estimated_total).toBe(page.total);
    expect(preview.pricing).toMatchObject({
      v: 2,
      band: 'tiers',
      scope: opts.scope,
      tiers: DEFAULT_QUOTE_TIERS.map((t) => ({ ...t })),
    });

    // 3. What is stored: the submit of the same lines.
    const before = await countAll();
    const { answer, created } = await s.submit.submit(
      store.storeId,
      body(opts.lines, { market_key: opts.marketKey }),
      { ip: opts.ip },
    );
    expect(created).toBe(true);
    expect(answer.estimated_total).toBe(page.total);
    const row = await prisma.quoteRequest.findFirstOrThrow({
      where: { store_id: store.storeId, number: answer.number! },
      include: { lines: { orderBy: { position: 'asc' } } },
    });
    expect(row.currency).toBe(opts.currency);
    expect(row.total_pieces).toBe(page.totalPieces);
    expect(Number(row.estimated_total)).toBe(page.total);
    expect(
      row.lines.map((l) => [
        l.variant_id,
        l.quantity,
        Number(l.list_unit_price),
        Number(l.unit_price),
        Number(l.tier_pct),
        l.tier_label,
        Number(l.line_total),
      ]),
    ).toEqual(
      page.lines.map((l) => [
        l.key,
        l.quantity,
        l.listPrice,
        l.unitPrice,
        l.pct,
        l.label,
        l.lineTotal,
      ]),
    );
    expect(row.pricing).toMatchObject({
      v: 2,
      band: 'tiers',
      scope: opts.scope,
    });
    expect(row.pricing).toHaveProperty('tax_mode');

    // 4. What the mails print: the stored amounts.
    for (let i = 0; i < 100 && s.mail.sent.length < 2; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(s.mail.sent.map((m) => m.event).sort()).toEqual([
      'quote_request_customer',
      'quote_request_owner',
    ]);
    for (const sent of s.mail.sent) {
      const text = sent.text ?? '';
      expect(text).toContain(mailMoney(page.total, opts.currency, 'sv'));
      for (const line of page.lines) {
        expect(text).toContain(mailMoney(line.unitPrice, opts.currency, 'sv'));
        expect(text).toContain(mailMoney(line.lineTotal, opts.currency, 'sv'));
        if (line.pct > 0 && line.unitPrice < line.listPrice) {
          expect(text).toContain(`${line.label} st: -${line.pct} %`);
          expect(text).toContain(
            mailMoney(line.listPrice, opts.currency, 'sv'),
          );
        }
      }
    }
    // Nothing but the Quote* tables was written.
    expect(await countAll()).toEqual(before);
    return page;
  }

  beforeAll(async () => {
    ({ prisma } = await openGuardedPrisma());
    store = await seedEdgeStore(prisma, { slug: SLUG, markets: true });
    await cleanRequests();
    await removeProducts();

    const at = new Date(Date.UTC(2026, 10, 2, 9, 0, 0));
    const categoryId = edgeId('nb-edge-shared', 'category:tops');
    const products: Prisma.ProductCreateManyInput[] = [
      {
        id: GRID_ID,
        creator_id: store.creatorId,
        category_id: categoryId,
        product_type: 'TRADITIONAL',
        base_price: 70,
        track_inventory: true,
        status: 'PUBLISHED',
        created_at: at,
        updated_at: at,
      },
      {
        id: PAIR_ID,
        creator_id: store.creatorId,
        category_id: categoryId,
        product_type: 'TRADITIONAL',
        base_price: 69.5,
        track_inventory: true,
        status: 'PUBLISHED',
        created_at: at,
        updated_at: at,
      },
    ];
    const translations: Prisma.ProductTranslationCreateManyInput[] = [
      {
        id: edgeId(SLUG, 'tr:grid160:sv'),
        product_id: GRID_ID,
        locale: 'sv',
        title: 'Band grid 160',
        description: '<p>Band grid 160</p>',
        slug: `${GRID_SLUG}-sv`,
      },
      {
        id: edgeId(SLUG, 'tr:pair:sv'),
        product_id: PAIR_ID,
        locale: 'sv',
        title: 'Band pair',
        description: '<p>Band pair</p>',
        slug: `${PAIR_SLUG}-sv`,
      },
    ];
    const variants: Prisma.ProductVariantCreateManyInput[] = [];
    gridVariants = [];
    for (let c = 0; c < COLOURS; c++) {
      for (const [s, size] of SIZES.entries()) {
        const id = edgeId(SLUG, `variant:grid160:${c}:${s}`);
        gridVariants.push(id);
        variants.push({
          id,
          product_id: GRID_ID,
          // Large sizes cost more; every fifth colour has an odd price, so a
          // band price needs rounding up to a whole krona.
          price_adjustment: (s >= 5 ? 12.5 : 0) + (c % 5 === 0 ? 5 : 0),
          stock_quantity: 3,
          is_active: true,
          options: { Färg: `Färg ${c + 1}`, Storlek: size },
        });
      }
    }
    pairVariants = [0, 1].map((i) => edgeId(SLUG, `variant:pair:${i}`));
    for (const [i, id] of pairVariants.entries()) {
      variants.push({
        id,
        product_id: PAIR_ID,
        price_adjustment: i * 10,
        stock_quantity: 3,
        is_active: true,
        options: { Storlek: i === 0 ? 'S' : 'M' },
      });
    }
    await prisma.product.createMany({ data: products });
    await prisma.productTranslation.createMany({ data: translations });
    await prisma.productVariant.createMany({ data: variants });
    expect(gridVariants).toHaveLength(160);
  }, 120_000);

  afterAll(async () => {
    if (!prisma) return;
    await cleanRequests();
    await removeProducts();
    await prisma.$disconnect();
  });

  /** Every variant of the grid once, plus eight pieces of the pair. */
  const fullBasket = () => [
    ...gridVariants.map((variant_id) => ({ variant_id, quantity: 1 })),
    { variant_id: pairVariants[0], quantity: 5 },
    { variant_id: pairVariants[1], quantity: 3 },
  ];

  describe('whole-basket bands (the default scope)', () => {
    beforeAll(async () => {
      await enableEdgeApp(prisma, store.storeId, 'catalog_quote', {});
    });

    it.each([
      ['7 pieces: first band, listed prices', 7, 0],
      ['8 pieces: 10 %', 8, 10],
      ['24 pieces: 20 %', 24, 20],
      ['72 pieces: 25 %', 72, 25],
      ['144 pieces: 30 %', 144, 30],
    ])(
      '%s',
      async (_name, pieces, pct) => {
        const page = await checkChain({
          scope: 'basket',
          currency: 'SEK',
          lines: gridVariants
            .slice(0, pieces)
            .map((variant_id) => ({ variant_id, quantity: 1 })),
          ip: `203.0.113.${pieces % 250}`,
        });
        expect(new Set(page.lines.map((l) => l.pct))).toEqual(new Set([pct]));
      },
      120_000,
    );

    it('160 variants and a second product: one band for all 168 pieces', async () => {
      const page = await checkChain({
        scope: 'basket',
        currency: 'SEK',
        lines: fullBasket(),
        ip: '203.0.113.201',
      });
      expect(page.totalPieces).toBe(168);
      expect(new Set(page.lines.map((l) => l.label))).toEqual(
        new Set(['144+']),
      );
      // Stock of 3 per variant never capped a quantity of 5.
      expect(page.lines.at(-2)?.quantity).toBe(5);
    }, 120_000);

    it('a line of 500 pieces of a variant with 3 in stock is priced in full', async () => {
      const page = await checkChain({
        scope: 'basket',
        currency: 'SEK',
        lines: [{ variant_id: gridVariants[0], quantity: 500 }],
        ip: '203.0.113.202',
      });
      expect(page.lines[0].lineTotal).toBe(page.lines[0].unitPrice * 500);
    }, 120_000);
  });

  describe('bands per model', () => {
    beforeAll(async () => {
      await enableEdgeApp(prisma, store.storeId, 'catalog_quote', {
        tier_scope: 'model',
      });
    });

    it('160 pieces of one product get 30 %, 8 pieces of the other 10 %', async () => {
      const page = await checkChain({
        scope: 'model',
        currency: 'SEK',
        lines: fullBasket(),
        ip: '203.0.113.203',
      });
      const pctOf = (group: string) =>
        new Set(page.lines.filter((l) => l.group === group).map((l) => l.pct));
      expect(pctOf(GRID_ID)).toEqual(new Set([30]));
      expect(pctOf(PAIR_ID)).toEqual(new Set([10]));
    }, 120_000);
  });

  describe('with a market price (EUR, round step 0.05)', () => {
    beforeAll(async () => {
      await enableEdgeApp(prisma, store.storeId, 'catalog_quote', {});
    });

    it('the band is applied to the market price and rounded to 0.05', async () => {
      const page = await checkChain({
        scope: 'basket',
        currency: 'EUR',
        marketKey: 'eu',
        lines: fullBasket(),
        ip: '203.0.113.204',
      });
      for (const line of page.lines) {
        // A multiple of five cents (compared in cents, no float remainder).
        expect(Math.round(line.unitPrice * 100) % 5).toBe(0);
        expect(line.unitPrice).toBeLessThan(line.listPrice);
      }
    }, 120_000);
  });

  describe('bands switched off', () => {
    beforeAll(async () => {
      await enableEdgeApp(prisma, store.storeId, 'catalog_quote', {
        tiers: [],
      });
    });

    it('an empty band list: listed prices, no band stored', async () => {
      const s = build();
      const prices = await payloadPrices(s);
      const lines = fullBasket();
      const { answer } = await s.submit.submit(store.storeId, body(lines), {
        ip: '203.0.113.205',
      });
      const row = await prisma.quoteRequest.findFirstOrThrow({
        where: { store_id: store.storeId, number: answer.number! },
        include: { lines: { orderBy: { position: 'asc' } } },
      });
      expect(row.pricing).toMatchObject({ v: 2, band: 'none', tiers: [] });
      for (const line of row.lines) {
        expect(Number(line.unit_price)).toBe(
          prices.get(line.variant_id!)!.price,
        );
        expect(Number(line.tier_pct)).toBe(0);
        expect(line.tier_label).toBeNull();
      }
    }, 120_000);
  });
});

if (!enabled) {
  it('database specs are skipped without LISTING_DB_IT=1 on nb_loadtest', () => {
    expect(listingDbSpecsEnabled()).toBe(false);
  });
}
