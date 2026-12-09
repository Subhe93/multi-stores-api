import { randomUUID } from 'crypto';
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { subtractMoney } from '@multi-stores/core/supplier-price';
import { resolveStoreCurrency } from '../../../common/money/currency.util';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  PriceResolver,
  readApplied,
  type ModelPrice,
  type PriceRequest,
  type VariantPrice,
  type WriteScope,
} from '../apply/apply.types';
import {
  storedQueuedSettings,
  storedRepriceQueued,
} from '../supplier-sync.constants';
import { priceModel } from './price-planner';
import {
  PENDING_STATUSES,
  SALE_STATES,
  SUPPLIER_PRICE_STATES,
  type PendingStatus,
  type SaleState,
  type SupplierPriceState,
} from './pricing.constants';
import {
  ModelPricePreviewer,
  PriceLedgerReader,
  PriceLedgerWriter,
  readModelPriceState,
  ShopPriceReader,
  type LedgerPricedModel,
  type LedgerSaleWrite,
  type MarginVariantFacts,
  type ModelPreviewRequest,
  type ModelPricePlan,
  type PendingMark,
  type PendingWrite,
  type PricedVariantInput,
  type RepriceFilter,
  type RuleSet,
} from './pricing.types';
import { chooseRules, parseRuleSet } from './rule-set';

/*
 * The private side of the supplier ledger (plans/namez-business/
 * PHASE3-DESIGN.md, sections 3.4, 7.3 and 8.3).
 *
 * THE ONLY FILE that names the confidential price columns of the ledger:
 * the supplier base and the account's cost of a variant, the price detail,
 * the base a sale price was computed from, and the base of a pending
 * proposal. Those columns are left out of every read by default
 * (PRISMA_GLOBAL_OMIT); the selects below opt in explicitly. What is read
 * here lives in memory for one batch and is handed to the pure pricing
 * functions only: it never reaches a view, a report, an issue, a log line or
 * an error text. No error of this file carries a value.
 *
 * Four classes:
 *   - LedgerPriceResolver: the price seam of the import (PriceResolver);
 *   - LedgerPriceReader:   the batches of a REPRICE run (PriceLedgerReader);
 *   - LedgerPriceWriter:   the ledger writes of one model transaction
 *                          (PriceLedgerWriter);
 *   - LedgerModelPreviewer: before / after of one model for the price screen
 *                          (ModelPricePreviewer). A read.
 *
 * Shop tables: this file sends two reads to shop tables, both for the
 * resolver: `Product.id, base_price` bounded by the scope's creator, and,
 * only when a variant the sync switched off may come back, `id, product_id,
 * is_active, price_adjustment` of those variants, bounded by the product
 * ids of the first read.
 * Every write and every raw statement names the app's own tables only.
 */

// -- Texts -------------------------------------------------------------------

/** A sale price: two places, not negative. */
const SALE_TEXT = /^\d{1,10}\.\d{2}$/;
/** A supplier base: one to four places, not negative. */
const BASE_TEXT = /^\d{1,8}(?:\.\d{1,4})?$/;
/** A signed percentage with two places. */
const PCT_TEXT = /^-?\d{1,12}\.\d{2}$/;
const CURRENCY_TEXT = /^[A-Z]{3}$/;
/** SupplierPendingPrice.change_pct is Decimal(7,2). */
const PCT_LIMIT = 99_999.99;
/** Rows of one set-based statement (seven or eight parameters each). */
const VALUES_CHUNK = 2_000;

/** The ledger rejected a write of this file's own making (never row data). */
export class PriceLedgerError extends Error {
  constructor(readonly reason: string) {
    // A fixed word written by this file: never an amount, never a code.
    super(`The price ledger write cannot be executed (${reason})`);
    this.name = 'PriceLedgerError';
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** A supplier amount as the pricing functions take it: fixed four places. */
const baseText = (d: Prisma.Decimal | null | undefined): string | null =>
  d === null || d === undefined ? null : d.toFixed(4);
/** A sale price: fixed two places. */
const saleText = (d: Prisma.Decimal | null | undefined): string | null =>
  d === null || d === undefined ? null : d.toFixed(2);

const cents = (amount: string): bigint => {
  const m = /^(-?)(\d+)\.(\d{2})$/.exec(amount);
  if (!m) throw new PriceLedgerError('amount');
  const n = BigInt(m[2]) * 100n + BigInt(m[3]);
  return m[1] === '-' ? -n : n;
};
const isPositiveSale = (amount: string | null | undefined): amount is string =>
  typeof amount === 'string' && SALE_TEXT.test(amount) && cents(amount) > 0n;

const wholeOrNull = (v: unknown): number | null =>
  typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null;

// -- Reading the ledger -------------------------------------------------------

const MODEL_SELECT = {
  supplier_code: true,
  origin: true,
  product_id: true,
  price_state: true,
  applied: true,
} satisfies Prisma.SupplierModelSelect;

/** The explicit select is what opts in to the omitted columns. */
const VARIANT_SELECT = {
  supplier_sku: true,
  model_code: true,
  variant_id: true,
  state: true,
  last_seen_run_id: true,
  raw: true,
  sync_deactivated: true,
  price_base_amount: true,
  cost_amount: true,
  sale_amount: true,
  sale_base_amount: true,
  sale_state: true,
  sale_rule_version: true,
} satisfies Prisma.SupplierVariantSelect;

const VARIANT_DETAIL_SELECT = {
  ...VARIANT_SELECT,
  price_detail: true,
} satisfies Prisma.SupplierVariantSelect;

type ModelRow = Prisma.SupplierModelGetPayload<{ select: typeof MODEL_SELECT }>;
type VariantRow = Prisma.SupplierVariantGetPayload<{
  select: typeof VARIANT_SELECT;
}> & { price_detail?: unknown };

const PENDING_SELECT = {
  supplier_sku: true,
  status: true,
  base_amount: true,
} satisfies Prisma.SupplierPendingPriceSelect;

/** The read side both a client and a transaction offer. */
type LedgerDb = Pick<
  PrismaService,
  'supplierModel' | 'supplierVariant' | 'supplierPendingPrice'
>;

interface VariantFacts {
  connection_id: string;
  store_id: string;
  /**
   * The whole read the prices are made from: a row counts as offered only
   * when this run saw it last. Null (unknown): the ledger state alone decides.
   */
  ledger_run_id: string | null;
  exclude_outlet: boolean;
  /**
   * Currency of the pending rows to read. Null: the newest row of each item
   * code, whatever its currency (the REPRICE filter names none).
   */
  currency: string | null;
  /** Also read the price detail (the margin check of a REPRICE run). */
  detail: boolean;
}

function toVariantInput(
  row: VariantRow,
  facts: VariantFacts,
  pending: PendingMark | null,
): PricedVariantInput {
  const raw = isRecord(row.raw) ? row.raw : {};
  const seen =
    facts.ledger_run_id === null ||
    (row.last_seen_run_id !== null &&
      row.last_seen_run_id === facts.ledger_run_id);
  const outlet = facts.exclude_outlet && raw.outlet === true;
  const word = raw.price_state;
  return {
    supplier_sku: row.supplier_sku,
    variant_id: row.variant_id,
    base: baseText(row.price_base_amount),
    cost: baseText(row.cost_amount),
    price_state:
      typeof word === 'string' &&
      (SUPPLIER_PRICE_STATES as readonly string[]).includes(word)
        ? (word as SupplierPriceState)
        : null,
    wants_active: row.state === 'ACTIVE' && seen && !outlet,
    sync_deactivated: row.sync_deactivated === true,
    last: {
      sale_amount: saleText(row.sale_amount),
      sale_base: baseText(row.sale_base_amount),
      sale_state:
        row.sale_state !== null &&
        (SALE_STATES as readonly string[]).includes(row.sale_state)
          ? (row.sale_state as SaleState)
          : null,
      sale_rule_version: row.sale_rule_version,
      pending,
    },
  };
}

function toMarginFacts(row: VariantRow): MarginVariantFacts | null {
  const cost = baseText(row.cost_amount);
  if (cost === null) return null;
  const raw = isRecord(row.raw) ? row.raw : {};
  return {
    supplier_sku: row.supplier_sku,
    cost,
    detail: row.price_detail ?? null,
    pack_units: wholeOrNull(raw.pack_units),
    box_units: wholeOrNull(raw.box_units),
  };
}

/**
 * The variants and pending rows of the given models: two statements, or one
 * when no variant was ever priced (a pending row exists only for a variant
 * a REPRICE run held, and such a variant carries a sale state).
 */
async function assemble(
  db: LedgerDb,
  models: ModelRow[],
  facts: VariantFacts,
): Promise<{ models: LedgerPricedModel[]; statements: number }> {
  if (!models.length) return { models: [], statements: 0 };
  const codes = models.map((m) => m.supplier_code);
  const where = {
    connection_id: facts.connection_id,
    store_id: facts.store_id,
    model_code: { in: codes },
  };
  const orderBy = [
    { model_code: 'asc' as const },
    { supplier_sku: 'asc' as const },
  ];
  let statements = 1;
  const variants: VariantRow[] = facts.detail
    ? await db.supplierVariant.findMany({
        where,
        select: VARIANT_DETAIL_SELECT,
        orderBy,
      })
    : await db.supplierVariant.findMany({
        where,
        select: VARIANT_SELECT,
        orderBy,
      });

  const pending = new Map<string, PendingMark>();
  if (variants.some((v) => v.sale_state !== null)) {
    statements += 1;
    const rows = await db.supplierPendingPrice.findMany({
      where: {
        connection_id: facts.connection_id,
        model_code: { in: codes },
        ...(facts.currency === null ? {} : { currency: facts.currency }),
      },
      select: PENDING_SELECT,
      // Newest first: without a currency the newest row of an item code wins.
      orderBy: [{ updated_at: 'desc' }, { id: 'asc' }],
    });
    for (const r of rows) {
      if (pending.has(r.supplier_sku)) continue;
      if (!(PENDING_STATUSES as readonly string[]).includes(r.status)) continue;
      pending.set(r.supplier_sku, {
        status: r.status as PendingStatus,
        base: baseText(r.base_amount),
      });
    }
  }

  const byModel = new Map<string, VariantRow[]>();
  for (const v of variants) {
    const list = byModel.get(v.model_code);
    if (list) list.push(v);
    else byModel.set(v.model_code, [v]);
  }
  const out = models.map((m): LedgerPricedModel => {
    const rows = byModel.get(m.supplier_code) ?? [];
    return {
      supplier_code: m.supplier_code,
      origin: m.origin,
      product_id: m.product_id,
      state: readModelPriceState(m.price_state),
      applied_status: readApplied(m.applied)?.product?.status ?? null,
      variants: rows.map((v) =>
        toVariantInput(v, facts, pending.get(v.supplier_sku) ?? null),
      ),
      margin: facts.detail
        ? rows.flatMap((v) => {
            const margin = toMarginFacts(v);
            return margin ? [margin] : [];
          })
        : [],
    };
  });
  return { models: out, statements };
}

// -- The import's price seam --------------------------------------------------

/** What a run prices with; read once per run. */
interface ResolveContext {
  rule_set: RuleSet;
  version: number;
  currency: string;
  ledger_run_id: string | null;
  exclude_outlet: boolean;
}

const ZERO = '0.00';

/** The lowest of some sale prices (the list is not empty). */
function lowest(amounts: string[]): string {
  let best = amounts[0];
  for (const a of amounts) if (cents(a) < cents(best)) best = a;
  return best;
}

/**
 * The seam's answer for one model, from the plan the pure pricing function
 * made WITHOUT shop rows.
 *
 * `storedBase` null: the model has no product (a first import); the whole
 * answer comes from the plan. Otherwise the adjustments are taken against
 * the stored base price, because the import writes only the rows it creates:
 * the absolute price of a new variant is right at once, and the next REPRICE
 * re-bases the model when the new variant is the cheapest.
 *
 * A product whose stored base price is not above zero was never priced: its
 * new variants get adjustment 0 like their siblings (an absolute price of
 * zero keeps the model "not ready", so the import cannot publish it with a
 * zero "from" price); the first REPRICE prices the whole model.
 */
/** A stored shop variant the sync switched off, as the resolver reads it. */
interface StoredVariant {
  active: boolean;
  /** price_adjustment, two places. */
  adjustment: string;
}

function toModelPrice(
  plan: ModelPricePlan,
  inputs: PricedVariantInput[],
  storedBase: string | null,
  manual: boolean,
  storedRows: ReadonlyMap<string, StoredVariant> = new Map(),
): ModelPrice {
  const wants = new Map(inputs.map((v) => [v.supplier_sku, v.wants_active]));
  const offBySync = new Map(
    inputs.map((v) => [v.supplier_sku, v.sync_deactivated]),
  );
  /*
   * A variant row the sync switched off is switched on again by the import
   * WITHOUT a price write (the import writes an adjustment only for a row it
   * creates). It may come back only when its stored absolute price already
   * is the rule price; otherwise it stays off and the next REPRICE switches
   * it on with the right adjustment. Never a stale or zero price on a row
   * that comes back. A manual model is the owner's: left alone.
   */
  const staysOff = (v: ModelPricePlan['variants'][number]): boolean => {
    if (manual || v.variant_id === null) return false;
    const row = storedRows.get(v.variant_id);
    if (!row || row.active || offBySync.get(v.supplier_sku) !== true) {
      return false;
    }
    if (storedBase === null || !isPositiveSale(storedBase)) return true;
    return cents(storedBase) + cents(row.adjustment) !== cents(v.target!);
  };
  const targets = plan.variants.filter(
    (v) =>
      (v.state === 'PRICED' || v.state === 'HELD') && isPositiveSale(v.target),
  );
  // A manual model is left alone: none of its variants is hidden.
  const hideOf = (hide: boolean): boolean => !manual && hide === true;
  const variants = new Map<string, VariantPrice>();
  for (const v of plan.variants) {
    variants.set(v.supplier_sku, {
      price_adjustment: ZERO,
      hide: hideOf(v.hide),
    });
  }
  if (!targets.length) {
    return { priced: false, base_price: '0', variants };
  }

  let base: string;
  if (storedBase !== null && !isPositiveSale(storedBase)) {
    for (const v of targets) {
      if (staysOff(v)) {
        variants.set(v.supplier_sku, { price_adjustment: ZERO, hide: true });
      }
    }
  }
  if (storedBase === null) {
    const active = targets.filter(
      (v) => wants.get(v.supplier_sku) === true && !v.hide,
    );
    const own = lowest(
      (active.length ? active : targets).map((v) => v.target!),
    );
    base = isPositiveSale(plan.base_price) ? plan.base_price : own;
  } else if (isPositiveSale(storedBase)) {
    base = storedBase;
  } else {
    return { priced: true, base_price: '0', variants };
  }
  for (const v of targets) {
    variants.set(v.supplier_sku, {
      price_adjustment: subtractMoney(v.target!, base),
      hide: staysOff(v),
    });
  }
  return { priced: true, base_price: base, variants };
}

@Injectable()
export class LedgerPriceResolver extends PriceResolver {
  /** The context of the run being executed (a runner executes one at a time). */
  private cached: { run_id: string; context: ResolveContext | null } | null =
    null;

  constructor(private readonly prisma: PrismaService) {
    super();
  }

  /**
   * Sale prices of the models of one batch. With no applied rule set, with a
   * stored set that no longer validates, or with no rule for the store's
   * currency, the answer is an empty map: exactly what NoPriceResolver
   * gives, so nothing is priced until the owner applied a set.
   *
   * Statements per batch: the ledger models, their variants, the pending
   * rows (only when a variant was priced before) and the stored base price
   * of the products the ledger points at. The rule set and the run settings
   * are read once per run.
   */
  async resolve(
    scope: WriteScope,
    models: PriceRequest[],
  ): Promise<Map<string, ModelPrice>> {
    const out = new Map<string, ModelPrice>();
    const codes = [...new Set(models.map((m) => m.supplier_code))];
    if (!codes.length) return out;
    const ctx = await this.context(scope);
    if (!ctx) return out;

    const rows = await this.prisma.supplierModel.findMany({
      where: {
        connection_id: scope.connection_id,
        store_id: scope.store_id,
        supplier_code: { in: codes },
      },
      select: MODEL_SELECT,
      orderBy: { supplier_code: 'asc' },
    });
    const { models: ledger } = await assemble(this.prisma, rows, {
      connection_id: scope.connection_id,
      store_id: scope.store_id,
      ledger_run_id: ctx.ledger_run_id,
      exclude_outlet: ctx.exclude_outlet,
      currency: ctx.currency,
      detail: false,
    });

    const productIds = [
      ...new Set(
        ledger
          .map((m) => m.product_id)
          .filter((id): id is string => typeof id === 'string' && id !== ''),
      ),
    ];
    const stored = new Map<string, string>();
    if (productIds.length) {
      // Bounded by the run's creator: a row of another store is never read.
      const products = await this.prisma.product.findMany({
        where: { id: { in: productIds }, creator_id: scope.creator_id },
        select: { id: true, base_price: true },
      });
      for (const p of products) stored.set(p.id, p.base_price.toFixed(2));
    }

    // Rows the sync switched off that may come back (see toModelPrice). Read
    // only when there is one: the common batch costs no extra statement.
    const offIds = [
      ...new Set(
        ledger.flatMap((m) =>
          m.product_id && stored.has(m.product_id)
            ? m.variants
                .filter((v) => v.variant_id && v.sync_deactivated)
                .map((v) => v.variant_id as string)
            : [],
        ),
      ),
    ];
    const storedRows = new Map<
      string,
      StoredVariant & { product_id: string }
    >();
    if (offIds.length) {
      // Bounded by the products read under the run's creator above.
      const rows = await this.prisma.productVariant.findMany({
        where: { id: { in: offIds }, product_id: { in: [...stored.keys()] } },
        select: {
          id: true,
          product_id: true,
          is_active: true,
          price_adjustment: true,
        },
      });
      for (const r of rows) {
        storedRows.set(r.id, {
          product_id: r.product_id,
          active: r.is_active,
          adjustment: r.price_adjustment.toFixed(2),
        });
      }
    }

    for (const model of ledger) {
      const rules = chooseRules(ctx.rule_set, ctx.currency, model.origin);
      if (!rules) continue;
      const manual = !!model.state?.manual;
      const plan = priceModel({
        supplier_code: model.supplier_code,
        variants: model.variants,
        shop: null,
        rules,
        policy: ctx.rule_set.policy,
        rule_version: ctx.version,
        // The rule price of a NEW variant of a manual model is still wanted;
        // the mark only stops the hide rule (toModelPrice).
        state:
          manual && model.state
            ? { ...model.state, manual: null }
            : model.state,
        applied_status: model.applied_status,
        approve_held: false,
      });
      const storedBase = model.product_id
        ? (stored.get(model.product_id) ?? null)
        : null;
      const ownRows = new Map<string, StoredVariant>();
      for (const [id, r] of storedRows) {
        if (r.product_id === model.product_id) ownRows.set(id, r);
      }
      out.set(
        model.supplier_code,
        toModelPrice(plan, model.variants, storedBase, manual, ownRows),
      );
    }
    return out;
  }

  private async context(scope: WriteScope): Promise<ResolveContext | null> {
    if (this.cached?.run_id === scope.run_id) return this.cached.context;
    const context = await this.loadContext(scope);
    this.cached = { run_id: scope.run_id, context };
    return context;
  }

  private async loadContext(scope: WriteScope): Promise<ResolveContext | null> {
    // The APPLIED set, never a draft: a new variant is priced like its
    // siblings.
    const row = await this.prisma.supplierPriceRuleSet.findFirst({
      where: {
        connection_id: scope.connection_id,
        store_id: scope.store_id,
        status: 'APPLIED',
      },
      select: { version: true, rules: true, applied_run_id: true },
    });
    if (!row) return null;
    const ruleSet = parseRuleSet(row.rules);
    if (!ruleSet) return null;

    const runIds = [
      ...new Set(
        [scope.run_id, row.applied_run_id].filter(
          (id): id is string => typeof id === 'string' && id !== '',
        ),
      ),
    ];
    const runs = await this.prisma.supplierSyncRun.findMany({
      where: { id: { in: runIds }, connection_id: scope.connection_id },
      select: { id: true, options: true },
    });
    const own = runs.find((r) => r.id === scope.run_id);
    const queued = own ? storedQueuedSettings(own.options) : null;
    // The store prices in its currency of today. The applied prices were
    // made for the currency the apply ran with: when the store changed its
    // currency since, nothing is priced (an amount of one currency is never
    // written into a store of another; the REPRICE run refuses it as well).
    const currency = await this.storeCurrency(scope.store_id);
    if (!CURRENCY_TEXT.test(currency)) return null;
    const appliedRun = runs.find((r) => r.id === row.applied_run_id);
    const appliedCurrency = appliedRun
      ? storedRepriceQueued(appliedRun.options)?.store_currency
      : undefined;
    if (typeof appliedCurrency === 'string' && appliedCurrency !== currency) {
      return null;
    }
    return {
      rule_set: ruleSet,
      version: row.version,
      currency,
      // A run that is its own read names no other.
      ledger_run_id: queued ? (queued.ledger_run_id ?? scope.run_id) : null,
      exclude_outlet: queued ? !queued.include_outlet : false,
    };
  }

  private async storeCurrency(storeId: string): Promise<string> {
    const [store, platform] = await Promise.all([
      this.prisma.store.findUnique({
        where: { id: storeId },
        select: { store_type: true, currency: true },
      }),
      this.prisma.platformConfig.findFirst({
        select: { default_currency: true },
      }),
    ]);
    return resolveStoreCurrency(store, platform?.default_currency);
  }
}

// -- The batches of a REPRICE run ---------------------------------------------

function selectionWhere(filter: RepriceFilter): Prisma.SupplierModelWhereInput {
  return {
    connection_id: filter.connection_id,
    store_id: filter.store_id,
    product_id: { not: null },
    ...(filter.model_codes
      ? { supplier_code: { in: filter.model_codes } }
      : {}),
    ...(filter.origin ? { origin: filter.origin } : {}),
  };
}

@Injectable()
export class LedgerPriceReader extends PriceLedgerReader {
  constructor(private readonly prisma: PrismaService) {
    super();
  }

  /** Three statements: the models, their variants, the pending rows. */
  async nextBatch(
    filter: RepriceFilter,
    afterCode: string | null,
    limit: number,
  ): Promise<LedgerPricedModel[]> {
    const take = Math.max(1, Math.floor(limit));
    const where = selectionWhere(filter);
    const rows = await this.prisma.supplierModel.findMany({
      where:
        afterCode === null
          ? where
          : { AND: [where, { supplier_code: { gt: afterCode } }] },
      select: MODEL_SELECT,
      orderBy: { supplier_code: 'asc' },
      take,
    });
    return (await assemble(this.prisma, rows, factsOf(filter))).models;
  }

  countModels(filter: RepriceFilter): Promise<number> {
    return this.prisma.supplierModel.count({ where: selectionWhere(filter) });
  }

  async readModels(
    filter: RepriceFilter,
    supplierCodes: string[],
  ): Promise<LedgerPricedModel[]> {
    const codes = [...new Set(supplierCodes)];
    if (!codes.length) return [];
    const rows = await this.prisma.supplierModel.findMany({
      where: {
        connection_id: filter.connection_id,
        store_id: filter.store_id,
        supplier_code: { in: codes },
      },
      select: MODEL_SELECT,
      orderBy: { supplier_code: 'asc' },
    });
    return (await assemble(this.prisma, rows, factsOf(filter))).models;
  }
}

function factsOf(filter: RepriceFilter): VariantFacts {
  return {
    connection_id: filter.connection_id,
    store_id: filter.store_id,
    ledger_run_id: filter.ledger_run_id,
    exclude_outlet: filter.exclude_outlet,
    currency: null,
    detail: true,
  };
}

// -- The ledger writes of one model transaction -------------------------------

function checkSale(row: LedgerSaleWrite): void {
  if (!row.supplier_sku) throw new PriceLedgerError('item_code');
  if (row.sale_amount !== null && !SALE_TEXT.test(row.sale_amount)) {
    throw new PriceLedgerError('amount');
  }
  if (row.sale_base !== null && !BASE_TEXT.test(row.sale_base)) {
    throw new PriceLedgerError('amount');
  }
  if (!(SALE_STATES as readonly string[]).includes(row.sale_state)) {
    throw new PriceLedgerError('state');
  }
  if (
    row.sale_rule_version !== null &&
    (!Number.isSafeInteger(row.sale_rule_version) || row.sale_rule_version <= 0)
  ) {
    throw new PriceLedgerError('rule_version');
  }
  // A variant that counts as priced has a price above zero, always.
  if (
    (row.sale_state === 'PRICED' || row.sale_state === 'HELD') &&
    !isPositiveSale(row.sale_amount)
  ) {
    throw new PriceLedgerError('priced_without_amount');
  }
  if (row.sale_alt !== null) {
    for (const [currency, amount] of Object.entries(row.sale_alt)) {
      if (!CURRENCY_TEXT.test(currency) || !isPositiveSale(amount)) {
        throw new PriceLedgerError('alt_amount');
      }
    }
  }
}

/** A percentage that fits the column; a larger one is stored at the limit. */
function cappedPct(pct: string): string {
  if (!PCT_TEXT.test(pct)) throw new PriceLedgerError('percentage');
  const n = Number(pct);
  if (n > PCT_LIMIT) return PCT_LIMIT.toFixed(2);
  if (n < -PCT_LIMIT) return (-PCT_LIMIT).toFixed(2);
  return pct;
}

function distinctSkus(skus: string[], what: string): void {
  if (new Set(skus).size !== skus.length) throw new PriceLedgerError(what);
}

@Injectable()
export class LedgerPriceWriter extends PriceLedgerWriter {
  async recordSales(
    tx: Prisma.TransactionClient,
    scope: WriteScope,
    rows: LedgerSaleWrite[],
  ): Promise<number> {
    if (!rows.length) return 0;
    rows.forEach(checkSale);
    distinctSkus(
      rows.map((r) => r.supplier_sku),
      'item_code_twice',
    );
    const now = new Date();
    let touched = 0;
    for (let i = 0; i < rows.length; i += VALUES_CHUNK) {
      // The amounts travel as text and are cast in the statement: no number
      // type ever holds money.
      const values = rows
        .slice(i, i + VALUES_CHUNK)
        .map(
          (r) =>
            Prisma.sql`(${r.supplier_sku}::text, ${r.sale_amount}::text::numeric(12,2), ${r.sale_base}::text::numeric(12,4), ${r.sale_rule_version}::int, ${r.sale_state}::text, ${
              r.sale_alt === null || !Object.keys(r.sale_alt).length
                ? null
                : JSON.stringify(r.sale_alt)
            }::jsonb, ${r.sync_deactivated}::boolean)`,
        );
      // One set-based statement on the app's own table, bounded by the
      // run's connection and store.
      touched += await tx.$executeRaw`
        UPDATE "SupplierVariant" AS v
        SET "sale_amount" = d."sale_amount",
            "sale_base_amount" = d."sale_base",
            "sale_rule_version" = d."sale_rule_version",
            "sale_state" = d."sale_state",
            "sale_alt" = d."sale_alt",
            "sync_deactivated" = COALESCE(d."sync_deactivated", v."sync_deactivated"),
            "sale_at" = ${now},
            "updated_at" = ${now}
        FROM (VALUES ${Prisma.join(values)})
          AS d("supplier_sku", "sale_amount", "sale_base", "sale_rule_version", "sale_state", "sale_alt", "sync_deactivated")
        WHERE v."connection_id" = ${scope.connection_id}
          AND v."store_id" = ${scope.store_id}
          AND v."supplier_sku" = d."supplier_sku"`;
    }
    return touched;
  }

  /**
   * The supplier base of a proposal is taken from the variant's OWN ledger
   * row inside the statement, not from `PendingWrite.base`: a plan carries
   * no supplier amount for a held variant, and only one run of a connection
   * is active, so the ledger base at the write is the base the proposal was
   * computed from. A variant without a ledger base gets no row.
   */
  async upsertPending(
    tx: Prisma.TransactionClient,
    scope: WriteScope,
    rows: PendingWrite[],
  ): Promise<number> {
    if (!rows.length) return 0;
    for (const r of rows) {
      if (!r.supplier_sku || !r.model_code) {
        throw new PriceLedgerError('item_code');
      }
      if (!CURRENCY_TEXT.test(r.currency)) {
        throw new PriceLedgerError('currency');
      }
      if (
        !isPositiveSale(r.proposal.old_amount) ||
        !isPositiveSale(r.proposal.new_amount)
      ) {
        throw new PriceLedgerError('amount');
      }
    }
    distinctSkus(
      rows.map((r) => `${r.supplier_sku}\u0000${r.currency}`),
      'item_code_twice',
    );
    // Prisma stores a DateTime as UTC in a column without a time zone.
    const now = Prisma.sql`(${new Date().toISOString()}::timestamptz AT TIME ZONE 'UTC')`;
    let touched = 0;
    for (let i = 0; i < rows.length; i += VALUES_CHUNK) {
      const values = rows
        .slice(i, i + VALUES_CHUNK)
        .map(
          (r) =>
            Prisma.sql`(${randomUUID()}::text, ${r.supplier_sku}::text, ${r.model_code}::text, ${r.currency}::text, ${r.proposal.old_amount}::text::numeric(12,2), ${r.proposal.new_amount}::text::numeric(12,2), ${cappedPct(r.proposal.change_pct)}::text::numeric(7,2))`,
        );
      // One row per item code and currency, updated in place. A decision
      // the owner made for the SAME base stands; a proposal that is already
      // stored as it is, is not rewritten (its place in the list stays).
      touched += await tx.$executeRaw`
        INSERT INTO "SupplierPendingPrice" AS p
          ("id", "connection_id", "store_id", "supplier_sku", "model_code", "currency",
           "old_amount", "new_amount", "change_pct", "base_amount", "status", "run_id",
           "created_at", "updated_at")
        SELECT d."id", ${scope.connection_id}::text, ${scope.store_id}::text,
               d."supplier_sku", d."model_code", d."currency",
               d."old_amount", d."new_amount", d."change_pct", v."price_base_amount",
               'PENDING', ${scope.run_id}::text, ${now}, ${now}
        FROM (VALUES ${Prisma.join(values)})
          AS d("id", "supplier_sku", "model_code", "currency", "old_amount", "new_amount", "change_pct")
        JOIN "SupplierVariant" AS v
          ON v."connection_id" = ${scope.connection_id}
         AND v."store_id" = ${scope.store_id}
         AND v."supplier_sku" = d."supplier_sku"
        WHERE v."price_base_amount" IS NOT NULL
        ON CONFLICT ("connection_id", "supplier_sku", "currency") DO UPDATE
        SET "model_code" = EXCLUDED."model_code",
            "old_amount" = EXCLUDED."old_amount",
            "new_amount" = EXCLUDED."new_amount",
            "change_pct" = EXCLUDED."change_pct",
            "base_amount" = EXCLUDED."base_amount",
            "status" = 'PENDING',
            "run_id" = EXCLUDED."run_id",
            "decided_by" = NULL,
            "decided_at" = NULL,
            "updated_at" = EXCLUDED."updated_at"
        WHERE NOT (p."status" IN ('APPROVED', 'REJECTED')
                   AND p."base_amount" = EXCLUDED."base_amount")
          AND NOT (p."status" = 'PENDING'
                   AND p."base_amount" = EXCLUDED."base_amount"
                   AND p."old_amount" = EXCLUDED."old_amount"
                   AND p."new_amount" = EXCLUDED."new_amount")`;
    }
    return touched;
  }

  async settlePending(
    tx: Prisma.TransactionClient,
    scope: WriteScope,
    currency: string,
    applied: string[],
    superseded: string[],
  ): Promise<number> {
    if (!CURRENCY_TEXT.test(currency)) throw new PriceLedgerError('currency');
    const appliedSkus = [...new Set(applied)];
    const supersededSkus = [...new Set(superseded)];
    if (!appliedSkus.length && !supersededSkus.length) return 0;
    const now = new Date();
    // An item code that is in neither list matches nothing.
    const isApplied = appliedSkus.length
      ? Prisma.sql`(p."status" = 'APPROVED' AND p."supplier_sku" IN (${Prisma.join(appliedSkus)}))`
      : Prisma.sql`FALSE`;
    const isSuperseded = supersededSkus.length
      ? Prisma.sql`(p."status" = 'PENDING' AND p."supplier_sku" IN (${Prisma.join(supersededSkus)}))`
      : Prisma.sql`FALSE`;
    // One statement on the app's own table. An approved row whose price was
    // written is APPLIED; a waiting row whose change went away is
    // SUPERSEDED. The approved case is tested first.
    return tx.$executeRaw`
      UPDATE "SupplierPendingPrice" AS p
      SET "status" = CASE WHEN ${isApplied} THEN 'APPLIED' ELSE 'SUPERSEDED' END,
          "updated_at" = ${now}
      WHERE p."connection_id" = ${scope.connection_id}
        AND p."store_id" = ${scope.store_id}
        AND p."currency" = ${currency}
        AND (${isApplied} OR ${isSuperseded})`;
  }
}

// -- Before / after of one model (the price screen) ---------------------------

@Injectable()
export class LedgerModelPreviewer extends ModelPricePreviewer {
  constructor(
    private readonly prisma: PrismaService,
    private readonly shop: ShopPriceReader,
  ) {
    super();
  }

  /**
   * A read: the plan of one model with the given rule set, from the rows as
   * they are now. Nothing is written. The caller maps the plan to a view of
   * sale prices and states; the plan itself must not leave the API.
   */
  async previewModel(
    request: ModelPreviewRequest,
  ): Promise<ModelPricePlan | null> {
    const connection = await this.prisma.supplierConnection.findFirst({
      where: { id: request.connection_id, store_id: request.store_id },
      select: { connector_key: true },
    });
    if (!connection) return null;
    const rows = await this.prisma.supplierModel.findMany({
      where: {
        connection_id: request.connection_id,
        store_id: request.store_id,
        supplier_code: request.supplier_code,
      },
      select: MODEL_SELECT,
      take: 1,
    });
    const { models } = await assemble(this.prisma, rows, {
      connection_id: request.connection_id,
      store_id: request.store_id,
      ledger_run_id: request.ledger_run_id,
      exclude_outlet: request.exclude_outlet,
      currency: request.store_currency,
      detail: false,
    });
    const model = models[0];
    if (!model) return null;
    const rules = chooseRules(
      request.rule_set,
      request.store_currency,
      model.origin,
    );
    if (!rules) return null;

    // The shop rows are read under the store's creator, like a run reads them.
    const scope: WriteScope = {
      run_id: '',
      owner: '',
      connection_id: request.connection_id,
      connector_key: connection.connector_key,
      store_id: request.store_id,
      creator_id: request.creator_id,
      primary_locale: '',
    };
    const shop = model.product_id
      ? ((
          await this.shop.read(scope, [
            {
              supplier_code: model.supplier_code,
              product_id: model.product_id,
            },
          ])
        ).by_code.get(model.supplier_code) ?? null)
      : null;
    return priceModel({
      supplier_code: model.supplier_code,
      variants: model.variants,
      shop,
      rules,
      policy: request.rule_set.policy,
      rule_version: request.rule_version,
      state: model.state,
      applied_status: model.applied_status,
      approve_held: false,
    });
  }
}
