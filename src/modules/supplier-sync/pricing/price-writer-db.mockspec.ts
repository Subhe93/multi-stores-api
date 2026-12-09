/*
 * Fixture of the database-backed specs of the price writer
 * (reprice.manual / zero / hold / locks / budget .db.spec.ts; plans/
 * namez-business/PHASE3-DESIGN.md, tests T-D5 .. T-D8 and T-D10).
 *
 * Only ever used on a client opened by `openGuardedPrisma` (the throwaway
 * load-test database). It stands on the import writer's fixture
 * (apply/writer-db.mockspec.ts): a creator, a bystander store, a supplier
 * connection and ONE RUNNING run claimed by the spec. The price writer works
 * under that same run (the claim check does not look at the kind of a run),
 * so a connection never has two open runs.
 *
 * A "pass" is what the REPRICE executor does for one model, without the run
 * around it: the real ledger reader, the real shop price reader, the pure
 * planner and the real price writer. The executor itself is proven by its
 * own specs.
 *
 * INVENTED DATA: no amount here is a real supplier price. This file names
 * no private ledger column: the amounts are written through the seed helper
 * (testing/price-seed.mockspec.ts) and never read back by a spec.
 *
 * Sale prices of the default rule set (SEK = base x 2 x 11.05, up to 1 kr),
 * worked out by hand:
 *   3.40 -> 76   4.00 -> 89   4.20 -> 93   5.00 -> 111   5.10 -> 113
 *   6.00 -> 133  7.00 -> 155  8.00 -> 177  9.00 -> 199   10.00 -> 221
 */
import type { PrismaClient } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { AppliedState, WriteScope } from '../apply/apply.types';
import { ApplyTx } from '../apply/tx';
import { openWriterDb, type WriterDb } from '../apply/writer-db.mockspec';
import {
  addPilotRuleSet,
  removePilotPriceRows,
  setPilotBase,
} from '../testing/price-seed.mockspec';
import {
  LedgerPriceReader,
  LedgerPriceResolver,
  LedgerPriceWriter,
} from './ledger-price.resolver';
import { PrismaPendingPriceStore } from './pending.store';
import { priceModel } from './price-planner';
import { ModelPriceWriter } from './price-writer';
import { DEFAULT_RULE_SET, type SupplierPriceState } from './pricing.constants';
import type {
  ModelPricePlan,
  PriceWriteResult,
  RepriceFilter,
  RuleSet,
} from './pricing.types';
import { chooseRules, ruleSetFingerprint } from './rule-set';
import { PrismaShopPriceReader } from './shop-price.reader';

/** The store currency of every pass. */
export const CURRENCY = 'SEK';
/** `last_seen_run_id` the import writer's fixture gives its ledger rows. */
export const LEDGER_RUN = 'fetch-run';

/** Item code of the n-th variant of a seeded model (the fixture's naming). */
export const skuOf = (code: string, index: number): string =>
  `${code}-${String(index).padStart(4, '0')}`;

/** A copy of the default rule set a spec may change. */
export function defaultRules(
  change: (set: RuleSet) => void = () => undefined,
): RuleSet {
  const set = structuredClone(DEFAULT_RULE_SET) as RuleSet;
  change(set);
  return set;
}

/** The base of one seeded variant: an amount, or no price with a state word. */
export type BaseSeed =
  | string
  | { base: string | null; state: SupplierPriceState };

export interface PassOptions {
  rule_set?: RuleSet;
  /** Default 1. */
  version?: number;
  approve_held?: boolean;
}

export interface PassResult {
  plan: ModelPricePlan;
  /** Null: the plan had no write, the outcome was only marked. */
  result: PriceWriteResult | null;
}

export interface ShopSnapshot {
  product_id: string;
  status: string;
  base_price: string;
  /** By item code, ascending. */
  variants: {
    id: string;
    sku: string;
    price_adjustment: string;
    /** base_price + price_adjustment. */
    price: string;
    is_active: boolean;
  }[];
}

export interface SaleRow {
  supplier_sku: string;
  variant_id: string | null;
  sale_amount: string | null;
  sale_state: string | null;
  sale_rule_version: number | null;
  sale_alt: unknown;
  sync_deactivated: boolean | null;
}

export interface PriceDb {
  w: WriterDb;
  prisma: PrismaClient;
  scope: WriteScope;
  filter: RepriceFilter;
  ledger: LedgerPriceReader;
  shopReader: PrismaShopPriceReader;
  prices: ModelPriceWriter;
  pending: PrismaPendingPriceStore;
  /**
   * A model with one ledger variant per entry, imported once (a draft
   * product, every price zero), then the bases written onto the ledger.
   * Returns the product id.
   */
  seedPriced(code: string, bases: BaseSeed[]): Promise<string>;
  /** Moves the base of one ledger variant, as a later catalogue read would. */
  setBase(sku: string, base: BaseSeed): Promise<void>;
  /** Reads and plans one model; writes nothing. */
  plan(code: string, opts?: PassOptions): Promise<ModelPricePlan>;
  /** Plans one model and executes the plan (or marks its outcome). */
  pass(code: string, opts?: PassOptions): Promise<PassResult>;
  shop(code: string): Promise<ShopSnapshot>;
  sales(code: string): Promise<SaleRow[]>;
  model(code: string): Promise<{
    product_id: string | null;
    price_run_id: string | null;
    price_action: string | null;
    price_state: unknown;
    applied: unknown;
    applied_hash: string | null;
  }>;
  /** The pending list of the connection, by item code. Sale prices only. */
  pendingRows(): Promise<
    {
      supplier_sku: string;
      model_code: string;
      currency: string;
      old_amount: string;
      new_amount: string;
      change_pct: string;
      status: string;
      run_id: string | null;
    }[]
  >;
  /**
   * Records what the import last wrote for the product of a model (its
   * applied state), with the given status.
   */
  setApplied(code: string, applied: AppliedState, hash: string): Promise<void>;
  /**
   * An APPLIED rule set row of the version, and the settings on the run row
   * the import's price resolver reads (currency, the read it prices from).
   * At most one APPLIED row may exist per connection.
   */
  applyRuleSet(version: number, ruleSet: RuleSet): Promise<void>;
  /** A resolver with nothing cached. */
  resolver(): LedgerPriceResolver;
  cleanup(): Promise<void>;
}

export async function openPriceDb(ns: string): Promise<PriceDb> {
  const w = await openWriterDb(ns);
  const prisma = w.prisma;
  const scope = w.scope;
  const service = prisma as unknown as PrismaService;
  // Rows of this namespace a run that died before its cleanup left behind.
  await removePilotPriceRows(prisma, scope.store_id);

  const ledger = new LedgerPriceReader(service);
  const shopReader = new PrismaShopPriceReader(service);
  const prices = new ModelPriceWriter(
    service,
    new ApplyTx(service),
    new LedgerPriceWriter(),
  );
  const pending = new PrismaPendingPriceStore(service);
  const filter: RepriceFilter = {
    connection_id: scope.connection_id,
    store_id: scope.store_id,
    ledger_run_id: LEDGER_RUN,
    model_codes: null,
    origin: null,
    exclude_outlet: true,
  };

  const setBase: PriceDb['setBase'] = (sku, seed) =>
    setPilotBase(
      prisma,
      { connectionId: scope.connection_id },
      sku,
      typeof seed === 'string' ? { base: seed } : seed,
    );

  const seedPriced: PriceDb['seedPriced'] = async (code, bases) => {
    const plan = await w.seedModel(code, bases.length);
    const res = await w.writer.execute(scope, plan, null);
    if (!res.ok || !res.product_id) {
      throw new Error(`The import of the fixture model ${code} failed`);
    }
    for (let i = 0; i < bases.length; i += 1) {
      await setBase(skuOf(code, i), bases[i]);
    }
    return res.product_id;
  };

  const plan: PriceDb['plan'] = async (code, opts = {}) => {
    const [model] = await ledger.readModels(filter, [code]);
    if (!model) throw new Error(`No ledger model ${code}`);
    const batch = await shopReader.read(scope, [
      { supplier_code: code, product_id: model.product_id },
    ]);
    const ruleSet = opts.rule_set ?? defaultRules();
    const rules = chooseRules(ruleSet, CURRENCY, model.origin);
    if (!rules) throw new Error('The rule set has no rule for the currency');
    return priceModel({
      supplier_code: code,
      variants: model.variants,
      shop: batch.by_code.get(code) ?? null,
      rules,
      policy: ruleSet.policy,
      rule_version: opts.version ?? 1,
      state: model.state,
      applied_status: model.applied_status,
      approve_held: opts.approve_held ?? false,
    });
  };

  const pass: PriceDb['pass'] = async (code, opts = {}) => {
    const made = await plan(code, opts);
    if (!made.writes) {
      await prices.markOutcomes(scope, [
        { supplier_code: code, action: made.action },
      ]);
      return { plan: made, result: null };
    }
    const result = await prices.execute(scope, made, {
      currency: CURRENCY,
      rule_version: opts.version ?? 1,
    });
    return { plan: made, result };
  };

  const model: PriceDb['model'] = (code) =>
    prisma.supplierModel.findUniqueOrThrow({
      where: {
        connection_id_supplier_code: {
          connection_id: scope.connection_id,
          supplier_code: code,
        },
      },
      select: {
        product_id: true,
        price_run_id: true,
        price_action: true,
        price_state: true,
        applied: true,
        applied_hash: true,
      },
    });

  const shop: PriceDb['shop'] = async (code) => {
    const { product_id } = await model(code);
    if (!product_id) throw new Error(`The model ${code} has no product`);
    const p = await prisma.product.findUniqueOrThrow({
      where: { id: product_id },
      select: {
        status: true,
        base_price: true,
        variants: {
          orderBy: [{ external_ref: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            external_ref: true,
            price_adjustment: true,
            is_active: true,
          },
        },
      },
    });
    return {
      product_id,
      status: p.status,
      base_price: p.base_price.toFixed(2),
      variants: p.variants.map((v) => ({
        id: v.id,
        sku: (v.external_ref ?? '').replace(/^sup:[^:]+:variant:/, ''),
        price_adjustment: v.price_adjustment.toFixed(2),
        price: p.base_price.plus(v.price_adjustment).toFixed(2),
        is_active: v.is_active,
      })),
    };
  };

  const sales: PriceDb['sales'] = async (code) => {
    const rows = await prisma.supplierVariant.findMany({
      where: { connection_id: scope.connection_id, model_code: code },
      orderBy: { supplier_sku: 'asc' },
      select: {
        supplier_sku: true,
        variant_id: true,
        sale_amount: true,
        sale_state: true,
        sale_rule_version: true,
        sale_alt: true,
        sync_deactivated: true,
      },
    });
    return rows.map((r) => ({
      ...r,
      sale_amount: r.sale_amount === null ? null : r.sale_amount.toFixed(2),
    }));
  };

  const pendingRows: PriceDb['pendingRows'] = async () => {
    const rows = await prisma.supplierPendingPrice.findMany({
      where: { connection_id: scope.connection_id },
      orderBy: [{ supplier_sku: 'asc' }, { currency: 'asc' }],
      select: {
        supplier_sku: true,
        model_code: true,
        currency: true,
        old_amount: true,
        new_amount: true,
        change_pct: true,
        status: true,
        run_id: true,
      },
    });
    return rows.map((r) => ({
      ...r,
      old_amount: r.old_amount.toFixed(2),
      new_amount: r.new_amount.toFixed(2),
      change_pct: r.change_pct.toFixed(2),
    }));
  };

  const setApplied: PriceDb['setApplied'] = async (code, applied, hash) => {
    await prisma.supplierModel.update({
      where: {
        connection_id_supplier_code: {
          connection_id: scope.connection_id,
          supplier_code: code,
        },
      },
      data: { applied: applied as unknown as object, applied_hash: hash },
      select: { id: true },
    });
  };

  const applyRuleSet: PriceDb['applyRuleSet'] = async (version, ruleSet) => {
    const fingerprint = ruleSetFingerprint(ruleSet);
    await addPilotRuleSet(prisma, {
      storeId: scope.store_id,
      connectionId: scope.connection_id,
      version,
      status: 'APPLIED',
      ruleSet,
      fingerprint,
      appliedRunId: scope.run_id,
    });
    // One object both readers of a run's queued settings accept: the
    // import's (the read it prices from, the outlet choice) and the price
    // run's (the currency the applied prices are in).
    await prisma.supplierSyncRun.update({
      where: { id: scope.run_id },
      data: {
        options: {
          queued: {
            environment: 'production',
            brand: 'roly',
            include_outlet: false,
            source_langs: ['sv'],
            write_pause_ms: 0,
            ledger_run_id: LEDGER_RUN,
            rule_set_version: version,
            rule_set_fingerprint: fingerprint,
            store_currency: CURRENCY,
          },
        },
      },
      select: { id: true },
    });
  };

  const cleanup: PriceDb['cleanup'] = async () => {
    await removePilotPriceRows(prisma, scope.store_id);
    await w.cleanup();
    await w.close();
  };

  return {
    w,
    prisma,
    scope,
    filter,
    ledger,
    shopReader,
    prices,
    pending,
    seedPriced,
    setBase,
    plan,
    pass,
    shop,
    sales,
    model,
    pendingRows,
    setApplied,
    applyRuleSet,
    resolver: () => new LedgerPriceResolver(service),
    cleanup,
  };
}

/** The price a spec expects of each variant, by position. */
export const pricesOf = (shop: ShopSnapshot): string[] =>
  shop.variants.map((v) => v.price);

/** The issues of a plan as `CODE:ref:word`, sorted. Never an amount. */
export const issuesOf = (plan: ModelPricePlan): string[] =>
  plan.issues.map((i) => `${i.code}:${i.ref}:${i.word ?? ''}`).sort();
