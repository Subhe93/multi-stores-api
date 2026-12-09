import {
  NO_BAND,
  priceQuote,
  type BandResolver,
  type QuoteLineBase,
} from './catalog-quote-pricing';
import { supplierSkuOf } from './catalog-quote-pricing.service';

const LINES: QuoteLineBase[] = [
  { variant_id: 'v1', product_id: 'p1', quantity: 5, list_unit_price: 99.5 },
  { variant_id: 'v2', product_id: 'p1', quantity: 3, list_unit_price: 120 },
  { variant_id: 'v3', product_id: 'p2', quantity: 10, list_unit_price: 49.995 },
];

describe('priceQuote', () => {
  it('without a band the unit price is the listed price', () => {
    const q = priceQuote(LINES, { currency: 'SEK' });
    expect(q.lines).toEqual([
      {
        variant_id: 'v1',
        product_id: 'p1',
        quantity: 5,
        list_unit_price: 99.5,
        unit_price: 99.5,
        tier_pct: 0,
        tier_label: null,
        line_total: 497.5,
      },
      {
        variant_id: 'v2',
        product_id: 'p1',
        quantity: 3,
        list_unit_price: 120,
        unit_price: 120,
        tier_pct: 0,
        tier_label: null,
        line_total: 360,
      },
      {
        variant_id: 'v3',
        product_id: 'p2',
        quantity: 10,
        // Rounded to the currency first, then multiplied.
        list_unit_price: 50,
        unit_price: 50,
        tier_pct: 0,
        tier_label: null,
        line_total: 500,
      },
    ]);
    expect(q.total_pieces).toBe(18);
    expect(q.estimated_total).toBe(1357.5);
    expect(q.pricing).toEqual({ v: 1, band: 'none' });
  });

  it('NO_BAND and no band argument are the same thing', () => {
    expect(priceQuote(LINES, { currency: 'SEK', band: NO_BAND })).toEqual(
      priceQuote(LINES, { currency: 'SEK' }),
    );
  });

  it('keeps the order of the lines and returns new objects', () => {
    const q = priceQuote(LINES, { currency: 'EUR' });
    expect(q.lines.map((l) => l.variant_id)).toEqual(['v1', 'v2', 'v3']);
    expect(q.lines[0]).not.toBe(LINES[0]);
    expect(LINES[2].list_unit_price).toBe(49.995);
  });

  it('an empty request prices to zero', () => {
    expect(priceQuote([], { currency: 'SEK' })).toEqual({
      lines: [],
      total_pieces: 0,
      estimated_total: 0,
      pricing: { v: 1, band: 'none' },
    });
  });

  it('rounds to the decimals of the currency', () => {
    const q = priceQuote(
      [
        {
          variant_id: 'v',
          product_id: 'p',
          quantity: 3,
          list_unit_price: 100.4,
        },
      ],
      { currency: 'JPY' },
    );
    expect(q.lines[0].unit_price).toBe(100);
    expect(q.estimated_total).toBe(300);
  });

  describe('the band seam (phase 7 changes this one argument)', () => {
    // 10 % from 8 pieces in the whole basket, like the first band of the plan.
    const seen: unknown[] = [];
    const band: BandResolver = (line, ctx) => {
      seen.push({
        variant: line.variant_id,
        total: ctx.totalPieces,
        byProduct: [...ctx.piecesByProduct],
        currency: ctx.currency,
      });
      const pct = ctx.totalPieces >= 8 ? 10 : 0;
      return {
        pct,
        label: pct ? '8-23' : null,
        unit_price: line.list_unit_price * (1 - pct / 100),
      };
    };

    it('the resolver sees the whole basket and changes unit price, label, percent and totals', () => {
      seen.length = 0;
      const plain = priceQuote(LINES, { currency: 'SEK' });
      const banded = priceQuote(LINES, { currency: 'SEK', band });
      expect(seen[0]).toEqual({
        variant: 'v1',
        total: 18,
        byProduct: [
          ['p1', 8],
          ['p2', 10],
        ],
        currency: 'SEK',
      });
      expect(banded.lines.map((l) => l.unit_price)).toEqual([89.55, 108, 45]);
      expect(banded.lines.map((l) => l.tier_pct)).toEqual([10, 10, 10]);
      expect(banded.lines.map((l) => l.tier_label)).toEqual([
        '8-23',
        '8-23',
        '8-23',
      ]);
      expect(banded.lines.map((l) => l.line_total)).toEqual([447.75, 324, 450]);
      expect(banded.estimated_total).toBe(1221.75);
      expect(banded.pricing).toEqual({ v: 1, band: 'tiers' });
      // Nothing else moved.
      expect(banded.total_pieces).toBe(plain.total_pieces);
      expect(banded.lines.map((l) => l.list_unit_price)).toEqual(
        plain.lines.map((l) => l.list_unit_price),
      );
      expect(
        banded.lines.map((l) => [l.variant_id, l.product_id, l.quantity]),
      ).toEqual(
        plain.lines.map((l) => [l.variant_id, l.product_id, l.quantity]),
      );
    });

    it('a broken resolver answer falls back to the listed price', () => {
      for (const unit_price of [NaN, -1, Infinity]) {
        const q = priceQuote(LINES.slice(0, 1), {
          currency: 'SEK',
          band: () => ({ pct: 250, label: 'x', unit_price }),
        });
        expect(q.lines[0].unit_price).toBe(99.5);
        expect(q.lines[0].tier_pct).toBe(0);
      }
    });
  });
});

describe('supplierSkuOf', () => {
  it('reads the supplier sku from the external reference of a synced variant', () => {
    expect(supplierSkuOf('sup:roly:variant:CA65540102')).toBe('CA65540102');
    expect(supplierSkuOf('sup:roly:variant:A:B')).toBe('A:B');
  });
  it('is null for anything else', () => {
    for (const ref of [
      null,
      '',
      'woo:site:variation:5',
      'sup:roly:model:6554',
    ]) {
      expect(supplierSkuOf(ref)).toBeNull();
    }
  });
});
