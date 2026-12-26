import type { ConfigService } from '@nestjs/config';
import { StoreType } from '@prisma/client';
import { buildOrderCreate } from './__fixtures__/order-create.harness';
import { OrderPushService } from '../devices/order-push.service';
import type { PrismaService } from '../../prisma/prisma.service';

// M191 (ShopsDoor Orders app): a COD order pushes `new_order` to the store
// owner's phones at creation, next to the owner email. A card order pushes
// nothing here (its payment service pushes `paid_order` once it is paid).
// The push is never awaited and can never fail the order.

type Notify = jest.Mock<Promise<unknown>, [string]>;

const lines = [{ product_id: 'p1', variant_id: null, quantity: 1 }];

function build(notifyOrder?: Notify | (() => never)) {
  const h = buildOrderCreate({
    products: {
      p1: {
        creator_id: 'c1',
        provider_id: null,
        track_inventory: false,
        stock_quantity: null,
      },
    },
    storeType: StoreType.INDEPENDENT,
  });
  // The hook OrderPushService registers at module init.
  if (notifyOrder) h.service.registerNewOrderPush(notifyOrder);
  const mail = (
    h.service as unknown as { mail: { dispatchOrderEmail: jest.Mock } }
  ).mail;
  return { ...h, mail };
}

const okPush = (): Notify =>
  jest.fn<Promise<unknown>, [string]>(() =>
    Promise.resolve({ sent: 1, removed: 0 }),
  );

describe('order creation: push to the store owner', () => {
  it('a COD order pushes new_order exactly once, with the owner email', async () => {
    const notify = okPush();
    const h = build(notify);
    const order = (await h.place(lines, { payment_method: 'COD' })) as {
      id: string;
    };

    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(order.id);
    expect(h.mail.dispatchOrderEmail).toHaveBeenCalledWith(
      order.id,
      'new_order_owner',
    );
  });

  it('the push does not wait for the emails of the order', async () => {
    const notify = okPush();
    const h = build(notify);
    // A mail provider that never answers.
    h.mail.dispatchOrderEmail.mockImplementation(() => new Promise(() => {}));
    void h.place(lines, { payment_method: 'COD' });
    // Until the order flow is stuck in the first email.
    for (
      let i = 0;
      i < 200 && h.mail.dispatchOrderEmail.mock.calls.length === 0;
      i++
    ) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(h.mail.dispatchOrderEmail).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('a card order pushes nothing at creation', async () => {
    const notify = okPush();
    const h = build(notify);
    await h.place(lines, { payment_method: 'STRIPE' });
    expect(notify).not.toHaveBeenCalled();
    expect(h.mail.dispatchOrderEmail).not.toHaveBeenCalled();
  });

  it('works without a registered push sender', async () => {
    const h = build();
    await expect(
      h.place(lines, { payment_method: 'COD' }),
    ).resolves.toBeDefined();
  });

  it('a rejected push does not break order creation', async () => {
    const notify: Notify = jest.fn<Promise<unknown>, [string]>(() =>
      Promise.reject(new Error('expo down')),
    );
    const h = build(notify);
    await expect(
      h.place(lines, { payment_method: 'COD' }),
    ).resolves.toMatchObject({ id: expect.any(String) as string });
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('a push that throws synchronously does not break order creation', async () => {
    const notify = jest.fn((): never => {
      throw new Error('boom');
    });
    const h = build(notify);
    await expect(
      h.place(lines, { payment_method: 'COD' }),
    ).resolves.toMatchObject({ id: expect.any(String) as string });
  });

  it('a push that never settles does not hold the order back', async () => {
    const notify: Notify = jest.fn<Promise<unknown>, [string]>(
      () => new Promise(() => {}),
    );
    const h = build(notify);
    await expect(
      h.place(lines, { payment_method: 'COD' }),
    ).resolves.toBeDefined();
  });

  it('the real push service registers itself as new_order and never breaks order creation when it fails', async () => {
    const realFetch = global.fetch;
    const fetchMock = jest.fn(() => Promise.reject(new TypeError('offline')));
    global.fetch = fetchMock as unknown as typeof fetch;
    try {
      // A database that fails for the push only (its own double).
      const pushPrisma = {
        order: {
          findUnique: jest.fn(() => Promise.reject(new Error('db down'))),
        },
      };
      const h = build();
      const push = new OrderPushService(
        pushPrisma as unknown as PrismaService,
        { get: () => undefined } as unknown as ConfigService,
        h.service,
      );
      const notifyOrder = jest.spyOn(push, 'notifyOrder');
      push.onModuleInit();
      const order = (await h.place(lines, { payment_method: 'COD' })) as {
        id: string;
      };
      expect(notifyOrder).toHaveBeenCalledWith(order.id, 'new_order');
      await expect(
        h.place(lines, { payment_method: 'COD' }),
      ).resolves.toMatchObject({ id: expect.any(String) as string });
      // Let the fire-and-forget push finish: it swallowed its own error.
      await new Promise((resolve) => setImmediate(resolve));
      // One push attempt per order (two orders were placed above).
      expect(pushPrisma.order.findUnique).toHaveBeenCalledTimes(2);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      global.fetch = realFetch;
    }
  });
});
