import { PaymentMethod, StoreType } from '@prisma/client';
import { KustomService, type StoreContext } from './kustom.service';
import { KustomClient } from './kustom.client';
import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { CryptoService } from '../../../common/crypto/crypto.service';
import type { OrdersService } from '../../orders/orders.service';
import type { NotificationsService } from '../../notifications/notifications.service';
import type { MailService } from '../../mail/mail.service';
import type { RevalidationService } from '../../../common/revalidation/revalidation.service';
import type { TaxService } from '../../taxes/tax.service';
import type { MarketsContextService } from '../../markets/markets-context.service';
import type { B2bService } from '../../b2b/b2b.service';

// M190 terms-acceptance checkbox, order-first Kustom flow. The order is
// created on our own checkout page (where the checkbox lives) before any
// iframe exists, so the session endpoint only has to refuse an order that
// carries no acceptance while the store requires one.

jest.mock('./kustom.client', () => ({
  ...jest.requireActual<typeof import('./kustom.client')>('./kustom.client'),
  KustomClient: jest.fn(),
}));

const TERMS = {
  terms_url: 'https://mollstrands.se/kopvillkor',
  privacy_url: 'https://mollstrands.se/integritetspolicy',
  refund_url: null,
  terms_version: '2026-12',
};
const ACCEPTED = {
  accepted_at: '2026-12-22T10:15:30.000Z',
  // What the shopper accepted may differ from the setting of today.
  terms_url: 'https://mollstrands.se/kopvillkor-2026-12',
  privacy_url: 'https://mollstrands.se/integritetspolicy',
  refund_url: null,
  terms_version: '2026-12',
  text: 'Jag godkänner köpvillkoren och har tagit del av integritetspolicyn',
  locale: 'sv',
  source: 'checkbox',
  hash: 'abc123hash',
  ip: '203.0.113.7',
  user_agent: 'Mozilla/5.0 (X11)',
};

const storeCtx = (termsCheckbox?: typeof TERMS | null): StoreContext => ({
  id: 's1',
  slug: 'mollstrands',
  customDomain: null,
  name: 'Mollstrands',
  termsPath: null,
  store_type: StoreType.INDEPENDENT,
  is_active: true,
  primaryLocale: 'sv',
  currency: 'SEK',
  creator: {
    id: 'c1',
    kustom_enabled: true,
    kustom_merchant_id: 'PK1',
    kustom_shared_secret: 'enc',
    kustom_environment: 'playground',
  },
  market: null,
  ...(termsCheckbox !== undefined ? { termsCheckbox } : {}),
});

const orderRow = (over: Record<string, unknown> = {}) => ({
  id: 'o1',
  order_number: 'MS-1',
  subtotal: 250,
  shipping_cost: 49,
  discount_amount: 0,
  total: 299,
  currency: 'SEK',
  payment_method: PaymentMethod.KUSTOM,
  payment_status: 'awaiting_payment',
  kustom_order_id: null,
  kustom_push_token: 'push-token',
  store_id: 's1',
  market_id: null,
  hostname: null,
  locale: null,
  tax_lines: [],
  customer: { user_id: 'u1', user: { email: 'anna@example.com' } },
  address: {
    full_name: 'Anna Svensson',
    line1: 'Sturegatan 6',
    city: 'Stockholm',
    postal_code: '114 35',
    country_code: 'SE',
  },
  items: [
    {
      id: 'item-1',
      quantity: 2,
      unit_price: 125,
      total_price: 250,
      product: { translations: [{ locale: 'sv', title: 'Tröja' }] },
      variant: null,
      custom_product: null,
      design: null,
    },
  ],
  terms_acceptance: null,
  ...over,
});

function build(order: Record<string, unknown>, ctx: StoreContext) {
  const prisma = {
    order: {
      findUnique: jest.fn((_args: unknown) => Promise.resolve({ ...order })),
      update: jest.fn(() => Promise.resolve({})),
      updateMany: jest.fn(() => Promise.resolve({ count: 1 })),
    },
  };
  const createCheckout = jest.fn((payload: Record<string, unknown>) =>
    Promise.resolve({
      ...payload,
      order_id: 'k-1',
      html_snippet: '<div/>',
      status: 'checkout_incomplete',
    }),
  );
  const getCheckout = jest.fn(() =>
    Promise.resolve({ order_id: 'k-1', status: 'checkout_incomplete' }),
  );
  (KustomClient as unknown as jest.Mock).mockImplementation(() => ({
    createCheckout,
    getCheckout,
  }));
  const service = new KustomService(
    { get: () => 'https://stores.example.com' } as unknown as ConfigService,
    prisma as unknown as PrismaService,
    {} as CryptoService,
    { registerShippedHook: jest.fn() } as unknown as OrdersService,
    {} as NotificationsService,
    {} as MailService,
    {} as RevalidationService,
    {} as TaxService,
    {} as MarketsContextService,
    {
      kustomCustomerTypes: jest.fn(() => Promise.resolve(undefined)),
    } as unknown as B2bService,
  );
  jest.spyOn(service, 'loadOrderContext').mockResolvedValue(ctx);
  jest.spyOn(service, 'loadStoreContext').mockResolvedValue(ctx);
  jest.spyOn(service, 'credentialsFor').mockResolvedValue({
    merchantId: 'PK1',
    sharedSecret: 's',
    environment: 'playground',
    partnerId: null,
  });
  return { service, prisma, createCheckout, getCheckout };
}

beforeEach(() => (KustomClient as unknown as jest.Mock).mockClear());

describe('KustomService.createSession (order-first) with the terms checkbox', () => {
  it('setting on, order without an acceptance -> 400 CHECKOUT_TERMS_NOT_ACCEPTED, no Kustom call, nothing written', async () => {
    const b = build(orderRow(), storeCtx(TERMS));
    await expect(b.service.createSession('u1', 'o1')).rejects.toMatchObject({
      status: 400,
      response: {
        code: 'CHECKOUT_TERMS_NOT_ACCEPTED',
        message: 'You must accept the purchase terms to place this order.',
      },
    });
    expect(KustomClient).not.toHaveBeenCalled();
    expect(b.createCheckout).not.toHaveBeenCalled();
    expect(b.prisma.order.update).not.toHaveBeenCalled();
    expect(b.prisma.order.updateMany).not.toHaveBeenCalled();
  });

  it('a broken stored value counts as no acceptance', async () => {
    const b = build(
      orderRow({ terms_acceptance: { terms_url: 'x' } }),
      storeCtx(TERMS),
    );
    await expect(b.service.createSession('u1', 'o1')).rejects.toMatchObject({
      response: { code: 'CHECKOUT_TERMS_NOT_ACCEPTED' },
    });
  });

  it('the order read opts in to the omitted column', async () => {
    const b = build(orderRow({ terms_acceptance: ACCEPTED }), storeCtx(TERMS));
    await b.service.createSession('u1', 'o1');
    expect(b.prisma.order.findUnique.mock.calls[0][0]).toMatchObject({
      omit: { terms_acceptance: false },
    });
  });

  it('setting on, order with an acceptance -> session opened, terms link = the accepted one, no iframe checkbox', async () => {
    const b = build(orderRow({ terms_acceptance: ACCEPTED }), storeCtx(TERMS));
    const res = await b.service.createSession('u1', 'o1');
    expect(res).toMatchObject({ kustom_order_id: 'k-1' });
    const payload = b.createCheckout.mock.calls[0][0] as {
      merchant_urls: { terms: string };
      options: Record<string, unknown>;
    };
    expect(payload.merchant_urls.terms).toBe(
      'https://mollstrands.se/kopvillkor-2026-12',
    );
    expect(payload.options).not.toHaveProperty('additional_checkboxes');
    // The answer to the storefront carries nothing of the acceptance.
    expect(JSON.stringify(res)).not.toContain('203.0.113.7');
  });

  it('setting off: opened as before, identical payload with or without a stored acceptance', async () => {
    const payloads: string[] = [];
    for (const [order, ctx] of [
      [orderRow(), storeCtx()],
      [orderRow(), storeCtx(null)],
      // The store switched the setting off after the order was placed.
      [orderRow({ terms_acceptance: ACCEPTED }), storeCtx(null)],
    ] as const) {
      const b = build(order, ctx);
      await expect(b.service.createSession('u1', 'o1')).resolves.toMatchObject({
        kustom_order_id: 'k-1',
      });
      payloads.push(JSON.stringify(b.createCheckout.mock.calls[0][0]));
    }
    expect(new Set(payloads).size).toBe(1);
    expect(payloads[0]).toContain(
      '"terms":"https://stores.example.com/store/mollstrands/legal/terms"',
    );
    expect(payloads[0]).not.toContain('additional_checkboxes');
  });
});

describe('KustomService.confirmOrder with the terms checkbox', () => {
  const confirmed = (termsAcceptance: unknown) =>
    orderRow({ kustom_order_id: 'k-1', terms_acceptance: termsAcceptance });

  it('returns the public projection when the order has an acceptance', async () => {
    const b = build(confirmed(ACCEPTED), storeCtx(TERMS));
    const res = (await b.service.confirmOrder('o1')) as Record<string, unknown>;
    const { ip: _i, user_agent: _u, hash: _h, ...publicView } = ACCEPTED;
    void _i;
    void _u;
    void _h;
    expect(res.terms_acceptance).toStrictEqual(publicView);
    const json = JSON.stringify(res);
    for (const secret of ['203.0.113.7', 'Mozilla', 'abc123hash'])
      expect(json).not.toContain(secret);
    // The select names the column (it is omitted from default reads).
    expect(b.prisma.order.findUnique.mock.calls[0][0]).toMatchObject({
      select: { terms_acceptance: true },
    });
  });

  it('has no key for an order without one (answer unchanged)', async () => {
    const b = build(confirmed(null), storeCtx());
    const res = await b.service.confirmOrder('o1');
    expect(res).not.toHaveProperty('terms_acceptance');
    expect(Object.keys(res)).toEqual([
      'order_id',
      'order_number',
      'kustom_order_id',
      'status',
      'checkout_status',
      'payment_status',
      'html_snippet',
    ]);
  });
});
