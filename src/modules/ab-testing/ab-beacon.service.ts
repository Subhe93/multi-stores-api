import { createHmac } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { AbExperimentStatus, Prisma } from '@prisma/client';
import {
  AB_VID_RE,
  abIsBotUserAgent,
  abVariant,
  type AbVariant,
} from '@multi-stores/core/ab-testing';
import { PrismaService } from '../../prisma/prisma.service';
import { StoreAppsService } from '../store-apps/store-apps.service';
import {
  AbExperimentCache,
  type CachedExperiment,
} from './ab-experiment-cache';
import {
  AB_APP_KEY,
  AB_DAILY_VISITOR_CAP,
  AB_EVENT_COLUMN,
  AB_NEW_VISITORS_PER_IP_HOUR,
  abErrors,
  type AbEvent,
} from './ab-testing.constants';
import { abRetryUnique, abUtcDay } from './ab-testing.types';
import type { AbBeaconDto } from './dto/beacon.dto';

const HOUR_MS = 60 * 60 * 1000;
/** Bound on the per-IP limiter map. */
const LIMITER_MAX_ENTRIES = 20_000;

const beaconExperimentSelect = {
  id: true,
  store_id: true,
  status: true,
  split_b: true,
  visitor_salt: true,
  store: { select: { slug: true, is_active: true } },
  products: { select: { product_id: true, custom_product_id: true } },
} satisfies Prisma.AbExperimentSelect;

/** Keyed hash of a visitor id: the only trace of a visitor that is stored. */
export function abVisitorHash(salt: string, vid: string): string {
  return createHmac('sha256', salt)
    .update(vid, 'utf8')
    .digest('hex')
    .slice(0, 32);
}

/** What happened to a beacon (specs; the HTTP answer is 204 either way). */
export type AbBeaconOutcome =
  | 'counted'
  | 'bot'
  | 'not_running'
  | 'app_off'
  | 'foreign_product'
  | 'not_exposed'
  | 'duplicate'
  | 'ip_limit'
  | 'capped'
  | 'error';

/**
 * Public counting beacon (M181). Each (experiment, visitor, event) is counted
 * at most once, on the UTC day of the first request, into the aggregated
 * AbExperimentDaily row of the variant the SERVER computes from the visitor
 * id (the body states none). Stored per visitor: a keyed hash and the event
 * name. No IP, no user agent, no raw id.
 */
@Injectable()
export class AbBeaconService {
  private readonly logger = new Logger(AbBeaconService.name);
  /** `${experiment}|${ip}` -> new visitors in the current hour window. */
  private readonly newVisitors = new Map<
    string,
    { count: number; resetAt: number }
  >();
  /** `${experiment}|${day}` already flagged as capped by this instance. */
  private readonly cappedFlagged = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly storeApps: StoreAppsService,
    private readonly cache: AbExperimentCache,
  ) {}

  /** Overridable clock (specs). */
  protected now(): Date {
    return new Date();
  }

  /**
   * Handles one beacon. Throws only 404 STORE_NOT_FOUND (unknown slug);
   * everything else, a database failure included, is swallowed: the
   * storefront must never see an error for a counting request.
   */
  async record(
    slug: string,
    dto: AbBeaconDto,
    meta: { ip: string | null; userAgent: string | null },
  ): Promise<AbBeaconOutcome> {
    const now = this.now();
    let storeMissing = false;
    try {
      const exp = await this.experiment(dto.experiment_id, now.getTime());
      if (exp && exp.store_slug === slug) {
        return await this.count(exp, dto, meta, now);
      }
      // Unknown experiment or one of another store: silent, unless the slug
      // itself is unknown (same answer as the sibling storefront routes).
      const store = await this.prisma.store.findUnique({
        where: { slug },
        select: { id: true },
      });
      storeMissing = !store;
    } catch (err) {
      // The two lookups included: a database hiccup is a 204, never a 500.
      this.logger.warn(
        `A/B beacon ${dto.event} for ${dto.experiment_id} failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return 'error';
    }
    if (storeMissing) throw abErrors.storeNotFound();
    return 'not_running';
  }

  private async count(
    exp: CachedExperiment,
    dto: AbBeaconDto,
    meta: { ip: string | null; userAgent: string | null },
    now: Date,
  ): Promise<AbBeaconOutcome> {
    if (abIsBotUserAgent(meta.userAgent)) return 'bot';
    if (exp.status !== AbExperimentStatus.RUNNING || !exp.store_active) {
      return 'not_running';
    }
    if (!AB_VID_RE.test(dto.vid)) return 'not_exposed';
    if (!(await this.storeApps.isEnabled(exp.store_id, AB_APP_KEY))) {
      return 'app_off';
    }
    const event: AbEvent = dto.event;
    if (event === 'add_to_cart' || event === 'checkout_started') {
      if (!dto.product_id || !exp.product_ids.has(dto.product_id)) {
        return 'foreign_product';
      }
    }
    const hash = abVisitorHash(exp.visitor_salt, dto.vid);
    const variant = abVariant(dto.vid, exp.id, exp.split_b);
    const day = abUtcDay(now);

    const seen = await this.prisma.abVisitorEvent.findMany({
      where: {
        experiment_id: exp.id,
        visitor_hash: hash,
        event: { in: event === 'visitor' ? ['visitor'] : ['visitor', event] },
      },
      select: { event: true },
    });
    if (seen.some((row) => row.event === event)) return 'duplicate';

    if (event === 'visitor') {
      if (!this.allowNewVisitor(exp.id, meta.ip, now.getTime())) {
        return 'ip_limit';
      }
      if (await this.dailyCapReached(exp.id, variant, day)) return 'capped';
    } else if (seen.length === 0) {
      // Every other event needs a counted visitor first: nobody converts
      // (or reports a problem) without having been exposed.
      return 'not_exposed';
    }

    // abRetryUnique: the first two events of a (experiment, variant, day)
    // may race on creating the daily row. The loser rolls back as a whole
    // (its visitor row too) and runs again, so no event is lost.
    const counted = await abRetryUnique(() =>
      this.prisma.$transaction(async (tx) => {
        // ON CONFLICT DO NOTHING: the insert is the once-only key, also
        // across API instances.
        const inserted = await tx.abVisitorEvent.createMany({
          data: [{ experiment_id: exp.id, visitor_hash: hash, event }],
          skipDuplicates: true,
        });
        if (inserted.count !== 1) return false;
        await this.increment(tx, exp.id, variant, day, {
          [AB_EVENT_COLUMN[event]]: 1,
        });
        return true;
      }),
    );
    return counted ? 'counted' : 'duplicate';
  }

  /** +n on counters of one (experiment, variant, day) row, created on demand. */
  private async increment(
    tx: Prisma.TransactionClient,
    experimentId: string,
    variant: AbVariant,
    day: Date,
    counters: Partial<
      Record<(typeof AB_EVENT_COLUMN)[AbEvent] | 'capped', number>
    >,
  ): Promise<void> {
    const update: Prisma.AbExperimentDailyUpdateInput = {};
    for (const [column, n] of Object.entries(counters)) {
      (update as Record<string, unknown>)[column] = { increment: n };
    }
    await tx.abExperimentDaily.upsert({
      where: {
        experiment_id_variant_day: {
          experiment_id: experimentId,
          variant,
          day,
        },
      },
      create: { experiment_id: experimentId, variant, day, ...counters },
      update,
    });
  }

  /** The experiment as the beacon needs it, through the 30 s cache. */
  private async experiment(
    id: string,
    nowMs: number,
  ): Promise<CachedExperiment | null> {
    const cached = this.cache.get(id, nowMs);
    if (cached !== undefined) return cached;
    const row = await this.prisma.abExperiment.findUnique({
      where: { id },
      select: beaconExperimentSelect,
    });
    const value: CachedExperiment | null = row
      ? {
          id: row.id,
          store_id: row.store_id,
          store_slug: row.store.slug,
          store_active: row.store.is_active,
          status: row.status,
          split_b: row.split_b,
          visitor_salt: row.visitor_salt,
          product_ids: new Set(
            row.products
              .map((p) => p.product_id ?? p.custom_product_id)
              .filter((v): v is string => !!v),
          ),
        }
      : null;
    this.cache.set(id, value, nowMs);
    return value;
  }

  /**
   * Per instance and never persisted: at most AB_NEW_VISITORS_PER_IP_HOUR
   * new visitors of one experiment from one IP per hour (a shared office IP
   * loses a few visitors; a script cannot mint thousands).
   */
  private allowNewVisitor(
    experimentId: string,
    ip: string | null,
    nowMs: number,
  ): boolean {
    const key = `${experimentId}|${ip ?? 'unknown'}`;
    const entry = this.newVisitors.get(key);
    if (!entry || entry.resetAt <= nowMs) {
      if (this.newVisitors.size >= LIMITER_MAX_ENTRIES) {
        for (const [k, e] of this.newVisitors) {
          if (e.resetAt <= nowMs) this.newVisitors.delete(k);
        }
        if (this.newVisitors.size >= LIMITER_MAX_ENTRIES) {
          this.newVisitors.clear();
        }
      }
      this.newVisitors.set(key, { count: 1, resetAt: nowMs + HOUR_MS });
      return true;
    }
    if (entry.count >= AB_NEW_VISITORS_PER_IP_HOUR) return false;
    entry.count += 1;
    return true;
  }

  /**
   * Whether the experiment already took AB_DAILY_VISITOR_CAP new visitors
   * today. The first refusal per instance and day is written to the `capped`
   * counter so the results page can say so.
   */
  private async dailyCapReached(
    experimentId: string,
    variant: AbVariant,
    day: Date,
  ): Promise<boolean> {
    const rows = await this.prisma.abExperimentDaily.findMany({
      where: { experiment_id: experimentId, day },
      select: { visitors: true },
    });
    const total = rows.reduce((sum, row) => sum + row.visitors, 0);
    if (total < AB_DAILY_VISITOR_CAP) return false;
    const flag = `${experimentId}|${day.toISOString()}`;
    if (!this.cappedFlagged.has(flag)) {
      if (this.cappedFlagged.size > 1000) this.cappedFlagged.clear();
      this.cappedFlagged.add(flag);
      await abRetryUnique(() =>
        this.prisma.$transaction((tx) =>
          this.increment(tx, experimentId, variant, day, { capped: 1 }),
        ),
      );
    }
    return true;
  }
}
