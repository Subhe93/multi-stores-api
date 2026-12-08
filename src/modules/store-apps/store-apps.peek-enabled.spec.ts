import type { PrismaService } from '../../prisma/prisma.service';
import type { RevalidationService } from '../../common/revalidation/revalidation.service';
import { StoreAppsService } from './store-apps.service';

// Test I4 of plans/namez-business/LISTING-FIX-DESIGN.md: the synchronous
// gate of the supplier_sync listing index does no I/O.

function build(rows: Record<string, unknown>[]) {
  const findMany = jest.fn(() => Promise.resolve(rows));
  const prisma = {
    storeApp: { findMany },
    $executeRaw: jest.fn(),
    $queryRaw: jest.fn(),
  } as unknown as PrismaService;
  const service = new StoreAppsService(
    prisma,
    {} as unknown as RevalidationService,
  );
  return { service, findMany };
}

const row = (app_key: string, available: boolean, enabled: boolean) => ({
  store_id: 's1',
  app_key,
  available,
  enabled,
  settings: {},
});

describe('StoreAppsService.peekEnabled', () => {
  it('is false on an empty cache and never queries', () => {
    const { service, findMany } = build([row('supplier_sync', true, true)]);
    const answer = service.peekEnabled('s1', 'supplier_sync');
    expect(answer).toBe(false);
    // Synchronous: a boolean, not a promise.
    expect(typeof answer).toBe('boolean');
    expect(findMany).not.toHaveBeenCalled();
  });

  it('agrees with isEnabled after a read of the store, still without a query of its own', async () => {
    const { service, findMany } = build([
      row('supplier_sync', true, true),
      row('markets', true, false),
      row('reviews', false, true),
    ]);
    // Any awaited read fills the cache (the product list reads `markets`).
    expect(await service.isEnabled('s1', 'markets')).toBe(false);
    expect(findMany).toHaveBeenCalledTimes(1);
    for (const key of ['supplier_sync', 'markets', 'reviews', 'b2b'] as const) {
      expect(service.peekEnabled('s1', key)).toBe(
        await service.isEnabled('s1', key),
      );
    }
    expect(service.peekEnabled('s1', 'supplier_sync')).toBe(true);
    expect(findMany).toHaveBeenCalledTimes(1);
  });

  it('is false for a store without the row and for another store', async () => {
    const { service, findMany } = build([row('markets', true, true)]);
    await service.isEnabled('s1', 'markets');
    expect(service.peekEnabled('s1', 'supplier_sync')).toBe(false);
    expect(service.peekEnabled('s2', 'markets')).toBe(false);
    expect(findMany).toHaveBeenCalledTimes(1);
  });
});
