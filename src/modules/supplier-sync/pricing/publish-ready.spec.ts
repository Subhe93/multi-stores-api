/*
 * T-U10 (plans/namez-business/PHASE3-DESIGN.md 14.1; the verification
 * PHASE2-DESIGN 8 hands to this phase): with real prices a ready model is
 * published by `when_ready`, an unpriced one is not.
 *
 * "Real" here means the answer of the bound price seam: the import's planner
 * is fed what `LedgerPriceResolver` returns for the ledger rows, not a
 * hand-built `ModelPrice`. The supplier amounts are the design's hand table
 * (14.3): 3.40 / 3.90 / 4.40 x 2 x 11.05, up to 1 kr = 76 / 87 / 98.
 */
import { Prisma } from '@prisma/client';
import {
  NO_MODEL_PRICE,
  type ModelPrice,
  type ModelPlan,
} from '../apply/apply.types';
import { CollectionRules } from '../apply/collection-rules';
import { ModelPlanner } from '../apply/model-planner';
import {
  executePlan,
  fourVariants,
  makeIndex,
  makeModel,
  makeSettings,
  planInput,
  type Rows,
} from '../apply/planner-fixtures.mockspec';
import { isReady, shouldPublish } from '../apply/readiness';
import { SCOPE } from '../apply/writer-fakes.mockspec';
import { LedgerPriceResolver } from './ledger-price.resolver';
import { fakePrisma, ruleSet, type Handlers } from './pricing-fakes.mockspec';

const D = (text: string | null) =>
  text === null ? null : new Prisma.Decimal(text);

const READ = 'read-1';
const CODE = 'CA6554';
/** The four item codes of the planner fixture (white / black, S / M). */
const SKUS = fourVariants().map((v) => v.supplier_sku);

/** One SupplierVariant row as the resolver's explicit select returns it. */
const ledgerVariant = (sku: string, base: string | null) => ({
  supplier_sku: sku,
  model_code: CODE,
  variant_id: null,
  state: 'ACTIVE',
  last_seen_run_id: READ,
  raw: { price_state: base === null ? 'empty' : 'ok' },
  sync_deactivated: null,
  price_base_amount: D(base),
  cost_amount: null,
  sale_amount: null,
  sale_base_amount: null,
  sale_state: null,
  sale_rule_version: null,
});

/** What the resolver reads: one model, its variants and (later) its product. */
interface World {
  bases: (string | null)[];
  applied: boolean;
  product: { id: string; base_price: string } | null;
}

function handlers(world: World): Handlers {
  return {
    'supplierPriceRuleSet.findFirst': () =>
      world.applied
        ? { version: 3, rules: ruleSet(), applied_run_id: 'reprice-1' }
        : null,
    'supplierSyncRun.findMany': () => [
      {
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
          },
        },
      },
      {
        id: 'reprice-1',
        options: {
          queued: {
            rule_set_version: 3,
            rule_set_fingerprint: 'f'.repeat(64),
            store_currency: 'SEK',
            ledger_run_id: READ,
            include_outlet: false,
            write_pause_ms: 50,
            shapes_source: 'documented',
            dry_run_id: null,
          },
        },
      },
    ],
    'supplierModel.findMany': () => [
      {
        supplier_code: CODE,
        origin: 'roly',
        product_id: world.product?.id ?? null,
        price_state: null,
        applied: null,
      },
    ],
    'supplierVariant.findMany': () =>
      SKUS.map((sku, i) => ledgerVariant(sku, world.bases[i])),
    'supplierPendingPrice.findMany': () => [],
    // An independent SEK store: the currency the set was applied in.
    'store.findUnique': () => ({ store_type: 'INDEPENDENT', currency: 'SEK' }),
    'platformConfig.findFirst': () => ({ default_currency: 'EUR' }),
    'product.findMany': () =>
      world.product
        ? [
            {
              id: world.product.id,
              base_price: new Prisma.Decimal(world.product.base_price),
            },
          ]
        : [],
  };
}

/** The seam's answer for the model, as the import asks for it. */
async function resolved(world: World): Promise<ModelPrice> {
  const db = fakePrisma(handlers(world));
  const out = await new LedgerPriceResolver(db.prisma).resolve(SCOPE, [
    { supplier_code: CODE, supplier_skus: SKUS },
  ]);
  return out.get(CODE) ?? NO_MODEL_PRICE;
}

const planner = new ModelPlanner(new CollectionRules());
const index = makeIndex({}, { 'brand:roly': 'col-roly' });
const whenReady = makeSettings({
  options: { publish: 'when_ready' },
  text_lang_is_primary: true,
});
const fresh = (): Rows => ({
  model: makeModel(),
  variants: fourVariants(),
  shop: null,
});

/** First import (a draft), then the next import with the seam asked again. */
async function importTwice(
  world: World,
  settings = whenReady,
): Promise<{ created: ModelPlan; rows: Rows; second: ModelPlan }> {
  const first = await resolved(world);
  const created = planner.plan(planInput(fresh(), settings, index, first));
  expect(created.action).toBe('CREATE');
  const rows = executePlan(fresh(), created, settings);
  // The ledger now points at the product; the seam prices against its base.
  world.product = { id: rows.shop!.id, base_price: rows.shop!.base_price };
  const again = await resolved(world);
  const second = planner.plan(planInput(rows, settings, index, again));
  return { created, rows, second };
}

describe('T-U10: publishing with the real price seam', () => {
  it('a priced, ready model: created as a draft with its prices, published by the next import', async () => {
    const world: World = {
      bases: ['3.40', '3.40', '3.90', '4.40'],
      applied: true,
      product: null,
    };
    const { created, rows, second } = await importTwice(world);

    // The create is still a draft, with the hand table's prices.
    expect(created.product!.create).toMatchObject({
      status: 'DRAFT',
      base_price: '76.00',
    });
    expect(created.publish).toBeUndefined();
    // By item code: the planner orders its creates by option, not by code.
    const bySku = new Map(
      created.variants.create.map((v) => [
        v.external_ref.split(':').pop()!,
        [v.is_active, v.price_adjustment],
      ]),
    );
    expect(SKUS.map((sku) => bySku.get(sku))).toEqual([
      [true, '0.00'],
      [true, '0.00'],
      [true, '11.00'],
      [true, '22.00'],
    ]);

    // The stored rows are ready by the rule of PHASE2-DESIGN 8 ...
    const ready = isReady({
      has_title: true,
      has_color_option: true,
      has_size_option: true,
      base_price: rows.shop!.base_price,
      variants: rows.shop!.variants.map((v) => ({
        is_active: v.is_active,
        price_adjustment: v.price_adjustment,
      })),
      text_lang_is_primary: true,
      translated: false,
    });
    expect(ready).toBe(true);
    expect(
      shouldPublish({
        publish: 'when_ready',
        ready,
        stored_status: 'DRAFT',
        applied_status: 'DRAFT',
        status_locked: false,
        archived: false,
      }),
    ).toBe(true);

    // ... and the planner publishes it, writing the status and nothing else.
    expect(second.publish).toBe(true);
    expect(second.product).toEqual({ set: { status: 'PUBLISHED' } });
    expect(second.variants.create).toEqual([]);

    // Once: the import after that changes nothing.
    const after = executePlan(rows, second, whenReady);
    expect(after.shop!.status).toBe('PUBLISHED');
    const third = planner.plan(
      planInput(after, whenReady, index, await resolved(world)),
    );
    expect(third).toMatchObject({ action: 'UNCHANGED', write: false });
    expect(third.publish).toBeUndefined();
  });

  it('a model with no supplier price is never published: no 0 kr product goes live', async () => {
    const world: World = {
      bases: [null, null, null, null],
      applied: true,
      product: null,
    };
    const first = await resolved(world);
    expect(first.priced).toBe(false);

    const { created, rows, second } = await importTwice(world);
    expect(created.product!.create).toMatchObject({
      status: 'DRAFT',
      base_price: '0',
    });
    expect(second.publish).toBeUndefined();
    expect(second.product).toBeUndefined();
    expect(rows.shop!.status).toBe('DRAFT');
  });

  it('prices exist but no rule set was applied: nothing is priced, nothing is published', async () => {
    const world: World = {
      bases: ['3.40', '3.40', '3.90', '4.40'],
      applied: false,
      product: null,
    };
    const { created, rows, second } = await importTwice(world);
    expect(created.product!.create).toMatchObject({
      status: 'DRAFT',
      base_price: '0',
    });
    expect(second.publish).toBeUndefined();
    expect(rows.shop!.status).toBe('DRAFT');
  });

  it('a priced model is not published when the run says `never`, nor when its text is not in the primary language', async () => {
    const bases = ['3.40', '3.40', '3.90', '4.40'];
    const never = makeSettings({ text_lang_is_primary: true });
    const a = await importTwice({ bases, applied: true, product: null }, never);
    expect(a.created.product!.create!.base_price).toBe('76.00');
    expect(a.second.publish).toBeUndefined();

    const foreign = makeSettings({ options: { publish: 'when_ready' } });
    const b = await importTwice(
      { bases, applied: true, product: null },
      foreign,
    );
    expect(b.created.product!.create!.base_price).toBe('76.00');
    expect(b.second.publish).toBeUndefined();
  });
});
