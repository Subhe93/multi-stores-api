import { Injectable } from '@nestjs/common';
import { AbExperimentStatus } from '@prisma/client';
import {
  AB_MIN_DAYS,
  AB_MIN_VISITORS_PER_VARIANT,
  abEnoughData,
  abProbabilityBBeatsA,
  abRate,
  type AbVariant,
} from '@multi-stores/core/ab-testing';
import { PrismaService } from '../../prisma/prisma.service';
import { resolveStoreCurrency } from '../../common/money/currency.util';
import { AbAttributionService } from './ab-attribution.service';
import { AbExperimentsService } from './ab-experiments.service';
import {
  AB_WARNING_MIN_SHARE,
  AB_WARNING_MIN_SIGNALS,
  abErrors,
} from './ab-testing.constants';
import {
  abDayKey,
  type AbResultWarning,
  type AbResults,
  type AbVariantTotals,
} from './ab-testing.types';

interface Totals {
  visitors: number;
  add_to_cart: number;
  checkout_started: number;
  orders: number;
  revenue: number;
  target_missing: number;
  js_errors: number;
}

const emptyTotals = (): Totals => ({
  visitors: 0,
  add_to_cart: 0,
  checkout_started: 0,
  orders: 0,
  revenue: 0,
  target_missing: 0,
  js_errors: 0,
});

const money = (value: number) =>
  Math.round((value + Number.EPSILON) * 100) / 100;

/** A signal is worth a warning from 5 reports and above 5 % of the visitors. */
function signalWarns(signals: number, visitors: number): boolean {
  return (
    signals >= AB_WARNING_MIN_SIGNALS &&
    visitors > 0 &&
    signals / visitors > AB_WARNING_MIN_SHARE
  );
}

/**
 * Results of one experiment (M181): totals per variant, the daily rows, the
 * "not enough data yet" state and, once BOTH thresholds are met, the
 * probability that B beats A on add to cart. It reports and warns only: it
 * never ends an experiment and has no notion of a winner.
 */
@Injectable()
export class AbResultsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly experiments: AbExperimentsService,
    private readonly attribution: AbAttributionService,
  ) {}

  async results(experimentId: string): Promise<AbResults> {
    // Self-heal of paid orders whose hook call was lost (never throws).
    await this.attribution.reconcile(experimentId);

    const summary = await this.experiments.summary(experimentId);
    const [exp, rows, store, platform, template] = await Promise.all([
      this.prisma.abExperiment.findUnique({
        where: { id: experimentId },
        select: { code_changed_at: true, started_at: true },
      }),
      this.prisma.abExperimentDaily.findMany({
        where: { experiment_id: experimentId },
        orderBy: [{ day: 'asc' }, { variant: 'asc' }],
      }),
      this.prisma.store.findUnique({
        where: { id: summary.store_id },
        select: { store_type: true, currency: true },
      }),
      this.prisma.platformConfig.findFirst({
        select: { default_currency: true },
      }),
      this.prisma.page.findFirst({
        where: {
          store_id: summary.store_id,
          type: 'PRODUCT_TEMPLATE',
          published_version_id: { not: null },
        },
        select: { published_version: { select: { published_at: true } } },
      }),
    ]);
    if (!exp) throw abErrors.experimentNotFound();

    // Orders flagged as test or trashed after they were counted: taken out
    // of the day they were counted on (never below zero).
    const excluded = new Map<string, { orders: number; revenue: number }>();
    for (const gone of await this.attribution.excludedOrders(experimentId)) {
      const key = `${gone.day}|${gone.variant}`;
      const entry = excluded.get(key) ?? { orders: 0, revenue: 0 };
      entry.orders += 1;
      entry.revenue += gone.revenue;
      excluded.set(key, entry);
    }

    const totals: Record<AbVariant, Totals> = {
      A: emptyTotals(),
      B: emptyTotals(),
    };
    const daily: AbResults['daily'] = [];
    let cappedDay: string | null = null;
    for (const row of rows) {
      if (row.variant !== 'A' && row.variant !== 'B') continue;
      const t = totals[row.variant];
      const minus = excluded.get(`${abDayKey(row.day)}|${row.variant}`);
      const orders = Math.max(0, row.orders - (minus?.orders ?? 0));
      const revenue = Math.max(0, Number(row.revenue) - (minus?.revenue ?? 0));
      t.visitors += row.visitors;
      t.add_to_cart += row.add_to_cart;
      t.checkout_started += row.checkout_started;
      t.orders += orders;
      t.revenue += revenue;
      t.target_missing += row.target_missing;
      t.js_errors += row.js_errors;
      if (row.capped > 0) cappedDay = abDayKey(row.day);
      daily.push({
        day: abDayKey(row.day),
        variant: row.variant,
        visitors: row.visitors,
        add_to_cart: row.add_to_cart,
        checkout_started: row.checkout_started,
        orders,
        revenue: money(revenue),
      });
    }

    const view = (t: Totals): AbVariantTotals => ({
      visitors: t.visitors,
      add_to_cart: t.add_to_cart,
      checkout_started: t.checkout_started,
      orders: t.orders,
      revenue: money(t.revenue),
      add_to_cart_rate: abRate(t.add_to_cart, t.visitors),
    });
    const enough = abEnoughData(
      summary.days_running,
      totals.A.visitors,
      totals.B.visitors,
    );

    const warnings: AbResultWarning[] = [];
    for (const variant of ['A', 'B'] as const) {
      const t = totals[variant];
      if (signalWarns(t.target_missing, t.visitors)) {
        warnings.push({
          code: 'target_missing',
          variant,
          count: t.target_missing,
        });
      }
    }
    if (signalWarns(totals.B.js_errors, totals.B.visitors)) {
      warnings.push({ code: 'js_errors', count: totals.B.js_errors });
    }
    const publishedAt = template?.published_version?.published_at ?? null;
    if (!template?.published_version) {
      warnings.push({ code: 'no_template' });
    } else if (exp.started_at && publishedAt && publishedAt > exp.started_at) {
      warnings.push({ code: 'template_changed', at: publishedAt });
    }
    if (exp.code_changed_at) {
      warnings.push({ code: 'code_changed', at: exp.code_changed_at });
    }
    if (
      summary.status === AbExperimentStatus.RUNNING ||
      summary.status === AbExperimentStatus.PAUSED
    ) {
      const app = await this.experiments.appRow(summary.store_id);
      if (!app.enabled) warnings.push({ code: 'app_off' });
    }
    if (cappedDay) warnings.push({ code: 'capped', day: cappedDay });

    return {
      experiment: summary,
      currency: resolveStoreCurrency(store, platform?.default_currency),
      goal: 'add_to_cart',
      thresholds: {
        min_days: AB_MIN_DAYS,
        min_visitors_per_variant: AB_MIN_VISITORS_PER_VARIANT,
      },
      days_running: summary.days_running,
      variants: { A: view(totals.A), B: view(totals.B) },
      enough_data: enough.enough,
      not_enough_reasons: enough.reasons,
      probability_b_beats_a: enough.enough
        ? abProbabilityBBeatsA(
            totals.A.add_to_cart,
            totals.A.visitors,
            totals.B.add_to_cart,
            totals.B.visitors,
          )
        : null,
      daily,
      warnings,
    };
  }
}
