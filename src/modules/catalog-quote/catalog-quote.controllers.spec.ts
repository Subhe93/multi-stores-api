import 'reflect-metadata';
import {
  type ExecutionContext,
  NotFoundException,
  RequestMethod,
} from '@nestjs/common';
import {
  GUARDS_METADATA,
  HTTP_CODE_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';
import { AuthGuard } from '@nestjs/passport';
import { UserRole } from '@prisma/client';
import { REQUIRE_APP_KEY, ROLES_KEY } from '../../common/decorators';
import { RequireAppGuard } from '../../common/guards/require-app.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { UserThrottlerGuard } from '../../common/guards/user-throttler.guard';
import type { StoreAppsService } from '../store-apps/store-apps.service';
import {
  CatalogQuoteAvailableGuard,
  type QuoteStoreRequest,
} from './catalog-quote-available.guard';
import { CatalogQuoteOwnerController } from './catalog-quote.owner.controller';
import { CatalogQuoteStorefrontController } from './catalog-quote.storefront.controller';
import type { QuoteRequestsService } from './quote-requests.service';
import type { QuoteSubmitService } from './quote-submit.service';

/*
 * Routes of the app by reflection (design 3.1, 7.1, 8.3): paths, guards,
 * throttles and decorators, so a later edit cannot open a route unnoticed.
 * Covers both controllers (the design names two spec files; one file keeps
 * the shared reflection helpers in one place).
 */

type Handler = (...args: unknown[]) => unknown;

const meta = <T>(key: string, target: object): T | undefined =>
  Reflect.getMetadata(key, target) as T | undefined;

function routesOf(controller: { prototype: object }) {
  const proto = controller.prototype as Record<string, Handler>;
  return Object.getOwnPropertyNames(proto)
    .filter((name) => name !== 'constructor')
    .map((name) => {
      const handler = proto[name];
      return {
        name,
        method: RequestMethod[meta<number>(METHOD_METADATA, handler) ?? -1],
        path: meta<string>(PATH_METADATA, handler),
        code: meta<number>(HTTP_CODE_METADATA, handler),
        guards: meta<unknown[]>(GUARDS_METADATA, handler) ?? [],
        limit: meta<number>('THROTTLER:LIMITdefault', handler),
        ttl: meta<number>('THROTTLER:TTLdefault', handler),
      };
    })
    .filter((r) => r.path !== undefined);
}

describe('public quote routes', () => {
  const routes = routesOf(CatalogQuoteStorefrontController);

  it('two POST routes under storefront/:slug, both throttled', () => {
    expect(meta(PATH_METADATA, CatalogQuoteStorefrontController)).toBe(
      'storefront',
    );
    expect(
      routes.map((r) => [r.method, r.path, r.code, r.limit, r.ttl]),
    ).toEqual([
      ['POST', ':slug/quote-requests/preview', 200, 30, 60_000],
      ['POST', ':slug/quote-requests', undefined, 5, 60_000],
    ]);
  });

  it('the availability guard is the only guard: no login, and not @RequireApp', () => {
    expect(
      meta<unknown[]>(GUARDS_METADATA, CatalogQuoteStorefrontController),
    ).toEqual([CatalogQuoteAvailableGuard]);
    expect(
      meta(REQUIRE_APP_KEY, CatalogQuoteStorefrontController),
    ).toBeUndefined();
    for (const r of routes) expect(r.guards).toEqual([]);
  });

  it('preview hands the store of the guard and the body to the service', async () => {
    const quotes = {
      preview: jest.fn(() => Promise.resolve({ lines: [] })),
      submit: jest.fn(),
    };
    const controller = new CatalogQuoteStorefrontController(
      quotes as unknown as QuoteSubmitService,
    );
    const dto = { lines: [] };
    await controller.preview('store-1', dto as never);
    expect(quotes.preview).toHaveBeenCalledWith('store-1', dto);
  });

  it('submit: 201 by default, 200 for a replay; only the client address leaves the request', async () => {
    const answer = { id: 'r1', number: 'OF-2026-0001' };
    const quotes = {
      preview: jest.fn(),
      submit: jest
        .fn()
        .mockResolvedValueOnce({ answer, created: true })
        .mockResolvedValueOnce({ answer, created: false }),
    };
    const controller = new CatalogQuoteStorefrontController(
      quotes as unknown as QuoteSubmitService,
    );
    const res = { status: jest.fn() };
    const reqMeta = { ip: '203.0.113.9', userAgent: 'UA/1.0' };
    expect(
      await controller.submit(
        's1',
        {} as never,
        reqMeta as never,
        res as never,
      ),
    ).toBe(answer);
    expect(res.status).not.toHaveBeenCalled();
    expect(
      await controller.submit(
        's1',
        {} as never,
        reqMeta as never,
        res as never,
      ),
    ).toBe(answer);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(quotes.submit).toHaveBeenCalledWith('s1', {}, { ip: '203.0.113.9' });
  });
});

describe('availability guard: one neutral 404', () => {
  const contextOf = (request: QuoteStoreRequest) =>
    ({
      switchToHttp: () => ({ getRequest: () => request }),
    }) as unknown as ExecutionContext;

  const build = (opts: { storeId: string | null; enabled: boolean }) => {
    const storeApps = {
      storeIdBySlug: jest.fn(() => Promise.resolve(opts.storeId)),
      isEnabled: jest.fn(() => Promise.resolve(opts.enabled)),
    };
    return {
      storeApps,
      guard: new CatalogQuoteAvailableGuard(
        storeApps as unknown as StoreAppsService,
      ),
    };
  };

  const refusal = async (
    guard: CatalogQuoteAvailableGuard,
    request: QuoteStoreRequest,
  ) => {
    try {
      await guard.canActivate(contextOf(request));
    } catch (err) {
      expect(err).toBeInstanceOf(NotFoundException);
      return (err as NotFoundException).getResponse();
    }
    throw new Error('expected 404');
  };

  it('unknown store, store without the app and a missing slug answer the same body', async () => {
    const unknown = build({ storeId: null, enabled: true });
    const off = build({ storeId: 's1', enabled: false });
    const bodies = [
      await refusal(unknown.guard, { params: { slug: 'nope' } }),
      await refusal(off.guard, { params: { slug: 'shop' } }),
      await refusal(off.guard, { params: {} }),
    ];
    expect(bodies[0]).toMatchObject({ code: 'QUOTE_REQUESTS_NOT_AVAILABLE' });
    expect(bodies[1]).toEqual(bodies[0]);
    expect(bodies[2]).toEqual(bodies[0]);
    // The answer names neither the app nor the store.
    expect(JSON.stringify(bodies[0])).not.toMatch(/catalog_quote|shop|app/i);
    // No app read for an unknown store.
    expect(unknown.storeApps.isEnabled).not.toHaveBeenCalled();
  });

  it('app in effect: passes and puts the store id on the request', async () => {
    const { guard, storeApps } = build({ storeId: 's1', enabled: true });
    const request: QuoteStoreRequest = { params: { slug: 'shop' } };
    expect(await guard.canActivate(contextOf(request))).toBe(true);
    expect(request.quoteStoreId).toBe('s1');
    expect(storeApps.isEnabled).toHaveBeenCalledWith('s1', 'catalog_quote');
  });
});

describe('owner quote routes', () => {
  const routes = routesOf(CatalogQuoteOwnerController);

  it('every route: signed-in creator of a store with the app in effect', () => {
    expect(meta(PATH_METADATA, CatalogQuoteOwnerController)).toBe(
      'stores/my/quote-requests',
    );
    expect(
      meta<unknown[]>(GUARDS_METADATA, CatalogQuoteOwnerController),
    ).toEqual([AuthGuard('jwt'), RolesGuard, RequireAppGuard]);
    expect(meta(ROLES_KEY, CatalogQuoteOwnerController)).toEqual([
      UserRole.CREATOR,
    ]);
    expect(meta(REQUIRE_APP_KEY, CatalogQuoteOwnerController)).toBe(
      'catalog_quote',
    );
  });

  it('the route table, in declaration order (export.csv before :id)', () => {
    expect(routes.map((r) => [r.name, r.method, r.path, r.code])).toEqual([
      ['list', 'GET', '/', undefined],
      ['newCount', 'GET', 'new-count', undefined],
      ['exportCsv', 'GET', 'export.csv', undefined],
      ['detail', 'GET', ':id', undefined],
      ['setStatus', 'PATCH', ':id/status', undefined],
      ['setNote', 'PUT', ':id/note', undefined],
      ['resend', 'POST', ':id/resend-mail', 200],
      ['remove', 'DELETE', ':id', 204],
    ]);
  });

  it('resend and export are throttled per signed-in user', () => {
    const by = new Map(routes.map((r) => [r.name, r]));
    expect(by.get('resend')).toMatchObject({
      guards: [UserThrottlerGuard],
      limit: 10,
      ttl: 60_000,
    });
    expect(by.get('exportCsv')).toMatchObject({
      guards: [UserThrottlerGuard],
      limit: 5,
      ttl: 60_000,
    });
  });

  it('the store always comes from the guard, never from the request body or query', async () => {
    const requests = {
      list: jest.fn(() => Promise.resolve('LIST')),
      newCount: jest.fn(() => Promise.resolve({ count: 0 })),
      exportCsv: jest.fn(() => Promise.resolve('number\r\n')),
      detail: jest.fn(() => Promise.resolve('DETAIL')),
      setStatus: jest.fn(() => Promise.resolve('DETAIL')),
      setNote: jest.fn(() => Promise.resolve('DETAIL')),
      resend: jest.fn(() => Promise.resolve('DETAIL')),
      remove: jest.fn(() => Promise.resolve()),
    };
    const c = new CatalogQuoteOwnerController(
      requests as unknown as QuoteRequestsService,
    );
    await c.list('s1', { q: 'x' } as never);
    await c.newCount('s1');
    await c.detail('s1', 'u1', 'r1');
    await c.setStatus('s1', 'u1', 'r1', { status: 'WON' } as never);
    await c.setNote('s1', 'u1', 'r1', { internal_note: 'n' } as never);
    await c.resend('s1', 'u1', 'r1', { target: 'owner' } as never);
    expect(await c.remove('s1', 'r1')).toBeUndefined();
    expect(requests.list).toHaveBeenCalledWith('s1', { q: 'x' });
    expect(requests.newCount).toHaveBeenCalledWith('s1');
    expect(requests.detail).toHaveBeenCalledWith('s1', 'r1', 'u1');
    expect(requests.setStatus).toHaveBeenCalledWith('s1', 'r1', 'WON', 'u1');
    expect(requests.setNote).toHaveBeenCalledWith('s1', 'r1', 'n', 'u1');
    expect(requests.resend).toHaveBeenCalledWith('s1', 'r1', 'owner', 'u1');
    expect(requests.remove).toHaveBeenCalledWith('s1', 'r1');

    const file = await c.exportCsv('s1', {} as never);
    expect(file.getHeaders()).toMatchObject({
      type: 'text/csv; charset=utf-8',
      disposition: 'attachment; filename="quote-requests.csv"',
    });
  });
});
