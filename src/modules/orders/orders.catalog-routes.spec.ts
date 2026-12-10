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
} from './__fixtures__/order-create.harness';

/** A store id of the real shape (UUID): the guest check looks up only those. */
const STORE_ID = '0b6f4c1e-5d0a-4c8e-9b7a-3f2d1e0c9a81';

/*
 * Refusal of the order routes on a catalog store, by name (plans/
 * namez-business/PHASE6-DESIGN.md, section 8.2), without a database: the
 * real OrdersService on the in-memory order harness, with the REAL
 * StoreAppsService cache and the REAL CatalogModeService behind the port.
 * A run of the same matrix on real rows (a database spec) does not exist
 * yet: see the open points of plans/namez-business/PHASE6-DEPLOY.md.
 *
 *   A = app in effect, no payment setup (COD off, no Kustom)
 *   B = app state unknown: no cached entry and EVERY app-row read fails
 *   R = app in effect, the FIRST app-row read fails, later reads succeed
 *       (gap F1: a database hiccup during the store step)
 *   C = app in effect and COD switched on by mistake
 *   N = a normal store (no app row)
 *
 * R1-R5 are covered here, with the gaps F1 and F2 closed
 * (plans/namez-business/PHASE6-GAPS-CLOSED.md). R6 (Kustom-first session,
 * gap F3) is covered in payments/kustom/kustom-checkout.service.spec.ts;
 * R7-R8 never reach the order code on a catalog store and are pinned on the
 * source by orders.routes-map.spec.ts.
 */

type Config = 'A' | 'B' | 'R' | 'C' | 'N';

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

function build(config: Config, opts: { port?: boolean } = {}) {
  const h = buildOrderCreate({
    products: structuredClone(PRODUCTS),
    variants: structuredClone(VARIANTS),
    storeType: 'INDEPENDENT',
    store: { id: STORE_ID, creator_id: HARNESS_CREATOR_ID, slug: 'shop-a' },
  });
  // The harness store offers COD; the catalog store of A, B and R does not.
  if (config === 'A' || config === 'B' || config === 'R') {
    const original = h.prisma.store.findUnique.getMockImplementation()!;
    h.prisma.store.findUnique.mockImplementation(async () => ({
      ...(await original()),
      cod_enabled: false,
    }));
  }
  let reads = 0;
  const findMany = jest.fn(() => {
    reads += 1;
    if (config === 'B' || (config === 'R' && reads === 1)) {
      return Promise.reject(new Error('connection lost'));
    }
    return Promise.resolve(config === 'N' ? [] : [APP_ROW]);
  });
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
  const catalogMode = new CatalogModeService(storeApps);
  // `port: false` = the code as it ran before the port existed (the
  // optional port absent): the reference for "a normal store is unchanged".
  if (opts.port !== false) wired.catalogMode = catalogMode;
  return {
    h,
    findMany,
    catalogMode: opts.port === false ? undefined : catalogMode,
  };
}

type Mock = jest.Mock & { mock: { invocationCallOrder: number[] } };

/** Every call on a tree of jest mocks, in the order it happened. */
function callsOf(tree: Record<string, unknown>, prefix: string): string[] {
  const seen: { at: number; text: string }[] = [];
  const dump = (v: unknown) =>
    JSON.stringify(v, (k, x: unknown) =>
      k === 'order_number' || x instanceof Date ? 'X' : x,
    );
  const visit = (node: Record<string, unknown>, name: string) => {
    for (const [key, value] of Object.entries(node)) {
      const full = `${name}.${key}`;
      if (jest.isMockFunction(value)) {
        const mock = value as Mock;
        mock.mock.calls.forEach((args: unknown[], i: number) => {
          seen.push({
            at: mock.mock.invocationCallOrder[i],
            // Timestamps of the run itself (created_at of the order row).
            text: `${full}(${dump(args)})`.replace(
              /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g,
              'TIME',
            ),
          });
        });
      } else if (value && typeof value === 'object') {
        visit(value as Record<string, unknown>, full);
      }
    }
  };
  visit(tree, prefix);
  return seen.sort((a, b) => a.at - b.at).map((x) => x.text);
}

/** An answer without the values that differ between two runs. */
const stableAnswer = (value: unknown) =>
  JSON.stringify(value, (k, x: unknown) =>
    k === 'order_number' || k === 'created_at' || k === 'updated_at' ? 'X' : x,
  ).replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, 'TIME');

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

  describe('configuration R: the first app read fails, the next succeeds (gap F1, closed)', () => {
    it.each(['STRIPE', 'COD', 'KUSTOM'])(
      'POST /orders %s: 409 STORE_CATALOG_MODE before the coupon, stock and order writes',
      async (payment_method) => {
        const { h, findMany } = build('R');
        const result = await outcome(() => h.place(LINES, { payment_method }));
        expect(result).toMatchObject(CATALOG_MODE);
        expectNoOrderWrite(h);
        // The failed read of the store step, then the one read of the
        // awaited port call, which answers "in effect".
        expect(findMany).toHaveBeenCalledTimes(2);
        expect(h.prisma.product.findUnique).not.toHaveBeenCalled();
      },
    );

    it('POST /orders/quote still answers a price (a quote writes nothing; unchanged)', async () => {
      const { h } = build('R');
      expect((await outcome(() => h.quote(LINES))).ok).toBe(true);
      expectNoOrderWrite(h);
    });
  });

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

    it('R3 POST /orders card: NOT refused when every app read of the request fails (residual of F1, binding rule)', async () => {
      // Pinned on purpose. Plan 3.7 binds the port to `isEnabled` semantics:
      // an unreadable app state never refuses, so every other store keeps
      // ordering through a database hiccup. Since the F1 fix the order path
      // reads twice (store step, then the awaited port call before the first
      // write); only when BOTH fail and the order writes then succeed can a
      // card order row be written on the catalog store. It cannot be paid
      // (no Stripe account or key: orders.routes-map.spec.ts).
      const { h, findMany } = build('B');
      const result = await outcome(() =>
        h.place(LINES, { payment_method: 'STRIPE' }),
      );
      expect(result.ok).toBe(true);
      expect(h.prisma.order.create).toHaveBeenCalledTimes(1);
      expect(h.variants.get('v1')?.stock_quantity).toBe(1);
      // The failed reads are never cached: the port call asked again.
      expect(findMany).toHaveBeenCalledTimes(2);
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
      store_id: STORE_ID,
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

    function guest(config: Config, opts: { port?: boolean } = {}) {
      const { h, findMany, catalogMode } = build(config, opts);
      const auth = {
        resolveGuestOrderCustomer: jest.fn(() =>
          Promise.resolve({
            store: { id: STORE_ID },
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
        undefined,
        catalogMode,
      );
      return { h, auth, address, tokens, service, findMany };
    }

    it.each(['COD', 'KUSTOM', 'STRIPE'])(
      'A, %s: 409 STORE_CATALOG_MODE before the customer and address steps (gap F2, closed)',
      async (method) => {
        const g = guest('A');
        const result = await outcome(() =>
          g.service.place(guestDto(method) as never, { ip: '203.0.113.9' }),
        );
        expect(result).toMatchObject(CATALOG_MODE);
        expect((result as { body: unknown }).body).toEqual(STORE_CATALOG_MODE);
        expectNoOrderWrite(g.h);
        // F2 closed: no User / Customer row (resolveGuestOrderCustomer) and
        // no Address row is written; nothing of the order path ran.
        expect(g.auth.resolveGuestOrderCustomer).not.toHaveBeenCalled();
        expect(g.address.findFirst).not.toHaveBeenCalled();
        expect(g.address.create).not.toHaveBeenCalled();
        expect(g.h.prisma.store.findUnique).not.toHaveBeenCalled();
        // No guest token is issued for a refused order.
        expect(g.tokens.sign).not.toHaveBeenCalled();
        // One read of the app rows, as the order path made before.
        expect(g.findMany).toHaveBeenCalledTimes(1);
      },
    );

    it('A, the store id in upper case: still 409 before the customer step (security review M3)', async () => {
      const g = guest('A');
      const dto = guestDto('STRIPE') as { store_id: string };
      const result = await outcome(() =>
        g.service.place({
          ...dto,
          store_id: dto.store_id.toUpperCase(),
        } as never),
      );
      expect(result).toMatchObject(CATALOG_MODE);
      expect(g.auth.resolveGuestOrderCustomer).not.toHaveBeenCalled();
      expect(g.address.create).not.toHaveBeenCalled();
      expectNoOrderWrite(g.h);
    });

    it('A, an id that is not a store id shape: not looked up, refused further down as before', async () => {
      const g = guest('A');
      const result = await outcome(() =>
        g.service.place({
          ...guestDto('STRIPE'),
          store_id: 'not-a-store',
        } as never),
      );
      // The resolved store (STORE_ID) differs from the named one.
      expect(result).toMatchObject({
        ok: false,
        status: 400,
        code: 'GUEST_ORDER_STORE_MISMATCH',
      });
      expect(g.findMany).not.toHaveBeenCalled();
      expectNoOrderWrite(g.h);
    });

    it('R (first app read fails at the guest step): the order path still refuses with no order row (residual of F2, binding rule)', async () => {
      // The guest step cannot tell the catalog store from a live store while
      // the app rows are unreadable, so it does not refuse; the order code
      // reads again and refuses. The guest customer and address rows of that
      // one request remain (the same rows a sign-up on that store writes).
      const g = guest('R');
      expect(
        await outcome(() => g.service.place(guestDto('STRIPE') as never)),
      ).toMatchObject(CATALOG_MODE);
      expectNoOrderWrite(g.h);
      expect(g.auth.resolveGuestOrderCustomer).toHaveBeenCalledTimes(1);
      expect(g.findMany).toHaveBeenCalledTimes(2);
    });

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

    it.each(['COD', 'STRIPE', 'KUSTOM'])(
      'POST /orders %s: the same statements, app reads and answer as without the port',
      async (payment_method) => {
        const shot = async (port: boolean) => {
          const { h, findMany } = build('N', { port });
          const result = await outcome(() =>
            h.place(LINES, { payment_method }),
          );
          return {
            calls: callsOf(
              h.prisma as unknown as Record<string, unknown>,
              'prisma',
            ),
            appReads: findMany.mock.calls.length,
            answer: stableAnswer(result),
          };
        };
        const before = await shot(false);
        expect(before.calls.length).toBeGreaterThan(0);
        expect(await shot(true)).toEqual(before);
      },
    );

    it.each(['COD', 'STRIPE'])(
      'POST /orders/guest %s: the same statements, app reads and answer as without the port',
      async (method) => {
        const dto = {
          store_slug: 'shop',
          store_id: STORE_ID,
          email: 'guest@example.com',
          payment_method: method,
          address: {
            full_name: 'Guest Person',
            line1: 'Gatan 1',
            city: 'Stockholm',
            postal_code: '11123',
            country_code: 'SE',
          },
          lines: LINES,
        };
        const shot = async (port: boolean) => {
          const { h, findMany, catalogMode } = build('N', { port });
          const auth = {
            resolveGuestOrderCustomer: jest.fn(() =>
              Promise.resolve({
                store: { id: STORE_ID },
                userId: 'u1',
                customerId: 'cust1',
              }),
            ),
          };
          const address = {
            findFirst: jest.fn(() => Promise.resolve(null)),
            create: jest.fn(() => Promise.resolve({ id: 'a1' })),
          };
          const tokens = {
            sign: jest.fn(() => Promise.resolve({ guest_token: 't' })),
          };
          jest
            .spyOn(h.service, 'releaseStaleOrdersOfCustomer')
            .mockResolvedValue(undefined as never);
          const service = new GuestOrderService(
            { address } as unknown as PrismaService,
            auth as unknown as AuthService,
            h.service,
            tokens as unknown as GuestOrderTokenService,
            undefined,
            catalogMode,
          );
          const result = await outcome(() => service.place(dto as never));
          return {
            calls: callsOf(
              { prisma: h.prisma, address, auth, tokens } as unknown as Record<
                string,
                unknown
              >,
              'x',
            ),
            appReads: findMany.mock.calls.length,
            answer: stableAnswer(result),
          };
        };
        const before = await shot(false);
        expect(before.answer).toMatch(/"ok":true/);
        expect(await shot(true)).toEqual(before);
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
