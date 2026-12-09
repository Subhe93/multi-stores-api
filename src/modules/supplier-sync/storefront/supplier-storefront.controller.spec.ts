import 'reflect-metadata';
import {
  type ExecutionContext,
  NotFoundException,
  RequestMethod,
} from '@nestjs/common';
import {
  GUARDS_METADATA,
  HEADERS_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';
import { REQUIRE_APP_KEY, ROLES_KEY } from '../../../common/decorators';
import type { StoreAppsService } from '../../store-apps/store-apps.service';
import {
  SupplierSyncAvailableGuard,
  type SupplierStoreRequest,
} from './supplier-available.guard';
import type { SupplierFactsService } from './supplier-facts.service';
import type { SupplierGoService } from './supplier-go.service';
import { SupplierStorefrontController } from './supplier-storefront.controller';
import { SUPPLIER_NOT_AVAILABLE } from './supplier-storefront.views';

/*
 * The two public supplier routes by reflection (PHASE7-DESIGN.md, sections
 * 5.5 and 7): method, path, guard and limit, so a later edit cannot open a
 * route unnoticed; and the one neutral 404 of every miss.
 */

type Handler = (...args: unknown[]) => unknown;

const meta = <T>(key: string, target: object): T | undefined =>
  Reflect.getMetadata(key, target) as T | undefined;

const proto = SupplierStorefrontController.prototype as unknown as Record<
  string,
  Handler
>;

const routes = Object.getOwnPropertyNames(proto)
  .filter((name) => name !== 'constructor')
  .map((name) => ({
    name,
    method: RequestMethod[meta<number>(METHOD_METADATA, proto[name]) ?? -1],
    path: meta<string>(PATH_METADATA, proto[name]),
    guards: meta<unknown[]>(GUARDS_METADATA, proto[name]) ?? [],
    limit: meta<number>('THROTTLER:LIMITdefault', proto[name]),
    ttl: meta<number>('THROTTLER:TTLdefault', proto[name]),
    headers: meta<{ name: string; value: string }[]>(
      HEADERS_METADATA,
      proto[name],
    ),
  }))
  .filter((r) => r.path !== undefined);

async function miss(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (err) {
    expect(err).toBeInstanceOf(NotFoundException);
    return (err as NotFoundException).getResponse();
  }
  throw new Error('expected a 404');
}

describe('public supplier routes', () => {
  it('two GET routes under storefront/:slug, 60 per minute each', () => {
    expect(meta(PATH_METADATA, SupplierStorefrontController)).toBe(
      'storefront',
    );
    expect(routes.map((r) => [r.method, r.path, r.limit, r.ttl])).toEqual([
      ['GET', ':slug/supplier/go/:code', 60, 60_000],
      ['GET', ':slug/supplier/products/:productId/facts', 60, 60_000],
    ]);
  });

  it('the availability guard is the only guard: no login, no role, not @RequireApp', () => {
    expect(
      meta<unknown[]>(GUARDS_METADATA, SupplierStorefrontController),
    ).toEqual([SupplierSyncAvailableGuard]);
    expect(meta(REQUIRE_APP_KEY, SupplierStorefrontController)).toBeUndefined();
    expect(meta(ROLES_KEY, SupplierStorefrontController)).toBeUndefined();
    for (const r of routes) {
      expect([r.name, r.guards]).toEqual([r.name, []]);
      expect(meta(REQUIRE_APP_KEY, proto[r.name])).toBeUndefined();
      expect(meta(ROLES_KEY, proto[r.name])).toBeUndefined();
    }
  });

  it('only the facts answer may be cached, for five minutes', () => {
    const byName = Object.fromEntries(routes.map((r) => [r.name, r.headers]));
    expect(byName.facts).toEqual([
      { name: 'Cache-Control', value: 'public, max-age=300' },
    ]);
    expect(byName.find).toBeUndefined();
  });
});

describe('SupplierSyncAvailableGuard', () => {
  function run(
    slug: string | undefined,
    storeId: string | null,
    enabled: boolean,
  ) {
    const storeApps = {
      storeIdBySlug: jest.fn().mockResolvedValue(storeId),
      isEnabled: jest.fn().mockResolvedValue(enabled),
    };
    const request: SupplierStoreRequest = { params: { slug } };
    const context = {
      switchToHttp: () => ({ getRequest: () => request }),
    } as unknown as ExecutionContext;
    const guard = new SupplierSyncAvailableGuard(
      storeApps as unknown as StoreAppsService,
    );
    return { guard, context, request, storeApps };
  }

  it('lets a store with the app through and names the store', async () => {
    const { guard, context, request, storeApps } = run('shop', 'store-1', true);
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(request.supplierStoreId).toBe('store-1');
    expect(storeApps.isEnabled).toHaveBeenCalledWith(
      'store-1',
      'supplier_sync',
    );
  });

  it('one neutral 404 for an unknown store, a store without the app and a missing slug', async () => {
    const unknown = run('nope', null, true);
    const off = run('shop', 'store-1', false);
    const noSlug = run(undefined, null, true);
    const bodies = [
      await miss(() => unknown.guard.canActivate(unknown.context)),
      await miss(() => off.guard.canActivate(off.context)),
      await miss(() => noSlug.guard.canActivate(noSlug.context)),
    ];
    for (const body of bodies) expect(body).toEqual(SUPPLIER_NOT_AVAILABLE);
    // An unknown store is never asked about its apps.
    expect(unknown.storeApps.isEnabled).not.toHaveBeenCalled();
    expect(noSlug.storeApps.storeIdBySlug).not.toHaveBeenCalled();
    expect(off.request.supplierStoreId).toBeUndefined();
  });
});

describe('SupplierStorefrontController', () => {
  function controller(answers: { go?: unknown; facts?: unknown }) {
    const go = { find: jest.fn().mockResolvedValue(answers.go ?? null) };
    const facts = {
      facts: jest.fn().mockResolvedValue(answers.facts ?? null),
    };
    return {
      go,
      facts,
      ctrl: new SupplierStorefrontController(
        go as unknown as SupplierGoService,
        facts as unknown as SupplierFactsService,
      ),
    };
  }

  it('passes the store of the guard, the code and the locale; answers the service result', async () => {
    const { ctrl, go, facts } = controller({
      go: { slug: 'beagle', variant_id: 'v1' },
      facts: { model_code: 'CA6502', variants: [], versions: [] },
    });
    await expect(ctrl.find('store-1', 'CA6502-01-3', 'sv')).resolves.toEqual({
      slug: 'beagle',
      variant_id: 'v1',
    });
    expect(go.find).toHaveBeenCalledWith('store-1', 'CA6502-01-3', 'sv');
    await expect(ctrl.facts('store-1', 'p1', 'en')).resolves.toEqual({
      model_code: 'CA6502',
      variants: [],
      versions: [],
    });
    expect(facts.facts).toHaveBeenCalledWith('store-1', 'p1', 'en');
  });

  it('every miss of both routes is the 404 body of the guard', async () => {
    const { ctrl } = controller({});
    expect(await miss(() => ctrl.find('store-1', 'ZZ0000'))).toEqual(
      SUPPLIER_NOT_AVAILABLE,
    );
    expect(await miss(() => ctrl.facts('store-1', 'p1'))).toEqual(
      SUPPLIER_NOT_AVAILABLE,
    );
    expect(SUPPLIER_NOT_AVAILABLE).toEqual({
      code: 'NOT_AVAILABLE',
      message: 'Not available.',
    });
  });
});
