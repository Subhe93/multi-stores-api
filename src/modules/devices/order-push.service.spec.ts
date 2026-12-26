import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import {
  EXPO_PUSH_BATCH,
  EXPO_PUSH_URL,
  EXPO_RECEIPT_DELAY_MS,
  EXPO_RECEIPTS_URL,
  OrderPushService,
  PUSH_DEVICE_MAX_IDLE_DAYS,
} from './order-push.service';
import {
  buildOrderPushMessage,
  formatPushTotal,
  type ExpoPushMessage,
} from './order-push.messages';
import {
  buildPushPrisma,
  type OrderRow,
  type StoreRow,
} from './__fixtures__/push-prisma.double';

// M191: the push of a new / paid order goes to the devices of the CREATOR who
// owns the order's store, through the Expo Push API. It carries the order
// number and the total only, never throws, and forgets a token Expo reports
// as DeviceNotRegistered.

const TOKEN_A1 = 'ExponentPushToken[owner-a-phone-1]';
const TOKEN_A2 = 'ExponentPushToken[owner-a-phone-2]';
const TOKEN_B1 = 'ExponentPushToken[owner-b-phone-1]';

// Customer data that sits on the order rows and must never reach a push.
const CUSTOMER_SECRETS = [
  'Anna',
  'Svensson',
  'anna.svensson@example.com',
  '+46701234567',
  'Sturegatan 6',
  'Malmö',
  '21111',
  'Personalised mug',
];

const customerData = {
  customer: {
    first_name: 'Anna',
    last_name: 'Svensson',
    phone: '+46701234567',
    user: { email: 'anna.svensson@example.com' },
  },
  address: {
    full_name: 'Anna Svensson',
    line1: 'Sturegatan 6',
    city: 'Malmö',
    postal_code: '21111',
    phone: '+46701234567',
  },
  items: [{ title: 'Personalised mug', quantity: 2 }],
};

const orders = (): OrderRow[] => [
  {
    id: 'order-a',
    order_number: 'ORD-A1',
    total: 499,
    currency: 'SEK',
    store_id: 'store-a',
    deleted_at: null,
    ...customerData,
  },
  {
    id: 'order-b',
    order_number: 'ORD-B1',
    total: 1250.5,
    currency: 'EUR',
    store_id: 'store-b',
    deleted_at: null,
    ...customerData,
  },
];

const stores = (): StoreRow[] => [
  {
    id: 'store-a',
    owner: { id: 'owner-a', role: 'CREATOR', status: 'ACTIVE' },
  },
  {
    id: 'store-b',
    owner: { id: 'owner-b', role: 'CREATOR', status: 'ACTIVE' },
  },
];

const device = (
  user_id: string,
  expo_push_token: string,
  locale = 'en',
  last_seen_at?: Date,
) => ({
  user_id,
  expo_push_token,
  platform: 'android',
  locale,
  ...(last_seen_at ? { last_seen_at } : {}),
});

type Ticket = Record<string, unknown>;
type FetchInit = { headers: Record<string, string>; body: string };

/** Answers every request with one ticket per message (default: all ok). */
function mockExpo(ticketFor: (message: ExpoPushMessage) => Ticket = okTicket) {
  const mock = jest.fn((_url: string, init: FetchInit) => {
    const messages = JSON.parse(init.body) as ExpoPushMessage[];
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ data: messages.map(ticketFor) }),
    });
  });
  global.fetch = mock as unknown as typeof fetch;
  return {
    mock,
    /** Every message of every request. */
    messages: (): ExpoPushMessage[] =>
      mock.mock.calls.flatMap(
        (call) => JSON.parse(call[1].body) as ExpoPushMessage[],
      ),
    headers: (): Record<string, string> => mock.mock.calls[0][1].headers,
  };
}

function okTicket(): Ticket {
  return { status: 'ok', id: 'ticket-1' };
}

function build(
  seed: Parameters<typeof buildPushPrisma>[0],
  env: Record<string, string | undefined> = {},
) {
  const db = buildPushPrisma({ orders: orders(), stores: stores(), ...seed });
  const service = new OrderPushService(db.asPrisma, {
    get: (key: string) => env[key],
  } as unknown as ConfigService);
  return { db, service };
}

const realFetch = global.fetch;
let logged: string[];

beforeEach(() => {
  logged = [];
  const capture = (message: unknown) => {
    logged.push(String(message));
  };
  jest.spyOn(Logger.prototype, 'log').mockImplementation(capture);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(capture);
  jest.spyOn(Logger.prototype, 'error').mockImplementation(capture);
});

afterEach(() => {
  global.fetch = realFetch;
  jest.restoreAllMocks();
});

describe('OrderPushService: recipients', () => {
  it('sends one message per device of the store owner', async () => {
    const expo = mockExpo();
    const { service } = build({
      devices: [device('owner-a', TOKEN_A1), device('owner-a', TOKEN_A2)],
    });
    const result = await service.notifyOrder('order-a', 'new_order');

    expect(result).toEqual({ sent: 2, removed: 0 });
    expect(expo.mock).toHaveBeenCalledTimes(1);
    expect(expo.mock.mock.calls[0][0]).toBe(EXPO_PUSH_URL);
    expect(
      expo
        .messages()
        .map((m) => m.to)
        .sort(),
    ).toEqual([TOKEN_A1, TOKEN_A2]);
  });

  it('store scoping: the owner of store A never receives store B’s order', async () => {
    const expo = mockExpo();
    const { service } = build({
      devices: [device('owner-a', TOKEN_A1), device('owner-b', TOKEN_B1)],
    });

    await service.notifyOrder('order-b', 'paid_order');
    expect(expo.messages().map((m) => m.to)).toEqual([TOKEN_B1]);
    expect(expo.messages()[0].data.order_id).toBe('order-b');

    expo.mock.mockClear();
    await service.notifyOrder('order-a', 'new_order');
    expect(expo.messages().map((m) => m.to)).toEqual([TOKEN_A1]);
    expect(expo.messages()[0].data.order_id).toBe('order-a');
  });

  it('store scoping: with no device of the owner nothing is sent, whoever else has one', async () => {
    const expo = mockExpo();
    const { service } = build({ devices: [device('owner-b', TOKEN_B1)] });
    const result = await service.notifyOrder('order-a', 'new_order');
    expect(result).toEqual({ sent: 0, removed: 0, reason: 'no_devices' });
    expect(expo.mock).not.toHaveBeenCalled();
  });

  it('a device of a customer or of another staff account is never a recipient', async () => {
    const expo = mockExpo();
    const { service } = build({
      devices: [
        device('owner-a', TOKEN_A1),
        device('customer-1', 'ExponentPushToken[customer]'),
        device('admin-1', 'ExponentPushToken[admin]'),
      ],
    });
    await service.notifyOrder('order-a', 'new_order');
    expect(expo.messages().map((m) => m.to)).toEqual([TOKEN_A1]);
  });

  it.each([
    ['an unknown order', 'missing', {}, 'order_not_found'],
    [
      'a trashed order',
      'order-a',
      { orders: [{ ...orders()[0], deleted_at: new Date() }] },
      'order_deleted',
    ],
    [
      'an order without a store',
      'order-a',
      { orders: [{ ...orders()[0], store_id: null }] },
      'no_store',
    ],
    [
      'a store without an owner',
      'order-a',
      { stores: [{ id: 'store-a', owner: null }] },
      'no_owner',
    ],
    [
      'a suspended owner',
      'order-a',
      {
        stores: [
          {
            id: 'store-a',
            owner: { id: 'owner-a', role: 'CREATOR', status: 'SUSPENDED' },
          },
        ],
      },
      'no_owner',
    ],
    [
      'an owner account that is not a CREATOR',
      'order-a',
      {
        stores: [
          {
            id: 'store-a',
            owner: { id: 'owner-a', role: 'CUSTOMER', status: 'ACTIVE' },
          },
        ],
      },
      'no_owner',
    ],
  ])('%s sends nothing', async (_name, orderId, seed, reason) => {
    const expo = mockExpo();
    const { service } = build({
      devices: [device('owner-a', TOKEN_A1)],
      ...seed,
    });
    const result = await service.notifyOrder(orderId, 'new_order');
    expect(result).toEqual({ sent: 0, removed: 0, reason });
    expect(expo.mock).not.toHaveBeenCalled();
  });
});

describe('OrderPushService: message shape', () => {
  it('new_order: data, channel "orders", default sound, high priority', async () => {
    const expo = mockExpo();
    const { service } = build({ devices: [device('owner-a', TOKEN_A1)] });
    await service.notifyOrder('order-a', 'new_order');

    expect(expo.messages()).toEqual([
      {
        to: TOKEN_A1,
        title: 'New order',
        // Intl puts a no-break space between the code and the amount.
        body: expect.stringMatching(/^Order ORD-A1 · SEK\s499\.00$/) as string,
        data: {
          type: 'new_order',
          order_id: 'order-a',
          order_number: 'ORD-A1',
        },
        channelId: 'orders',
        sound: 'default',
        priority: 'high',
      },
    ]);
  });

  it('paid_order: data, channel "paid-orders", the bundled sound, high priority', async () => {
    const expo = mockExpo();
    const { service } = build({ devices: [device('owner-b', TOKEN_B1)] });
    await service.notifyOrder('order-b', 'paid_order');

    expect(expo.messages()).toEqual([
      {
        to: TOKEN_B1,
        title: 'New paid order',
        body: 'Order ORD-B1 · €1,250.50',
        data: {
          type: 'paid_order',
          order_id: 'order-b',
          order_number: 'ORD-B1',
        },
        channelId: 'paid-orders',
        sound: 'paid_order.wav',
        priority: 'high',
      },
    ]);
  });

  it.each([
    ['zero', 0],
    ['missing', null],
  ])(
    'paid_order with a %s total is sent as a plain new_order (no money arrived)',
    async (_name, total) => {
      const expo = mockExpo();
      const { service } = build({
        devices: [device('owner-b', TOKEN_B1)],
        orders: [{ ...orders()[1], total: total as unknown as number }],
      });
      await service.notifyOrder('order-b', 'paid_order');

      const [message] = expo.messages();
      expect(message.title).toBe('New order');
      expect(message.data).toEqual({
        type: 'new_order',
        order_id: 'order-b',
        order_number: 'ORD-B1',
      });
      expect(message.channelId).toBe('orders');
      expect(message.sound).toBe('default');
    },
  );

  it('each device gets the text in its own stored locale', async () => {
    const expo = mockExpo();
    const { service } = build({
      devices: [
        device('owner-a', 'ExponentPushToken[ar]', 'ar'),
        device('owner-a', 'ExponentPushToken[en]', 'en'),
        device('owner-a', 'ExponentPushToken[sv]', 'sv'),
        // An unexpected stored value falls back to English.
        device('owner-a', 'ExponentPushToken[xx]', 'de'),
      ],
    });
    await service.notifyOrder('order-a', 'paid_order');
    const byToken = new Map(expo.messages().map((m) => [m.to, m]));

    expect(byToken.get('ExponentPushToken[ar]')?.title).toBe('طلب مدفوع جديد');
    expect(byToken.get('ExponentPushToken[ar]')?.body).toMatch(
      /^الطلب ORD-A1 · /,
    );
    // Latin digits in Arabic too.
    expect(byToken.get('ExponentPushToken[ar]')?.body).toContain('499');
    expect(byToken.get('ExponentPushToken[en]')?.title).toBe('New paid order');
    expect(byToken.get('ExponentPushToken[sv]')?.title).toBe('Ny betald order');
    expect(byToken.get('ExponentPushToken[sv]')?.body).toMatch(
      /^Order ORD-A1 · 499,00\skr$/,
    );
    expect(byToken.get('ExponentPushToken[xx]')?.title).toBe('New paid order');

    await service.notifyOrder('order-a', 'new_order');
    const titles = expo
      .messages()
      .slice(4)
      .map((m) => m.title);
    expect(titles).toEqual(['طلب جديد', 'New order', 'Ny order', 'New order']);
  });

  it('no customer data anywhere in the request: name, email, phone, address, items', async () => {
    const expo = mockExpo();
    const { service, db } = build({
      devices: [
        device('owner-a', TOKEN_A1, 'ar'),
        device('owner-a', TOKEN_A2, 'sv'),
      ],
    });
    await service.notifyOrder('order-a', 'new_order');
    await service.notifyOrder('order-a', 'paid_order');

    const sentBodies = expo.mock.mock.calls.map((call) => call[1].body);
    expect(sentBodies).toHaveLength(2);
    for (const body of sentBodies) {
      for (const secret of CUSTOMER_SECRETS) {
        expect(body).not.toContain(secret);
      }
    }
    // The order is read without its customer, address or items at all.
    for (const call of db.prisma.order.findUnique.mock.calls) {
      expect(Object.keys(call[0].select ?? {}).sort()).toEqual([
        'currency',
        'deleted_at',
        'id',
        'order_number',
        'store_id',
        'total',
      ]);
    }
    // A message has exactly the contract's fields.
    for (const message of expo.messages()) {
      expect(Object.keys(message).sort()).toEqual([
        'body',
        'channelId',
        'data',
        'priority',
        'sound',
        'title',
        'to',
      ]);
      expect(Object.keys(message.data).sort()).toEqual([
        'order_id',
        'order_number',
        'type',
      ]);
    }
  });

  it('the builder formats zero-decimal currencies and survives an unknown one', () => {
    expect(formatPushTotal(1200, 'JPY', 'en')).toBe('¥1,200');
    expect(formatPushTotal('299.5', 'SEK', 'en')).toMatch(/^SEK\s299\.50$/);
    expect(formatPushTotal(10, 'not-a-currency', 'en')).toBe(
      'not-a-currency 10.00',
    );
    const message = buildOrderPushMessage(
      { expo_push_token: TOKEN_A1, locale: 'sv' },
      { id: 'o1', order_number: 'ORD-1', total: null, currency: 'SEK' },
      'new_order',
    );
    expect(message.body).toMatch(/^Order ORD-1 · 0,00\skr$/);
  });
});

describe('OrderPushService: Expo request', () => {
  it('sends no Authorization header without EXPO_ACCESS_TOKEN', async () => {
    const expo = mockExpo();
    const { service } = build({ devices: [device('owner-a', TOKEN_A1)] });
    await service.notifyOrder('order-a', 'new_order');
    expect(expo.headers()).toEqual({
      Accept: 'application/json',
      'Content-Type': 'application/json',
    });
  });

  it('sends the optional access token as a Bearer header and never logs it', async () => {
    const expo = mockExpo();
    const { service } = build(
      { devices: [device('owner-a', TOKEN_A1)] },
      { EXPO_ACCESS_TOKEN: 'expo-secret-value' },
    );
    await service.notifyOrder('order-a', 'new_order');
    expect(expo.headers().Authorization).toBe('Bearer expo-secret-value');
    expect(logged.join('\n')).not.toContain('expo-secret-value');
  });

  it('batches at most 100 messages per request', async () => {
    const expo = mockExpo();
    const many = Array.from({ length: 2 * EXPO_PUSH_BATCH + 5 }, (_, i) =>
      device('owner-a', `ExponentPushToken[device-${i}]`),
    );
    const { service } = build({ devices: many });
    const result = await service.notifyOrder('order-a', 'new_order');

    expect(result.sent).toBe(205);
    expect(
      expo.mock.mock.calls.map(
        (call) => (JSON.parse(call[1].body) as unknown[]).length,
      ),
    ).toEqual([100, 100, 5]);
    expect(new Set(expo.messages().map((m) => m.to)).size).toBe(205);
  });

  it('passes an abort signal (timeout) with every request', async () => {
    const expo = mockExpo();
    const { service } = build({ devices: [device('owner-a', TOKEN_A1)] });
    await service.notifyOrder('order-a', 'new_order');
    const init = expo.mock.mock.calls[0][1] as unknown as {
      signal?: AbortSignal;
      method?: string;
    };
    expect(init.method).toBe('POST');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });
});

describe('OrderPushService: DeviceNotRegistered', () => {
  it('deletes the token Expo no longer knows and keeps the others', async () => {
    mockExpo((message) =>
      message.to === TOKEN_A2
        ? {
            status: 'error',
            message: 'The recipient device is not registered',
            details: { error: 'DeviceNotRegistered' },
          }
        : okTicket(),
    );
    const { service, db } = build({
      devices: [
        device('owner-a', TOKEN_A1),
        device('owner-a', TOKEN_A2),
        device('owner-b', TOKEN_B1),
      ],
    });
    const result = await service.notifyOrder('order-a', 'new_order');

    expect(result).toEqual({ sent: 1, removed: 1 });
    expect(db.tokensOf('owner-a')).toEqual([TOKEN_A1]);
    expect(db.tokensOf('owner-b')).toEqual([TOKEN_B1]);
  });

  it('keeps the token on any other ticket error', async () => {
    mockExpo(() => ({
      status: 'error',
      message: 'rate limited',
      details: { error: 'MessageRateExceeded' },
    }));
    const { service, db } = build({ devices: [device('owner-a', TOKEN_A1)] });
    const result = await service.notifyOrder('order-a', 'new_order');
    expect(result).toEqual({ sent: 0, removed: 0, reason: 'failed' });
    expect(db.tokensOf('owner-a')).toEqual([TOKEN_A1]);
  });

  it('deletes nothing when the tickets cannot be matched to the messages', async () => {
    global.fetch = jest.fn(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            data: [
              { status: 'error', details: { error: 'DeviceNotRegistered' } },
            ],
          }),
      }),
    ) as unknown as typeof fetch;
    const { service, db } = build({
      devices: [device('owner-a', TOKEN_A1), device('owner-a', TOKEN_A2)],
    });
    const result = await service.notifyOrder('order-a', 'new_order');
    expect(result.removed).toBe(0);
    expect(db.tokensOf('owner-a')).toEqual([TOKEN_A1, TOKEN_A2]);
  });
});

describe('OrderPushService: failures never surface', () => {
  const failures: [string, () => void][] = [
    [
      'a network error',
      () => {
        global.fetch = jest.fn(() =>
          Promise.reject(new TypeError(`fetch failed for ${TOKEN_A1}`)),
        ) as unknown as typeof fetch;
      },
    ],
    [
      'an HTTP 500 from Expo',
      () => {
        global.fetch = jest.fn(() =>
          Promise.resolve({
            ok: false,
            status: 500,
            json: () => Promise.resolve({ errors: [{ message: TOKEN_A1 }] }),
          }),
        ) as unknown as typeof fetch;
      },
    ],
    [
      'a body that is not JSON',
      () => {
        global.fetch = jest.fn(() =>
          Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.reject(new SyntaxError('Unexpected token <')),
          }),
        ) as unknown as typeof fetch;
      },
    ],
  ];

  it.each(failures)(
    '%s resolves, keeps the device and logs no token',
    async (_name, arrange) => {
      arrange();
      const { service, db } = build({ devices: [device('owner-a', TOKEN_A1)] });
      await expect(
        service.notifyOrder('order-a', 'new_order'),
      ).resolves.toEqual({ sent: 0, removed: 0, reason: 'failed' });
      expect(db.tokensOf('owner-a')).toEqual([TOKEN_A1]);
      expect(logged.length).toBeGreaterThan(0);
      expect(logged.join('\n')).not.toContain(TOKEN_A1);
      expect(logged.join('\n')).not.toContain('owner-a-phone-1');
    },
  );

  it('a database error resolves too, without logging its message', async () => {
    const expo = mockExpo();
    const { service, db } = build({ devices: [device('owner-a', TOKEN_A1)] });
    db.prisma.order.findUnique.mockImplementation(() =>
      Promise.reject(new Error('connection refused for Anna Svensson')),
    );
    await expect(service.notifyOrder('order-a', 'new_order')).resolves.toEqual({
      sent: 0,
      removed: 0,
      reason: 'failed',
    });
    expect(expo.mock).not.toHaveBeenCalled();
    expect(logged.join('\n')).not.toContain('Anna');
  });

  it('a normal run logs the order id and counts only', async () => {
    mockExpo();
    const { service } = build({
      devices: [device('owner-a', TOKEN_A1, 'sv')],
    });
    await service.notifyOrder('order-a', 'paid_order');
    expect(logged).toEqual([
      'Order push (paid_order) for order order-a: 1/1 accepted by Expo (not yet delivery), 0 stale device(s) removed',
    ]);
  });
});

describe('OrderPushService: push receipts', () => {
  type Receipt = Record<string, unknown>;

  /**
   * Tickets: every message is accepted with the id `ticket:<token>`.
   * Receipts: answered from `receipts` (ticket id -> receipt).
   */
  function mockExpoWithReceipts(receipts: Record<string, Receipt>) {
    const mock = jest.fn((url: string, init: FetchInit) => {
      if (url === EXPO_RECEIPTS_URL) {
        const { ids } = JSON.parse(init.body) as { ids: string[] };
        const data: Record<string, Receipt> = {};
        for (const id of ids) if (receipts[id]) data[id] = receipts[id];
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ data }),
        });
      }
      const messages = JSON.parse(init.body) as ExpoPushMessage[];
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            data: messages.map((m) => ({
              status: 'ok',
              id: `ticket:${m.to}`,
            })),
          }),
      });
    });
    global.fetch = mock as unknown as typeof fetch;
    return {
      mock,
      receiptCalls: () =>
        mock.mock.calls.filter((call) => call[0] === EXPO_RECEIPTS_URL),
    };
  }

  const notRegistered = {
    status: 'error',
    message: `"${TOKEN_A2}" is not a registered push notification recipient`,
    details: { error: 'DeviceNotRegistered' },
  };

  afterEach(() => {
    jest.useRealTimers();
  });

  it('checks the receipts once, 15 minutes after the send, and deletes the uninstalled phone', async () => {
    jest.useFakeTimers();
    const expo = mockExpoWithReceipts({
      [`ticket:${TOKEN_A1}`]: { status: 'ok' },
      [`ticket:${TOKEN_A2}`]: notRegistered,
    });
    const { service, db } = build({
      devices: [
        device('owner-a', TOKEN_A1),
        device('owner-a', TOKEN_A2),
        device('owner-b', TOKEN_B1),
      ],
    });
    // The tickets say "ok" for both: nothing is deleted at send time.
    await expect(service.notifyOrder('order-a', 'new_order')).resolves.toEqual({
      sent: 2,
      removed: 0,
    });
    expect(db.tokensOf('owner-a')).toEqual([TOKEN_A1, TOKEN_A2]);

    await jest.advanceTimersByTimeAsync(EXPO_RECEIPT_DELAY_MS - 1);
    expect(expo.receiptCalls()).toHaveLength(0);
    await jest.advanceTimersByTimeAsync(1);

    expect(expo.receiptCalls()).toHaveLength(1);
    expect(JSON.parse(expo.receiptCalls()[0][1].body)).toEqual({
      ids: [`ticket:${TOKEN_A1}`, `ticket:${TOKEN_A2}`],
    });
    expect(db.tokensOf('owner-a')).toEqual([TOKEN_A1]);
    expect(db.tokensOf('owner-b')).toEqual([TOKEN_B1]);
    // Once only.
    await jest.advanceTimersByTimeAsync(EXPO_RECEIPT_DELAY_MS * 4);
    expect(expo.receiptCalls()).toHaveLength(1);
    expect(logged.join('\n')).not.toContain('owner-a-phone');
  });

  it('logs the error class of a credentials problem and keeps the device', async () => {
    mockExpoWithReceipts({
      t1: {
        status: 'error',
        message: `sender mismatch for ${TOKEN_A1}`,
        details: { error: 'MismatchSenderId' },
      },
      t2: { status: 'error', details: { error: 'InvalidCredentials' } },
    });
    const { service, db } = build({
      devices: [device('owner-a', TOKEN_A1), device('owner-a', TOKEN_A2)],
    });
    const result = await service.checkReceipts(
      'order-a',
      'owner-a',
      [
        { id: 't1', token: TOKEN_A1 },
        { id: 't2', token: TOKEN_A2 },
      ],
      new Date(),
    );
    expect(result).toEqual({ delivered: 0, removed: 0, errors: 2, missing: 0 });
    expect(db.tokensOf('owner-a')).toEqual([TOKEN_A1, TOKEN_A2]);
    expect(logged).toEqual([
      'Order push receipts for order order-a: 0/2 delivered to FCM/APNs, 0 unregistered device(s) removed, 0 without receipt, errors: MismatchSenderId x1, InvalidCredentials x1',
    ]);
  });

  it('never echoes an unexpected error value into the log', async () => {
    mockExpoWithReceipts({
      t1: { status: 'error', details: { error: `bad ${TOKEN_A1}` } },
    });
    const { service } = build({ devices: [device('owner-a', TOKEN_A1)] });
    await service.checkReceipts(
      'order-a',
      'owner-a',
      [{ id: 't1', token: TOKEN_A1 }],
      new Date(),
    );
    expect(logged.join('\n')).toContain('UnknownError x1');
    expect(logged.join('\n')).not.toContain('owner-a-phone-1');
  });

  it('a token bound to another account since the send is left alone', async () => {
    mockExpoWithReceipts({ t1: notRegistered });
    // The phone signed in with owner B after the push to owner A.
    const { service, db } = build({ devices: [device('owner-b', TOKEN_A2)] });
    const result = await service.checkReceipts(
      'order-a',
      'owner-a',
      [{ id: 't1', token: TOKEN_A2 }],
      new Date(),
    );
    expect(result.removed).toBe(0);
    expect(db.tokensOf('owner-b')).toEqual([TOKEN_A2]);
  });

  it('a device registered again after the send is kept', async () => {
    mockExpoWithReceipts({ t1: notRegistered });
    const sentAt = new Date(Date.now() - EXPO_RECEIPT_DELAY_MS);
    const { service, db } = build({
      devices: [device('owner-a', TOKEN_A2, 'en', new Date())],
    });
    const result = await service.checkReceipts(
      'order-a',
      'owner-a',
      [{ id: 't1', token: TOKEN_A2 }],
      sentAt,
    );
    expect(result.removed).toBe(0);
    expect(db.tokensOf('owner-a')).toEqual([TOKEN_A2]);
  });

  it('a receipt Expo does not have yet deletes nothing and is counted', async () => {
    mockExpoWithReceipts({});
    const { service, db } = build({ devices: [device('owner-a', TOKEN_A1)] });
    const result = await service.checkReceipts(
      'order-a',
      'owner-a',
      [{ id: 't1', token: TOKEN_A1 }],
      new Date(),
    );
    expect(result).toEqual({ delivered: 0, removed: 0, errors: 0, missing: 1 });
    expect(db.tokensOf('owner-a')).toEqual([TOKEN_A1]);
  });

  it('a failing receipts request resolves, keeps the device and logs no token', async () => {
    global.fetch = jest.fn(() =>
      Promise.reject(new TypeError(`fetch failed for ${TOKEN_A1}`)),
    ) as unknown as typeof fetch;
    const { service, db } = build({ devices: [device('owner-a', TOKEN_A1)] });
    await expect(
      service.checkReceipts(
        'order-a',
        'owner-a',
        [{ id: 't1', token: TOKEN_A1 }],
        new Date(),
      ),
    ).resolves.toEqual({ delivered: 0, removed: 0, errors: 0, missing: 1 });
    expect(db.tokensOf('owner-a')).toEqual([TOKEN_A1]);
    expect(logged.join('\n')).toContain('network error (TypeError)');
    expect(logged.join('\n')).not.toContain('owner-a-phone-1');
  });

  it('no receipt check is planned when Expo accepted nothing', async () => {
    jest.useFakeTimers();
    const expo = mockExpo(() => ({
      status: 'error',
      details: { error: 'MessageRateExceeded' },
    }));
    const { service } = build({ devices: [device('owner-a', TOKEN_A1)] });
    await service.notifyOrder('order-a', 'new_order');
    await jest.advanceTimersByTimeAsync(EXPO_RECEIPT_DELAY_MS * 2);
    expect(expo.mock).toHaveBeenCalledTimes(1);
  });

  it('shutdown drops the planned checks', async () => {
    jest.useFakeTimers();
    const expo = mockExpoWithReceipts({});
    const { service } = build({ devices: [device('owner-a', TOKEN_A1)] });
    await service.notifyOrder('order-a', 'new_order');
    service.onModuleDestroy();
    await jest.advanceTimersByTimeAsync(EXPO_RECEIPT_DELAY_MS * 2);
    expect(expo.receiptCalls()).toHaveLength(0);
  });
});

describe('OrderPushService: devices not seen for a long time', () => {
  const DAY = 24 * 60 * 60 * 1000;

  it('a device idle past the limit is deleted and not pushed to; a recent one is', async () => {
    const expo = mockExpo();
    const { service, db } = build({
      devices: [
        device('owner-a', TOKEN_A1),
        device(
          'owner-a',
          TOKEN_A2,
          'en',
          new Date(Date.now() - (PUSH_DEVICE_MAX_IDLE_DAYS + 1) * DAY),
        ),
        // Another owner's idle phone is not this order's business.
        device(
          'owner-b',
          TOKEN_B1,
          'en',
          new Date(Date.now() - (PUSH_DEVICE_MAX_IDLE_DAYS + 1) * DAY),
        ),
      ],
    });
    const result = await service.notifyOrder('order-a', 'new_order');

    expect(result).toEqual({ sent: 1, removed: 0 });
    expect(expo.messages().map((m) => m.to)).toEqual([TOKEN_A1]);
    expect(db.tokensOf('owner-a')).toEqual([TOKEN_A1]);
    expect(db.tokensOf('owner-b')).toEqual([TOKEN_B1]);
  });

  it('a device seen just inside the limit still gets the push', async () => {
    const expo = mockExpo();
    const { service } = build({
      devices: [
        device(
          'owner-a',
          TOKEN_A1,
          'en',
          new Date(Date.now() - (PUSH_DEVICE_MAX_IDLE_DAYS - 1) * DAY),
        ),
      ],
    });
    await service.notifyOrder('order-a', 'new_order');
    expect(expo.messages()).toHaveLength(1);
  });
});

describe('OrderPushService: owner lookup', () => {
  it('reads the owner through Store -> creator -> user, by the order store id', async () => {
    mockExpo();
    const { service, db } = build({ devices: [device('owner-a', TOKEN_A1)] });
    await service.notifyOrder('order-a', 'new_order');
    expect(db.prisma.store.findUnique).toHaveBeenCalledWith({
      where: { id: 'store-a' },
      select: {
        creator: {
          select: { user: { select: { id: true, role: true, status: true } } },
        },
      },
    });
  });
});
