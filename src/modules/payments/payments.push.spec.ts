import type { ConfigService } from '@nestjs/config';
import { PaymentsService } from './payments.service';
import { KustomService } from './kustom/kustom.service';
import type { KustomClient } from './kustom/kustom.client';
import type { PrismaService } from '../../prisma/prisma.service';
import type { CryptoService } from '../../common/crypto/crypto.service';
import type { OrdersService } from '../orders/orders.service';
import type { NotificationsService } from '../notifications/notifications.service';
import type { MailService } from '../mail/mail.service';
import type { MarketsContextService } from '../markets/markets-context.service';
import type { RevalidationService } from '../../common/revalidation/revalidation.service';
import type { TaxService } from '../taxes/tax.service';
import type { B2bService } from '../b2b/b2b.service';
import type { OrderPushService } from '../devices/order-push.service';
import { OrderStatus } from '@prisma/client';
import { OrdersService as RealOrdersService } from '../orders/orders.service';
import { personalizationCoreArgs } from '../personalization/__fixtures__/personalization-service.factory';
import type { PromotionsService } from '../promotions/promotions.service';
import type { ShippingService } from '../shipping/shipping.service';
import type { MarketPricingService } from '../markets/market-pricing.service';

// M191 (ShopsDoor Orders app): an order paid through Stripe or Kustom pushes
// `paid_order` to the store owner's phones, at the same moment (and behind
// the same `changed` guard) as the owner email. A retried webhook / replayed
// confirmation therefore never pushes twice, and a failing push never fails
// the payment flow.

type Notify = jest.Mock<Promise<unknown>, [string, string]>;

const okPush = (): Notify =>
  jest.fn<Promise<unknown>, [string, string]>(() =>
    Promise.resolve({ sent: 1, removed: 0 }),
  );

const paidResult = (changed: boolean) => ({
  changed,
  order: {
    store_id: 's1',
    payment_method: 'STRIPE',
    order_number: 'MS-1',
    customer: { user_id: 'u1' },
  },
});

describe('PaymentsService (Stripe): paid_order push', () => {
  type Finalize = (
    orderId: string,
    storeId: string | null,
    result: unknown,
    opts: { transfers: boolean },
  ) => Promise<void>;

  function build(push?: { notifyOrder: Notify | (() => never) }) {
    const notifications = { create: jest.fn(() => Promise.resolve()) };
    const mail = { dispatchOrderEmail: jest.fn(() => Promise.resolve()) };
    const service = new PaymentsService(
      { get: () => undefined } as unknown as ConfigService,
      {} as PrismaService,
      {} as CryptoService,
      {} as OrdersService,
      notifications as unknown as NotificationsService,
      mail as unknown as MailService,
      {} as MarketsContextService,
      undefined,
      undefined,
      undefined,
      undefined,
      push as unknown as OrderPushService | undefined,
    );
    const finalize: Finalize = (orderId, storeId, result, opts) =>
      (service as unknown as { finalizePaidOrder: Finalize }).finalizePaidOrder(
        orderId,
        storeId,
        result,
        opts,
      );
    return { service, finalize, mail, notifications };
  }

  it('pushes paid_order once when the order becomes paid', async () => {
    const notifyOrder = okPush();
    const b = build({ notifyOrder });
    await b.finalize('o1', 's1', paidResult(true), { transfers: false });

    expect(notifyOrder).toHaveBeenCalledTimes(1);
    expect(notifyOrder).toHaveBeenCalledWith('o1', 'paid_order');
    expect(b.mail.dispatchOrderEmail).toHaveBeenCalledWith(
      'o1',
      'new_order_owner',
    );
  });

  it('a retried webhook (order already paid) pushes nothing and mails nothing', async () => {
    const notifyOrder = okPush();
    const b = build({ notifyOrder });
    await b.finalize('o1', 's1', paidResult(true), { transfers: false });
    await b.finalize('o1', 's1', paidResult(false), { transfers: false });
    await b.finalize('o1', 's1', paidResult(false), { transfers: false });

    expect(notifyOrder).toHaveBeenCalledTimes(1);
    expect(b.mail.dispatchOrderEmail).toHaveBeenCalledTimes(2);
  });

  it('a failing push never fails the payment flow', async () => {
    const rejecting = build({
      notifyOrder: jest.fn<Promise<unknown>, [string, string]>(() =>
        Promise.reject(new Error('expo down')),
      ),
    });
    await expect(
      rejecting.finalize('o1', 's1', paidResult(true), { transfers: false }),
    ).resolves.toBeUndefined();

    const throwing = build({
      notifyOrder: jest.fn((): never => {
        throw new Error('boom');
      }),
    });
    await expect(
      throwing.finalize('o1', 's1', paidResult(true), { transfers: false }),
    ).resolves.toBeUndefined();
    expect(throwing.mail.dispatchOrderEmail).toHaveBeenCalledWith(
      'o1',
      'new_order_owner',
    );
  });

  it('works without the push service (optional dependency)', async () => {
    const b = build();
    await expect(
      b.finalize('o1', 's1', paidResult(true), { transfers: false }),
    ).resolves.toBeUndefined();
  });

  it('a failing transfer does not lose the push: it is sent before the transfers, once', async () => {
    const notifyOrder = okPush();
    const b = build({ notifyOrder });
    const transfers = jest
      .spyOn(
        b.service as unknown as { issueOrderTransfers: () => Promise<void> },
        'issueOrderTransfers',
      )
      .mockRejectedValueOnce(new Error('connect account error'))
      .mockResolvedValue(undefined);

    // First webhook delivery: the order is paid, the transfer throws.
    await expect(
      b.finalize('o1', 's1', paidResult(true), { transfers: true }),
    ).rejects.toThrow('connect account error');
    expect(notifyOrder).toHaveBeenCalledTimes(1);

    // Stripe retries: the order is already paid (changed=false).
    await b.finalize('o1', 's1', paidResult(false), { transfers: true });
    expect(transfers).toHaveBeenCalledTimes(2);
    expect(notifyOrder).toHaveBeenCalledTimes(1);
  });

  it('the push does not wait for the emails, and a failing email does not lose it', async () => {
    const notifyOrder = okPush();
    const slow = build({ notifyOrder });
    // A mail provider that never answers.
    slow.mail.dispatchOrderEmail.mockImplementation(
      () => new Promise<void>(() => {}),
    );
    void slow.finalize('o1', 's1', paidResult(true), { transfers: false });
    await new Promise((resolve) => setImmediate(resolve));
    expect(notifyOrder).toHaveBeenCalledTimes(1);

    const pushed = okPush();
    const failing = build({ notifyOrder: pushed });
    failing.notifications.create.mockImplementation(() =>
      Promise.reject(new Error('db down')),
    );
    await expect(
      failing.finalize('o1', 's1', paidResult(true), { transfers: false }),
    ).rejects.toThrow('db down');
    expect(pushed).toHaveBeenCalledTimes(1);
  });
});

describe('Stripe: the real markOrderPaid twice, one push', () => {
  // The `changed` flag is not passed by hand here: OrdersService.markOrderPaid
  // runs twice against one order row, as a retried webhook does.
  function buildOrders() {
    const row = {
      id: 'o1',
      order_number: 'MS-1',
      store_id: 's1',
      status: OrderStatus.PENDING,
      payment_status: 'awaiting_payment',
      deleted_at: null as Date | null,
      customer: { user_id: 'u1' },
    };
    const prisma = {
      order: {
        findUnique: jest.fn(() => Promise.resolve({ ...row })),
        // The guarded flip: only an unpaid row changes.
        updateMany: jest.fn(({ data }: { data: Record<string, unknown> }) => {
          if (row.payment_status === 'paid') {
            return Promise.resolve({ count: 0 });
          }
          Object.assign(row, data);
          return Promise.resolve({ count: 1 });
        }),
        update: jest.fn(() => Promise.resolve({})),
      },
      orderTimeline: {
        create: jest.fn(() => Promise.resolve({})),
        findFirst: jest.fn(() => Promise.resolve(null)),
        findMany: jest.fn(() => Promise.resolve([])),
      },
      $transaction: jest.fn(),
    };
    prisma.$transaction.mockImplementation((fn: (tx: unknown) => unknown) =>
      fn({ ...prisma, $executeRaw: () => Promise.resolve(1) }),
    );
    const orders = new RealOrdersService(
      prisma as unknown as PrismaService,
      {} as PromotionsService,
      {} as ShippingService,
      { dispatchOrderEmail: jest.fn() } as unknown as MailService,
      {} as TaxService,
      {} as MarketsContextService,
      {} as MarketPricingService,
      {} as ConfigService,
      {} as B2bService,
      ...personalizationCoreArgs(prisma as never),
    );
    return { orders, row };
  }

  it('the second call reports changed=false and pushes nothing', async () => {
    const { orders, row } = buildOrders();
    const notifyOrder = okPush();
    const notifications = { create: jest.fn(() => Promise.resolve()) };
    const mail = { dispatchOrderEmail: jest.fn(() => Promise.resolve()) };
    const payments = new PaymentsService(
      { get: () => undefined } as unknown as ConfigService,
      {} as PrismaService,
      {} as CryptoService,
      orders,
      notifications as unknown as NotificationsService,
      mail as unknown as MailService,
      {} as MarketsContextService,
      undefined,
      undefined,
      undefined,
      undefined,
      { notifyOrder } as unknown as OrderPushService,
    );
    type Finalize = (
      orderId: string,
      storeId: string | null,
      result: unknown,
      opts: { transfers: boolean },
    ) => Promise<void>;
    const finalize: Finalize = (...args) =>
      (
        payments as unknown as { finalizePaidOrder: Finalize }
      ).finalizePaidOrder(...args);

    const first = await orders.markOrderPaid('o1', 'pi_1');
    await finalize('o1', 's1', first, { transfers: false });
    const second = await orders.markOrderPaid('o1', 'pi_1');
    await finalize('o1', 's1', second, { transfers: false });

    expect(row.payment_status).toBe('paid');
    expect(first?.changed).toBe(true);
    expect(second?.changed).toBe(false);
    expect(notifyOrder).toHaveBeenCalledTimes(1);
    expect(notifyOrder).toHaveBeenCalledWith('o1', 'paid_order');
    expect(mail.dispatchOrderEmail).toHaveBeenCalledTimes(2);
  });
});

describe('KustomService: paid_order push', () => {
  const order = {
    id: 'o1',
    order_number: 'MS-1',
    total: 299,
    currency: 'SEK',
    kustom_order_id: 'k-1',
  };

  function build(
    changed: boolean[],
    push?: { notifyOrder: Notify | (() => never) },
  ) {
    const prisma = {
      order: {
        update: jest.fn(() => Promise.resolve({})),
        updateMany: jest.fn(() => Promise.resolve({ count: 1 })),
        findUnique: jest.fn(() => Promise.resolve(null)),
      },
      kustomCheckoutSession: {
        findFirst: jest.fn(() => Promise.resolve(null)),
      },
    };
    const markOrderPaid = jest.fn();
    for (const flag of changed) {
      markOrderPaid.mockResolvedValueOnce({
        ...paidResult(flag),
        order: { ...paidResult(flag).order, payment_method: 'KUSTOM' },
      });
    }
    const orders = { registerShippedHook: jest.fn(), markOrderPaid };
    const notifications = { create: jest.fn(() => Promise.resolve()) };
    const mail = { dispatchOrderEmail: jest.fn(() => Promise.resolve()) };
    const service = new KustomService(
      {} as ConfigService,
      prisma as unknown as PrismaService,
      {} as CryptoService,
      orders as unknown as OrdersService,
      notifications as unknown as NotificationsService,
      mail as unknown as MailService,
      {} as RevalidationService,
      {} as TaxService,
      {} as MarketsContextService,
      {} as B2bService,
      undefined,
      undefined,
      undefined,
      push as unknown as OrderPushService | undefined,
    );
    const client = {
      getOrder: jest.fn(() =>
        Promise.resolve({
          order_id: 'k-1',
          status: 'AUTHORIZED',
          order_amount: 29900,
          purchase_currency: 'SEK',
          merchant_reference1: 'o1',
        }),
      ),
      acknowledge: jest.fn(() => Promise.resolve()),
    } as unknown as KustomClient;
    return { service, client, mail };
  }

  it('pushes paid_order once when Kustom confirms the payment', async () => {
    const notifyOrder = okPush();
    const b = build([true], { notifyOrder });
    const res = await b.service.processCompletedCheckout(
      order,
      b.client,
      'k-1',
    );

    expect(res).toMatchObject({ paid: true, changed: true });
    expect(notifyOrder).toHaveBeenCalledTimes(1);
    expect(notifyOrder).toHaveBeenCalledWith('o1', 'paid_order');
    expect(b.mail.dispatchOrderEmail).toHaveBeenCalledWith(
      'o1',
      'new_order_owner',
    );
  });

  it('a replayed push / confirmation of a paid order pushes nothing more', async () => {
    const notifyOrder = okPush();
    const b = build([true, false, false], { notifyOrder });
    await b.service.processCompletedCheckout(order, b.client, 'k-1');
    await b.service.processCompletedCheckout(order, b.client, 'k-1');
    await b.service.processCompletedCheckout(order, b.client, 'k-1');

    expect(notifyOrder).toHaveBeenCalledTimes(1);
    expect(b.mail.dispatchOrderEmail).toHaveBeenCalledTimes(2);
  });

  it('the push does not wait for the emails', async () => {
    const notifyOrder = okPush();
    const b = build([true], { notifyOrder });
    // A mail provider that never answers.
    b.mail.dispatchOrderEmail.mockImplementation(
      () => new Promise<void>(() => {}),
    );
    void b.service.processCompletedCheckout(order, b.client, 'k-1');
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(notifyOrder).toHaveBeenCalledTimes(1);
  });

  it('an order Kustom has not authorized pushes nothing', async () => {
    const notifyOrder = okPush();
    const b = build([true], { notifyOrder });
    (b.client.getOrder as jest.Mock).mockResolvedValueOnce({
      order_id: 'k-1',
      status: 'CANCELLED',
      order_amount: 29900,
      purchase_currency: 'SEK',
      merchant_reference1: 'o1',
    });
    const res = await b.service.processCompletedCheckout(
      order,
      b.client,
      'k-1',
    );
    expect(res.paid).toBe(false);
    expect(notifyOrder).not.toHaveBeenCalled();
  });

  it('a failing push never fails the payment flow', async () => {
    const rejecting = build([true], {
      notifyOrder: jest.fn<Promise<unknown>, [string, string]>(() =>
        Promise.reject(new Error('expo down')),
      ),
    });
    await expect(
      rejecting.service.processCompletedCheckout(
        order,
        rejecting.client,
        'k-1',
      ),
    ).resolves.toMatchObject({ paid: true });

    const throwing = build([true], {
      notifyOrder: jest.fn((): never => {
        throw new Error('boom');
      }),
    });
    await expect(
      throwing.service.processCompletedCheckout(order, throwing.client, 'k-1'),
    ).resolves.toMatchObject({ paid: true });
  });
});
