import { ConflictException } from '@nestjs/common';
import {
  CATALOG_MODE_PORT,
  CATALOG_QUOTE_APP_KEY,
  STORE_CATALOG_MODE,
} from '../../common/ports/catalog-mode.port';
import type { PrismaService } from '../../prisma/prisma.service';
import type { RevalidationService } from '../../common/revalidation/revalidation.service';
import { StoreAppsService } from '../store-apps/store-apps.service';
import { CatalogModeService } from './catalog-mode.service';

/*
 * Layer 3 on the REAL StoreAppsService cache (design 5.1, 5.3, 8.2):
 * `isEnabled` semantics. The port refuses only when the rows already cached
 * for the store say the app is available and enabled; anything unknown does
 * not refuse. The port itself never reads the database.
 */

type AppRow = {
  app_key: string;
  available: boolean;
  enabled: boolean;
  settings: unknown;
  enabled_at: Date | null;
};

const row = (over: Partial<AppRow> = {}): AppRow => ({
  app_key: CATALOG_QUOTE_APP_KEY,
  available: true,
  enabled: true,
  settings: {},
  enabled_at: new Date('2026-12-01T00:00:00Z'),
  ...over,
});

function build(rows: AppRow[] | Error) {
  const findMany = jest.fn(() =>
    rows instanceof Error ? Promise.reject(rows) : Promise.resolve(rows),
  );
  const prisma = { storeApp: { findMany } };
  const storeApps = new StoreAppsService(
    prisma as unknown as PrismaService,
    {} as unknown as RevalidationService,
  );
  jest
    .spyOn(
      (storeApps as unknown as { logger: { warn: () => void } }).logger,
      'warn',
    )
    .mockImplementation(() => undefined);
  return { port: new CatalogModeService(storeApps), storeApps, findMany };
}

describe('catalog mode port', () => {
  it('the port symbol and the refusal body', () => {
    expect(typeof CATALOG_MODE_PORT).toBe('symbol');
    expect(STORE_CATALOG_MODE).toEqual({
      code: 'STORE_CATALOG_MODE',
      message: 'This store does not take orders. Please send a quote request.',
    });
  });

  it('nothing cached for the store: does not throw and reads nothing', () => {
    const { port, findMany } = build([row()]);
    expect(port.assertOrderable('s1')).toBeUndefined();
    expect(findMany).not.toHaveBeenCalled();
  });

  it('cached rows say available and enabled: 409 STORE_CATALOG_MODE', async () => {
    const { port, storeApps, findMany } = build([row()]);
    // The awaited read the order path does just before the port call.
    await storeApps.isEnabled('s1', 'b2b');
    expect(findMany).toHaveBeenCalledTimes(1);
    let error: unknown;
    try {
      port.assertOrderable('s1');
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getStatus()).toBe(409);
    expect((error as ConflictException).getResponse()).toEqual(
      STORE_CATALOG_MODE,
    );
    // The port added no read of its own, and another store is not refused.
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(port.assertOrderable('s2')).toBeUndefined();
  });

  it.each([
    ['enabled but not available', row({ available: false })],
    ['available but not enabled', row({ enabled: false })],
    ['neither', row({ available: false, enabled: false })],
    ['another app only', row({ app_key: 'b2b' })],
  ])('cached rows, %s: does not throw', async (_name, appRow) => {
    const { port, storeApps } = build([appRow]);
    await storeApps.isEnabled('s1', 'b2b');
    expect(port.assertOrderable('s1')).toBeUndefined();
  });

  it('a store without any app row: does not throw', async () => {
    const { port, storeApps } = build([]);
    await storeApps.isEnabled('s1', 'b2b');
    expect(port.assertOrderable('s1')).toBeUndefined();
  });

  it('app rows unreadable (state unknown): nothing is cached and the port does not refuse', async () => {
    const { port, storeApps, findMany } = build(new Error('db down'));
    expect(await storeApps.isEnabled('s1', 'b2b')).toBe(false);
    expect(port.assertOrderable('s1')).toBeUndefined();
    expect(findMany).toHaveBeenCalledTimes(1);
  });

  it('is synchronous: the result is undefined, never a promise', async () => {
    const { port, storeApps } = build([row({ enabled: false })]);
    await storeApps.isEnabled('s1', 'b2b');
    const result: unknown = port.assertOrderable('s1');
    expect(result).toBeUndefined();
    expect(CatalogModeService.prototype.assertOrderable.constructor.name).toBe(
      'Function',
    );
  });
});
