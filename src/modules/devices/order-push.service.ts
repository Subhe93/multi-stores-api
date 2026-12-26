import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { UserRole, UserStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { OrdersService } from '../orders/orders.service';
import {
  buildOrderPushMessage,
  type ExpoPushMessage,
  type OrderPushType,
} from './order-push.messages';

export const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
/** Expo accepts at most 100 messages per request. */
export const EXPO_PUSH_BATCH = 100;
/** Per request; the caller is never waiting on this (fire-and-forget). */
export const EXPO_PUSH_TIMEOUT_MS = 8000;
/**
 * A ticket with status "ok" only means Expo accepted the message. What FCM /
 * APNs answered (DeviceNotRegistered after an uninstall, wrong credentials)
 * is in the push receipt, which Expo has ready within about 15 minutes.
 */
export const EXPO_RECEIPTS_URL = 'https://exp.host/--/api/v2/push/getReceipts';
export const EXPO_RECEIPT_DELAY_MS = 15 * 60 * 1000;
/** Expo accepts at most 1000 ticket ids per receipts request. */
export const EXPO_RECEIPT_BATCH = 1000;
/**
 * Backstop for tokens no receipt ever reports (the receipt check is kept in
 * memory, so a restart loses it; a signed-out phone that could not reach the
 * API keeps its row). The app registers again at every start and at least
 * once a day while it is used, which refreshes `last_seen_at`; a row not
 * seen for this long is deleted instead of pushed to.
 */
export const PUSH_DEVICE_MAX_IDLE_DAYS = 60;

export type OrderPushSkipReason =
  | 'order_not_found'
  | 'order_deleted'
  | 'no_store'
  | 'no_owner'
  | 'no_devices'
  | 'failed';

export interface OrderPushResult {
  /** Messages Expo accepted (ticket status "ok"). */
  sent: number;
  /** Device rows deleted because Expo reported DeviceNotRegistered. */
  removed: number;
  reason?: OrderPushSkipReason;
}

interface ExpoPushTicket {
  status?: unknown;
  id?: unknown;
  details?: { error?: unknown } | null;
}

/** An accepted message: its ticket id and the device it went to. */
interface PendingReceipt {
  id: string;
  token: string;
}

export interface ReceiptCheckResult {
  /** Receipts with status "ok": handed to FCM / APNs. */
  delivered: number;
  /** Device rows deleted because the receipt says DeviceNotRegistered. */
  removed: number;
  /** Receipts with any other error (credentials, rate, size). */
  errors: number;
  /** Ticket ids Expo had no receipt for. */
  missing: number;
}

interface BatchOutcome {
  ok: number;
  /** Tokens Expo no longer knows (DeviceNotRegistered). */
  dead: string[];
  /** Accepted tickets whose receipt is checked later. */
  pending: PendingReceipt[];
  /** Safe to log: HTTP status / timeout / error class, never a token. */
  problem?: string;
}

/**
 * Push notification of a new / paid order to the phones of the store owner
 * (the ShopsDoor Orders app), through the Expo Push API.
 *
 * Recipients are the devices of the CREATOR user who owns the order's store,
 * and nobody else. Never throws, and never logs a push token or any customer
 * data: only the order id, counts and the error class.
 */
@Injectable()
export class OrderPushService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OrderPushService.name);
  /** Receipt checks not run yet (in memory only: a restart drops them). */
  private readonly receiptTimers = new Set<ReturnType<typeof setTimeout>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    // Optional and last: only used to register the COD hook below.
    @Optional() private readonly orders?: OrdersService,
  ) {}

  // OrdersService cannot inject this service (its last constructor
  // parameter is pinned), so the push of a new COD order is wired as a
  // callback, like the shipped hook of the payment providers. Paid orders
  // (Stripe / Kustom) are pushed by their payment services.
  onModuleInit(): void {
    this.orders?.registerNewOrderPush?.((orderId) =>
      this.notifyOrder(orderId, 'new_order'),
    );
  }

  onModuleDestroy(): void {
    for (const timer of this.receiptTimers) clearTimeout(timer);
    this.receiptTimers.clear();
  }

  async notifyOrder(
    orderId: string,
    type: OrderPushType,
  ): Promise<OrderPushResult> {
    try {
      return await this.notifyOrderOrThrow(orderId, type);
    } catch (err) {
      // Only the error class: a message could carry request details.
      this.logger.warn(
        `Order push (${type}) for order ${orderId} failed unexpectedly (${
          err instanceof Error ? err.name : 'Error'
        })`,
      );
      return { sent: 0, removed: 0, reason: 'failed' };
    }
  }

  private async notifyOrderOrThrow(
    orderId: string,
    requested: OrderPushType,
  ): Promise<OrderPushResult> {
    // Only what the push shows: no customer, address or item is ever loaded.
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        order_number: true,
        total: true,
        currency: true,
        store_id: true,
        deleted_at: true,
      },
    });
    if (!order) return skipped('order_not_found');
    // Order trash (M69): same rule as the owner email.
    if (order.deleted_at) return skipped('order_deleted');
    if (!order.store_id) return skipped('no_store');

    // A free order (total 0) goes through the paid path of the payment
    // services, but no money arrived: it is announced as a plain new order.
    const type: OrderPushType =
      requested === 'paid_order' && !(Number(order.total) > 0)
        ? 'new_order'
        : requested;

    const store = await this.prisma.store.findUnique({
      where: { id: order.store_id },
      select: {
        creator: {
          select: { user: { select: { id: true, role: true, status: true } } },
        },
      },
    });
    const owner = store?.creator?.user;
    if (
      !owner ||
      owner.role !== UserRole.CREATOR ||
      owner.status === UserStatus.SUSPENDED ||
      owner.status === UserStatus.BANNED
    ) {
      return skipped('no_owner');
    }

    // Backstop: a phone that has not registered for a long time (app
    // removed, signed out while offline) is forgotten, not pushed to.
    const idleCutoff = new Date(
      Date.now() - PUSH_DEVICE_MAX_IDLE_DAYS * 24 * 60 * 60 * 1000,
    );
    const expired = await this.prisma.pushDevice.deleteMany({
      where: { user_id: owner.id, last_seen_at: { lt: idleCutoff } },
    });
    if (expired.count > 0) {
      this.logger.log(
        `Order push (${type}) for order ${orderId}: ${expired.count} device(s) not seen for ${PUSH_DEVICE_MAX_IDLE_DAYS} days removed`,
      );
    }

    const devices = await this.prisma.pushDevice.findMany({
      where: { user_id: owner.id },
      select: { expo_push_token: true, locale: true },
    });
    if (devices.length === 0) return skipped('no_devices');

    const messages = devices.map((device) =>
      buildOrderPushMessage(device, order, type),
    );

    const sentAt = new Date();
    let sent = 0;
    const dead: string[] = [];
    const pending: PendingReceipt[] = [];
    const problems: string[] = [];
    for (let i = 0; i < messages.length; i += EXPO_PUSH_BATCH) {
      const outcome = await this.postBatch(
        messages.slice(i, i + EXPO_PUSH_BATCH),
      );
      sent += outcome.ok;
      dead.push(...outcome.dead);
      pending.push(...outcome.pending);
      if (outcome.problem) problems.push(outcome.problem);
    }
    this.scheduleReceiptCheck(orderId, owner.id, pending, sentAt);

    let removed = 0;
    if (dead.length > 0) {
      // Scoped to the owner: a token re-bound to another account in the
      // meantime is left alone.
      const result = await this.prisma.pushDevice.deleteMany({
        where: { expo_push_token: { in: dead }, user_id: owner.id },
      });
      removed = result.count;
    }

    // "Accepted" is Expo taking the message, not delivery to the phone: the
    // receipt check logs what FCM / APNs answered.
    const summary = `Order push (${type}) for order ${orderId}: ${sent}/${messages.length} accepted by Expo (not yet delivery), ${removed} stale device(s) removed`;
    if (problems.length > 0) {
      this.logger.warn(`${summary}; ${problems.join('; ')}`);
    } else {
      this.logger.log(summary);
    }
    return { sent, removed, ...(sent === 0 ? { reason: 'failed' } : {}) };
  }

  /** One POST of up to 100 messages. Never throws. */
  private async postBatch(messages: ExpoPushMessage[]): Promise<BatchOutcome> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), EXPO_PUSH_TIMEOUT_MS);
    try {
      // Optional: only needed when "enhanced push security" is on in Expo.
      const accessToken = this.config.get<string>('EXPO_ACCESS_TOKEN')?.trim();
      const res = await fetch(EXPO_PUSH_URL, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        },
        body: JSON.stringify(messages),
        signal: controller.signal,
      });
      if (!res.ok) {
        // The body may echo tokens, so only the status is kept.
        return { ok: 0, dead: [], pending: [], problem: `HTTP ${res.status}` };
      }
      const parsed = (await res.json()) as { data?: unknown };
      const tickets: ExpoPushTicket[] = Array.isArray(parsed?.data)
        ? (parsed.data as ExpoPushTicket[])
        : [];
      // Tickets come back in the order of the messages. Without one ticket
      // per message nothing can be matched to a device, so nothing is deleted.
      if (tickets.length !== messages.length) {
        return {
          ok: 0,
          dead: [],
          pending: [],
          problem: 'unexpected ticket count',
        };
      }
      let ok = 0;
      let rejected = 0;
      const dead: string[] = [];
      const pending: PendingReceipt[] = [];
      tickets.forEach((ticket, index) => {
        if (ticket?.status === 'ok') {
          ok += 1;
          if (typeof ticket.id === 'string' && ticket.id) {
            pending.push({ id: ticket.id, token: messages[index].to });
          }
          return;
        }
        rejected += 1;
        if (ticket?.details?.error === 'DeviceNotRegistered') {
          dead.push(messages[index].to);
        }
      });
      return {
        ok,
        dead,
        pending,
        ...(rejected > 0 ? { problem: `${rejected} ticket(s) rejected` } : {}),
      };
    } catch (err) {
      return {
        ok: 0,
        dead: [],
        pending: [],
        problem: controller.signal.aborted
          ? `timeout after ${EXPO_PUSH_TIMEOUT_MS} ms`
          : `network error (${err instanceof Error ? err.name : 'Error'})`,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * One delayed, fire-and-forget look at the receipts of this send. The
   * timer never keeps the process alive and is dropped on shutdown.
   */
  private scheduleReceiptCheck(
    orderId: string,
    ownerId: string,
    pending: PendingReceipt[],
    sentAt: Date,
  ): void {
    if (pending.length === 0) return;
    const timer = setTimeout(() => {
      this.receiptTimers.delete(timer);
      void this.checkReceipts(orderId, ownerId, pending, sentAt);
    }, EXPO_RECEIPT_DELAY_MS);
    timer.unref?.();
    this.receiptTimers.add(timer);
  }

  /**
   * Reads the push receipts of one send: deletes the rows whose receipt says
   * DeviceNotRegistered and logs the error class of every other failure
   * (MismatchSenderId / InvalidCredentials mean the FCM or APNs credentials
   * of the Expo project are wrong). Never throws, never logs a token.
   */
  async checkReceipts(
    orderId: string,
    ownerId: string,
    pending: PendingReceipt[],
    sentAt: Date,
  ): Promise<ReceiptCheckResult> {
    const result: ReceiptCheckResult = {
      delivered: 0,
      removed: 0,
      errors: 0,
      missing: 0,
    };
    const classes = new Map<string, number>();
    const problems: string[] = [];
    try {
      const dead: string[] = [];
      for (let i = 0; i < pending.length; i += EXPO_RECEIPT_BATCH) {
        const chunk = pending.slice(i, i + EXPO_RECEIPT_BATCH);
        const outcome = await this.fetchReceipts(chunk.map((p) => p.id));
        if (outcome.problem) problems.push(outcome.problem);
        for (const { id, token } of chunk) {
          const receipt = outcome.receipts[id];
          if (!receipt || typeof receipt !== 'object') {
            result.missing += 1;
          } else if (receipt.status === 'ok') {
            result.delivered += 1;
          } else {
            const errorClass = safeErrorClass(receipt.details?.error);
            if (errorClass === 'DeviceNotRegistered') {
              dead.push(token);
            } else {
              result.errors += 1;
              classes.set(errorClass, (classes.get(errorClass) ?? 0) + 1);
            }
          }
        }
      }
      if (dead.length > 0) {
        // Scoped to the owner, and only rows not registered again since the
        // send: a token re-bound or refreshed in the meantime is left alone.
        const deleted = await this.prisma.pushDevice.deleteMany({
          where: {
            expo_push_token: { in: dead },
            user_id: ownerId,
            last_seen_at: { lt: sentAt },
          },
        });
        result.removed = deleted.count;
      }
    } catch (err) {
      problems.push(`failed (${err instanceof Error ? err.name : 'Error'})`);
    }

    const errorList = [...classes.entries()]
      .map(([name, count]) => `${name} x${count}`)
      .join(', ');
    const summary =
      `Order push receipts for order ${orderId}: ${result.delivered}/${pending.length} delivered to FCM/APNs, ` +
      `${result.removed} unregistered device(s) removed, ${result.missing} without receipt` +
      (errorList ? `, errors: ${errorList}` : '') +
      (problems.length > 0 ? `; ${problems.join('; ')}` : '');
    if (result.errors > 0 || problems.length > 0) {
      this.logger.warn(summary);
    } else {
      this.logger.log(summary);
    }
    return result;
  }

  /** One receipts request. Never throws. */
  private async fetchReceipts(ids: string[]): Promise<{
    receipts: Record<string, ExpoPushTicket | undefined>;
    problem?: string;
  }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), EXPO_PUSH_TIMEOUT_MS);
    try {
      const accessToken = this.config.get<string>('EXPO_ACCESS_TOKEN')?.trim();
      const res = await fetch(EXPO_RECEIPTS_URL, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        },
        body: JSON.stringify({ ids }),
        signal: controller.signal,
      });
      if (!res.ok) return { receipts: {}, problem: `HTTP ${res.status}` };
      const parsed = (await res.json()) as { data?: unknown };
      const data = parsed?.data;
      return {
        receipts:
          data && typeof data === 'object' && !Array.isArray(data)
            ? (data as Record<string, ExpoPushTicket | undefined>)
            : {},
      };
    } catch (err) {
      return {
        receipts: {},
        problem: controller.signal.aborted
          ? `timeout after ${EXPO_PUSH_TIMEOUT_MS} ms`
          : `network error (${err instanceof Error ? err.name : 'Error'})`,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Expo's error codes are plain identifiers (DeviceNotRegistered,
 * MismatchSenderId, InvalidCredentials, MessageTooBig, MessageRateExceeded).
 * Anything else is not echoed into the log.
 */
function safeErrorClass(value: unknown): string {
  return typeof value === 'string' && /^[A-Za-z]{1,40}$/.test(value)
    ? value
    : 'UnknownError';
}

function skipped(reason: OrderPushSkipReason): OrderPushResult {
  return { sent: 0, removed: 0, reason };
}
