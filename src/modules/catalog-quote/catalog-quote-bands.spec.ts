import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  bandRoundStep,
  DEFAULT_QUOTE_TIERS,
  priceWithBands,
  quoteLineTotal,
  quoteMoneyDecimals,
  type QuoteTier,
  type QuoteTierScope,
} from '@multi-stores/core/quote-bands';
import {
  currencyDecimals,
  roundMoney,
  SUPPORTED_CURRENCIES,
} from '../../common/money/currency.util';
import {
  bandResolverFrom,
  quoteBandOfSnapshot,
  quotePricingSnapshot,
} from './catalog-quote-bands';
import { NO_BAND, priceQuote } from './catalog-quote-pricing';
import { parseCatalogQuoteSettings } from './catalog-quote-settings';

/*
 * The band on the server (plans/namez-business/PHASE7-DESIGN.md, sections
 * 3.5 and 9). Parity: the vector file of the shared package is priced here
 * through `bandResolverFrom` + `priceQuote`, the path of preview and submit.
 * The storefront reads the same file through its own summary function, so
 * the page and the server cannot drift apart unnoticed.
 */

interface VectorLine {
  key: string;
  group: string;
  quantity: number;
  listPrice: number;
}
interface VectorCase {
  name: string;
  currency: string;
  scope: QuoteTierScope;
  tiers: string;
  otherPieces?: { total: number; byGroup?: Record<string, number> };
  lines: VectorLine[];
  expected: {
    lines: {
      key: string;
      listPrice: number;
      pieces: number;
      tierIndex: number;
      pct: number;
      label: string | null;
      unitPrice: number;
      lineTotal: number;
    }[];
    totalPieces: number;
    total: number;
  };
}
const VECTORS = JSON.parse(
  readFileSync(
    join(
      dirname(require.resolve('@multi-stores/core/package.json')),
      'fixtures',
      'quote-bands.vectors.json',
    ),
    'utf8',
  ),
) as { tiers: Record<string, QuoteTier[]>; cases: VectorCase[] };

// A product-page case prices only what is typed now; the server always
// prices the whole request.
const BASKET_CASES = VECTORS.cases.filter((c) => !c.otherPieces);

describe('parity with the shared vector file', () => {
  it('has enough whole-basket cases, in both scopes and several currencies', () => {
    expect(BASKET_CASES.length).toBeGreaterThanOrEqual(14);
    expect(new Set(BASKET_CASES.map((c) => c.scope))).toEqual(
      new Set(['basket', 'model']),
    );
    expect(
      new Set(BASKET_CASES.map((c) => c.currency)).size,
    ).toBeGreaterThanOrEqual(4);
  });

  it.each(BASKET_CASES.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const tiers = VECTORS.tiers[c.tiers];
    const priced = priceQuote(
      c.lines.map((l) => ({
        variant_id: l.key,
        product_id: l.group,
        quantity: l.quantity,
        list_unit_price: l.listPrice,
      })),
      {
        currency: c.currency,
        band: bandResolverFrom({ tiers, tier_scope: c.scope }),
      },
    );
    expect(
      priced.lines.map((l) => ({
        key: l.variant_id,
        listPrice: l.list_unit_price,
        pct: l.tier_pct,
        label: l.tier_label,
        unitPrice: l.unit_price,
        lineTotal: l.line_total,
      })),
    ).toEqual(
      c.expected.lines.map((l) => ({
        key: l.key,
        listPrice: l.listPrice,
        pct: l.pct,
        label: l.label,
        unitPrice: l.unitPrice,
        lineTotal: l.lineTotal,
      })),
    );
    expect(priced.total_pieces).toBe(c.expected.totalPieces);
    expect(priced.estimated_total).toBe(c.expected.total);
    expect(priced.pricing.band).toBe(tiers.length ? 'tiers' : 'none');
  });

  it('the server path and the function the storefront calls agree on a 160-variant basket, in both scopes', () => {
    // 20 colours x 8 sizes of one model plus a second product, odd prices.
    const lines: VectorLine[] = [];
    for (let colour = 0; colour < 20; colour++) {
      for (let size = 0; size < 8; size++) {
        lines.push({
          key: `v-${colour}-${size}`,
          group: 'model-1',
          quantity: 1 + ((colour * 7 + size * 3) % 12),
          listPrice: 69 + size * 2.5 + (colour % 3) * 0.35,
        });
      }
    }
    lines.push({ key: 'other', group: 'model-2', quantity: 5, listPrice: 129 });
    for (const currency of ['SEK', 'EUR', 'USD', 'JPY']) {
      for (const scope of ['basket', 'model'] as const) {
        for (const tiers of [
          DEFAULT_QUOTE_TIERS,
          [
            { min: 1, max: 9, pct: 0 },
            { min: 10, max: 0, pct: 12.25 },
          ],
        ]) {
          const page = priceWithBands(lines, { tiers, scope, currency });
          const server = priceQuote(
            lines.map((l) => ({
              variant_id: l.key,
              product_id: l.group,
              quantity: l.quantity,
              list_unit_price: l.listPrice,
            })),
            { currency, band: bandResolverFrom({ tiers, tier_scope: scope }) },
          );
          expect(
            server.lines.map((l) => [
              l.variant_id,
              l.list_unit_price,
              l.unit_price,
              l.tier_pct,
              l.tier_label,
              l.line_total,
            ]),
          ).toEqual(
            page.lines.map((l) => [
              l.key,
              l.listPrice,
              l.unitPrice,
              l.pct,
              l.label,
              l.lineTotal,
            ]),
          );
          expect(server.total_pieces).toBe(page.totalPieces);
          expect(server.estimated_total).toBe(page.total);
        }
      }
    }
  });
});

describe('the shared money helpers match the API', () => {
  const ZERO_DECIMAL = ['JPY', 'KRW', 'CLP', 'VND', 'XOF', 'ISK', 'HUF'];

  it('quoteMoneyDecimals equals currencyDecimals for every currency a store may use', () => {
    for (const currency of [...SUPPORTED_CURRENCIES, ...ZERO_DECIMAL, 'BHD']) {
      expect([currency, quoteMoneyDecimals(currency)]).toEqual([
        currency,
        currencyDecimals(currency),
      ]);
      expect(quoteMoneyDecimals(currency.toLowerCase())).toBe(
        currencyDecimals(currency),
      );
    }
  });

  it('the round step is never below one minor unit, and SEK / EUR have theirs', () => {
    for (const currency of SUPPORTED_CURRENCIES) {
      const minor = 1 / 10 ** currencyDecimals(currency);
      expect([currency, bandRoundStep(currency) >= minor]).toEqual([
        currency,
        true,
      ]);
    }
    expect(bandRoundStep('SEK')).toBe(1);
    expect(bandRoundStep('EUR')).toBe(0.05);
  });

  it('quoteLineTotal equals the rounding the order path uses', () => {
    for (const currency of ['SEK', 'EUR', 'JPY']) {
      for (const unit of [0.05, 4.8, 63, 89.55, 112.5, 1167, 9999.99]) {
        for (const qty of [1, 3, 7, 24, 144, 100_000]) {
          const price = roundMoney(unit, currency);
          expect(quoteLineTotal(price, qty, currency)).toBe(
            roundMoney(price * qty, currency),
          );
        }
      }
    }
  });
});

describe('bandResolverFrom', () => {
  it('without tiers it is NO_BAND itself, so the request reports no band', () => {
    expect(bandResolverFrom({ tiers: [], tier_scope: 'basket' })).toBe(NO_BAND);
    expect(bandResolverFrom({ tiers: [], tier_scope: 'model' })).toBe(NO_BAND);
    expect(
      bandResolverFrom(parseCatalogQuoteSettings({ tiers: 'broken' })),
    ).toBe(NO_BAND);
  });

  it('takes the parsed settings as they are: defaults when nothing is stored', () => {
    const band = bandResolverFrom(parseCatalogQuoteSettings({}));
    const ctx = {
      totalPieces: 24,
      piecesByProduct: new Map([['p1', 3]]),
      currency: 'SEK',
    };
    const line = {
      variant_id: 'v1',
      product_id: 'p1',
      quantity: 3,
      list_unit_price: 129,
    };
    expect(band(line, ctx)).toEqual({
      pct: 20,
      label: '24-71',
      unit_price: 104,
    });
    const perModel = bandResolverFrom(
      parseCatalogQuoteSettings({ tier_scope: 'model' }),
    );
    expect(perModel(line, ctx)).toEqual({
      pct: 0,
      label: '1-7',
      unit_price: 129,
    });
    // A product the context does not know counts no pieces: no band.
    expect(perModel({ ...line, product_id: 'unknown' }, ctx)).toEqual({
      pct: 0,
      label: null,
      unit_price: 129,
    });
  });

  it('never raises a price and never returns a negative one', () => {
    const band = bandResolverFrom({
      tiers: DEFAULT_QUOTE_TIERS,
      tier_scope: 'basket',
    });
    for (const currency of ['SEK', 'EUR', 'USD', 'JPY']) {
      for (let i = 0; i < 400; i++) {
        const list = roundMoney(0.01 + i * 7.37, currency);
        for (const pieces of [1, 8, 24, 72, 144, 1_000_000]) {
          const { unit_price } = band(
            {
              variant_id: 'v',
              product_id: 'p',
              quantity: pieces,
              list_unit_price: list,
            },
            { totalPieces: pieces, piecesByProduct: new Map(), currency },
          );
          expect(unit_price).toBeGreaterThanOrEqual(0);
          expect(unit_price).toBeLessThanOrEqual(list);
        }
      }
    }
  });
});

describe('the pricing snapshot', () => {
  const settings = parseCatalogQuoteSettings({ tier_scope: 'model' });

  it('version 2 with band, scope, tiers and the round step of the currency', () => {
    expect(
      quotePricingSnapshot(
        { pricing: { v: 1, band: 'tiers' } },
        settings,
        'EUR',
      ),
    ).toEqual({
      v: 2,
      band: 'tiers',
      scope: 'model',
      tiers: DEFAULT_QUOTE_TIERS.map((t) => ({ ...t })),
      round_step: 0.05,
    });
  });

  it('without bands the tiers are empty', () => {
    expect(
      quotePricingSnapshot(
        { pricing: { v: 1, band: 'none' } },
        settings,
        'SEK',
      ),
    ).toEqual({
      v: 2,
      band: 'none',
      scope: 'model',
      tiers: [],
      round_step: 1,
    });
  });

  it('is a copy: a later change of the settings object does not reach it', () => {
    const own = parseCatalogQuoteSettings({});
    const snapshot = quotePricingSnapshot(
      { pricing: { v: 1, band: 'tiers' } },
      own,
      'SEK',
    );
    own.tiers[1].pct = 99;
    expect(snapshot.tiers[1].pct).toBe(10);
    expect(JSON.parse(JSON.stringify(snapshot))).toEqual(snapshot);
  });

  it('quoteBandOfSnapshot: the scope of a banded request, null for everything else', () => {
    expect(
      quoteBandOfSnapshot({ v: 2, band: 'tiers', scope: 'model' }),
    ).toEqual({
      scope: 'model',
    });
    expect(
      quoteBandOfSnapshot({ v: 2, band: 'tiers', scope: 'basket' }),
    ).toEqual({ scope: 'basket' });
    expect(quoteBandOfSnapshot({ v: 2, band: 'tiers' })).toEqual({
      scope: 'basket',
    });
    for (const stored of [
      { v: 1, band: 'none' },
      { v: 1, band: 'tiers' },
      { v: 2, band: 'none', scope: 'basket' },
      null,
      undefined,
      'x',
      [],
    ]) {
      expect(quoteBandOfSnapshot(stored)).toBeNull();
    }
  });
});
