import { Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { AbExperimentStatus, PaymentMethod, Prisma } from '@prisma/client';
import { abVariant } from '@multi-stores/core/ab-testing';
import { PrismaService } from '../../prisma/prisma.service';
import type { AbAttributionPort } from '../../common/ports/ab-attribution.port';
import { RetentionService } from '../retention/retention.service';
import type {
  RetentionRunOptions,
  RetentionTaskResult,
} from '../retention/retention.types';
import { abVisitorHash } from './ab-beacon.service';
import {
  AB_RECONCILE_LIMIT,
  AB_RECONCILE_MIN_AGE_MS,
  AB_RECONCILE_PAGE,
  AB_RECONCILE_SCAN_PAGES,
  AB_RETENTION_KEY,
  AB_UNCOUNTED_ATTRIBUTION_KEEP_MS,
  AB_VISITOR_KEEP_MS,
} from './ab-testing.constants';
import { abDayKey, abRetryUnique, abUtcDay } from './ab-testing.types';
import { cleanAbCheckout, type AbCheckout } from './dto/ab-checkout';

/** Rows deleted per statement by the retention task. */
const PURGE_BATCH = 5000;
/** Counted attributions checked per query by `excludedOrders`. */
const EXCLUDED_PAGE = 1000;

/** A counted order the results must leave out again (see excludedOrders). */
export interface AbExcludedOrder {
  variant: 'A' | 'B';
  /** `YYYY-MM-DD` of the UTC day the order was counted on. */
  day: string;
  revenue: number;
}

const attributionExperimentSelect = {
  id: true,
  split_b: true,
  visitor_salt: true,
  products: { select: { product_id: true, custom_product_id: true } },
} satisfies Prisma.AbExperimentSelect;

type AttributionExperiment = Prisma.AbExperimentGetPayload<{
  select: typeof attributionExperimentSelect;
}>;

const countedOrderSelect = {
  id: true,
  payment_status: true,
  payment_method: true,
  total: true,
  fx_rate_snapshot: true,
  is_test: true,
  deleted_at: true,
} satisfies Prisma.OrderSelect;

/**
 * Revenue of an order in the store currency: the stored total, divided by
 * the base->market rate the order was priced with when there is one (same
 * rule as the overview). Read only; two decimals.
 */
export function abOrderRevenue(order: {
  total: Prisma.Decimal | number | string;
  fx_rate_snapshot: Prisma.Decimal | number | string | null;
}): number {
  const total = Number(order.total);
  if (!Number.isFinite(total) || total <= 0) return 0;
  const rate =
    order.fx_rate_snapshot == null ? 0 : Number(order.fx_rate_snapshot);
  const amount = Number.isFinite(rate) && rate > 0 ? total / rate : total;
  return Math.round((amount + Number.EPSILON) * 100) / 100;
}

/**
 * Which variant a checkout belongs to, and the paid-order counter (M181).
 *
 * This service only READS orders and sessions. Its writes go to
 * AbOrderAttribution and AbExperimentDaily, never to an order, a session, a
 * total, a tax line or a payment. Every public method swallows its errors:
 * a checkout or a payment can never fail or change because of it.
 *
 * Exactly once: `counted_at` of an attribution row is set by a conditional
 * update (`WHERE counted_at IS NULL`) in the same transaction as the counter
 * increment. A replayed webhook, a second Kustom push, two concurrent calls
 * and the reconcile of the results read all meet that condition at most once.
 */
@Injectable()
export class AbAttributionService implements AbAttributionPort, OnModuleInit {
  private readonly logger = new Logger(AbAttributionService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly retention?: RetentionService,
  ) {}

  onModuleInit(): void {
    this.retention?.registerTask({
      key: AB_RETENTION_KEY,
      run: (now, opts) => this.purge(now, opts),
    });
  }

  /** Overridable clock (specs). */
  protected now(): Date {
    return new Date();
  }

  // -- Port ------------------------------------------------------------------

  async attributeOrder(orderId: string, ab: unknown): Promise<void> {
    await this.guard('attributeOrder', async () => {
      const clean = cleanAbCheckout(ab);
      if (!clean || !orderId) return;
      const order = await this.prisma.order.findUnique({
        where: { id: orderId },
        select: {
          id: true,
          store_id: true,
          items: { select: { product_id: true, custom_product_id: true } },
        },
      });
      if (!order?.store_id) return;
      const experiments = await this.exposedExperiments(order.store_id, clean);
      const rows = experiments
        .filter((exp) => hasExperimentProduct(exp, order.items))
        .map((exp) => ({
          experiment_id: exp.id,
          store_id: order.store_id as string,
          variant: abVariant(clean.vid, exp.id, exp.split_b),
          order_id: order.id,
        }));
      if (rows.length) {
        await this.prisma.abOrderAttribution.createMany({
          data: rows,
          skipDuplicates: true,
        });
      }
      // A COD order is confirmed at creation; a zero-total order may already
      // be paid. Everything else is counted by onOrderPaid.
      await this.countIfConfirmed(order.id);
    });
  }

  async attributeSession(sessionId: string, ab: unknown): Promise<void> {
    await this.guard('attributeSession', async () => {
      const clean = cleanAbCheckout(ab);
      if (!clean || !sessionId) return;
      const session = await this.prisma.kustomCheckoutSession.findUnique({
        where: { id: sessionId },
        select: { store_id: true },
      });
      if (!session?.store_id) return;
      const storeId = session.store_id;
      const experiments = await this.exposedExperiments(storeId, clean);
      if (!experiments.length) return;
      await this.prisma.abOrderAttribution.createMany({
        data: experiments.map((exp) => ({
          experiment_id: exp.id,
          store_id: storeId,
          variant: abVariant(clean.vid, exp.id, exp.split_b),
          kustom_session_id: sessionId,
        })),
        skipDuplicates: true,
      });
    });
  }

  async linkSessionOrder(sessionId: string, orderId: string): Promise<void> {
    await this.guard('linkSessionOrder', async () => {
      if (!sessionId || !orderId) return;
      // Also rows that still point at an earlier order of this session: a
      // validation that created an order and then abandoned it reopens the
      // session, and the order of the retry is the one that gets paid. A
      // counted row is never moved.
      const rows = await this.prisma.abOrderAttribution.findMany({
        where: {
          kustom_session_id: sessionId,
          counted_at: null,
          OR: [{ order_id: null }, { order_id: { not: orderId } }],
        },
        select: {
          id: true,
          experiment: { select: attributionExperimentSelect },
        },
      });
      if (!rows.length) return;
      const order = await this.prisma.order.findUnique({
        where: { id: orderId },
        select: {
          id: true,
          items: { select: { product_id: true, custom_product_id: true } },
        },
      });
      if (!order) return;
      for (const row of rows) {
        if (!hasExperimentProduct(row.experiment, order.items)) {
          // The cart of the session held no product of this experiment.
          await this.prisma.abOrderAttribution.deleteMany({
            where: { id: row.id, counted_at: null },
          });
          continue;
        }
        await this.prisma.abOrderAttribution.updateMany({
          where: { id: row.id, counted_at: null },
          data: { order_id: order.id },
        });
      }
      await this.countIfConfirmed(order.id);
    });
  }

  async onOrderPaid(orderId: string): Promise<void> {
    await this.guard('onOrderPaid', () => this.countIfConfirmed(orderId));
  }

  // -- Counting --------------------------------------------------------------

  /**
   * Counts the order's uncounted attributions when the order is a confirmed
   * purchase: paid online, or cash on delivery (confirmed at creation, the
   * moment the Meta Purchase is reported too). Test orders and trashed
   * orders are never counted; a trashed order that gets paid later is
   * restored by markOrderPaid first and is then counted here.
   */
  async countIfConfirmed(orderId: string): Promise<number> {
    const rows = await this.prisma.abOrderAttribution.findMany({
      where: { order_id: orderId, counted_at: null },
      select: { id: true, experiment_id: true, variant: true },
    });
    if (!rows.length) return 0;
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: countedOrderSelect,
    });
    if (!order || order.is_test || order.deleted_at) return 0;
    const confirmed =
      order.payment_status === 'paid' ||
      order.payment_method === PaymentMethod.COD;
    if (!confirmed) return 0;

    const revenue = abOrderRevenue(order);
    const now = this.now();
    const day = abUtcDay(now);
    let counted = 0;
    for (const row of rows) {
      if (row.variant !== 'A' && row.variant !== 'B') continue;
      const variant = row.variant;
      // abRetryUnique: two first orders of a (experiment, variant, day) may
      // race on creating the daily row; the loser rolls back and runs again.
      const done = await abRetryUnique(() =>
        this.prisma.$transaction(async (tx) => {
          // The exactly-once key: only one caller ever finds counted_at NULL.
          const claim = await tx.abOrderAttribution.updateMany({
            where: { id: row.id, counted_at: null },
            data: { counted_at: now, revenue },
          });
          if (claim.count !== 1) return false;
          await tx.abExperimentDaily.upsert({
            where: {
              experiment_id_variant_day: {
                experiment_id: row.experiment_id,
                variant,
                day,
              },
            },
            create: {
              experiment_id: row.experiment_id,
              variant,
              day,
              orders: 1,
              revenue,
            },
            update: {
              orders: { increment: 1 },
              revenue: { increment: revenue },
            },
          });
          return true;
        }),
      );
      if (done) counted += 1;
    }
    return counted;
  }

  /**
   * Self-heal of a lost hook call (a crash between the paid flip and the
   * counter): counts up to AB_RECONCILE_LIMIT orders of the experiment that
   * are confirmed purchases but still have an uncounted attribution older
   * than a minute. Called by the results read. Never throws.
   *
   * The scan filters on the order itself, page by page: attributions of
   * abandoned unpaid orders (kept for 90 days) cost one indexed read per
   * page and can never hide a newer lost hook behind them.
   */
  async reconcile(experimentId: string): Promise<void> {
    await this.guard('reconcile', async () => {
      const before = new Date(this.now().getTime() - AB_RECONCILE_MIN_AGE_MS);
      const confirmed = new Set<string>();
      for (
        let page = 0;
        page < AB_RECONCILE_SCAN_PAGES && confirmed.size < AB_RECONCILE_LIMIT;
        page += 1
      ) {
        const rows = await this.prisma.abOrderAttribution.findMany({
          where: {
            experiment_id: experimentId,
            counted_at: null,
            order_id: { not: null },
            created_at: { lt: before },
          },
          orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
          skip: page * AB_RECONCILE_PAGE,
          take: AB_RECONCILE_PAGE,
          select: { order_id: true },
        });
        if (!rows.length) break;
        const orderIds = [
          ...new Set(
            rows.map((r) => r.order_id).filter((v): v is string => !!v),
          ),
        ];
        const orders = await this.prisma.order.findMany({
          where: {
            id: { in: orderIds },
            is_test: false,
            deleted_at: null,
            OR: [
              { payment_status: 'paid' },
              { payment_method: PaymentMethod.COD },
            ],
          },
          select: { id: true },
        });
        for (const order of orders) confirmed.add(order.id);
        if (rows.length < AB_RECONCILE_PAGE) break;
      }
      // Counting runs after the scan, so the page offsets stay stable.
      for (const orderId of [...confirmed].slice(0, AB_RECONCILE_LIMIT)) {
        await this.countIfConfirmed(orderId);
      }
    });
  }

  /**
   * Counted orders that were flagged as test or moved to the trash AFTER
   * they were counted. The counters are never decremented: the results read
   * subtracts these instead, so an order that is restored or unflagged
   * counts again by itself. Read only; answers [] on any error.
   */
  async excludedOrders(experimentId: string): Promise<AbExcludedOrder[]> {
    let out: AbExcludedOrder[] = [];
    await this.guard('excludedOrders', async () => {
      const found: AbExcludedOrder[] = [];
      for (let skip = 0; ; skip += EXCLUDED_PAGE) {
        const rows = await this.prisma.abOrderAttribution.findMany({
          where: {
            experiment_id: experimentId,
            counted_at: { not: null },
            order_id: { not: null },
          },
          orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
          skip,
          take: EXCLUDED_PAGE,
          select: {
            order_id: true,
            variant: true,
            counted_at: true,
            revenue: true,
          },
        });
        if (!rows.length) break;
        const gone = await this.prisma.order.findMany({
          where: {
            id: {
              in: rows.map((r) => r.order_id).filter((v): v is string => !!v),
            },
            OR: [{ is_test: true }, { deleted_at: { not: null } }],
          },
          select: { id: true },
        });
        const goneIds = new Set(gone.map((o) => o.id));
        for (const row of rows) {
          if (!row.order_id || !goneIds.has(row.order_id)) continue;
          if (!row.counted_at) continue;
          if (row.variant !== 'A' && row.variant !== 'B') continue;
          found.push({
            variant: row.variant,
            day: abDayKey(abUtcDay(row.counted_at)),
            revenue: row.revenue == null ? 0 : Number(row.revenue),
          });
        }
        if (rows.length < EXCLUDED_PAGE) break;
      }
      // All or nothing: a failed page never leaves a partial correction.
      out = found;
    });
    return out;
  }

  // -- Retention -------------------------------------------------------------

  /**
   * Daily cleanup: visitor rows of experiments that ended more than 30 days
   * ago, and attributions that never got paid within 90 days. Aggregated
   * counters and counted attributions are kept.
   */
  async purge(
    now: Date,
    opts: RetentionRunOptions,
  ): Promise<RetentionTaskResult> {
    const endedBefore = new Date(now.getTime() - AB_VISITOR_KEEP_MS);
    const staleBefore = new Date(
      now.getTime() - AB_UNCOUNTED_ATTRIBUTION_KEEP_MS,
    );
    const ended = await this.prisma.abExperiment.findMany({
      where: {
        status: AbExperimentStatus.ENDED,
        ended_at: { lt: endedBefore },
        visitors: { some: {} },
      },
      select: { id: true },
      take: 100,
    });
    const visitorWhere = {
      experiment_id: { in: ended.map((e) => e.id) },
    } satisfies Prisma.AbVisitorEventWhereInput;
    const staleWhere = {
      counted_at: null,
      created_at: { lt: staleBefore },
    } satisfies Prisma.AbOrderAttributionWhereInput;
    if (opts.dryRun) {
      const [visitors, stale] = await Promise.all([
        ended.length
          ? this.prisma.abVisitorEvent.count({ where: visitorWhere })
          : 0,
        this.prisma.abOrderAttribution.count({ where: staleWhere }),
      ]);
      return {
        purged: 0,
        skipped: visitors + stale,
        errors: 0,
        details: { visitors, attributions: stale },
      };
    }
    let visitors = 0;
    for (const exp of ended) {
      if (opts.deadline && Date.now() >= opts.deadline) break;
      // Batched: one statement never deletes an unbounded number of rows.
      for (;;) {
        const batch = await this.prisma.abVisitorEvent.findMany({
          where: { experiment_id: exp.id },
          select: { visitor_hash: true, event: true },
          take: PURGE_BATCH,
        });
        if (!batch.length) break;
        const gone = await this.prisma.abVisitorEvent.deleteMany({
          where: {
            experiment_id: exp.id,
            visitor_hash: {
              in: [...new Set(batch.map((b) => b.visitor_hash))],
            },
          },
        });
        visitors += gone.count;
        if (batch.length < PURGE_BATCH || gone.count === 0) break;
        if (opts.deadline && Date.now() >= opts.deadline) break;
      }
    }
    const staleRows = await this.prisma.abOrderAttribution.findMany({
      where: staleWhere,
      select: { id: true },
      take: PURGE_BATCH,
    });
    const attributions = staleRows.length
      ? (
          await this.prisma.abOrderAttribution.deleteMany({
            where: { id: { in: staleRows.map((r) => r.id) }, counted_at: null },
          })
        ).count
      : 0;
    return {
      purged: visitors + attributions,
      skipped: 0,
      errors: 0,
      details: { visitors, attributions },
    };
  }

  // -- Helpers ---------------------------------------------------------------

  /**
   * The experiments of a checkout body that count for it: of this store,
   * RUNNING or PAUSED, and with a counted `visitor` event of this visitor id
   * (an order can only belong to a variant its buyer was actually shown).
   */
  private async exposedExperiments(
    storeId: string,
    ab: AbCheckout,
  ): Promise<AttributionExperiment[]> {
    const experiments = await this.prisma.abExperiment.findMany({
      where: {
        id: { in: ab.experiments },
        store_id: storeId,
        status: {
          in: [AbExperimentStatus.RUNNING, AbExperimentStatus.PAUSED],
        },
      },
      select: attributionExperimentSelect,
    });
    if (!experiments.length) return [];
    const seen = await this.prisma.abVisitorEvent.findMany({
      where: {
        event: 'visitor',
        OR: experiments.map((exp) => ({
          experiment_id: exp.id,
          visitor_hash: abVisitorHash(exp.visitor_salt, ab.vid),
        })),
      },
      select: { experiment_id: true },
    });
    const exposed = new Set(seen.map((row) => row.experiment_id));
    return experiments.filter((exp) => exposed.has(exp.id));
  }

  /** Runs `fn`; an error is logged and never leaves this service. */
  private async guard(what: string, fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      this.logger.warn(
        `A/B ${what} skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

function hasExperimentProduct(
  exp: {
    products: { product_id: string | null; custom_product_id: string | null }[];
  },
  items: { product_id: string | null; custom_product_id: string | null }[],
): boolean {
  const own = new Set<string>();
  const custom = new Set<string>();
  for (const p of exp.products) {
    if (p.product_id) own.add(p.product_id);
    if (p.custom_product_id) custom.add(p.custom_product_id);
  }
  // A custom-product line also carries its base product id: match the
  // custom product first, an own-product target only on a line without one.
  return items.some((item) =>
    item.custom_product_id
      ? custom.has(item.custom_product_id)
      : !!item.product_id && own.has(item.product_id),
  );
}
