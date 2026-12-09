/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access -- recorded statements are untyped */
/*
 * The private side of the ledger (plans/namez-business/PHASE3-DESIGN.md,
 * test T-U4, sections 3.4, 7.3 and 8.3): the price seam of the import, the
 * batches of a REPRICE run, the ledger writes of a model transaction and the
 * per-model look-up.
 *
 * The expected prices are the design's hand table (14.3): base x 2 x 11.05,
 * up to 1 kr. They are typed here, not computed with the code under test.
 * The pure pricing function is the real one: the resolver and REPRICE must
 * give the same number.
 */
import { Prisma } from '@prisma/client';
import { SCOPE } from '../apply/writer-fakes.mockspec';
import type { ModelPrice, WriteScope } from '../apply/apply.types';
import {
  LedgerModelPreviewer,
  LedgerPriceReader,
  LedgerPriceResolver,
  LedgerPriceWriter,
  PriceLedgerError,
} from './ledger-price.resolver';
import { priceModel } from './price-planner';
import {
  fakePrisma,
  rawOf,
  ruleSet,
  shopState,
  stringsOf,
  tablesOf,
  type Handlers,
} from './pricing-fakes.mockspec';
import type {
  LedgerSaleWrite,
  PendingWrite,
  RepriceFilter,
  RuleSet,
  ShopPriceBatch,
} from './pricing.types';
import { ShopPriceReader } from './pricing.types';
import { chooseRules } from './rule-set';

const D = (text: string | null) =>
  text === null ? null : new Prisma.Decimal(text);

const READ = 'read-1';
const REPRICE_RUN = 'reprice-1';

interface VariantOver {
  model_code?: string;
  variant_id?: string | null;
  state?: string;
  last_seen_run_id?: string | null;
  raw?: Record<string, unknown>;
  sync_deactivated?: boolean | null;
  cost?: string | null;
  sale_amount?: string | null;
  sale_base?: string | null;
  sale_state?: string | null;
  sale_rule_version?: number | null;
  price_detail?: unknown;
}

/** One SupplierVariant row as the explicit select returns it. */
function variantRow(sku: string, base: string | null, over: VariantOver = {}) {
  return {
    supplier_sku: sku,
    model_code: over.model_code ?? 'M1',
    variant_id: over.variant_id ?? null,
    state: over.state ?? 'ACTIVE',
    last_seen_run_id:
      over.last_seen_run_id === undefined ? READ : over.last_seen_run_id,
    raw: { price_state: base === null ? 'empty' : 'ok', ...(over.raw ?? {}) },
    sync_deactivated: over.sync_deactivated ?? null,
    price_base_amount: D(base),
    cost_amount: D(over.cost ?? null),
    sale_amount: D(over.sale_amount ?? null),
    sale_base_amount: D(over.sale_base ?? null),
    sale_state: over.sale_state ?? null,
    sale_rule_version: over.sale_rule_version ?? null,
    ...(over.price_detail !== undefined
      ? { price_detail: over.price_detail }
      : {}),
  };
}

function modelRow(code: string, over: Record<string, unknown> = {}) {
  return {
    supplier_code: code,
    origin: 'roly',
    product_id: null,
    price_state: null,
    applied: null,
    ...over,
  };
}

const importRun = (over: Record<string, unknown> = {}) => ({
  id: SCOPE.run_id,
  options: {
    queued: {
      environment: 'production',
      brand: 'roly',
      price_base: 'confidential',
      price_tier: 'box',
      include_outlet: false,
      source_langs: ['sv-SE'],
      platform_category_id: 'cat',
      write_pause_ms: 50,
      shapes_source: 'documented',
      ledger_run_id: READ,
      dry_run_id: null,
      ...over,
    },
  },
});

const repriceRun = (currency = 'SEK') => ({
  id: REPRICE_RUN,
  options: {
    queued: {
      rule_set_version: 3,
      rule_set_fingerprint: 'f'.repeat(64),
      store_currency: currency,
      ledger_run_id: READ,
      include_outlet: false,
      write_pause_ms: 50,
      shapes_source: 'documented',
      dry_run_id: null,
    },
  },
});

const appliedRow = (rules: unknown = ruleSet()) => ({
  version: 3,
  rules,
  applied_run_id: REPRICE_RUN,
});

/** Handlers of a store with an applied default rule set (SEK). */
function world(over: Handlers = {}): Handlers {
  return {
    'supplierPriceRuleSet.findFirst': () => appliedRow(),
    'supplierSyncRun.findMany': () => [importRun(), repriceRun()],
    'supplierModel.findMany': () => [modelRow('M1')],
    'supplierVariant.findMany': () => [],
    'supplierPendingPrice.findMany': () => [],
    'product.findMany': () => [],
    'store.findUnique': () => storeRow('SEK'),
    'platformConfig.findFirst': () => ({ default_currency: 'EUR' }),
    ...over,
  };
}

const storeRow = (currency: string) => ({
  store_type: 'INDEPENDENT',
  currency,
});

const request = (code = 'M1', skus: string[] = []) => ({
  supplier_code: code,
  supplier_skus: skus,
});

const entries = (price: ModelPrice | undefined) =>
  [...(price?.variants.entries() ?? [])].map(([sku, v]) => [
    sku,
    v.price_adjustment,
    v.hide,
  ]);

describe('LedgerPriceResolver (the price seam of the import)', () => {
  it('no applied rule set: an empty map, exactly what NoPriceResolver gives', async () => {
    const db = fakePrisma(
      world({ 'supplierPriceRuleSet.findFirst': () => null }),
    );
    const resolver = new LedgerPriceResolver(db.prisma);
    const out = await resolver.resolve(SCOPE, [request()]);
    expect(out.size).toBe(0);
    // One read, and no ledger or shop row was looked at.
    expect(db.calls.map((c) => `${c.model}.${c.method}`)).toEqual([
      'supplierPriceRuleSet.findFirst',
    ]);
    // The answer is remembered for the run.
    await resolver.resolve(SCOPE, [request()]);
    expect(db.calls).toHaveLength(1);
  });

  it("reads the APPLIED set of the run's connection and store, never a draft", async () => {
    const db = fakePrisma(world());
    await new LedgerPriceResolver(db.prisma).resolve(SCOPE, [request()]);
    const reads = db.of('supplierPriceRuleSet');
    expect(reads).toHaveLength(1);
    expect(reads[0].args.where).toEqual({
      connection_id: SCOPE.connection_id,
      store_id: SCOPE.store_id,
      status: 'APPLIED',
    });
  });

  it('a stored set that no longer validates prices nothing', async () => {
    const broken = ruleSet();
    broken.rules[0].multiplier = 'two';
    const db = fakePrisma(
      world({ 'supplierPriceRuleSet.findFirst': () => appliedRow(broken) }),
    );
    const out = await new LedgerPriceResolver(db.prisma).resolve(SCOPE, [
      request(),
    ]);
    expect(out.size).toBe(0);
    expect(db.of('supplierVariant')).toHaveLength(0);
  });

  it('first import: the hand table model (3.40 / 3.90 / 4.40 -> 76 / 87 / 98)', async () => {
    const db = fakePrisma(
      world({
        'supplierVariant.findMany': () => [
          variantRow('S', '3.40'),
          variantRow('M', '3.4000'),
          variantRow('XXL', '3.90'),
          variantRow('3XL', '4.40'),
          variantRow('4XL', null),
        ],
      }),
    );
    const out = await new LedgerPriceResolver(db.prisma).resolve(SCOPE, [
      request(),
    ]);
    const price = out.get('M1');
    expect(price?.priced).toBe(true);
    expect(price?.base_price).toBe('76.00');
    expect(entries(price)).toEqual([
      ['S', '0.00', false],
      ['M', '0.00', false],
      ['XXL', '11.00', false],
      ['3XL', '22.00', false],
      // No price row: hidden, never priced at zero.
      ['4XL', '0.00', true],
    ]);
    // No product yet: no shop table was read.
    expect(db.of('product')).toHaveLength(0);
  });

  it('gives the numbers the planner gives for the same rows (one function)', async () => {
    const rows = [
      variantRow('A', '3.13'),
      variantRow('B', '10.00'),
      variantRow('C', '0.01'),
      variantRow('Z', '0.0000', { raw: { price_state: 'zero' } }),
    ];
    const db = fakePrisma(world({ 'supplierVariant.findMany': () => rows }));
    const out = await new LedgerPriceResolver(db.prisma).resolve(SCOPE, [
      request(),
    ]);
    const price = out.get('M1')!;
    // Hand table: 3.13 -> 70, 10.00 -> 221, 0.01 -> 1.
    expect(price.base_price).toBe('1.00');
    expect(entries(price)).toEqual([
      ['A', '69.00', false],
      ['B', '220.00', false],
      ['C', '0.00', false],
      ['Z', '0.00', true],
    ]);

    const rules = chooseRules(ruleSet(), 'SEK', 'roly')!;
    const plan = priceModel({
      supplier_code: 'M1',
      variants: rows.map((r) => ({
        supplier_sku: r.supplier_sku,
        variant_id: null,
        base: r.price_base_amount?.toFixed(4) ?? null,
        cost: null,
        price_state: r.raw.price_state as 'ok' | 'zero',
        wants_active: true,
        sync_deactivated: false,
        last: {
          sale_amount: null,
          sale_base: null,
          sale_state: null,
          sale_rule_version: null,
          pending: null,
        },
      })),
      shop: null,
      rules,
      policy: ruleSet().policy,
      rule_version: 3,
      state: null,
      applied_status: null,
      approve_held: false,
    });
    expect(price.base_price).toBe(plan.base_price);
    for (const v of plan.variants) {
      const answer = price.variants.get(v.supplier_sku)!;
      expect(answer.hide).toBe(v.hide);
      if (v.price_adjustment !== null) {
        expect(answer.price_adjustment).toBe(v.price_adjustment);
      }
    }
  });

  it('existing product: adjustments against the STORED base price', async () => {
    const db = fakePrisma(
      world({
        'supplierModel.findMany': () => [
          modelRow('M1', { product_id: 'prod-1' }),
        ],
        'supplierVariant.findMany': () => [
          variantRow('S', '3.40'),
          variantRow('XXL', '3.90'),
          // A new variant that is cheaper than every existing one (70 kr).
          variantRow('NEW', '3.13'),
          variantRow('GONE', null),
        ],
        'product.findMany': () => [
          { id: 'prod-1', base_price: new Prisma.Decimal('76') },
        ],
      }),
    );
    const out = await new LedgerPriceResolver(db.prisma).resolve(SCOPE, [
      request(),
    ]);
    const price = out.get('M1');
    expect(price?.priced).toBe(true);
    expect(price?.base_price).toBe('76.00');
    expect(entries(price)).toEqual([
      ['S', '0.00', false],
      ['XXL', '11.00', false],
      ['NEW', '-6.00', false],
      ['GONE', '0.00', true],
    ]);
    // The base price is read by id AND by the creator of the run's store.
    const read = db.of('product', 'findMany');
    expect(read).toHaveLength(1);
    expect(read[0].args.where).toEqual({
      id: { in: ['prod-1'] },
      creator_id: SCOPE.creator_id,
    });
    expect(read[0].args.select).toEqual({ id: true, base_price: true });
  });

  it('a product that was never priced: new variants get adjustment 0 like their siblings', async () => {
    const db = fakePrisma(
      world({
        'supplierModel.findMany': () => [
          modelRow('M1', { product_id: 'prod-1' }),
        ],
        'supplierVariant.findMany': () => [
          variantRow('S', '3.40'),
          variantRow('GONE', null),
        ],
        'product.findMany': () => [
          { id: 'prod-1', base_price: new Prisma.Decimal('0') },
        ],
      }),
    );
    const price = (
      await new LedgerPriceResolver(db.prisma).resolve(SCOPE, [request()])
    ).get('M1');
    expect(price?.base_price).toBe('0');
    expect(entries(price)).toEqual([
      ['S', '0.00', false],
      ['GONE', '0.00', true],
    ]);
  });

  it('a product of another store is not found: the model is answered like a first import', async () => {
    const db = fakePrisma(
      world({
        'supplierModel.findMany': () => [
          modelRow('M1', { product_id: 'foreign' }),
        ],
        'supplierVariant.findMany': () => [variantRow('S', '3.40')],
        // The read is bounded by the creator: nothing comes back.
        'product.findMany': () => [],
      }),
    );
    const price = (
      await new LedgerPriceResolver(db.prisma).resolve(SCOPE, [request()])
    ).get('M1');
    expect(price?.base_price).toBe('76.00');
  });

  it('the base is the lowest price of a variant that will be active (outlet left out, stale rows)', async () => {
    const db = fakePrisma(
      world({
        'supplierVariant.findMany': () => [
          // Cheaper, but an outlet item the connection leaves out.
          variantRow('OUT', '1.00', { raw: { outlet: true } }),
          // Cheaper, but not seen by the read the run writes from.
          variantRow('OLD', '2.00', { last_seen_run_id: 'read-0' }),
          variantRow('S', '3.40'),
          variantRow('XXL', '3.90'),
        ],
      }),
    );
    const price = (
      await new LedgerPriceResolver(db.prisma).resolve(SCOPE, [request()])
    ).get('M1');
    // 1.00 -> 23, 2.00 -> 45: their own prices are right, the "from" price
    // is the lowest one a visitor can request.
    expect(price?.base_price).toBe('76.00');
    expect(entries(price)).toEqual([
      ['OUT', '-53.00', false],
      ['OLD', '-31.00', false],
      ['S', '0.00', false],
      ['XXL', '11.00', false],
    ]);
  });

  it('outlet items count when the connection includes them', async () => {
    const db = fakePrisma(
      world({
        'supplierSyncRun.findMany': () => [
          importRun({ include_outlet: true }),
          repriceRun(),
        ],
        'supplierVariant.findMany': () => [
          variantRow('OUT', '1.00', { raw: { outlet: true } }),
          variantRow('S', '3.40'),
        ],
      }),
    );
    const price = (
      await new LedgerPriceResolver(db.prisma).resolve(SCOPE, [request()])
    ).get('M1');
    expect(price?.base_price).toBe('23.00');
  });

  it('a held variant keeps its old price and is not hidden; an approved one gets the new price', async () => {
    const priced = {
      sale_amount: '76.00',
      sale_base: '3.4000',
      sale_state: 'PRICED',
      sale_rule_version: 3,
    };
    const rows = [
      // 3.40 -> 5.10 is +50 %: above the 15 % hold limit.
      variantRow('HELD', '5.10', priced),
      variantRow('OK', '5.10', priced),
      // +10 %: priced without a hold (3.74 -> 82.654 -> 83).
      variantRow('SMALL', '3.74', priced),
    ];
    const db = fakePrisma(
      world({
        'supplierVariant.findMany': () => rows,
        'supplierPendingPrice.findMany': () => [
          {
            supplier_sku: 'OK',
            status: 'APPROVED',
            base_amount: new Prisma.Decimal('5.1'),
          },
          {
            supplier_sku: 'HELD',
            status: 'PENDING',
            base_amount: new Prisma.Decimal('5.1'),
          },
        ],
      }),
    );
    const price = (
      await new LedgerPriceResolver(db.prisma).resolve(SCOPE, [request()])
    ).get('M1');
    // 5.10 x 22.1 = 112.71 -> 113.
    expect(price?.base_price).toBe('76.00');
    expect(entries(price)).toEqual([
      ['HELD', '0.00', false],
      ['OK', '37.00', false],
      ['SMALL', '7.00', false],
    ]);
    // The pending rows of the store currency, own table, by model.
    const pending = db.of('supplierPendingPrice', 'findMany');
    expect(pending).toHaveLength(1);
    expect(pending[0].args.where).toEqual({
      connection_id: SCOPE.connection_id,
      model_code: { in: ['M1'] },
      currency: 'SEK',
    });
  });

  it('a manual model: nothing is hidden, a new variant still gets its rule price', async () => {
    const db = fakePrisma(
      world({
        'supplierModel.findMany': () => [
          modelRow('M1', {
            product_id: 'prod-1',
            price_state: {
              v: 1,
              rule_version: 3,
              base_price: '76.00',
              manual: { at: '2026-12-01T00:00:00.000Z', run_id: 'r' },
              zero_guard: null,
            },
          }),
        ],
        'supplierVariant.findMany': () => [
          variantRow('NEW', '3.90'),
          variantRow('GONE', null),
        ],
        'product.findMany': () => [
          { id: 'prod-1', base_price: new Prisma.Decimal('80.00') },
        ],
      }),
    );
    const price = (
      await new LedgerPriceResolver(db.prisma).resolve(SCOPE, [request()])
    ).get('M1');
    expect(entries(price)).toEqual([
      // 87 against the owner's base of 80.
      ['NEW', '7.00', false],
      ['GONE', '0.00', false],
    ]);
  });

  it('a model with no priced variant: not priced, every variant hidden, base 0', async () => {
    const db = fakePrisma(
      world({
        'supplierVariant.findMany': () => [
          variantRow('A', null),
          variantRow('B', '1.00', { raw: { price_state: 'currency' } }),
        ],
      }),
    );
    const price = (
      await new LedgerPriceResolver(db.prisma).resolve(SCOPE, [request()])
    ).get('M1');
    expect(price?.priced).toBe(false);
    expect(price?.base_price).toBe('0');
    expect(entries(price)).toEqual([
      ['A', '0.00', true],
      ['B', '0.00', true],
    ]);
  });

  it('prices in the currency the applied set was applied in; an ORIGIN rule wins for its brand', async () => {
    const rules: RuleSet = ruleSet();
    rules.rules.push({
      currency: 'SEK',
      scope: 'ORIGIN',
      scope_ref: 'stamina',
      multiplier: '3',
      fx_rate: '11.05',
      round_step: '1',
      round_mode: 'up',
      fx_set_at: null,
    });
    const db = fakePrisma(
      world({
        'supplierPriceRuleSet.findFirst': () => appliedRow(rules),
        'supplierModel.findMany': () => [
          modelRow('M1'),
          modelRow('M2', { origin: 'stamina' }),
        ],
        'supplierVariant.findMany': () => [
          variantRow('A', '1.00'),
          variantRow('B', '1.00', { model_code: 'M2' }),
        ],
      }),
    );
    const out = await new LedgerPriceResolver(db.prisma).resolve(SCOPE, [
      request('M1'),
      request('M2'),
    ]);
    expect(out.get('M1')?.base_price).toBe('23.00');
    // 1.00 x 3 x 11.05 = 33.15 -> 34.
    expect(out.get('M2')?.base_price).toBe('34.00');
    // The store's currency of today is read once per run.
    expect(db.of('store')).toHaveLength(1);
  });

  it('the store changed its currency since the apply: nothing is priced (no SEK amount in an EUR store)', async () => {
    const db = fakePrisma(
      world({
        'store.findUnique': () => storeRow('EUR'),
        'supplierVariant.findMany': () => [variantRow('A', '1.00')],
      }),
    );
    const out = await new LedgerPriceResolver(db.prisma).resolve(SCOPE, [
      request(),
    ]);
    expect(out.size).toBe(0);
    // Nothing of the ledger or the shop was read.
    expect(db.of('supplierVariant')).toHaveLength(0);
    expect(db.of('product')).toHaveLength(0);
  });

  it('EUR store: the EUR rule (x 2.5, up to 0.05), exact where floats are not', async () => {
    const db = fakePrisma(
      world({
        'supplierSyncRun.findMany': () => [importRun(), repriceRun('EUR')],
        'store.findUnique': () => storeRow('EUR'),
        'supplierVariant.findMany': () => [
          variantRow('A', '1.06'),
          variantRow('B', '3.24'),
        ],
      }),
    );
    const price = (
      await new LedgerPriceResolver(db.prisma).resolve(SCOPE, [request()])
    ).get('M1');
    // Hand table: 1.06 -> 2.65 (floats give 2.70), 3.24 -> 8.10 (8.15).
    expect(price?.base_price).toBe('2.65');
    expect(entries(price)).toEqual([
      ['A', '0.00', false],
      ['B', '5.45', false],
    ]);
  });

  it("the run that applied the set is gone: the store's own currency is read", async () => {
    const db = fakePrisma(
      world({
        'supplierSyncRun.findMany': () => [importRun()],
        'store.findUnique': () => ({
          store_type: 'INDEPENDENT',
          currency: 'sek',
        }),
        'platformConfig.findFirst': () => ({ default_currency: 'EUR' }),
        'supplierVariant.findMany': () => [variantRow('A', '1.00')],
      }),
    );
    const price = (
      await new LedgerPriceResolver(db.prisma).resolve(SCOPE, [request()])
    ).get('M1');
    expect(price?.base_price).toBe('23.00');
    expect(db.of('store', 'findUnique')[0].args).toEqual({
      where: { id: SCOPE.store_id },
      select: { store_type: true, currency: true },
    });
  });

  it('no rule for the currency: no entry for the model', async () => {
    const db = fakePrisma(
      world({
        'supplierSyncRun.findMany': () => [importRun(), repriceRun('NOK')],
        'store.findUnique': () => storeRow('NOK'),
        'supplierVariant.findMany': () => [variantRow('A', '1.00')],
      }),
    );
    const out = await new LedgerPriceResolver(db.prisma).resolve(SCOPE, [
      request(),
    ]);
    expect(out.size).toBe(0);
  });

  it('statements: rule set and run settings once per run; per batch models, variants, products (+ pending only after a pricing)', async () => {
    let variants = [variantRow('A', '1.00')];
    const db = fakePrisma(
      world({
        'supplierModel.findMany': () => [
          modelRow('M1', { product_id: 'prod-1' }),
        ],
        'supplierVariant.findMany': () => variants,
        'product.findMany': () => [
          { id: 'prod-1', base_price: new Prisma.Decimal('23') },
        ],
      }),
    );
    const resolver = new LedgerPriceResolver(db.prisma);
    const names = () => db.calls.map((c) => `${c.model}.${c.method}`);

    await resolver.resolve(SCOPE, [request()]);
    expect(names()).toEqual([
      'supplierPriceRuleSet.findFirst',
      'supplierSyncRun.findMany',
      'store.findUnique',
      'platformConfig.findFirst',
      'supplierModel.findMany',
      'supplierVariant.findMany',
      'product.findMany',
    ]);

    db.calls.length = 0;
    await resolver.resolve(SCOPE, [request()]);
    // The three statements of a batch.
    expect(names()).toEqual([
      'supplierModel.findMany',
      'supplierVariant.findMany',
      'product.findMany',
    ]);

    db.calls.length = 0;
    variants = [
      variantRow('A', '1.00', {
        sale_amount: '23.00',
        sale_base: '1.0000',
        sale_state: 'PRICED',
        sale_rule_version: 3,
      }),
    ];
    await resolver.resolve(SCOPE, [request()]);
    expect(names()).toEqual([
      'supplierModel.findMany',
      'supplierVariant.findMany',
      'supplierPendingPrice.findMany',
      'product.findMany',
    ]);

    // A row the sync switched off may come back: its stored price is read.
    db.calls.length = 0;
    variants = [
      variantRow('A', '1.00', { variant_id: 'var-a', sync_deactivated: true }),
    ];
    await resolver.resolve(SCOPE, [request()]);
    expect(names()).toEqual([
      'supplierModel.findMany',
      'supplierVariant.findMany',
      'product.findMany',
      'productVariant.findMany',
    ]);
    expect(db.of('productVariant', 'findMany')[0].args.where).toEqual({
      id: { in: ['var-a'] },
      product_id: { in: ['prod-1'] },
    });

    // Another run reads its own settings again.
    db.calls.length = 0;
    const other: WriteScope = { ...SCOPE, run_id: 'run-2' };
    await resolver.resolve(other, [request()]);
    expect(names().slice(0, 2)).toEqual([
      'supplierPriceRuleSet.findFirst',
      'supplierSyncRun.findMany',
    ]);
  });

  describe('a variant the sync switched off comes back (the import writes no price on it)', () => {
    // Stored product at 76 kr; XXL (3.90 EUR -> 87 kr) was created while it
    // had no price: adjustment 0.00, inactive, switched off by the sync.
    const comeBack = (over: {
      adjustment: string;
      active?: boolean;
      sync?: boolean;
      base?: string;
      manual?: boolean;
    }) =>
      fakePrisma(
        world({
          'supplierModel.findMany': () => [
            modelRow('M1', {
              product_id: 'prod-1',
              ...(over.manual
                ? {
                    price_state: {
                      v: 1,
                      rule_version: 3,
                      base_price: '76.00',
                      manual: { at: '2026-12-01T00:00:00.000Z', run_id: null },
                      zero_guard: null,
                    },
                  }
                : {}),
            }),
          ],
          'supplierVariant.findMany': () => [
            variantRow('S', '3.40', { variant_id: 'var-s' }),
            variantRow('XXL', '3.90', {
              variant_id: 'var-xxl',
              sync_deactivated: over.sync ?? true,
            }),
          ],
          'product.findMany': () => [
            {
              id: 'prod-1',
              base_price: new Prisma.Decimal(over.base ?? '76'),
            },
          ],
          'productVariant.findMany': () => [
            {
              id: 'var-xxl',
              product_id: 'prod-1',
              is_active: over.active ?? false,
              price_adjustment: new Prisma.Decimal(over.adjustment),
            },
          ],
        }),
      );
    const answer = async (db: ReturnType<typeof fakePrisma>) =>
      entries(
        (
          await new LedgerPriceResolver(db.prisma).resolve(SCOPE, [request()])
        ).get('M1'),
      );

    it('its stored price is not the rule price: it stays off until REPRICE prices it (never 76 kr for an 87 kr variant)', async () => {
      expect(await answer(comeBack({ adjustment: '0.00' }))).toEqual([
        ['S', '0.00', false],
        ['XXL', '11.00', true],
      ]);
    });

    it('its stored price already is the rule price: it may come back', async () => {
      expect(await answer(comeBack({ adjustment: '11.00' }))).toEqual([
        ['S', '0.00', false],
        ['XXL', '11.00', false],
      ]);
    });

    it('a product that was never priced (base 0): it stays off, never back at 0 kr', async () => {
      expect(await answer(comeBack({ adjustment: '0.00', base: '0' }))).toEqual(
        [
          ['S', '0.00', false],
          ['XXL', '0.00', true],
        ],
      );
    });

    it('an active row, a row the owner switched off, or a manual model: not hidden', async () => {
      expect(
        await answer(comeBack({ adjustment: '0.00', active: true })),
      ).toEqual([
        ['S', '0.00', false],
        ['XXL', '11.00', false],
      ]);
      const owner = comeBack({ adjustment: '0.00', sync: false });
      expect(await answer(owner)).toEqual([
        ['S', '0.00', false],
        ['XXL', '11.00', false],
      ]);
      // Not switched off by the sync: no shop variant read at all.
      expect(owner.of('productVariant')).toHaveLength(0);
      expect(
        (await answer(comeBack({ adjustment: '0.00', manual: true }))).map(
          (e) => e[2],
        ),
      ).toEqual([false, false]);
    });
  });

  it("every ledger read is bounded by the run's connection and store, and opts in to the private columns by an explicit select", async () => {
    const db = fakePrisma(
      world({ 'supplierVariant.findMany': () => [variantRow('A', '1.00')] }),
    );
    await new LedgerPriceResolver(db.prisma).resolve(SCOPE, [
      request('M1'),
      request('M1'),
    ]);
    const models = db.of('supplierModel', 'findMany')[0].args;
    expect(models.where).toEqual({
      connection_id: SCOPE.connection_id,
      store_id: SCOPE.store_id,
      supplier_code: { in: ['M1'] },
    });
    const variants = db.of('supplierVariant', 'findMany')[0].args;
    expect(variants.where).toEqual({
      connection_id: SCOPE.connection_id,
      store_id: SCOPE.store_id,
      model_code: { in: ['M1'] },
    });
    expect(variants.orderBy).toEqual([
      { model_code: 'asc' },
      { supplier_sku: 'asc' },
    ]);
    expect(variants.select.price_base_amount).toBe(true);
    expect(variants.select.sale_base_amount).toBe(true);
    expect(variants.select.cost_amount).toBe(true);
    // The import never needs the price detail.
    expect(variants.select.price_detail).toBeUndefined();
    const runs = db.of('supplierSyncRun', 'findMany')[0].args;
    expect(runs.where).toEqual({
      id: { in: [SCOPE.run_id, REPRICE_RUN] },
      connection_id: SCOPE.connection_id,
    });
  });

  it('the answer holds sale prices and flags only: no supplier amount leaves the resolver', async () => {
    const db = fakePrisma(
      world({
        'supplierVariant.findMany': () => [
          variantRow('A', '3.1337', { cost: '2.7183' }),
          variantRow('B', '9.8765', { cost: '8.1234' }),
        ],
      }),
    );
    const out = await new LedgerPriceResolver(db.prisma).resolve(SCOPE, [
      request(),
    ]);
    const price = out.get('M1')!;
    expect(Object.keys(price).sort()).toEqual([
      'base_price',
      'priced',
      'variants',
    ]);
    for (const v of price.variants.values()) {
      expect(Object.keys(v).sort()).toEqual(['hide', 'price_adjustment']);
    }
    const text = stringsOf(out).join(' ');
    for (const secret of ['3.1337', '2.7183', '9.8765', '8.1234']) {
      expect(text).not.toContain(secret);
    }
  });

  it('never answers a zero or negative absolute price for a priced variant (many bases)', async () => {
    const bases = Array.from({ length: 200 }, (_x, i) =>
      ((i * 37 + 1) / 10000 + (i % 7) * 3.3).toFixed(4),
    );
    const db = fakePrisma(
      world({
        'supplierVariant.findMany': () =>
          bases.map((b, i) => variantRow(`V${String(i).padStart(3, '0')}`, b)),
      }),
    );
    const price = (
      await new LedgerPriceResolver(db.prisma).resolve(SCOPE, [request()])
    ).get('M1')!;
    const base = Number(price.base_price);
    expect(base).toBeGreaterThan(0);
    for (const v of price.variants.values()) {
      expect(v.hide).toBe(false);
      expect(v.price_adjustment).toMatch(/^\d+\.\d{2}$/);
      // Whole kronor above zero.
      expect(base + Number(v.price_adjustment)).toBeGreaterThanOrEqual(1);
    }
  });
});

describe('LedgerPriceReader (the batches of a REPRICE run)', () => {
  const FILTER: RepriceFilter = {
    connection_id: 'conn-1',
    store_id: 'store-1',
    ledger_run_id: READ,
    model_codes: null,
    origin: null,
    exclude_outlet: true,
  };

  it('nextBatch: keyset on the model code, only models with a product, three statements', async () => {
    const db = fakePrisma({
      'supplierModel.findMany': () => [
        modelRow('M2', {
          product_id: 'p2',
          applied: {
            v: 1,
            product: { status: 'PUBLISHED', text_lang: 'sv-SE', fields: {} },
          },
          price_state: {
            v: 1,
            rule_version: 2,
            base_price: '76.00',
            manual: null,
            zero_guard: null,
          },
        }),
      ],
      'supplierVariant.findMany': () => [
        variantRow('A', '3.40', {
          model_code: 'M2',
          variant_id: 'v-a',
          cost: '2.90',
          sale_amount: '76',
          sale_base: '3.4',
          sale_state: 'PRICED',
          sale_rule_version: 2,
          sync_deactivated: true,
          price_detail: { customer: { box: '2.90' } },
          raw: { pack_units: 10, box_units: 100 },
        }),
        variantRow('B', null, { model_code: 'M2', price_detail: null }),
        variantRow('C', '3.40', {
          model_code: 'M2',
          raw: { outlet: true },
          price_detail: null,
        }),
      ],
      'supplierPendingPrice.findMany': () => [
        // Newest first: this row wins for A.
        {
          supplier_sku: 'A',
          status: 'REJECTED',
          base_amount: new Prisma.Decimal('5.1'),
        },
        {
          supplier_sku: 'A',
          status: 'PENDING',
          base_amount: new Prisma.Decimal('4'),
        },
      ],
    });
    const reader = new LedgerPriceReader(db.prisma);
    const batch = await reader.nextBatch(FILTER, 'M1', 25);

    expect(db.calls.map((c) => `${c.model}.${c.method}`)).toEqual([
      'supplierModel.findMany',
      'supplierVariant.findMany',
      'supplierPendingPrice.findMany',
    ]);
    const models = db.of('supplierModel')[0].args;
    expect(models.where).toEqual({
      AND: [
        {
          connection_id: 'conn-1',
          store_id: 'store-1',
          product_id: { not: null },
        },
        { supplier_code: { gt: 'M1' } },
      ],
    });
    expect(models.orderBy).toEqual({ supplier_code: 'asc' });
    expect(models.take).toBe(25);
    // The margin check needs the detail: selected here, and only here.
    expect(db.of('supplierVariant')[0].args.select.price_detail).toBe(true);
    // No currency in the filter: the newest row of an item code is taken.
    const pending = db.of('supplierPendingPrice')[0].args;
    expect(pending.where).toEqual({
      connection_id: 'conn-1',
      model_code: { in: ['M2'] },
    });
    expect(pending.orderBy).toEqual([{ updated_at: 'desc' }, { id: 'asc' }]);

    expect(batch).toHaveLength(1);
    const m = batch[0];
    expect(m.supplier_code).toBe('M2');
    expect(m.product_id).toBe('p2');
    expect(m.applied_status).toBe('PUBLISHED');
    expect(m.state?.rule_version).toBe(2);
    expect(m.variants).toEqual([
      {
        supplier_sku: 'A',
        variant_id: 'v-a',
        base: '3.4000',
        cost: '2.9000',
        price_state: 'ok',
        wants_active: true,
        sync_deactivated: true,
        last: {
          sale_amount: '76.00',
          sale_base: '3.4000',
          sale_state: 'PRICED',
          sale_rule_version: 2,
          pending: { status: 'REJECTED', base: '5.1000' },
        },
      },
      {
        supplier_sku: 'B',
        variant_id: null,
        base: null,
        cost: null,
        price_state: 'empty',
        wants_active: true,
        sync_deactivated: false,
        last: {
          sale_amount: null,
          sale_base: null,
          sale_state: null,
          sale_rule_version: null,
          pending: null,
        },
      },
      expect.objectContaining({ supplier_sku: 'C', wants_active: false }),
    ]);
    // One margin entry per variant that has a cost.
    expect(m.margin).toEqual([
      {
        supplier_sku: 'A',
        cost: '2.9000',
        detail: { customer: { box: '2.90' } },
        pack_units: 10,
        box_units: 100,
      },
    ]);
  });

  it('nextBatch from the start, with an allowlist and an origin; an empty selection costs one statement', async () => {
    const db = fakePrisma({ 'supplierModel.findMany': () => [] });
    const reader = new LedgerPriceReader(db.prisma);
    const batch = await reader.nextBatch(
      { ...FILTER, model_codes: ['M1', 'M2'], origin: 'stamina' },
      null,
      25,
    );
    expect(batch).toEqual([]);
    expect(db.calls).toHaveLength(1);
    expect(db.calls[0].args.where).toEqual({
      connection_id: 'conn-1',
      store_id: 'store-1',
      product_id: { not: null },
      supplier_code: { in: ['M1', 'M2'] },
      origin: 'stamina',
    });
  });

  it('a variant never priced: the pending list is not read', async () => {
    const db = fakePrisma({
      'supplierModel.findMany': () => [modelRow('M1', { product_id: 'p' })],
      'supplierVariant.findMany': () => [
        variantRow('A', '1.00', { price_detail: null }),
      ],
    });
    await new LedgerPriceReader(db.prisma).nextBatch(FILTER, null, 25);
    expect(db.of('supplierPendingPrice')).toHaveLength(0);
  });

  it('a row of an unknown state word or a stale read is not offered', async () => {
    const db = fakePrisma({
      'supplierModel.findMany': () => [modelRow('M1', { product_id: 'p' })],
      'supplierVariant.findMany': () => [
        variantRow('A', '1.00', { state: 'MISSING', price_detail: null }),
        variantRow('B', '1.00', {
          last_seen_run_id: null,
          price_detail: null,
        }),
        variantRow('C', '1.00', {
          raw: { price_state: 'weird' },
          sale_state: 'SOMETHING',
          price_detail: null,
        }),
      ],
    });
    const [m] = await new LedgerPriceReader(db.prisma).nextBatch(
      FILTER,
      null,
      25,
    );
    expect(m.variants.map((v) => v.wants_active)).toEqual([false, false, true]);
    expect(m.variants[2].price_state).toBeNull();
    expect(m.variants[2].last.sale_state).toBeNull();
  });

  it('countModels counts the selection; readModels reads named models with or without a product', async () => {
    const db = fakePrisma({
      'supplierModel.count': () => 7,
      'supplierModel.findMany': () => [modelRow('M9')],
    });
    const reader = new LedgerPriceReader(db.prisma);
    expect(await reader.countModels({ ...FILTER, origin: 'roly' })).toBe(7);
    expect(db.of('supplierModel', 'count')[0].args.where).toEqual({
      connection_id: 'conn-1',
      store_id: 'store-1',
      product_id: { not: null },
      origin: 'roly',
    });

    const models = await reader.readModels(FILTER, ['M9', 'M9']);
    expect(models.map((m) => m.supplier_code)).toEqual(['M9']);
    expect(db.of('supplierModel', 'findMany')[0].args.where).toEqual({
      connection_id: 'conn-1',
      store_id: 'store-1',
      supplier_code: { in: ['M9'] },
    });
    expect(await reader.readModels(FILTER, [])).toEqual([]);
  });
});

describe('LedgerPriceWriter (ledger writes of one model transaction)', () => {
  const sale = (over: Partial<LedgerSaleWrite> = {}): LedgerSaleWrite => ({
    supplier_sku: 'A',
    sale_amount: '76.00',
    sale_base: '3.4',
    sale_rule_version: 3,
    sale_state: 'PRICED',
    sale_alt: { EUR: '8.50' },
    sync_deactivated: null,
    ...over,
  });
  const pendingRow = (over: Partial<PendingWrite> = {}): PendingWrite => ({
    supplier_sku: 'A',
    model_code: 'M1',
    currency: 'SEK',
    proposal: {
      old_amount: '76.00',
      new_amount: '113.00',
      change_pct: '48.68',
    },
    base: '',
    ...over,
  });

  it("recordSales: one set-based statement on the app's own table, bounded by connection and store", async () => {
    const db = fakePrisma({ '$raw.$executeRaw': () => 2 });
    const writer = new LedgerPriceWriter();
    const n = await writer.recordSales(db.tx, SCOPE, [
      sale(),
      sale({
        supplier_sku: 'B',
        sale_amount: null,
        sale_base: null,
        sale_rule_version: null,
        sale_state: 'UNPRICED',
        sale_alt: null,
        sync_deactivated: true,
      }),
    ]);
    expect(n).toBe(2);
    expect(db.calls).toHaveLength(1);
    const q = rawOf(db.calls[0]);
    expect(tablesOf(q.text)).toEqual(['SupplierVariant']);
    expect(q.text).toContain('WHERE v."connection_id" = ?');
    expect(q.text).toContain('AND v."store_id" = ?');
    expect(q.text).toContain(
      '"sync_deactivated" = COALESCE(d."sync_deactivated", v."sync_deactivated")',
    );
    // Amounts travel as text, never as a number.
    expect(q.values.filter((v) => typeof v === 'number')).toEqual([3]);
    expect(q.values).toEqual(
      expect.arrayContaining(['76.00', '3.4', '{"EUR":"8.50"}', 'PRICED']),
    );
    expect(q.values).toEqual(
      expect.arrayContaining([SCOPE.connection_id, SCOPE.store_id]),
    );
  });

  it('recordSales refuses a row it cannot stand behind, without sending anything and without naming a value', async () => {
    const db = fakePrisma({ '$raw.$executeRaw': () => 1 });
    const writer = new LedgerPriceWriter();
    const bad: [Partial<LedgerSaleWrite>, string][] = [
      [{ sale_amount: '76' }, 'amount'],
      [{ sale_amount: '76.001' }, 'amount'],
      [{ sale_base: '3.40001' }, 'amount'],
      [{ sale_base: '1e3' }, 'amount'],
      [{ sale_state: 'SOLD' as never }, 'state'],
      [{ sale_rule_version: 0 }, 'rule_version'],
      // Priced, but without a price above zero.
      [{ sale_amount: '0.00' }, 'priced_without_amount'],
      [{ sale_amount: null }, 'priced_without_amount'],
      [{ sale_state: 'HELD', sale_amount: null }, 'priced_without_amount'],
      [{ sale_alt: { eur: '8.50' } }, 'alt_amount'],
      [{ sale_alt: { EUR: '0.00' } }, 'alt_amount'],
      [{ supplier_sku: '' }, 'item_code'],
    ];
    for (const [over, reason] of bad) {
      const attempt = writer.recordSales(db.tx, SCOPE, [sale(over)]);
      await expect(attempt).rejects.toBeInstanceOf(PriceLedgerError);
      await attempt.catch((e: PriceLedgerError) => {
        expect(e.reason).toBe(reason);
        expect(e.message).not.toMatch(/\d/);
      });
    }
    await expect(
      writer.recordSales(db.tx, SCOPE, [sale(), sale()]),
    ).rejects.toMatchObject({ reason: 'item_code_twice' });
    expect(db.calls).toHaveLength(0);
    expect(await writer.recordSales(db.tx, SCOPE, [])).toBe(0);
  });

  it("upsertPending: one statement; the base comes from the variant's own ledger row, a decision for the same base stands", async () => {
    const db = fakePrisma({ '$raw.$executeRaw': () => 1 });
    const writer = new LedgerPriceWriter();
    const n = await writer.upsertPending(db.tx, SCOPE, [
      pendingRow({ base: '999.9999' }),
    ]);
    expect(n).toBe(1);
    expect(db.calls).toHaveLength(1);
    const q = rawOf(db.calls[0]);
    expect(tablesOf(q.text)).toEqual([
      'SupplierPendingPrice',
      'SupplierVariant',
    ]);
    expect(q.text).toContain('v."price_base_amount"');
    expect(q.text).toContain('WHERE v."price_base_amount" IS NOT NULL');
    expect(q.text).toContain(
      'ON CONFLICT ("connection_id", "supplier_sku", "currency") DO UPDATE',
    );
    expect(q.text).toContain(
      `WHERE NOT (p."status" IN ('APPROVED', 'REJECTED') AND p."base_amount" = EXCLUDED."base_amount")`,
    );
    // The base handed in is not what is stored.
    expect(q.values).not.toContain('999.9999');
    expect(q.values).toEqual(
      expect.arrayContaining(['A', 'M1', 'SEK', '76.00', '113.00', '48.68']),
    );
    expect(q.values.every((v) => typeof v === 'string')).toBe(true);
  });

  it('upsertPending caps a percentage the column cannot hold and refuses bad rows', async () => {
    const db = fakePrisma({ '$raw.$executeRaw': () => 1 });
    const writer = new LedgerPriceWriter();
    await writer.upsertPending(db.tx, SCOPE, [
      pendingRow({
        proposal: {
          old_amount: '0.01',
          new_amount: '9999999.99',
          change_pct: '99999999800.00',
        },
      }),
    ]);
    expect(rawOf(db.calls[0]).values).toContain('99999.99');

    db.calls.length = 0;
    const bad: [Partial<PendingWrite>, string][] = [
      [{ currency: 'sek' }, 'currency'],
      [{ model_code: '' }, 'item_code'],
      [
        {
          proposal: {
            old_amount: '0.00',
            new_amount: '1.00',
            change_pct: '0.00',
          },
        },
        'amount',
      ],
      [
        {
          proposal: { old_amount: '1.00', new_amount: '1', change_pct: '0.00' },
        },
        'amount',
      ],
      [
        {
          proposal: { old_amount: '1.00', new_amount: '2.00', change_pct: 'x' },
        },
        'percentage',
      ],
    ];
    for (const [over, reason] of bad) {
      await expect(
        writer.upsertPending(db.tx, SCOPE, [pendingRow(over)]),
      ).rejects.toMatchObject({ reason });
    }
    expect(db.calls).toHaveLength(0);
  });

  it('settlePending: approved rows of written prices become APPLIED, waiting rows SUPERSEDED, in one statement', async () => {
    const db = fakePrisma({ '$raw.$executeRaw': () => 3 });
    const writer = new LedgerPriceWriter();
    const n = await writer.settlePending(
      db.tx,
      SCOPE,
      'SEK',
      ['A', 'A', 'B'],
      ['A', 'B', 'C'],
    );
    expect(n).toBe(3);
    expect(db.calls).toHaveLength(1);
    const q = rawOf(db.calls[0]);
    expect(tablesOf(q.text)).toEqual(['SupplierPendingPrice']);
    expect(q.text).toContain(
      `SET "status" = CASE WHEN (p."status" = 'APPROVED' AND p."supplier_sku" IN (?,?)) THEN 'APPLIED' ELSE 'SUPERSEDED' END`,
    );
    expect(q.text).toContain(
      `AND ((p."status" = 'APPROVED' AND p."supplier_sku" IN (?,?)) OR (p."status" = 'PENDING' AND p."supplier_sku" IN (?,?,?)))`,
    );
    expect(q.text).toContain('p."connection_id" = ?');
    expect(q.text).toContain('p."currency" = ?');
    expect(q.values).toContain('SEK');
  });

  it('settlePending with nothing to settle sends nothing; one empty list matches nothing', async () => {
    const db = fakePrisma({ '$raw.$executeRaw': () => 0 });
    const writer = new LedgerPriceWriter();
    expect(await writer.settlePending(db.tx, SCOPE, 'SEK', [], [])).toBe(0);
    expect(db.calls).toHaveLength(0);
    await writer.settlePending(db.tx, SCOPE, 'SEK', [], ['A']);
    const q = rawOf(db.calls[0]);
    expect(q.text).toContain(`CASE WHEN FALSE THEN 'APPLIED'`);
    await expect(
      writer.settlePending(db.tx, SCOPE, 'kr', ['A'], []),
    ).rejects.toMatchObject({ reason: 'currency' });
  });
});

describe('LedgerModelPreviewer (before / after of one model)', () => {
  class FakeShop extends ShopPriceReader {
    calls: { scope: WriteScope; keys: unknown }[] = [];
    constructor(private readonly batch: ShopPriceBatch) {
      super();
    }
    read(scope: WriteScope, keys: { supplier_code: string }[]) {
      this.calls.push({ scope, keys });
      return Promise.resolve(this.batch);
    }
  }
  const REQUEST = {
    connection_id: 'conn-1',
    store_id: 'store-1',
    creator_id: 'creator-1',
    supplier_code: 'M1',
    rule_set: ruleSet(),
    rule_version: 4,
    store_currency: 'SEK',
    ledger_run_id: READ,
    exclude_outlet: true,
  };

  it('plans one model from the rows as they are; reads only', async () => {
    const db = fakePrisma({
      'supplierConnection.findFirst': () => ({ connector_key: 'roly' }),
      'supplierModel.findMany': () => [
        modelRow('M1', { product_id: 'prod-1' }),
      ],
      'supplierVariant.findMany': () => [
        variantRow('S', '3.40', { variant_id: 'var-S' }),
        variantRow('XXL', '3.90', { variant_id: 'var-XXL' }),
      ],
    });
    const shop = new FakeShop({
      by_code: new Map([
        [
          'M1',
          shopState('0.00', [
            { sku: 'S', adjustment: '0.00' },
            { sku: 'XXL', adjustment: '0.00' },
          ]),
        ],
      ]),
      statements: 2,
    });
    const plan = await new LedgerModelPreviewer(db.prisma, shop).previewModel(
      REQUEST,
    );
    expect(plan?.action).toBe('PRICE');
    expect(plan?.base_price).toBe('76.00');
    expect(plan?.variants.map((v) => [v.supplier_sku, v.target])).toEqual([
      ['S', '76.00'],
      ['XXL', '87.00'],
    ]);
    // The shop rows are read under the store's creator.
    expect(shop.calls).toHaveLength(1);
    expect(shop.calls[0].scope.creator_id).toBe('creator-1');
    expect(shop.calls[0].scope.connector_key).toBe('roly');
    expect(shop.calls[0].keys).toEqual([
      { supplier_code: 'M1', product_id: 'prod-1' },
    ]);
    // Nothing but reads.
    expect(
      db.calls.every((c) => ['findFirst', 'findMany'].includes(c.method)),
    ).toBe(true);
    expect(db.of('supplierConnection')[0].args.where).toEqual({
      id: 'conn-1',
      store_id: 'store-1',
    });
  });

  it('null for a model that is not in the ledger, for a foreign connection and for a currency without a rule', async () => {
    const shop = new FakeShop({ by_code: new Map(), statements: 0 });
    const none = fakePrisma({
      'supplierConnection.findFirst': () => ({ connector_key: 'roly' }),
      'supplierModel.findMany': () => [],
    });
    expect(
      await new LedgerModelPreviewer(none.prisma, shop).previewModel(REQUEST),
    ).toBeNull();

    const foreign = fakePrisma({ 'supplierConnection.findFirst': () => null });
    expect(
      await new LedgerModelPreviewer(foreign.prisma, shop).previewModel(
        REQUEST,
      ),
    ).toBeNull();
    expect(foreign.of('supplierModel')).toHaveLength(0);

    const noRule = fakePrisma({
      'supplierConnection.findFirst': () => ({ connector_key: 'roly' }),
      'supplierModel.findMany': () => [modelRow('M1')],
      'supplierVariant.findMany': () => [variantRow('S', '3.40')],
    });
    expect(
      await new LedgerModelPreviewer(noRule.prisma, shop).previewModel({
        ...REQUEST,
        store_currency: 'NOK',
      }),
    ).toBeNull();
  });

  it('a model without a product is planned without shop rows (SKIP, with its prices)', async () => {
    const db = fakePrisma({
      'supplierConnection.findFirst': () => ({ connector_key: 'roly' }),
      'supplierModel.findMany': () => [modelRow('M1')],
      'supplierVariant.findMany': () => [variantRow('S', '3.40')],
    });
    const shop = new FakeShop({ by_code: new Map(), statements: 0 });
    const plan = await new LedgerModelPreviewer(db.prisma, shop).previewModel(
      REQUEST,
    );
    expect(plan?.action).toBe('SKIP');
    expect(plan?.variants[0].target).toBe('76.00');
    expect(shop.calls).toHaveLength(0);
  });
});
