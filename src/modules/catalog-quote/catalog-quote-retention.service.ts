import { Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { RetentionService } from '../retention/retention.service';
import type {
  RetentionRunOptions,
  RetentionTaskResult,
} from '../retention/retention.types';
import {
  IP_HASH_RETENTION_HOURS,
  QUOTE_RETENTION_KEY,
  RETENTION_MONTHS,
  SPAM_RETENTION_DAYS,
} from './catalog-quote.constants';

/** `now` minus whole calendar months (UTC). */
export function monthsBefore(now: Date, months: number): Date {
  const d = new Date(now);
  d.setUTCMonth(d.getUTCMonth() - months);
  return d;
}

/**
 * Retention of quote requests (plans/namez-business/PHASE6-DESIGN.md,
 * section 2.4): a request is deleted 24 months after it was sent, a request
 * marked SPAM after 30 days, and the requests of a store that no longer
 * exists at once. Lines and events go by cascade. The address hash of a
 * request (`ip_hash`, only compared within one UTC day) is cleared after 48
 * hours.
 *
 * Registered from this module with the generic retention job: no file of
 * the retention module changes. Registering is a map write (no query, no
 * timer). The task writes to "QuoteRequest" only; "Store" is read, never
 * written.
 */
@Injectable()
export class CatalogQuoteRetentionService implements OnModuleInit {
  private readonly logger = new Logger(CatalogQuoteRetentionService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly retention?: RetentionService,
  ) {}

  onModuleInit(): void {
    this.retention?.registerTask({
      key: QUOTE_RETENTION_KEY,
      run: (now, opts) => this.purge(now, opts),
    });
  }

  async purge(
    now: Date,
    opts: RetentionRunOptions,
  ): Promise<RetentionTaskResult> {
    const result: RetentionTaskResult = {
      purged: 0,
      skipped: 0,
      errors: 0,
      details: { expired: 0, spam: 0, orphans: 0, ip_hashes: 0 },
    };
    const expiredBefore = monthsBefore(now, RETENTION_MONTHS);
    const spamBefore = new Date(
      now.getTime() - SPAM_RETENTION_DAYS * 24 * 60 * 60 * 1000,
    );
    const limit = Math.max(1, Math.floor(opts.limit));
    const steps: [string, () => Promise<{ id: string }[]>][] = [
      [
        'expired',
        () =>
          this.prisma.quoteRequest.findMany({
            where: { created_at: { lt: expiredBefore } },
            select: { id: true },
            orderBy: { created_at: 'asc' },
            take: limit,
          }),
      ],
      [
        'spam',
        () =>
          this.prisma.quoteRequest.findMany({
            where: { status: 'SPAM', created_at: { lt: spamBefore } },
            select: { id: true },
            orderBy: { created_at: 'asc' },
            take: limit,
          }),
      ],
      [
        'orphans',
        () =>
          this.prisma.$queryRaw<{ id: string }[]>`
            SELECT q."id" FROM "QuoteRequest" q
            WHERE NOT EXISTS (
              SELECT 1 FROM "Store" s WHERE s."id" = q."store_id"
            )
            ORDER BY q."created_at" ASC
            LIMIT ${limit}`,
      ],
    ];
    for (const [name, find] of steps) {
      // One batch per step and run; the rest waits for the next hourly run.
      if (opts.deadline && Date.now() >= opts.deadline) {
        result.skipped += 1;
        continue;
      }
      try {
        const ids = (await find()).map((r) => r.id);
        if (ids.length === 0) continue;
        const count = opts.dryRun
          ? ids.length
          : (
              await this.prisma.quoteRequest.deleteMany({
                where: { id: { in: ids } },
              })
            ).count;
        result.purged += count;
        result.details![name] = count;
      } catch (err) {
        result.errors += 1;
        this.logger.warn(
          `Quote retention step "${name}" failed (${
            err instanceof Error ? err.constructor.name : typeof err
          })`,
        );
      }
    }
    await this.clearAddressHashes(now, opts, result);
    return result;
  }

  /**
   * Clears `ip_hash` of requests older than 48 hours. Raw SQL on purpose: a
   * Prisma update would move `updated_at`, which the dashboard shows.
   * Reported in `details.ip_hashes`, not in `purged` (no row is deleted).
   */
  private async clearAddressHashes(
    now: Date,
    opts: RetentionRunOptions,
    result: RetentionTaskResult,
  ): Promise<void> {
    if (opts.deadline && Date.now() >= opts.deadline) {
      result.skipped += 1;
      return;
    }
    const before = new Date(
      now.getTime() - IP_HASH_RETENTION_HOURS * 60 * 60 * 1000,
    );
    try {
      result.details!.ip_hashes = opts.dryRun
        ? await this.prisma.quoteRequest.count({
            where: { ip_hash: { not: null }, created_at: { lt: before } },
          })
        : await this.prisma.$executeRaw`
            UPDATE "QuoteRequest" SET "ip_hash" = NULL
            WHERE "ip_hash" IS NOT NULL AND "created_at" < ${before}`;
    } catch (err) {
      result.errors += 1;
      this.logger.warn(
        `Quote retention step "ip_hashes" failed (${
          err instanceof Error ? err.constructor.name : typeof err
        })`,
      );
    }
  }
}
