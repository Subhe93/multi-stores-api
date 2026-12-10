import { Inject, Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { WRITE_RETRY_WAIT_MS } from '../apply/apply.constants';
import {
  ApplyLockTimeoutError,
  ApplyTxRunner,
} from '../apply/apply.types';
import { assertOwned } from '../apply/tx';
import { txScope } from './stock-ledger';
import {
  STOCK_SHOP_BATCH_MODELS,
  StockShopWriter,
  type StockShopBatchResult,
  type StockShopTarget,
  type StockWriteScope,
} from './stock.types';

/*
 * The shop write of a stock run (plans/namez-business/PHASE4-DESIGN.md,
 * section 3.4): ProductVariant.stock_quantity of the store's synced
 * variants, nothing else.
 *
 * Per batch (at most STOCK_SHOP_BATCH_MODELS models): one read of the shop
 * variants named by the ledger, one read of their products under the run's
 * creator. Then one transaction per product that has a difference, with
 * one updateMany per distinct target value, bounded by the product id and
 * by ids that were read under the run's store (assertOwned).
 *
 * Skipped: a product that is gone, not the store's, or archived; a product
 * whose stock tracking the owner switched off; a variant row that is gone.
 * Draft products are written, so the numbers are there when they publish.
 *
 * Never: raw SQL on a shop table, a write to Product, a write of any column
 * but stock_quantity, a transaction over more than one product.
 *
 * A lock timeout is retried once after WRITE_RETRY_WAIT_MS; a second one is
 * reported (the run goes on). Provided only by the runner module.
 */

/** Test hook: the wait between transactions and before a retry. */
export const STOCK_SHOP_SLEEP = Symbol('STOCK_SHOP_SLEEP');
export type StockShopSleep = (ms: number) => Promise<void>;

const realSleep: StockShopSleep = (ms) =>
  ms > 0
    ? new Promise((resolve) => setTimeout(resolve, ms))
    : Promise.resolve();

/** Product statuses whose variants are not written. */
const SKIPPED_STATUSES = new Set(['ARCHIVED']);

interface ProductWork {
  product_id: string;
  model_codes: string[];
  published: boolean;
  /** variant id -> target */
  wanted: Map<string, number | null>;
}

@Injectable()
export class PrismaStockShopWriter extends StockShopWriter {
  private readonly sleep: StockShopSleep;

  constructor(
    private readonly prisma: PrismaService,
    private readonly tx: ApplyTxRunner,
    @Optional() @Inject(STOCK_SHOP_SLEEP) sleep?: StockShopSleep,
  ) {
    super();
    this.sleep = sleep ?? realSleep;
  }

  async writeBatch(
    scope: StockWriteScope,
    targets: StockShopTarget[],
    opts: { pauseMs: number; signal: AbortSignal },
  ): Promise<StockShopBatchResult> {
    const result: StockShopBatchResult = {
      models_read: 0,
      models_written: 0,
      variants_written: 0,
      skipped_tracking_off: [],
      skipped_gone: 0,
      lock_timeouts: [],
      published_product_ids: [],
    };
    const models = new Set(targets.map((t) => t.model_code));
    if (models.size > STOCK_SHOP_BATCH_MODELS) {
      throw new RangeError('A stock shop batch holds too many models');
    }
    result.models_read = models.size;
    const byVariant = new Map<string, StockShopTarget>();
    for (const t of targets) {
      if (t.variant_id) byVariant.set(t.variant_id, t);
    }
    if (!byVariant.size) return result;

    // Read 1: the shop variants the ledger names.
    const variants = await this.prisma.productVariant.findMany({
      where: { id: { in: [...byVariant.keys()] } },
      orderBy: { id: 'asc' },
      select: { id: true, product_id: true, stock_quantity: true },
    });
    result.skipped_gone += byVariant.size - variants.length;
    const productIds = [...new Set(variants.map((v) => v.product_id))];
    // Read 2: their products, under the run's creator only.
    const products = productIds.length
      ? await this.prisma.product.findMany({
          where: { id: { in: productIds }, creator_id: scope.creator_id },
          orderBy: { id: 'asc' },
          select: { id: true, track_inventory: true, status: true },
        })
      : [];
    const ownedProducts = new Map(products.map((p) => [p.id, p]));

    const work = new Map<string, ProductWork>();
    const trackingOff = new Set<string>();
    for (const v of variants) {
      const target = byVariant.get(v.id)!;
      const product = ownedProducts.get(v.product_id);
      if (!product || SKIPPED_STATUSES.has(product.status)) {
        result.skipped_gone += 1;
        continue;
      }
      if (product.track_inventory !== true) {
        trackingOff.add(target.model_code);
        continue;
      }
      if (v.stock_quantity === target.target) continue;
      let w = work.get(product.id);
      if (!w) {
        w = {
          product_id: product.id,
          model_codes: [],
          published: product.status === 'PUBLISHED',
          wanted: new Map(),
        };
        work.set(product.id, w);
      }
      if (!w.model_codes.includes(target.model_code)) {
        w.model_codes.push(target.model_code);
      }
      w.wanted.set(v.id, target.target);
    }
    result.skipped_tracking_off = [...trackingOff];
    // Ids read under the run's store in this batch: every write names only these.
    const ownedProductIds = new Set(ownedProducts.keys());
    const ownedVariantIds = new Map<string, Set<string>>();
    for (const v of variants) {
      if (!ownedProducts.has(v.product_id)) continue;
      let set = ownedVariantIds.get(v.product_id);
      if (!set) {
        set = new Set();
        ownedVariantIds.set(v.product_id, set);
      }
      set.add(v.id);
    }

    let first = true;
    for (const w of work.values()) {
      if (opts.signal.aborted) break;
      if (!first) await this.sleep(opts.pauseMs);
      first = false;
      const written = await this.writeProduct(
        scope,
        w,
        ownedProductIds,
        ownedVariantIds.get(w.product_id) ?? new Set(),
      );
      if (written === null) {
        result.lock_timeouts.push(...w.model_codes);
        continue;
      }
      if (written > 0) {
        result.models_written += 1;
        result.variants_written += written;
        if (w.published) result.published_product_ids.push(w.product_id);
      }
    }
    return result;
  }

  /**
   * One product, one transaction. Null: two lock timeouts in a row, nothing
   * was written for it. Throws the run-lost and ownership errors.
   */
  private async writeProduct(
    scope: StockWriteScope,
    w: ProductWork,
    ownedProductIds: ReadonlySet<string>,
    ownedVariantIds: ReadonlySet<string>,
  ): Promise<number | null> {
    // Grouped by target value: one statement per distinct value.
    const groups = new Map<number | null, string[]>();
    for (const [id, value] of w.wanted) {
      const list = groups.get(value) ?? [];
      list.push(id);
      groups.set(value, list);
    }
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.tx.run(txScope(scope), async (tx) => {
          assertOwned('product', ownedProductIds, [w.product_id]);
          let count = 0;
          for (const [value, ids] of groups) {
            assertOwned('variant', ownedVariantIds, ids);
            const res = await tx.productVariant.updateMany({
              where: { product_id: w.product_id, id: { in: ids } },
              data: { stock_quantity: value },
            });
            count += res.count;
          }
          return count;
        });
      } catch (e) {
        if (e instanceof ApplyLockTimeoutError) {
          if (attempt === 0) {
            await this.sleep(WRITE_RETRY_WAIT_MS);
            continue;
          }
          return null;
        }
        throw e;
      }
    }
  }
}
