/*
 * The 30-model pilot priced end to end on a real database
 * (plans/namez-business/PHASE3-DESIGN.md, tests T-D1, T-D2, T-D3 and T-I5).
 *
 *   T-D1  after the first apply every stored `base_price + price_adjustment`
 *         is the price of the expected file (testing/price-hand-table/
 *         expected.json); the rows a price run does not own (texts, images,
 *         options, collection links, `sku`, `cost_price`,
 *         `compare_at_price`) are as the import left them; the run sent no
 *         INSERT or DELETE to a shop table.
 *   T-I5  the public product payload of a priced, published model shows
 *         those prices and holds no key of the price rule or of a cost.
 *   T-D2  the same apply again writes nothing to the shop: no statement,
 *         no row version, no `updated_at`.
 *   T-D3  a rule change (rate 11.05 -> 11.60): what the preview counted is
 *         what the apply did; then the old rules used again as a new version
 *         put every price back ("a bad rule is reversed by one more run").
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database (see listing-index/testing/loadtest-db.mockspec.ts), with the
 * migration 20261217120000_supplier_sync_prices applied. Run with
 * --runInBand. No supplier call is made. It writes only rows of its own ids
 * (`nb-p3g-pil`) and removes them again.
 *
 * INVENTED DATA, yet the amounts of the supplier side sit in private
 * columns: no assertion below reads one. Everything compared here is a sale
 * price (shop rows, the sale columns of the ledger) or a count.
 *
 * The tests share one store and build on each other: they are meant to run
 * in file order.
 */
import { modelRef, variantRef } from '../apply/apply.constants';
import { SHOP_TABLES, writtenTable } from '../apply/writer-db.mockspec';
import { buildListingServices } from '../listing-index/testing/listing-harness.mockspec';
import { listingDbSpecsEnabled } from '../listing-index/testing/loadtest-db.mockspec';
import {
  creatorShopRows,
  jsonKeys,
  recordStatements,
  type StatementRecorder,
  type VersionedRow,
} from '../runs/apply-proof.mockspec';
import {
  expectedPilotPrices,
  loadPriceExpected,
  type PilotRuleKey,
} from '../testing/price-seed.mockspec';
import { MODEL_PRICE_ACTIONS } from './pricing.constants';
import {
  openRepriceDb,
  previewOf,
  repriceOf,
  type PriceSnapshot,
  type RepriceDb,
} from './reprice-db.mockspec';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(900_000);

const NS = 'nb-p3g-pil';
/** The model of the design's example (14.3): 76 / 87 / 98. */
const EXAMPLE = 'CA6424';
/** Keys the public payload must never hold (design 15, T-I5). */
const PRIVATE_KEYS = [
  'cost',
  'cost_amount',
  'cost_price',
  'base_amount',
  'price_base_amount',
  'sale_base_amount',
  'price_detail',
  'multiplier',
  'fx_rate',
  'rule',
  'rules',
  'rule_set',
  'round_step',
  'round_mode',
];
/** Columns of a shop row a price run may change. */
const PRICE_COLUMNS: Record<string, string[]> = {
  Product: ['base_price', 'status', 'updated_at'],
  ProductVariant: ['price_adjustment', 'is_active', 'updated_at'],
};
/** Shop tables a price run never writes a row of. */
const NEVER_WRITTEN = SHOP_TABLES.filter(
  (t) => t !== 'Product' && t !== 'ProductVariant',
);

/** A decimal text with at most two places as a whole number of 1/100. */
function cents(amount: string): number {
  const m = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(amount.trim());
  if (!m) throw new Error('Not an amount with two places');
  const n = Number(m[2]) * 100 + Number((m[3] ?? '').padEnd(2, '0'));
  return m[1] === '-' ? -n : n;
}

/** A shop row without the columns the price run owns. */
function withoutPrice(table: string, row: unknown): Record<string, unknown> {
  const drop = new Set(PRICE_COLUMNS[table] ?? []);
  return Object.fromEntries(
    Object.entries(row as Record<string, unknown>).filter(
      ([key]) => !drop.has(key),
    ),
  );
}

describeDb('the pilot priced on the database (T-D1, T-D2, T-D3, T-I5)', () => {
  let t: RepriceDb;
  let statements: StatementRecorder;
  /** Every shop row of the store as the import left it. */
  let imported: Record<string, VersionedRow[]>;
  /** The shop and the sale columns after the first apply. */
  let first: PriceSnapshot;
  const counts = loadPriceExpected().pilot.counts;

  const shopRows = () => creatorShopRows(t.db.prisma, t.db.creatorId);

  /** Statements of a run that write a shop table, as `VERB Table`. */
  const shopWritesOf = (sent: { query: string }[]): string[] =>
    sent
      .filter(({ query }) => {
        const table = writtenTable(query);
        return table !== null && SHOP_TABLES.includes(table);
      })
      .map(
        ({ query }) =>
          `${query.trim().split(/\s+/)[0].toUpperCase()} ${writtenTable(query)}`,
      );

  /**
   * Compares the shop rows and the sale columns with the expected file of a
   * rule set. `activeBefore`: the active flag of every variant as the import
   * left it (a priced variant keeps it, an unpriced one is inactive).
   */
  const expectPilotPrices = (
    key: PilotRuleKey,
    got: PriceSnapshot,
    ruleVersion: number,
  ): { products: number; priced: number; hidden: number } => {
    const want = expectedPilotPrices(key, { include_outlet: false });
    // The stored absolute price of every variant as the import left it, in
    // 1/100 (`to_jsonb` gives the numeric columns as JSON numbers).
    const importedBase = new Map(
      imported.Product.map((r) => {
        const row = r.row as { id: string; base_price: number | string };
        return [row.id, Number(row.base_price)] as const;
      }),
    );
    const absoluteBefore = new Map(
      imported.ProductVariant.map((r) => {
        const row = r.row as {
          external_ref: string;
          product_id: string;
          price_adjustment: number | string;
        };
        const amount =
          (importedBase.get(row.product_id) ?? NaN) +
          Number(row.price_adjustment);
        return [row.external_ref, Math.round(amount * 100)] as const;
      }),
    );
    const activeBefore = new Map(
      imported.ProductVariant.map((r) => {
        const row = r.row as { external_ref: string; is_active: boolean };
        return [row.external_ref, row.is_active] as const;
      }),
    );
    const products = new Map(got.products.map((p) => [p.external_ref, p]));
    const ledger = new Map(got.ledger.map((v) => [v.supplier_sku, v]));
    const seen = { products: 0, priced: 0, hidden: 0 };

    for (const [code, model] of want) {
      const product = products.get(modelRef('roly', code));
      if (!model.product) {
        // The import made no product of it: a price run has nothing to write.
        expect([code, product ?? null]).toEqual([code, null]);
        continue;
      }
      expect([code, product !== undefined]).toEqual([code, true]);
      if (!product) continue;
      seen.products += 1;
      // A model without any price keeps the base price the import created.
      expect([code, product.base_price]).toEqual([
        code,
        model.base_price ?? '0.00',
      ]);
      const rows = new Map(product.variants.map((v) => [v.external_ref, v]));
      expect([code, rows.size]).toEqual([code, model.variants.size]);

      for (const [sku, variant] of model.variants) {
        const ref = variantRef('roly', sku);
        const row = rows.get(ref);
        expect([sku, row !== undefined]).toEqual([sku, true]);
        if (!row) continue;
        const sale = ledger.get(sku);
        if (variant.target === null) {
          seen.hidden += 1;
          // Never priced at zero: hidden, its stored ABSOLUTE price
          // untouched. When `base_price` moves, the adjustment of an
          // unpriced variant is re-based so that base + adjustment stays
          // what it was (PHASE3-DESIGN 5.1 rule 5); the column itself does
          // move with the base.
          expect([
            sku,
            row.is_active,
            cents(product.base_price) + cents(row.price_adjustment),
          ]).toEqual([sku, false, absoluteBefore.get(ref)]);
          expect([sku, sale?.sale_state, sale?.sale_amount]).toEqual([
            sku,
            'UNPRICED',
            null,
          ]);
          continue;
        }
        seen.priced += 1;
        // The absolute price the customer sees, and how it is split.
        expect([
          sku,
          cents(product.base_price) + cents(row.price_adjustment),
        ]).toEqual([sku, cents(variant.target)]);
        expect([sku, row.price_adjustment]).toEqual([sku, variant.adjustment]);
        // A price run does not decide which priced variant is on sale.
        expect([sku, row.is_active]).toEqual([sku, activeBefore.get(ref)]);
        expect([
          sku,
          sale?.sale_state,
          sale?.sale_amount,
          sale?.sale_rule_version,
        ]).toEqual([sku, 'PRICED', variant.target, ruleVersion]);
        expect([sku, sale?.sale_alt]).toEqual([sku, variant.alt]);
      }
    }
    return seen;
  };

  /** A dry run, then the apply that confirms it; both blocks. */
  const previewAndApply = async (version: number) => {
    const dry = await t.preview(version);
    const preview = previewOf(dry.result);
    // Said here, so a guard is not mistaken for a wrong price below.
    expect(preview.blocking).toBe(false);
    expect(preview.needs_accept).toEqual([]);
    const run = await t.newRun('APPLY', version, {
      confirm_digest: dry.digest,
    });
    const result = await t.execute(run);
    await t.db.finish(run, result);
    expect(result.error).toBeNull();
    expect(result.status).toBe('SUCCEEDED');
    return { preview, block: repriceOf(result) };
  };

  beforeAll(async () => {
    // A LIVE store: its product pages are public (T-I5).
    t = await openRepriceDb(NS, { storeStatus: 'LIVE' });
    statements = recordStatements(t.db.prisma);
    await t.addRuleSet(1, 'default');
    imported = await shopRows();
  });

  afterAll(async () => {
    if (!t) return;
    await t.cleanup();
  });

  it('the fixture imported the pilot as unpriced drafts', () => {
    expect(t.imported.error).toBeNull();
    expect(t.imported.status).toBe('SUCCEEDED');
    expect(imported.Product).toHaveLength(counts.models_with_product);
    for (const r of imported.Product) {
      const row = r.row as { status: string; base_price: unknown };
      expect([r.id, row.status, Number(row.base_price)]).toEqual([
        r.id,
        'DRAFT',
        0,
      ]);
    }
    expect(imported.ProductVariant.length).toBeGreaterThan(600);
  });

  it('T-D1: the first apply stores the prices of the expected file', async () => {
    statements.take();
    const { preview, block } = await previewAndApply(1);
    const sent = statements.take();

    expect(block.finished).toBe(true);
    expect(block.models.ERROR).toBe(0);
    expect(block.lock_timeouts).toBe(0);
    expect(block.rows_moved).toBe(0);
    expect(block.zero_guard).toBe(0);
    expect(block.changes).toEqual(preview.counts.variants);
    expect(await t.ruleSetStatus(1)).toBe('APPLIED');

    first = await t.snapshot();
    const seen = expectPilotPrices('default', first, 1);
    expect(seen.products).toBe(counts.models_with_product);
    // Every variant of an imported model was looked at, priced or hidden.
    expect(seen.priced + seen.hidden).toBe(imported.ProductVariant.length);
    expect(seen.priced).toBeGreaterThan(600);
    expect(seen.hidden).toBeGreaterThan(0);
    // First prices only: nothing had a sale price before this run.
    expect(block.changes.first_price).toBeGreaterThan(600);
    expect(block.changes.first_price).toBeLessThanOrEqual(
      counts.variants_priced,
    );
    expect(block.changes.up + block.changes.down + block.changes.same).toBe(0);

    // The model of the design's example, written out: 76 / 87 / 98.
    const example = loadPriceExpected().model_example;
    const product = first.products.find(
      (p) => p.external_ref === modelRef('roly', EXAMPLE),
    )!;
    expect(product.base_price).toBe(example.base_price);
    const absolute = new Set(
      product.variants
        .filter((v) => v.is_active)
        .map((v) => cents(product.base_price) + cents(v.price_adjustment)),
    );
    expect([...absolute].sort((a, b) => a - b)).toEqual(
      example.targets.map(cents),
    );

    // What the run sent to the shop: updates of two tables, nothing else.
    const writes = new Set(shopWritesOf(sent));
    expect([...writes].sort()).toEqual([
      'UPDATE Product',
      'UPDATE ProductVariant',
    ]);
    // And no write at all outside the shop's two tables and the app's own.
    const foreign = new Set<string>();
    for (const { query } of sent) {
      const table = writtenTable(query);
      if (
        table !== null &&
        table !== 'Product' &&
        table !== 'ProductVariant' &&
        !table.startsWith('Supplier')
      ) {
        foreign.add(table);
      }
    }
    expect([...foreign]).toEqual([]);
  });

  it('T-D1: nothing but the price columns of the shop rows changed', async () => {
    const after = await shopRows();
    // Texts, images, collection links, collections: not one row written
    // (the row version is part of the comparison).
    for (const table of NEVER_WRITTEN) {
      expect([table, JSON.stringify(after[table])]).toEqual([
        table,
        JSON.stringify(imported[table]),
      ]);
    }
    // Products and variants: the same rows, and outside the price columns
    // every value as the import wrote it.
    for (const table of ['Product', 'ProductVariant']) {
      expect([table, after[table].map((r) => r.id)]).toEqual([
        table,
        imported[table].map((r) => r.id),
      ]);
      const before = new Map(imported[table].map((r) => [r.id, r.row]));
      for (const r of after[table]) {
        expect([r.id, withoutPrice(table, r.row)]).toEqual([
          r.id,
          withoutPrice(table, before.get(r.id)),
        ]);
      }
    }
    // Named one by one, because these are the columns a price could be
    // mistaken for: none of them is ever written.
    const before = new Map(
      [...imported.Product, ...imported.ProductVariant].map((r) => [
        r.id,
        r.row as Record<string, unknown>,
      ]),
    );
    for (const r of [...after.Product, ...after.ProductVariant]) {
      const row = r.row as Record<string, unknown>;
      const was = before.get(r.id)!;
      expect([r.id, row.sku, row.compare_at_price]).toEqual([
        r.id,
        was.sku,
        was.compare_at_price,
      ]);
      if ('cost_price' in was) {
        expect([r.id, row.cost_price]).toEqual([r.id, was.cost_price]);
      }
    }
    // Drafts stay drafts: a price run publishes nothing.
    for (const r of after.Product) {
      expect([r.id, (r.row as { status: string }).status]).toEqual([
        r.id,
        'DRAFT',
      ]);
    }
    // No market price row was written for the store's products.
    const marketRows = await t.db.prisma.productMarketPrice.count({
      where: { product: { creator_id: t.db.creatorId } },
    });
    expect(marketRows).toBe(0);
  });

  it('T-I5: the public product payload shows the prices and no rule or cost key', async () => {
    // The owner publishes the example model.
    await t.db.prisma.product.updateMany({
      where: {
        creator_id: t.db.creatorId,
        external_ref: modelRef('roly', EXAMPLE),
      },
      data: { status: 'PUBLISHED' },
    });
    const product = await t.db.prisma.product.findFirstOrThrow({
      where: {
        creator_id: t.db.creatorId,
        external_ref: modelRef('roly', EXAMPLE),
      },
      select: {
        id: true,
        translations: {
          orderBy: { locale: 'asc' },
          select: { locale: true, slug: true },
        },
        variants: {
          where: { is_active: true },
          orderBy: { external_ref: 'asc' },
          select: { id: true, external_ref: true },
        },
      },
    });
    const text =
      product.translations.find((x) => x.locale === 'sv') ??
      product.translations[0];
    expect(text?.slug).toBeTruthy();

    // No markets app, no supplier port: the plain storefront of any store.
    const services = buildListingServices(t.db.prisma);
    const payload = (await services.storefront.getProduct(
      `${NS}-store`,
      text.slug,
      'sv',
    )) as unknown as {
      id: string;
      variants: { id: string; price: number }[];
    };
    expect(payload.id).toBe(product.id);

    // The listed price of every active variant is the expected sale price.
    const want = expectedPilotPrices('default', { include_outlet: false }).get(
      EXAMPLE,
    )!;
    const skuOf = new Map(
      product.variants.map((v) => [
        v.id,
        (v.external_ref ?? '').split(':').pop() ?? '',
      ]),
    );
    expect(payload.variants.length).toBe(product.variants.length);
    expect(payload.variants.length).toBeGreaterThan(0);
    for (const v of payload.variants) {
      const sku = skuOf.get(v.id) ?? '';
      const target = want.variants.get(sku)?.target ?? null;
      expect([sku, target !== null]).toEqual([sku, true]);
      expect([sku, Math.round(v.price * 100)]).toEqual([sku, cents(target!)]);
    }

    // Nothing of the rule, of the supplier base or of a cost is in it.
    const keys = jsonKeys(payload);
    expect(PRIVATE_KEYS.filter((k) => keys.has(k))).toEqual([]);
    const text2 = JSON.stringify(payload);
    for (const word of [
      'price_base_amount',
      'sale_base_amount',
      'cost_amount',
      'price_detail',
      'fx_rate',
      'multiplier',
    ]) {
      expect([word, text2.includes(word)]).toEqual([word, false]);
    }

    // The state every later test starts from.
    first = await t.snapshot();
  });

  it('T-D2: the same apply again writes nothing to the shop', async () => {
    const before = JSON.stringify(await shopRows());
    t.revalidation.calls = [];
    t.index.calls = [];
    statements.take();
    const { preview, block } = await previewAndApply(1);
    const sent = statements.take();

    expect(block.finished).toBe(true);
    expect(block.models.PRICE).toBe(0);
    expect(block.models.ERROR).toBe(0);
    expect(preview.counts.models.PRICE).toBe(0);
    for (const change of [
      'first_price',
      'up',
      'down',
      'held',
      'hidden',
      'unhidden',
    ] as const) {
      expect([change, block.changes[change]]).toEqual([change, 0]);
    }
    expect(block.changes.same).toBeGreaterThan(600);

    // Zero write statements to a shop table ...
    expect(shopWritesOf(sent)).toEqual([]);
    // ... so no row version and no `updated_at` moved,
    expect(JSON.stringify(await shopRows())).toBe(before);
    // nothing public changed: no index work, no storefront flush,
    expect(t.index.calls).toEqual([]);
    expect(t.revalidation.calls).toEqual([]);
    expect(block.revalidations).toBe(0);
    // and the prices are the ones of the first apply.
    const again = await t.snapshot();
    expect(again.products).toEqual(first.products);
    expect(again.ledger).toEqual(first.ledger);
    // The outcome marks are this run's own (a new run, not a resume): the
    // same apply again records no write (PHASE3-DESIGN 7.6: "UNCHANGED for
    // every model"; a model without any price stays UNPRICED). A model no
    // run priced keeps no mark.
    expect(again.models.map((m) => m.supplier_code)).toEqual(
      first.models.map((m) => m.supplier_code),
    );
    const wasMarked = new Map(
      first.models.map((m) => [m.supplier_code, m.price_action !== null]),
    );
    for (const m of again.models) {
      const allowed: (string | null)[] = wasMarked.get(m.supplier_code)
        ? ['UNCHANGED', 'UNPRICED']
        : [null];
      expect([m.supplier_code, allowed.includes(m.price_action)]).toEqual([
        m.supplier_code,
        true,
      ]);
    }
    expect(block.models.UNCHANGED).toBeGreaterThan(0);
  });

  it('T-D3: a rule change does what its preview counted', async () => {
    await t.addRuleSet(2, 'fx_1160');
    const before = JSON.stringify(await shopRows());

    // The preview alone writes nothing to the shop.
    statements.take();
    const dry = await t.preview(2);
    expect(shopWritesOf(statements.take())).toEqual([]);
    expect(JSON.stringify(await shopRows())).toBe(before);
    const preview = previewOf(dry.result);
    expect(preview.blocking).toBe(false);
    expect(preview.needs_accept).toEqual([]);
    expect(preview.counts.variants.up).toBeGreaterThan(600);
    expect(preview.counts.variants.down).toBe(0);
    expect(preview.counts.variants.first_price).toBe(0);
    expect(await t.ruleSetStatus(2)).toBe('DRAFT');

    const run = await t.newRun('APPLY', 2, { confirm_digest: dry.digest });
    const result = await t.execute(run);
    await t.db.finish(run, result);
    expect(result.error).toBeNull();
    expect(result.status).toBe('SUCCEEDED');
    const block = repriceOf(result);
    expect(block.finished).toBe(true);
    expect(block.models.ERROR).toBe(0);

    // Counted before, done after: variant by variant and model by model.
    expect(block.changes).toEqual(preview.counts.variants);
    for (const action of MODEL_PRICE_ACTIONS) {
      expect([action, block.models[action]]).toEqual([
        action,
        preview.counts.models[action],
      ]);
    }
    expect(await t.ruleSetStatus(2)).toBe('APPLIED');
    expect(await t.ruleSetStatus(1)).toBe('SUPERSEDED');

    // The prices of the new rate, from the expected file.
    const seen = expectPilotPrices('fx_1160', await t.snapshot(), 2);
    expect(seen.products).toBe(counts.models_with_product);
    expect(seen.priced).toBeGreaterThan(600);
    expect(block.changes.up).toBeGreaterThan(600);
    expect(block.changes.down).toBe(0);
  });

  it('T-D3: the old rules used again put every price back', async () => {
    // "Use again" saves the old rules as a new version; it is a normal run.
    await t.addRuleSet(3, 'default');
    const { preview, block } = await previewAndApply(3);
    expect(block.finished).toBe(true);
    expect(block.models.ERROR).toBe(0);
    expect(block.changes).toEqual(preview.counts.variants);
    expect(block.changes.down).toBeGreaterThan(600);
    expect(block.changes.up).toBe(0);
    expect(await t.ruleSetStatus(3)).toBe('APPLIED');
    expect(await t.ruleSetStatus(2)).toBe('SUPERSEDED');

    const back = await t.snapshot();
    // Every shop price, active flag and status as after the first apply.
    expect(back.products).toEqual(first.products);
    // The sale columns too; only the version that produced them is new.
    expect(back.ledger.map((v) => ({ ...v, sale_rule_version: null }))).toEqual(
      first.ledger.map((v) => ({ ...v, sale_rule_version: null })),
    );
    expectPilotPrices('default', back, 3);
  });

  it('no report or issue of these runs names a price, a rule or a cost', async () => {
    const runs = await t.db.prisma.supplierSyncRun.findMany({
      where: { connection_id: t.db.connectionId, kind: 'REPRICE' },
      orderBy: { created_at: 'asc' },
      select: {
        id: true,
        error: true,
        stats: true,
        cursor: true,
        progress: true,
        report: true,
      },
    });
    expect(runs.length).toBeGreaterThanOrEqual(8);
    const issues = await t.db.prisma.supplierSyncIssue.findMany({
      where: { run_id: { in: runs.map((r) => r.id) } },
      orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
      select: { code: true, supplier_ref: true, message: true },
    });
    // The private columns: never a key of what a run stored about itself.
    const forbidden = [
      'cost_amount',
      'cost_price',
      'base_amount',
      'price_base_amount',
      'sale_base_amount',
      'price_detail',
    ];
    const keys = jsonKeys(
      runs.map((r) => [r.stats, r.cursor, r.progress, r.report]),
    );
    expect(forbidden.filter((k) => keys.has(k))).toEqual([]);
    for (const i of issues) {
      // An issue text is a fixed sentence: it holds no digit run with a
      // decimal point (an amount) at all.
      expect([i.code, /\d+[.,]\d{2}\b/.test(i.message ?? '')]).toEqual([
        i.code,
        false,
      ]);
    }
    for (const r of runs) expect([r.id, r.error]).toEqual([r.id, null]);
  });
});
