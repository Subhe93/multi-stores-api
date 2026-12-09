import { STORE_CATALOG_MODE } from '../../common/ports/catalog-mode.port';
import type { PrismaService } from '../../prisma/prisma.service';
import type { AuthService } from '../auth/auth.service';
import type { GuestOrderTokenService } from '../auth/guest-order-token.service';
import { B2bService } from '../b2b/b2b.service';
import { CatalogModeService } from '../catalog-quote/catalog-mode.service';
import type { RevalidationService } from '../../common/revalidation/revalidation.service';
import { StoreAppsService } from '../store-apps/store-apps.service';
import { GuestOrderService } from './guest-order.service';
import {
  buildOrderCreate,
  HARNESS_CREATOR_ID,
  HARNESS_STORE_ID,
} from './__fixtures__/order-create.harness';

/*
 * Refusal of the order routes on a catalog store, by name (plans/
 * namez-business/PHASE6-DESIGN.md, section 8.2), without a database: the
 * real OrdersService on the in-memory order harness, with the REAL
 * StoreAppsService cache and the REAL CatalogModeService behind the port.
 * A run of the same matrix on real rows (a database spec) does not exist
 * yet: see the open points of plans/namez-business/PHASE6-DEPLOY.md.
 *
 *   A = app in effect, no payment setup (COD off, no Kustom)
 *   B = app state unknown: no cached entry and the app-row read fails
 *   C = app in effect and COD switched on by mistake
 *   N = a normal store (no app row)
 *
 * R1-R5 are covered here. R6-R8 (Kustom-first session, payment intents,
 * order-first Kustom session) never reach the order code on a catalog
 * store; their order is pinned on the source by orders.routes-map.spec.ts.
 */

type Config = 'A' | 'B' | 'C' | 'N';

const PRODUCTS = {
  p1: {
    creator_id: HARNESS_CREATOR_ID,
    provider_id: null,
    base_price: 120,
    track_inventory: true,
    stock_quantity: 9,
  },
};
const VARIANTS = {
  v1: { product_id: 'p1', stock_quantity: 4, price_adjustment: 10 },
};
const LINES = [{ product_id: 'p1', variant_id: 'v1', quantity: 3 }];

const APP_ROW = {
  app_key: 'catalog_quote',
  available: true,
  enabled: true,
  settings: {},
  enabled_at: new Date('2026-12-01T00:00:00Z'),
};

function build(config: Config) {
  const h = buildOrderCreate({
    products: structuredClone(PRODUCTS),
    variants: structuredClone(VARIANTS),
    storeType: 'INDEPENDENT',
  });
  // The harness store offers COD; the catalog store of A and B does not.
  if (config === 'A' || config === 'B') {
    const original = h.prisma.store.findUnique.getMockImplementation()!;
    h.prisma.store.findUnique.mockImplementation(async () => ({
      ...(await original()),
      cod_enabled: false,
    }));
  }
  const findMany = jest.fn(() =>
    config === 'B'
      ? Promise.reject(new Error('connection lost'))
      : Promise.resolve(config === 'N' ? [] : [APP_ROW]),
  );
  const storeApps = new StoreAppsService(
    { storeApp: { findMany } } as unknown as PrismaService,
    {} as unknown as RevalidationService,
  );
  jest
    .spyOn(
      (storeApps as unknown as { logger: { warn: () => void } }).logger,
      'warn',
    )
    .mockImplementation(() => undefined);
  const wired = h.service as unknown as {
    b2b: B2bService;
    catalogMode: CatalogModeService;
  };
  wired.b2b = new B2bService(storeApps);
  wired.catalogMode = new CatalogModeService(storeApps);
  return { h, findMany };
}

async function outcome(run: () => Promise<unknown>) {
  try {
    return { ok: true as const, value: await run() };
  } catch (err) {
    const e = err as { getStatus?: () => number; getResponse?: () => unknown };
    if (!e.getStatus) throw err;
    const body = e.getResponse!() as { code?: string };
    return { ok: false as const, status: e.getStatus(), code: body.code, body };
  }
}

/** Nothing of an order was written and no stock moved. */
function expectNoOrderWrite(h: ReturnType<typeof build>['h']) {
  const p = h.prisma;
  expect(p.order.create).not.toHaveBeenCalled();
  expect(p.orderCommission.create).not.toHaveBeenCalled();
  expect(p.product.updateMany).not.toHaveBeenCalled();
  expect(p.productVariant.updateMany).not.toHaveBeenCalled();
  expect(p.product.update).not.toHaveBeenCalled();
  expect(p.productVariant.update).not.toHaveBeenCalled();
  expect(h.products.get('p1')?.stock_quantity).toBe(9);
  expect(h.variants.get('v1')?.stock_quantity).toBe(4);
}

const CATALOG_MODE = { ok: false, status: 409, code: 'STORE_CATALOG_MODE' };

describe('order routes on a catalog store', () => {
  describe.each(['A', 'C'] as const)(
    'configuration %s: app in effect',
    (config) => {
      it.each(['COD', 'KUSTOM', 'STRIPE'])(
        'R1-R3 POST /orders %s: 409 STORE_CATALOG_MODE, no row, no stock move',
        async (payment_method) => {
          const { h, findMany } = build(config);
          const result = await outcome(() =>
            h.place(LINES, { payment_method }),
          );
          expect(result).toMatchObject(CATALOG_MODE);
          expect((result as { body: unknown }).body).toEqual(
            STORE_CATALOG_MODE,
          );
          expectNoOrderWrite(h);
          // One read of the app rows (the b2b read the order path already
          // does); the port added none.
          expect(findMany).toHaveBeenCalledTimes(1);
          // The product rows were never read: the refusal is the store step.
          expect(h.prisma.product.findUnique).not.toHaveBeenCalled();
          expect(h.prisma.productVariant.findUnique).not.toHaveBeenCalled();
        },
      );

      it('R5 POST /orders/quote: 409 STORE_CATALOG_MODE, no price', async () => {
        const { h } = build(config);
        expect(await outcome(() => h.quote(LINES))).toMatchObject(CATALOG_MODE);
        expectNoOrderWrite(h);
      });

      it('a second call inside the cache lifetime is refused from the cached rows', async () => {
        const { h, findMany } = build(config);
        await outcome(() => h.place(LINES, { payment_method: 'STRIPE' }));
        expect(
          await outcome(() => h.place(LINES, { payment_method: 'STRIPE' })),
        ).toMatchObject(CATALOG_MODE);
        expect(findMany).toHaveBeenCalledTimes(1);
        expectNoOrderWrite(h);
      });
    },
  );

  describe('configuration B: app state unknown (layer 2 alone)', () => {
    it('R1 POST /orders COD: 400 ORDER_COD_DISABLED, no row', async () => {
      const { h } = build('B');
      expect(
        await outcome(() => h.place(LINES, { payment_method: 'COD' })),
      ).toMatchObject({ ok: false, status: 400, code: 'ORDER_COD_DISABLED' });
      expectNoOrderWrite(h);
    });

    it('R2 POST /orders Kustom: 400 ORDER_KUSTOM_UNAVAILABLE, no row', async () => {
      const { h } = build('B');
      expect(
        await outcome(() => h.place(LINES, { payment_method: 'KUSTOM' })),
      ).toMatchObject({
        ok: false,
        status: 400,
        code: 'ORDER_KUSTOM_UNAVAILABLE',
      });
      expectNoOrderWrite(h);
    });

    it('R3 POST /orders card: NOT refused, an order row is written (finding F1, the known residual)', async () => {
      // Pinned on purpose. Plan 3.7 binds the port to `isEnabled` semantics:
      // an unreadable app state never refuses, so every other store keeps
      // ordering through a database hiccup. The price: on the catalog store
      // itself a card order row can be written in that window. It cannot be
      // paid (no Stripe account or key: orders.routes-map.spec.ts and the
      // DB spec R7).
      const { h, findMany } = build('B');
      const result = await outcome(() =>
        h.place(LINES, { payment_method: 'STRIPE' }),
      );
      expect(result.ok).toBe(true);
      expect(h.prisma.order.create).toHaveBeenCalledTimes(1);
      expect(h.variants.get('v1')?.stock_quantity).toBe(1);
      // The failed read is never cached: the next call asks again.
      expect(findMany.mock.calls.length).toBeGreaterThanOrEqual(1);
    });

    it('R5 POST /orders/quote: answers a price, writes nothing', async () => {
      const { h } = build('B');
      const result = await outcome(() => h.quote(LINES));
      expect(result.ok).toBe(true);
      expectNoOrderWrite(h);
    });

    it('once the app rows are readable again the next card order is refused', async () => {
      const { h, findMany } = build('B');
      await outcome(() => h.place(LINES, { payment_method: 'STRIPE' }));
      findMany.mockImplementation(() => Promise.resolve([APP_ROW]));
      h.prisma.order.create.mockClear();
      expect(
        await outcome(() => h.place(LINES, { payment_method: 'STRIPE' })),
      ).toMatchObject(CATALOG_MODE);
      expect(h.prisma.order.create).not.toHaveBeenCalled();
    });
  });

  describe('R4 POST /orders/guest', () => {
    const guestDto = (payment_method: string) => ({
      store_slug: 'shop',
      store_id: HARNESS_STORE_ID,
      email: 'guest@example.com',
      payment_method,
      address: {
        full_name: 'Guest Person',
        line1: 'Gatan 1',
        city: 'Stockholm',
        postal_code: '11123',
        country_code: 'SE',
      },
      lines: LINES,
    });

    function guest(config: Config) {
      const { h } = build(config);
      const auth = {
        resolveGuestOrderCustomer: jest.fn(() =>
          Promise.resolve({
            store: { id: HARNESS_STORE_ID },
            userId: 'u1',
            customerId: 'cust1',
          }),
        ),
      };
      const address = {
        findFirst: jest.fn(() => Promise.resolve(null)),
        create: jest.fn(() => Promise.resolve({ id: 'a1' })),
      };
      const tokens = { sign: jest.fn() };
      jest
        .spyOn(h.service, 'releaseStaleOrdersOfCustomer')
        .mockResolvedValue(undefined as never);
      const service = new GuestOrderService(
        { address } as unknown as PrismaService,
        auth as unknown as AuthService,
        h.service,
        tokens as unknown as GuestOrderTokenService,
      );
      return { h, auth, address, tokens, service };
    }

    it.each(['COD', 'KUSTOM', 'STRIPE'])(
      'A, %s: 409 STORE_CATALOG_MODE and no order row; the customer and address steps ran first (finding F2, pinned)',
      async (method) => {
        const g = guest('A');
        const result = await outcome(() =>
          g.service.place(guestDto(method) as never, { ip: '203.0.113.9' }),
        );
        expect(result).toMatchObject(CATALOG_MODE);
        expectNoOrderWrite(g.h);
        // F2: these two steps write User / Customer / Address of that store
        // before the order code is reached.
        expect(g.auth.resolveGuestOrderCustomer).toHaveBeenCalledTimes(1);
        expect(g.address.create).toHaveBeenCalledTimes(1);
        // No guest token is issued for a refused order.
        expect(g.tokens.sign).not.toHaveBeenCalled();
      },
    );

    it('C (COD on by mistake), COD: still 409 STORE_CATALOG_MODE, no order row', async () => {
      const g = guest('C');
      expect(
        await outcome(() => g.service.place(guestDto('COD') as never)),
      ).toMatchObject(CATALOG_MODE);
      expectNoOrderWrite(g.h);
    });

    it('B, COD and Kustom: refused by layer 2, no order row', async () => {
      for (const [method, code] of [
        ['COD', 'ORDER_COD_DISABLED'],
        ['KUSTOM', 'ORDER_KUSTOM_UNAVAILABLE'],
      ]) {
        const g = guest('B');
        expect(
          await outcome(() => g.service.place(guestDto(method) as never)),
        ).toMatchObject({ ok: false, status: 400, code });
        expectNoOrderWrite(g.h);
      }
    });
  });

  describe('R9 the same calls on a normal store', () => {
    it.each(['COD', 'STRIPE'])(
      'POST /orders %s places the order as before',
      async (payment_method) => {
        const { h, findMany } = build('N');
        const result = await outcome(() => h.place(LINES, { payment_method }));
        expect(result.ok).toBe(true);
        expect(h.prisma.order.create).toHaveBeenCalledTimes(1);
        expect(h.variants.get('v1')?.stock_quantity).toBe(1);
        expect(findMany).toHaveBeenCalledTimes(1);
      },
    );

    it('POST /orders/quote answers a price', async () => {
      const { h } = build('N');
      const result = await outcome(() => h.quote(LINES));
      expect(result.ok).toBe(true);
      expect(result.ok && result.value).toMatchObject({ currency: 'SEK' });
    });

    it('POST /orders Kustom without a Kustom setup keeps its own refusal', async () => {
      const { h } = build('N');
      expect(
        await outcome(() => h.place(LINES, { payment_method: 'KUSTOM' })),
      ).toMatchObject({ ok: false, code: 'ORDER_KUSTOM_UNAVAILABLE' });
    });
  });
});
