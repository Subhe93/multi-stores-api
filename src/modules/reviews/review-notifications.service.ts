import {
  Injectable,
  Logger,
  Optional,
  type OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  EmailLogStatus,
  OrderStatus,
  ProductReviewStatus,
  StoreStatus,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { MailService } from '../mail/mail.service';
import {
  customerEmailLocale,
  loadOrderForEmail,
} from '../mail/order-mail.helpers';
import { RetentionService } from '../retention/retention.service';
import type {
  RetentionRunOptions,
  RetentionTaskResult,
} from '../retention/retention.types';
import { StoreAppsService } from '../store-apps/store-apps.service';
import {
  isReviewEligibleOrder,
  reviewEligibleOrderWhere,
} from './review-eligibility';
import {
  OWNER_MAIL_EXCERPT,
  REVIEW_PENDING_OWNER_EVENT,
  REVIEW_REQUEST_EVENT,
  buildReviewOwnerMail,
  buildReviewRequestMail,
  excerpt,
  reviewMailLocaleOf,
} from './review-mail.templates';
import { normalizeReviewsSettings } from './reviews-settings';
import {
  REVIEWS_APP_KEY,
  ReviewsService,
  reviewLinkBuyerOk,
} from './reviews.service';
import {
  pickTranslation,
  reviewCustomProductSelect,
  reviewProductSelect,
} from './reviews.types';

/** Retention task keys (`POST /admin/retention/run?task=`, no dot allowed there). */
export const REVIEW_REQUEST_TASK = 'reviews-request-email';
export const REVIEW_OWNER_NOTIFY_TASK = 'reviews-owner-notify';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** Deliveries older than delay + 72 h never get the request (no backlog). */
export const REVIEW_REQUEST_CATCHUP_MS = 72 * HOUR_MS;
/** Orders per store per tick. */
export const REVIEW_REQUEST_BATCH = 50;
/** An owner mail within this window counts as this hour's. */
export const OWNER_NOTIFY_DEBOUNCE_MS = 55 * 60 * 1000;
/** Without a previous mail, reviews of the last two hours count as new. */
const OWNER_NOTIFY_FIRST_WINDOW_MS = 2 * HOUR_MS;
/** Never announce reviews older than this. */
const OWNER_NOTIFY_MAX_WINDOW_MS = 48 * HOUR_MS;
const OWNER_NOTIFY_ITEMS = 5;

type Bump = (key: string) => void;

function newResult(details: Record<string, number>): RetentionTaskResult {
  return { purged: 0, skipped: 0, errors: 0, details };
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * M183: the two mails of the reviews app, as tasks of the generic hourly
 * RetentionService (same pattern as the production digest):
 *
 * - `reviews-request-email`: with `request_email` on, one review request to
 *   the buyer of an order delivered `request_delay_days` ago (window of 72 h),
 *   with a personal review link per product not reviewed yet. Once per order:
 *   `Order.review_request_sent_at` is claimed with one conditional write
 *   before sending, so a crash or an SMTP failure after the claim means no
 *   mail (the owner can still hand out links).
 * - `reviews-owner-notify`: with `notify_owner` on (default), at most one
 *   mail per store per hour about PENDING reviews created since the last such
 *   mail (EmailLog is the watermark, no extra table).
 *
 * Every send goes through MailService (store sender chain, EmailLog row).
 * No URL or token is ever written to the application log.
 */
@Injectable()
export class ReviewNotificationsService implements OnModuleInit {
  private readonly logger = new Logger(ReviewNotificationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: MailService,
    private readonly storeApps: StoreAppsService,
    private readonly config: ConfigService,
    private readonly reviews: ReviewsService,
    @Optional() private readonly retention?: RetentionService,
  ) {}

  onModuleInit(): void {
    this.retention?.registerTask({
      key: REVIEW_REQUEST_TASK,
      run: (now, opts) => this.runRequestEmails(now, opts),
    });
    this.retention?.registerTask({
      key: REVIEW_OWNER_NOTIFY_TASK,
      run: (now, opts) => this.runOwnerNotify(now, opts),
    });
  }

  /** Stores with the reviews app available and on, with their settings. */
  private activeStores() {
    return this.prisma.storeApp.findMany({
      where: { app_key: REVIEWS_APP_KEY, available: true, enabled: true },
      select: { store_id: true, settings: true },
    });
  }

  // -- Review request (A1) ---------------------------------------------------

  async runRequestEmails(
    now: Date,
    opts: Partial<RetentionRunOptions> = {},
  ): Promise<RetentionTaskResult> {
    const result = newResult({
      sent: 0,
      notSent: 0,
      alreadyClaimed: 0,
      noRecipient: 0,
      buyerNotOk: 0,
      notEligible: 0,
      nothingToReview: 0,
    });
    const bump: Bump = (key) => {
      result.details![key] = (result.details![key] ?? 0) + 1;
    };
    const rows = await this.activeStores();
    for (const row of rows) {
      if (this.pastDeadline(opts)) break;
      const settings = normalizeReviewsSettings(row.settings);
      if (!settings.request_email) continue;
      try {
        await this.requestsFor(
          row.store_id,
          settings.request_delay_days,
          now,
          opts,
          result,
          bump,
        );
      } catch (err) {
        result.errors++;
        this.logger.warn(
          `Review requests failed for store ${row.store_id}: ${errText(err)}`,
        );
      }
    }
    return result;
  }

  private pastDeadline(opts: Partial<RetentionRunOptions>): boolean {
    return opts.deadline !== undefined && Date.now() >= opts.deadline;
  }

  private async requestsFor(
    storeId: string,
    delayDays: number,
    now: Date,
    opts: Partial<RetentionRunOptions>,
    result: RetentionTaskResult,
    bump: Bump,
  ): Promise<void> {
    // Only a LIVE store is public: a paused or suspended store sends no
    // request (its links would open a storefront that is not served).
    const live = await this.prisma.store.findFirst({
      where: { id: storeId, status: StoreStatus.LIVE },
      select: { id: true },
    });
    if (!live) return;
    const to = new Date(now.getTime() - delayDays * DAY_MS);
    const from = new Date(to.getTime() - REVIEW_REQUEST_CATCHUP_MS);
    const orders = await this.prisma.order.findMany({
      where: {
        AND: [
          reviewEligibleOrderWhere(storeId),
          { status: OrderStatus.DELIVERED, review_request_sent_at: null },
          {
            timeline: {
              some: {
                status: 'DELIVERED',
                created_at: { gte: from, lte: to },
              },
            },
          },
        ],
      },
      orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
      take: REVIEW_REQUEST_BATCH,
      select: { id: true },
    });
    if (orders.length === 0) return;
    const store = await this.reviews.storeScope(storeId);
    if (!store) return;
    for (const { id } of orders) {
      if (this.pastDeadline(opts)) break;
      if (opts.dryRun) {
        // Counted as "would send"; nothing is claimed.
        result.purged++;
        bump('sent');
        continue;
      }
      try {
        const sent = await this.requestOne(store, id, now, bump);
        if (sent) result.purged++;
        else result.skipped++;
      } catch (err) {
        result.errors++;
        this.logger.warn(
          `Review request failed: store=${storeId} order=${id}: ${errText(err)}`,
        );
      }
    }
  }

  /** Claims, checks and sends the request of one order. */
  private async requestOne(
    store: NonNullable<Awaited<ReturnType<ReviewsService['storeScope']>>>,
    orderId: string,
    now: Date,
    bump: Bump,
  ): Promise<boolean> {
    const claim = await this.prisma.order.updateMany({
      where: { id: orderId, review_request_sent_at: null },
      data: { review_request_sent_at: now },
    });
    if (claim.count === 0) {
      bump('alreadyClaimed');
      return false;
    }
    // From here on the marker stays: every skip below is final.
    const [mailOrder, linkOrder] = await Promise.all([
      loadOrderForEmail(this.prisma, orderId, this.storeApps),
      this.reviews.loadOrderForLinks(store.id, orderId),
    ]);
    const to = mailOrder?.customer?.user?.email?.trim();
    if (!mailOrder || !linkOrder || !mailOrder.storeCtx || !to) {
      bump('noRecipient');
      return false;
    }
    if (!reviewLinkBuyerOk(linkOrder, store.id)) {
      bump('buyerNotOk');
      return false;
    }
    // Re-checked after the claim: the order may have changed since the list.
    if (
      !isReviewEligibleOrder(linkOrder, store.id) ||
      linkOrder.status !== OrderStatus.DELIVERED
    ) {
      bump('notEligible');
      return false;
    }
    const locale = reviewMailLocaleOf(
      customerEmailLocale(mailOrder) ?? mailOrder.storeCtx.primaryLocale,
    );
    const links = (
      await this.reviews.buildOrderLinks(store, linkOrder, locale)
    ).filter((l) => l.review_status === null);
    if (links.length === 0) {
      bump('nothingToReview');
      return false;
    }
    const expiresAt = links
      .map((l) => l.expires_at)
      .sort()
      .at(0) as string;
    const storeName = mailOrder.storeCtx.name;
    const built = buildReviewRequestMail({
      locale,
      storeName,
      logoUrl: await this.mail.emailLogoUrl(mailOrder.storeCtx.logoUrl),
      orderNumber: mailOrder.order_number,
      links: links.map((l) => ({ title: l.product_title, url: l.url })),
      expiresAt,
    });
    const { sent } = await this.mail.send({
      to,
      subject: built.subject,
      html: built.html,
      text: built.text,
      storeId: store.id,
      brandFooter: { storeName, customerEmail: to, locale },
      event: REVIEW_REQUEST_EVENT,
      orderId,
      // The review links are write credentials: never in any log.
      sensitive: links.map((l) => l.url),
    });
    this.logger.log(
      `review request: store=${store.id} order=${orderId} links=${links.length} sent=${sent}`,
    );
    bump(sent ? 'sent' : 'notSent');
    return sent;
  }

  // -- Owner notification (A2) -----------------------------------------------

  async runOwnerNotify(
    now: Date,
    opts: Partial<RetentionRunOptions> = {},
  ): Promise<RetentionTaskResult> {
    const result = newResult({
      sent: 0,
      notSent: 0,
      debounced: 0,
      nothingNew: 0,
      noRecipient: 0,
    });
    const bump: Bump = (key) => {
      result.details![key] = (result.details![key] ?? 0) + 1;
    };
    const rows = await this.activeStores();
    for (const row of rows) {
      if (this.pastDeadline(opts)) break;
      if (!normalizeReviewsSettings(row.settings).notify_owner) continue;
      try {
        const sent = await this.ownerNotifyFor(row.store_id, now, opts, bump);
        if (sent) result.purged++;
        else result.skipped++;
      } catch (err) {
        result.errors++;
        this.logger.warn(
          `Review owner notification failed for store ${row.store_id}: ${errText(err)}`,
        );
      }
    }
    return result;
  }

  private async ownerNotifyFor(
    storeId: string,
    now: Date,
    opts: Partial<RetentionRunOptions>,
    bump: Bump,
  ): Promise<boolean> {
    const last = await this.prisma.emailLog.findFirst({
      // Only a delivered mail is the watermark: a FAILED / SKIPPED attempt
      // must not swallow the reviews it was about.
      where: {
        store_id: storeId,
        event: REVIEW_PENDING_OWNER_EVENT,
        status: EmailLogStatus.SENT,
      },
      orderBy: { created_at: 'desc' },
      select: { created_at: true },
    });
    if (
      last &&
      now.getTime() - last.created_at.getTime() < OWNER_NOTIFY_DEBOUNCE_MS
    ) {
      bump('debounced');
      return false;
    }
    const since = new Date(
      Math.max(
        last?.created_at.getTime() ??
          now.getTime() - OWNER_NOTIFY_FIRST_WINDOW_MS,
        now.getTime() - OWNER_NOTIFY_MAX_WINDOW_MS,
      ),
    );
    const newWhere = {
      store_id: storeId,
      status: ProductReviewStatus.PENDING,
      created_at: { gt: since },
    };
    const count = await this.prisma.productReview.count({ where: newWhere });
    if (count === 0) {
      bump('nothingNew');
      return false;
    }
    const store = await this.prisma.store.findUnique({
      where: { id: storeId },
      select: {
        name: true,
        logo_url: true,
        notification_email: true,
        language_config: { select: { primary_locale: true } },
        creator: { select: { user: { select: { email: true } } } },
      },
    });
    const to =
      store?.notification_email?.trim() || store?.creator?.user?.email?.trim();
    if (!store || !to) {
      bump('noRecipient');
      return false;
    }
    if (opts.dryRun) {
      bump('sent');
      return true;
    }
    const primary = store.language_config?.primary_locale ?? null;
    const [pending, latest] = await Promise.all([
      this.prisma.productReview.count({
        where: { store_id: storeId, status: ProductReviewStatus.PENDING },
      }),
      this.prisma.productReview.findMany({
        where: newWhere,
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        take: OWNER_NOTIFY_ITEMS,
        select: {
          rating: true,
          display_name: true,
          body: true,
          product: { select: reviewProductSelect },
          custom_product: { select: reviewCustomProductSelect },
        },
      }),
    ]);
    const locale = reviewMailLocaleOf(primary);
    const dashboard = (
      this.config.get<string>('DASHBOARD_URL') || 'http://localhost:3002'
    ).replace(/\/$/, '');
    const built = buildReviewOwnerMail({
      locale,
      storeName: store.name,
      logoUrl: await this.mail.emailLogoUrl(store.logo_url),
      count,
      pending,
      items: latest.map((r) => {
        const target = r.product ?? r.custom_product;
        return {
          rating: r.rating,
          product: target
            ? (pickTranslation(target.translations, primary)?.title ?? '')
            : '',
          name: r.display_name,
          excerpt: excerpt(r.body, OWNER_MAIL_EXCERPT),
        };
      }),
      url: `${dashboard}/creator/reviews`,
    });
    const { sent } = await this.mail.send({
      to,
      subject: built.subject,
      html: built.html,
      text: built.text,
      storeId,
      brandFooter: { locale },
      event: REVIEW_PENDING_OWNER_EVENT,
    });
    bump(sent ? 'sent' : 'notSent');
    return sent;
  }
}
