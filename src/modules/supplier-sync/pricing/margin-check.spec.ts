import {
  DEFAULT_QUOTE_TIERS,
  type QuoteTier,
} from '@multi-stores/core/quote-bands';
import { MARGIN_MODEL_CODES_MAX } from './pricing.constants';
import type { MarginBlock, MarginVariantInput } from './pricing.types';
import { createMarginCheck } from './margin-check';

// T-U5 (PHASE3-DESIGN 14.1, 9.3): the Roly tier by quantity, the Stamina
// range by quantity, counts only in the output.
//
// Hand numbers. Bands of the store: 1+ 0 %, 8+ 10 %, 24+ 20 %, 72+ 25 %,
// 144+ 30 %. A listed price of 76 kr gives 76, 69, 61, 57, 54 kr (design
// 14.3). Rate 11.05. "Thin" is a band price less than 10 % over cost.

const TIERS: QuoteTier[] = DEFAULT_QUOTE_TIERS.map((t) => ({ ...t }));

function variant(over: Partial<MarginVariantInput> = {}): MarginVariantInput {
  return {
    supplier_sku: 'A-1',
    model_code: 'A',
    origin: 'roly',
    listed: '76.00',
    fx_rate: '11.05',
    cost: null,
    detail: null,
    pack_units: null,
    box_units: null,
    ...over,
  };
}

function run(
  variants: MarginVariantInput[],
  tiers: QuoteTier[] | null = TIERS,
): MarginBlock {
  const check = createMarginCheck({ tiers, currency: 'SEK' });
  check.add(variants);
  return check.block();
}

/** [checked, below_cost, thin] per band. */
const bands = (block: MarginBlock): number[][] =>
  block.by_band.map((b) => [b.checked, b.below_cost, b.thin]);

// Roly: unit 5.5 -> 60.775 kr, pack 5.2 -> 57.46 kr, box 4.7 -> 51.935 kr.
const ROLY_DETAIL = {
  kind: 'fixed',
  customer: { box: '4.7', pack: '5.2', unit: '5.5' },
  conf: { box: '9', pack: '9.5', unit: '10' },
};

describe('createMarginCheck', () => {
  it('skips the check without a band table', () => {
    for (const tiers of [null, []]) {
      const block = run([variant({ cost: '100' })], tiers);
      expect(block).toEqual({
        ran: false,
        checked: 0,
        below_cost: 0,
        thin: 0,
        by_band: [],
        model_codes: [],
      });
    }
  });

  it('answers one row per band of the table', () => {
    const block = run([]);
    expect(block.ran).toBe(true);
    expect(block.by_band.map((b) => [b.min_qty, b.pct])).toEqual([
      [1, 0],
      [8, 10],
      [24, 20],
      [72, 25],
      [144, 30],
    ]);
  });

  it('Roly: the tier the quantity implies when pack and box sizes are known', () => {
    // 1 and 8 pieces: unit (60.775): 76 and 69 are fine (thin below 66.8525).
    // 24 and 72 pieces: pack (57.46): 61 is thin (below 63.206), 57 is below.
    // 144 pieces: box (51.935): 54 is thin (below 57.1285).
    const block = run([
      variant({ detail: ROLY_DETAIL, pack_units: 10, box_units: 100 }),
    ]);
    expect(bands(block)).toEqual([
      [1, 0, 0],
      [1, 0, 0],
      [1, 0, 1],
      [1, 1, 0],
      [1, 0, 1],
    ]);
    // One variant, counted once by its worst band.
    expect(block).toMatchObject({ checked: 1, below_cost: 1, thin: 0 });
    expect(block.model_codes).toEqual(['A']);
  });

  it('Roly: the tier limits are exact (a full pack is the pack tier)', () => {
    // pack 8, box 24: 8 pieces -> pack, 24 pieces -> box, 72 and 144 -> box.
    // 8: 69 vs 57.46 fine. 24: 61 vs 51.935 fine. 72: 57 vs 51.935: thin
    // (below 57.1285). 144: 54: thin.
    const block = run([
      variant({ detail: ROLY_DETAIL, pack_units: 8, box_units: 24 }),
    ]);
    expect(bands(block)).toEqual([
      [1, 0, 0],
      [1, 0, 0],
      [1, 0, 0],
      [1, 0, 1],
      [1, 0, 1],
    ]);
    expect(block).toMatchObject({ checked: 1, below_cost: 0, thin: 1 });
  });

  it('Roly: the unit tier (the worst case) when the sizes are missing or not sane', () => {
    // Unit 60.775 for every band: 76, 69 fine; 61 thin; 57 and 54 below.
    const expected = [
      [1, 0, 0],
      [1, 0, 0],
      [1, 0, 1],
      [1, 1, 0],
      [1, 1, 0],
    ];
    for (const sizes of [
      { pack_units: null, box_units: null },
      { pack_units: 10, box_units: null },
      { pack_units: null, box_units: 100 },
      { pack_units: 100, box_units: 10 },
      { pack_units: 0, box_units: 100 },
    ]) {
      expect(bands(run([variant({ detail: ROLY_DETAIL, ...sizes })]))).toEqual(
        expected,
      );
    }
  });

  it('Stamina: the customer range whose limits contain the quantity', () => {
    // Ranges 6 / 5 / 4 / 3 EUR up to 9 / 49 / 99 pieces and above:
    // 66.3 / 55.25 / 44.2 / 33.15 kr.
    // 1 piece: 76 vs 66.3 fine (thin below 72.93). 8 pieces: 69: thin.
    // 24 (range 2): 61 vs 55.25 fine (thin below 60.775). 72 (range 3): 57
    // fine. 144 (range 4): 54 fine.
    const block = run([
      variant({
        origin: 'stamina',
        cost: '6',
        detail: {
          kind: 'range',
          limits: [9, 49, 99],
          customer: ['6', '5', '4', '3'],
          conf: ['12', '10', '8', '6'],
        },
      }),
    ]);
    expect(bands(block)).toEqual([
      [1, 0, 0],
      [1, 0, 1],
      [1, 0, 0],
      [1, 0, 0],
      [1, 0, 0],
    ]);
    expect(block).toMatchObject({ checked: 1, below_cost: 0, thin: 1 });
  });

  it('Stamina: a high first limit keeps the first range for the big bands', () => {
    // First limit 500: every band buys at range 1 (66.3): 61, 57, 54 below.
    const block = run([
      variant({
        origin: 'stamina',
        detail: {
          kind: 'range',
          limits: [500, 1000, 5000],
          customer: ['6', '5', '4', '3'],
        },
      }),
    ]);
    expect(bands(block)).toEqual([
      [1, 0, 0],
      [1, 0, 1],
      [1, 1, 0],
      [1, 1, 0],
      [1, 1, 0],
    ]);
  });

  it('Stamina: an unreadable limit or an empty range falls to the higher price', () => {
    // Limit 2 unreadable: from 10 pieces on, range 2 (55.25) is the best
    // that is known. Range 3 empty anyway.
    const block = run([
      variant({
        origin: 'stamina',
        detail: {
          kind: 'range',
          limits: [9, null, 99],
          customer: ['6', '5', null, '3'],
        },
      }),
    ]);
    // 24: 61 fine; 72: 57 vs 55.25: thin; 144: 54 below.
    expect(bands(block)).toEqual([
      [1, 0, 0],
      [1, 0, 1],
      [1, 0, 0],
      [1, 0, 1],
      [1, 1, 0],
    ]);
  });

  it('Stamina: a fixed list has one price', () => {
    // 6.5 EUR -> 71.825 kr: 76 is thin (below 79.0075), the rest is below.
    const block = run([
      variant({
        origin: 'stamina',
        cost: '6.5',
        detail: {
          kind: 'fixed',
          customer: { box: '6.5', pack: null, unit: null },
        },
        pack_units: 10,
        box_units: 100,
      }),
    ]);
    expect(bands(block)).toEqual([
      [1, 0, 1],
      [1, 1, 0],
      [1, 1, 0],
      [1, 1, 0],
      [1, 1, 0],
    ]);
  });

  it('without a readable detail the cost of the chosen tier is used', () => {
    for (const detail of [
      null,
      'x',
      7,
      [],
      { customer: null },
      { customer: 'x' },
    ]) {
      const block = run([variant({ cost: '6.5', detail })]);
      expect(block).toMatchObject({ checked: 1, below_cost: 1 });
    }
  });

  it('a variant without any cost, or with a broken price or rate, is not checked', () => {
    const block = run([
      variant({ cost: null, detail: null }),
      variant({
        cost: 'x',
        detail: { customer: { unit: null, pack: null, box: null } },
      }),
      variant({ cost: '0' }),
      variant({ cost: '5', listed: 'x' }),
      variant({ cost: '5', listed: '0.00' }),
      variant({ cost: '5', fx_rate: '0' }),
      variant({ cost: '5', fx_rate: 'x' }),
    ]);
    expect(block).toMatchObject({ checked: 0, below_cost: 0, thin: 0 });
    expect(block.model_codes).toEqual([]);
  });

  it('exactly at cost is not below; exactly 10 % over cost is not thin', () => {
    // Listed 221 kr, rate 1 x ... use rate 10 and whole numbers:
    // cost 22.1 x 10 = 221: band 1 (221) is at cost -> thin, not below.
    const one: QuoteTier[] = [{ min: 1, max: 0, pct: 0 }];
    const at = (cost: string) =>
      run([variant({ listed: '221.00', fx_rate: '10', cost })], one);
    expect(at('22.1')).toMatchObject({ below_cost: 0, thin: 1 });
    expect(at('22.1001')).toMatchObject({ below_cost: 1, thin: 0 });
    // 221 / 1.1 = 200.909..: cost 20.09 x 10 = 200.9 -> 220.99 limit: fine.
    expect(at('20.09')).toMatchObject({ below_cost: 0, thin: 0 });
    // cost 20.1 x 10 = 201 -> limit 221.1: thin.
    expect(at('20.1')).toMatchObject({ below_cost: 0, thin: 1 });
    // Exactly 10 % over: listed 220, cost 20 x 10 = 200 -> limit 220.
    expect(
      run([variant({ listed: '220.00', fx_rate: '10', cost: '20' })], one),
    ).toMatchObject({ below_cost: 0, thin: 0, checked: 1 });
  });

  it('counts across batches and lists the model codes concerned, sorted and capped', () => {
    const check = createMarginCheck({ tiers: TIERS, currency: 'SEK' });
    // Fine everywhere: cost 3 -> 33.15 kr.
    check.add([variant({ model_code: 'OK', cost: '3' })]);
    for (let i = 0; i < MARGIN_MODEL_CODES_MAX + 5; i++) {
      const code = `M${String(100 - i).padStart(3, '0')}`;
      check.add([
        variant({ model_code: code, supplier_sku: `${code}-1`, cost: '6.5' }),
        variant({ model_code: code, supplier_sku: `${code}-2`, cost: '6.5' }),
      ]);
    }
    const block = check.block();
    const models = MARGIN_MODEL_CODES_MAX + 5;
    expect(block.checked).toBe(1 + 2 * models);
    expect(block.below_cost).toBe(2 * models);
    expect(block.model_codes).toHaveLength(MARGIN_MODEL_CODES_MAX);
    expect(block.model_codes).toEqual([...block.model_codes].sort());
    expect(block.model_codes).not.toContain('OK');
    expect(block.model_codes[0]).toBe('M046');
  });

  it('the block holds counts and codes only: no amount of the input', () => {
    const block = run([
      variant({
        listed: '76.00',
        cost: '6.4321',
        detail: {
          kind: 'fixed',
          customer: { box: '4.7654', pack: '5.2345', unit: '5.5432' },
        },
        pack_units: 10,
        box_units: 100,
      }),
    ]);
    const text = JSON.stringify(block);
    for (const secret of [
      '6.4321',
      '4.7654',
      '5.2345',
      '5.5432',
      '76.00',
      '11.05',
    ]) {
      expect(text).not.toContain(secret);
    }
    expect(Object.keys(block).sort()).toEqual([
      'below_cost',
      'by_band',
      'checked',
      'model_codes',
      'ran',
      'thin',
    ]);
    for (const band of block.by_band) {
      expect(Object.keys(band).sort()).toEqual([
        'below_cost',
        'checked',
        'min_qty',
        'pct',
        'thin',
      ]);
    }
  });
});
