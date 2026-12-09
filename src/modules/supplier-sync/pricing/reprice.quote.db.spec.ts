/*
 * The sale prices and the quote app agree end to end, on a real database
 * (plans/namez-business/PHASE3-DESIGN.md, test T-D12 and section 14.3).
 *
 * After a pilot price run a quote line is priced the way the quote app
 * prices it for a customer: `CatalogQuotePricingService.resolveLines` reads
 * the listed price from the shop rows the price run wrote, and `priceQuote`
 * with the store's default bands (0, 10, 20, 25, 30 %) gives the unit price.
 * The expected numbers are the band rows of the hand table, typed in
 * testing/price-hand-table/expected.json:
 *
 *     76 -> 76, 69, 61, 57, 54     87 -> 87, 79, 70, 66, 61
 *    221 -> 221, 199, 177, 166, 155
 *
 * No band arithmetic is repeated here: the band function is the existing one
 * of the shared package, reached through the quote app's own resolver.
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database (see listing-index/testing/loadtest-db.mockspec.ts), with the
 * migration 20261217120000_supplier_sync_prices applied. Run with
 * --runInBand. No supplier call is made, no request row is written. It
 * writes only rows of its own ids (`nb-p3g-quo`) and removes them again.
 *
 * INVENTED DATA: the amounts are not real prices. Only sale prices are read.
 */
import { DEFAULT_QUOTE_TIERS } from '@multi-stores/core/quote-bands';
import { bandResolverFrom } from '../../catalog-quote/catalog-quote-bands';
import { priceQuote } from '../../catalog-quote/catalog-quote-pricing';
import {
  CatalogQuotePricingService,
  type QuoteStoreContext,
} from '../../catalog-quote/catalog-quote-pricing.service';
import { modelRef, variantRef } from '../apply/apply.constants';
import { buildListingServices } from '../listing-index/testing/listing-harness.mockspec';
import { listingDbSpecsEnabled } from '../listing-index/testing/loadtest-db.mockspec';
import {
  expectedPilotPrices,
  loadPriceExpected,
} from '../testing/price-seed.mockspec';
import {
  openRepriceDb,
  repriceOf,
  type RepriceDb,
} from './reprice-db.mockspec';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(900_000);

const NS = 'nb-p3g-quo';
/** The first quantity of each default band: 1-7, 8-23, 24-71, 72-143, 144+. */
const BAND_QUANTITIES = DEFAULT_QUOTE_TIERS.map((tier) => tier.min);

interface Pick {
  listed: string;
  /** Unit prices per band, as the hand table states them. */
  prices: string[];
  model_code: string;
  supplier_sku: string;
}

/**
 * For every band row of the hand table one pilot variant that is listed at
 * that price: a model the import made a product of, not an outlet item.
 * Chosen from the expected file, lowest item code first.
 */
function picks(): Pick[] {
  const file = loadPriceExpected();
  const want = expectedPilotPrices('default', { include_outlet: false });
  return file.bands.rows.map((row) => {
    const hits: { model_code: string; supplier_sku: string }[] = [];
    for (const [code, model] of want) {
      if (!model.product) continue;
      for (const [sku, variant] of model.variants) {
        if (variant.target === row.listed && !variant.outlet) {
          hits.push({ model_code: code, supplier_sku: sku });
        }
      }
    }
    hits.sort((a, b) =>
      a.supplier_sku < b.supplier_sku
        ? -1
        : a.supplier_sku > b.supplier_sku
          ? 1
          : 0,
    );
    if (!hits.length) {
      throw new Error(`The pilot has no variant listed at ${row.listed}`);
    }
    return { listed: row.listed, prices: row.prices, ...hits[0] };
  });
}

describeDb('a quote priced after a price run (T-D12)', () => {
  let t: RepriceDb;
  let store: QuoteStoreContext;
  /** Item code -> shop variant id. */
  const variantIds = new Map<string, string>();
  const chosen = picks();

  beforeAll(async () => {
    t = await openRepriceDb(NS, { storeStatus: 'LIVE' });
    await t.addRuleSet(1, 'default');
    store = {
      id: t.db.storeId,
      creator_id: t.db.creatorId,
      store_type: 'INDEPENDENT',
      currency: 'SEK',
      primary_locale: 'sv',
    };
  });

  afterAll(async () => {
    if (!t) return;
    await t.cleanup();
  });

  it('the hand table has the three band rows of the design', () => {
    const file = loadPriceExpected();
    expect(file.bands.pcts).toEqual(DEFAULT_QUOTE_TIERS.map((x) => x.pct));
    expect(BAND_QUANTITIES).toEqual([1, 8, 24, 72, 144]);
    expect(chosen.map((c) => c.listed)).toEqual(['76.00', '87.00', '221.00']);
    for (const c of chosen) expect(c.prices).toHaveLength(5);
  });

  it('prices the pilot and publishes the models of the three rows', async () => {
    const result = await t.apply(1);
    expect(result.error).toBeNull();
    expect(result.status).toBe('SUCCEEDED');
    expect(repriceOf(result).finished).toBe(true);

    // A quote can only ask for a published product: the owner publishes.
    const models = [...new Set(chosen.map((c) => c.model_code))];
    await t.db.prisma.product.updateMany({
      where: {
        creator_id: t.db.creatorId,
        external_ref: { in: models.map((m) => modelRef('roly', m)) },
      },
      data: { status: 'PUBLISHED' },
    });
    const rows = await t.db.prisma.productVariant.findMany({
      where: {
        product: { creator_id: t.db.creatorId },
        external_ref: {
          in: chosen.map((c) => variantRef('roly', c.supplier_sku)),
        },
      },
      orderBy: { external_ref: 'asc' },
      select: { id: true, external_ref: true, is_active: true },
    });
    expect(rows).toHaveLength(chosen.length);
    for (const row of rows) {
      expect([row.external_ref, row.is_active]).toEqual([
        row.external_ref,
        true,
      ]);
      variantIds.set((row.external_ref ?? '').split(':').pop() ?? '', row.id);
    }
  });

  it('every band of every row gives the unit price of the hand table', async () => {
    const services = buildListingServices(t.db.prisma);
    const pricing = new CatalogQuotePricingService(
      services.prisma,
      services.marketPricing,
    );
    // The store has no markets app: the pre-markets path, as for any store.
    const market = await services.markets.resolve(t.db.storeId);
    expect(market).toBeNull();
    const band = bandResolverFrom({
      tiers: DEFAULT_QUOTE_TIERS,
      tier_scope: 'basket',
    });

    for (const c of chosen) {
      const variantId = variantIds.get(c.supplier_sku)!;
      expect([c.supplier_sku, typeof variantId]).toEqual([
        c.supplier_sku,
        'string',
      ]);
      for (const [i, quantity] of BAND_QUANTITIES.entries()) {
        const resolved = await pricing.resolveLines(
          store,
          market,
          [{ variant_id: variantId, quantity }],
          'sv',
        );
        expect(resolved.unavailable).toEqual([]);
        expect(resolved.currency).toBe('SEK');
        expect(resolved.lines).toHaveLength(1);
        const priced = priceQuote(resolved.lines, {
          currency: resolved.currency,
          band,
        });
        const line = priced.lines[0];
        // Listed: the sale price the price run stored. Unit: the band row.
        expect([
          c.listed,
          quantity,
          line.list_unit_price.toFixed(2),
          line.unit_price.toFixed(2),
          line.tier_pct,
        ]).toEqual([
          c.listed,
          quantity,
          c.listed,
          c.prices[i],
          DEFAULT_QUOTE_TIERS[i].pct,
        ]);
        expect(line.line_total).toBe(line.unit_price * quantity);
      }
    }
  });

  it('one basket with the three rows: the band counts on the whole basket', async () => {
    const services = buildListingServices(t.db.prisma);
    const pricing = new CatalogQuotePricingService(
      services.prisma,
      services.marketPricing,
    );
    // 8 + 8 + 8 = 24 pieces: the third band (20 %) for every line.
    const lines = chosen.map((c) => ({
      variant_id: variantIds.get(c.supplier_sku)!,
      quantity: 8,
    }));
    const resolved = await pricing.resolveLines(store, null, lines, 'sv');
    expect(resolved.unavailable).toEqual([]);
    const priced = priceQuote(resolved.lines, {
      currency: resolved.currency,
      band: bandResolverFrom({
        tiers: DEFAULT_QUOTE_TIERS,
        tier_scope: 'basket',
      }),
    });
    expect(priced.total_pieces).toBe(24);
    expect(priced.lines.map((l) => l.unit_price.toFixed(2))).toEqual(
      chosen.map((c) => c.prices[2]),
    );
  });

  it('the product page and the quote read the same listed price', async () => {
    const services = buildListingServices(t.db.prisma);
    const pricing = new CatalogQuotePricingService(
      services.prisma,
      services.marketPricing,
    );
    for (const c of chosen) {
      const product = await t.db.prisma.product.findFirstOrThrow({
        where: {
          creator_id: t.db.creatorId,
          external_ref: modelRef('roly', c.model_code),
        },
        select: {
          translations: {
            orderBy: { locale: 'asc' },
            select: { locale: true, slug: true },
          },
        },
      });
      const text =
        product.translations.find((x) => x.locale === 'sv') ??
        product.translations[0];
      const payload = (await services.storefront.getProduct(
        `${NS}-store`,
        text.slug,
        'sv',
      )) as unknown as { variants: { id: string; price: number }[] };
      const variantId = variantIds.get(c.supplier_sku)!;
      const shown = payload.variants.find((v) => v.id === variantId);
      const resolved = await pricing.resolveLines(
        store,
        null,
        [{ variant_id: variantId, quantity: 1 }],
        'sv',
      );
      expect([c.supplier_sku, shown?.price.toFixed(2)]).toEqual([
        c.supplier_sku,
        c.listed,
      ]);
      expect([
        c.supplier_sku,
        resolved.lines[0]?.list_unit_price.toFixed(2),
      ]).toEqual([c.supplier_sku, c.listed]);
    }
  });

  it('an unpriced, hidden variant cannot be requested: no 0 kr line', async () => {
    const want = expectedPilotPrices('default', { include_outlet: false });
    // A hidden variant of a model that is published here, when there is one;
    // else of any imported model (its product is a draft: not requestable).
    const published = new Set(chosen.map((c) => c.model_code));
    const hidden: { code: string; sku: string }[] = [];
    for (const [code, model] of want) {
      if (!model.product) continue;
      for (const [sku, variant] of model.variants) {
        if (variant.target === null) hidden.push({ code, sku });
      }
    }
    hidden.sort(
      (a, b) =>
        Number(published.has(b.code)) - Number(published.has(a.code)) ||
        (a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : 0),
    );
    expect(hidden.length).toBeGreaterThan(0);
    const row = await t.db.prisma.productVariant.findFirstOrThrow({
      where: {
        product: { creator_id: t.db.creatorId },
        external_ref: variantRef('roly', hidden[0].sku),
      },
      select: { id: true, is_active: true },
    });
    expect(row.is_active).toBe(false);
    const services = buildListingServices(t.db.prisma);
    const resolved = await new CatalogQuotePricingService(
      services.prisma,
      services.marketPricing,
    ).resolveLines(store, null, [{ variant_id: row.id, quantity: 10 }], 'sv');
    expect(resolved.lines).toEqual([]);
    expect(resolved.unavailable).toEqual([row.id]);
  });
});
