import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  ApplyRunLostError,
  ApplyTxRunner,
  readApplied,
  type WriteScope,
} from '../apply/apply.types';
import { appliedHash } from '../apply/hash';
import { isLockWaitError } from '../apply/tx';
import { pgSafeJson } from '../connectors/normalize.util';
import {
  MODEL_PRICE_ACTIONS,
  PRICE_ACTIONS,
  REPRICE_STATEMENT_CAP,
  type PriceAction,
} from './pricing.constants';
import {
  EMPTY_MODEL_PRICE_STATE,
  PriceLedgerWriter,
  PriceWriter,
  readModelPriceState,
  type LedgerSaleWrite,
  type ModelPricePlan,
  type ModelPriceState,
  type PendingWrite,
  type PriceWriteContext,
  type PriceWriteResult,
} from './pricing.types';

/*
 * Executes the price plan of one model (plans/namez-business/
 * PHASE3-DESIGN.md, sections 6, 7.2 and 7.4). The only code that writes a
 * sale price.
 *
 * One model = one transaction (through ApplyTxRunner: local lock and
 * statement timeouts, claim check): the shop rows, the ledger rows of the
 * variants, the pending rows and the ledger row of the model. So there is no
 * state in which a price was written and not recorded. Nothing is retried
 * here; a failure is an outcome and has written nothing.
 *
 * What this file writes to a shop table, and nothing else:
 *   - `Product.base_price`, and `Product.status` PUBLISHED -> DRAFT (the
 *     zero guard), by one `updateMany` bounded by the product id AND the
 *     creator of the run's store;
 *   - `ProductVariant.price_adjustment`, one `updateMany` per distinct new
 *     value, and `ProductVariant.is_active`, at most two `updateMany`; each
 *     bounded by the product id of this model.
 * Every one of them is bound to the values the plan was read from (the
 * product's `base_price`, each variant's old `price_adjustment` and
 * `is_active`) and must touch exactly the planned number of rows. A
 * mismatch means the owner saved the product between the read and the
 * write: the transaction is rolled back and the outcome is `rows_moved`,
 * so an owner's price is never overwritten unseen.
 *
 * The confidential ledger columns are written through PriceLedgerWriter
 * only; this file names none of them. The only raw statement here names the
 * app's own model table. No error of this file carries a value.
 */

/** The plan cannot be executed as it stands (a bug upstream, not bad data). */
export class PricePlanError extends Error {
  constructor(readonly reason: string) {
    // A fixed word written by this file: never row data.
    super(`The price plan cannot be executed (${reason})`);
    this.name = 'PricePlanError';
  }
}

/** A row count differs from the plan: nothing is kept of the transaction. */
class RowsMovedError extends Error {
  constructor() {
    super('A row changed since the plan was made');
    this.name = 'RowsMovedError';
  }
}

/** Decimal(10,2): at most eight digits before the point. */
const AMOUNT = /^\d{1,8}\.\d{2}$/;
const ADJUSTMENT = /^-?\d{1,8}\.\d{2}$/;
const CURRENCY = /^[A-Z]{3}$/;
const MARK_CHUNK = 5_000;

const json = (v: unknown): Prisma.InputJsonValue =>
  pgSafeJson(v) as Prisma.InputJsonValue;

/** A two-place amount in 1/100. The text was checked before. */
function minor(amount: string): bigint {
  const negative = amount.startsWith('-');
  const [int, frac] = (negative ? amount.slice(1) : amount).split('.');
  const n = BigInt(int) * 100n + BigInt(frac);
  return negative ? -n : n;
}

interface Counter {
  n: number;
}

/**
 * The transaction client with every statement counted: a call of a model
 * method or of a raw method is one statement, also when a port that takes
 * the client makes it.
 */
function counted(
  tx: Prisma.TransactionClient,
  counter: Counter,
): Prisma.TransactionClient {
  const delegates = new Map<PropertyKey, unknown>();
  const wrapFn =
    (owner: object, fn: (...a: unknown[]) => unknown) =>
    (...args: unknown[]): unknown => {
      counter.n += 1;
      return fn.apply(owner, args);
    };
  return new Proxy(tx, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop);
      if (typeof prop === 'symbol') return value;
      if (typeof value === 'function') {
        return prop.startsWith('$')
          ? wrapFn(target, value as (...a: unknown[]) => unknown)
          : value;
      }
      if (typeof value !== 'object' || value === null) return value;
      const known = delegates.get(prop);
      if (known) return known;
      const delegate = new Proxy(value, {
        get(d, method) {
          const m: unknown = Reflect.get(d, method);
          return typeof m === 'function' && typeof method === 'string'
            ? wrapFn(d, m as (...a: unknown[]) => unknown)
            : m;
        },
      });
      delegates.set(prop, delegate);
      return delegate;
    },
  });
}

/** A short name of a failure: class and code, never a message. */
function errorName(err: unknown): string {
  let name = 'UnknownError';
  if (err instanceof PricePlanError) {
    name = `${err.name}:${err.reason}`;
  } else if (err instanceof Prisma.PrismaClientKnownRequestError) {
    name = `${err.name}:${err.code}`;
  } else if (
    err instanceof Error &&
    typeof (err as { reason?: unknown }).reason === 'string'
  ) {
    // An error of the ledger port: its reason is a fixed word.
    name = `${err.name}:${(err as { reason?: unknown }).reason as string}`;
  } else if (err instanceof Error) {
    name = err.name || err.constructor.name;
  }
  return name.replace(/[^A-Za-z0-9_:.]/g, '').slice(0, 80) || 'UnknownError';
}

/** The statements of one plan, worked out before a transaction is opened. */
interface WriteSet {
  product_id: string | null;
  /** Any statement on a shop table. */
  shop: boolean;
  base_price: string | null;
  /** Product.base_price the plan was read from. */
  base_price_before: string | null;
  zero_guard: boolean;
  /** One entry per distinct pair of old and new adjustment. */
  levels: { before: string; price_adjustment: string; ids: string[] }[];
  activate: string[];
  deactivate: string[];
  sales: LedgerSaleWrite[];
  held: PendingWrite[];
  settle: { applied: string[]; superseded: string[] };
  manual: boolean;
  /** Statements the transaction sends, without the preamble. */
  statements: number;
}

/** What a plan may ask for; throws PricePlanError, never names a value. */
function prepare(plan: ModelPricePlan, ctx: PriceWriteContext): WriteSet {
  if (!plan.writes) throw new PricePlanError('not_writable');
  if (!(MODEL_PRICE_ACTIONS as readonly string[]).includes(plan.action)) {
    throw new PricePlanError('action');
  }
  if (!CURRENCY.test(ctx.currency)) throw new PricePlanError('currency');
  if (!Number.isSafeInteger(ctx.rule_version) || ctx.rule_version <= 0) {
    throw new PricePlanError('rule_version');
  }

  let basePrice: string | null = null;
  if (plan.base_price_changed) {
    // Never a new zero price: the base price a plan writes is above zero.
    if (
      plan.base_price === null ||
      !AMOUNT.test(plan.base_price) ||
      minor(plan.base_price) <= 0n
    ) {
      throw new PricePlanError('amount');
    }
    basePrice = plan.base_price;
  }
  const baseAfter =
    plan.base_price !== null && AMOUNT.test(plan.base_price)
      ? minor(plan.base_price)
      : null;

  const skus = new Set<string>();
  const variantIds = new Set<string>();
  const byAdjustment = new Map<
    string,
    { before: string; price_adjustment: string; ids: string[] }
  >();
  const addLevel = (id: string, before: string, after: string): void => {
    const key = `${before}|${after}`;
    const level = byAdjustment.get(key);
    if (level) level.ids.push(id);
    else byAdjustment.set(key, { before, price_adjustment: after, ids: [id] });
  };
  const activate: string[] = [];
  const deactivate: string[] = [];
  const sales: LedgerSaleWrite[] = [];
  const held: PendingWrite[] = [];
  const applied: string[] = [];
  const superseded: string[] = [];
  let manual = false;

  for (const v of plan.variants) {
    if (!v.supplier_sku || skus.has(v.supplier_sku)) {
      throw new PricePlanError('item_code');
    }
    skus.add(v.supplier_sku);
    if (v.state === 'MANUAL') manual = true;

    const priced = v.state === 'PRICED' || v.state === 'HELD';
    if (priced) {
      // A variant that counts as priced has a price above zero, always.
      if (
        v.target === null ||
        !AMOUNT.test(v.target) ||
        minor(v.target) <= 0n
      ) {
        throw new PricePlanError('target');
      }
    } else if (v.target !== null) {
      throw new PricePlanError('target_without_price');
    }

    const shopWrite = v.price_adjustment !== null || v.set_active !== null;
    if (shopWrite) {
      if (!v.variant_id) throw new PricePlanError('write_without_variant');
      if (variantIds.has(v.variant_id)) {
        throw new PricePlanError('variant_twice');
      }
      variantIds.add(v.variant_id);
    }
    if (v.price_adjustment !== null) {
      if (!ADJUSTMENT.test(v.price_adjustment)) {
        throw new PricePlanError('amount');
      }
      // The pair the shop reads a price from must give the planned price.
      if (priced) {
        if (
          baseAfter === null ||
          baseAfter + minor(v.price_adjustment) !== minor(v.target as string)
        ) {
          throw new PricePlanError('adjustment_mismatch');
        }
      }
      // The value the plan was read from: the write is bound to it.
      if (
        v.adjustment_before === null ||
        !ADJUSTMENT.test(v.adjustment_before)
      ) {
        throw new PricePlanError('snapshot');
      }
      addLevel(v.variant_id as string, v.adjustment_before, v.price_adjustment);
    }
    if (v.set_active === true) {
      // An unpriced variant is never switched on.
      if (!priced) throw new PricePlanError('activate_unpriced');
      // A switch is planned only from the opposite flag.
      if (v.active_before !== false) throw new PricePlanError('snapshot');
      activate.push(v.variant_id as string);
    } else if (v.set_active === false) {
      if (v.active_before !== true) throw new PricePlanError('snapshot');
      deactivate.push(v.variant_id as string);
    }

    if (v.ledger !== null) {
      if (v.ledger.supplier_sku !== v.supplier_sku) {
        throw new PricePlanError('ledger_item_code');
      }
      if (v.ledger.sale_state !== v.state) {
        throw new PricePlanError('ledger_state');
      }
      sales.push(v.ledger);
      // A row of the pending list can exist only for a variant that was
      // priced before: a first price settles nothing.
      if (v.state !== 'HELD' && v.change !== 'first_price') {
        if (v.state === 'PRICED') applied.push(v.supplier_sku);
        superseded.push(v.supplier_sku);
      }
    }
    if (v.held !== null) {
      if (v.state !== 'HELD') throw new PricePlanError('held_state');
      held.push({
        supplier_sku: v.supplier_sku,
        model_code: plan.supplier_code,
        currency: ctx.currency,
        proposal: v.held,
        // The plan carries no supplier amount for a held variant: the ledger
        // port stores the base of the variant's own ledger row.
        base: '',
      });
    }
  }

  // Owner-added rows: re-based only when the base price moves.
  for (const r of plan.rebased ?? []) {
    if (!plan.base_price_changed)
      throw new PricePlanError('rebase_without_base');
    if (!r.variant_id) throw new PricePlanError('write_without_variant');
    if (variantIds.has(r.variant_id)) {
      throw new PricePlanError('variant_twice');
    }
    variantIds.add(r.variant_id);
    if (
      !ADJUSTMENT.test(r.adjustment_before) ||
      !ADJUSTMENT.test(r.price_adjustment)
    ) {
      throw new PricePlanError('amount');
    }
    addLevel(r.variant_id, r.adjustment_before, r.price_adjustment);
  }

  const shop =
    basePrice !== null ||
    plan.zero_guard ||
    byAdjustment.size > 0 ||
    activate.length > 0 ||
    deactivate.length > 0;
  if (shop && !plan.product_id) {
    throw new PricePlanError('write_without_product');
  }
  if (
    shop &&
    (plan.base_price_before === null ||
      plan.base_price_before === undefined ||
      !ADJUSTMENT.test(plan.base_price_before))
  ) {
    throw new PricePlanError('snapshot');
  }

  const levels = [...byAdjustment.values()];
  const settles = applied.length > 0 || superseded.length > 0;
  const statements =
    (shop ? 1 : 0) +
    levels.length +
    (activate.length ? 1 : 0) +
    (deactivate.length ? 1 : 0) +
    (sales.length ? 1 : 0) +
    (held.length ? 1 : 0) +
    (settles ? 1 : 0) +
    (plan.zero_guard ? 1 : 0) +
    1;
  // A model with more price levels than the transaction may send statements
  // for is not written piecemeal: it fails as a whole.
  if (statements > REPRICE_STATEMENT_CAP) {
    throw new PricePlanError('statement_cap');
  }
  return {
    product_id: plan.product_id,
    shop,
    base_price: basePrice,
    base_price_before: shop ? plan.base_price_before : null,
    zero_guard: plan.zero_guard,
    levels,
    activate,
    deactivate,
    sales,
    held,
    settle: { applied, superseded },
    manual,
    statements,
  };
}

@Injectable()
export class ModelPriceWriter extends PriceWriter {
  constructor(
    private readonly prisma: PrismaService,
    private readonly txRunner: ApplyTxRunner,
    private readonly ledger: PriceLedgerWriter,
  ) {
    super();
  }

  async execute(
    scope: WriteScope,
    plan: ModelPricePlan,
    ctx: PriceWriteContext,
  ): Promise<PriceWriteResult> {
    const started = Date.now();
    const counter: Counter = { n: 0 };
    try {
      const set = prepare(plan, ctx);
      await this.txRunner.run(scope, (tx) =>
        this.write(counted(tx, counter), scope, plan, ctx, set),
      );
      return {
        outcome: 'written',
        statements: counter.n,
        ms: Date.now() - started,
        public_change: plan.public_change,
        index_change: plan.index_change,
        zero_guard: plan.zero_guard,
      };
    } catch (err) {
      if (err instanceof ApplyRunLostError) throw err;
      if (err instanceof RowsMovedError) return { outcome: 'rows_moved' };
      if (isLockWaitError(err)) return { outcome: 'lock_timeout' };
      return { outcome: 'failed', code: errorName(err) };
    }
  }

  /** The statements of one model, inside the caller's transaction. */
  private async write(
    tx: Prisma.TransactionClient,
    scope: WriteScope,
    plan: ModelPricePlan,
    ctx: PriceWriteContext,
    set: WriteSet,
  ): Promise<void> {
    const now = new Date();

    // -- Shop: the product ----------------------------------------------------
    // The first statement proves the product is one of the run's store: it
    // is named by id AND by the creator. Every variant statement below is
    // bounded by this product id. It also proves the product still has the
    // base price the plan was made from.
    if (set.shop) {
      const productId = set.product_id as string;
      const basePriceBefore = set.base_price_before as string;
      const data: Prisma.ProductUpdateManyMutationInput = {};
      if (set.base_price !== null) data.base_price = set.base_price;
      if (set.zero_guard) data.status = 'DRAFT';
      if (Object.keys(data).length) {
        const res = await tx.product.updateMany({
          where: {
            id: productId,
            creator_id: scope.creator_id,
            base_price: basePriceBefore,
            // The zero guard takes back a PUBLISHED product, nothing else.
            ...(set.zero_guard ? { status: 'PUBLISHED' } : {}),
          },
          data,
        });
        if (res.count !== 1) throw new RowsMovedError();
      } else {
        const row = await tx.product.findFirst({
          where: {
            id: productId,
            creator_id: scope.creator_id,
            base_price: basePriceBefore,
          },
          select: { id: true },
        });
        if (!row) throw new RowsMovedError();
      }

      // -- Shop: the variants -------------------------------------------------
      // Only rows that still hold the adjustment the plan was read from.
      for (const level of set.levels) {
        const res = await tx.productVariant.updateMany({
          where: {
            product_id: productId,
            id: { in: level.ids },
            price_adjustment: level.before,
          },
          data: { price_adjustment: level.price_adjustment },
        });
        if (res.count !== level.ids.length) throw new RowsMovedError();
      }
      // Only a row that still has the flag the plan was made from: a variant
      // the owner switched in between is not counted as switched by the sync.
      if (set.deactivate.length) {
        const res = await tx.productVariant.updateMany({
          where: {
            product_id: productId,
            id: { in: set.deactivate },
            is_active: true,
          },
          data: { is_active: false },
        });
        if (res.count !== set.deactivate.length) throw new RowsMovedError();
      }
      if (set.activate.length) {
        const res = await tx.productVariant.updateMany({
          where: {
            product_id: productId,
            id: { in: set.activate },
            is_active: false,
          },
          data: { is_active: true },
        });
        if (res.count !== set.activate.length) throw new RowsMovedError();
      }
    }

    // -- Ledger: the variants and the pending list (own tables) --------------
    if (set.sales.length) {
      const touched = await this.ledger.recordSales(tx, scope, set.sales);
      if (touched !== set.sales.length) throw new RowsMovedError();
    }
    if (set.held.length) {
      await this.ledger.upsertPending(tx, scope, set.held);
    }
    if (set.settle.applied.length || set.settle.superseded.length) {
      await this.ledger.settlePending(
        tx,
        scope,
        ctx.currency,
        set.settle.applied,
        set.settle.superseded,
      );
    }

    // -- Ledger: the model ----------------------------------------------------
    const state: ModelPriceState = { ...plan.next_state };
    const mark = { at: now.toISOString(), run_id: scope.run_id };
    // The planner has no clock: the marks are stamped here. A mark that is
    // already recorded keeps the time it was first seen.
    if (set.manual && state.manual === null) state.manual = mark;
    const data: Prisma.SupplierModelUpdateManyMutationInput = {
      price_run_id: scope.run_id,
      price_action: plan.action,
    };
    if (set.zero_guard) {
      state.zero_guard = { ...mark, status_before: 'PUBLISHED' };
      // The status is recorded in the import's own applied state, so the
      // import does not read the draft as an edit of the owner.
      const row = await tx.supplierModel.findUnique({
        where: {
          connection_id_supplier_code: {
            connection_id: scope.connection_id,
            supplier_code: plan.supplier_code,
          },
        },
        select: { applied: true },
      });
      const applied = readApplied(row?.applied);
      if (applied?.product && applied.product.status !== 'DRAFT') {
        const next = {
          ...applied,
          product: { ...applied.product, status: 'DRAFT' as const },
        };
        data.applied = json(next);
        data.applied_hash = appliedHash(next);
      }
    }
    data.price_state = json(state);
    const res = await tx.supplierModel.updateMany({
      where: {
        connection_id: scope.connection_id,
        store_id: scope.store_id,
        supplier_code: plan.supplier_code,
      },
      data,
    });
    if (res.count !== 1) throw new RowsMovedError();
  }

  async markOutcomes(
    scope: WriteScope,
    outcomes: { supplier_code: string; action: PriceAction }[],
  ): Promise<void> {
    const byAction = new Map<PriceAction, Set<string>>();
    for (const o of outcomes) {
      if (!(PRICE_ACTIONS as readonly string[]).includes(o.action)) continue;
      const codes = byAction.get(o.action) ?? new Set<string>();
      codes.add(o.supplier_code);
      byAction.set(o.action, codes);
    }
    const now = new Date();
    for (const [action, codeSet] of byAction) {
      const codes = [...codeSet];
      // An action this run already recorded stays (a resumed run must not
      // turn PRICE into UNCHANGED); only a failure replaces it.
      const keep =
        action === 'ERROR'
          ? Prisma.empty
          : Prisma.sql`AND m."price_run_id" IS DISTINCT FROM ${scope.run_id}`;
      for (let i = 0; i < codes.length; i += MARK_CHUNK) {
        // One statement on the app's own tables. The claim is part of it: a
        // runner that lost the run marks nothing.
        await this.prisma.$executeRaw`
          UPDATE "SupplierModel" AS m
          SET "price_run_id" = ${scope.run_id},
              "price_action" = ${action},
              "updated_at" = ${now}
          WHERE m."connection_id" = ${scope.connection_id}
            AND m."supplier_code" IN (${Prisma.join(codes.slice(i, i + MARK_CHUNK))})
            AND EXISTS (
              SELECT 1 FROM "SupplierSyncRun" AS r
              WHERE r."id" = ${scope.run_id}
                AND r."connection_id" = ${scope.connection_id}
                AND r."status" = 'RUNNING'
                AND r."claimed_by" = ${scope.owner})
            ${keep}`;
      }
    }
    const manual = byAction.get('MANUAL');
    if (manual?.size) await this.stampManual(scope, [...manual], now);
  }

  /**
   * Records the MANUAL mark of models found manual for the first time (the
   * planner carries a stored mark but cannot create one: it has no clock).
   * The mark is what the price screen releases. Own table, one transaction
   * with the claim check; a mark already recorded keeps its time. Best
   * effort: a model that could not be marked is found manual again by the
   * next run.
   */
  private async stampManual(
    scope: WriteScope,
    codes: string[],
    now: Date,
  ): Promise<void> {
    try {
      await this.txRunner.run(scope, async (tx) => {
        const rows = await tx.supplierModel.findMany({
          where: {
            connection_id: scope.connection_id,
            store_id: scope.store_id,
            supplier_code: { in: codes },
          },
          select: { supplier_code: true, price_state: true },
          orderBy: { supplier_code: 'asc' },
        });
        for (const row of rows) {
          const state: ModelPriceState = readModelPriceState(
            row.price_state,
          ) ?? { ...EMPTY_MODEL_PRICE_STATE };
          if (state.manual !== null) continue;
          state.manual = { at: now.toISOString(), run_id: scope.run_id };
          await tx.supplierModel.updateMany({
            where: {
              connection_id: scope.connection_id,
              store_id: scope.store_id,
              supplier_code: row.supplier_code,
            },
            data: { price_state: json(state) },
          });
        }
      });
    } catch (err) {
      // A runner that lost the run marks nothing; a lock wait is not worth
      // failing a batch for. Anything else is a real error.
      if (err instanceof ApplyRunLostError || isLockWaitError(err)) return;
      throw err;
    }
  }
}
