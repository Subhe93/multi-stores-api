import { TemplatesService } from './templates.service';
import type { PrismaService } from '../../prisma/prisma.service';
import type { PublicStorage } from '../storage/public-storage';
import type { SearchDirtyPort } from '../../common/ports/product-search.port';

// smart_search app: the demo data of a kit holds PUBLISHED products, so the
// import queues the store's search index.

jest.mock('./kits', () => ({
  listKitSummaries: () => [],
  findKit: (id: string) =>
    id === 'kit'
      ? {
          id: 'kit',
          name: { en: 'Kit' },
          themeKey: 'minimal',
          themeCustomizations: {},
          fallbackLocale: 'en',
          pages: [],
          demoData: { category: {}, products: [] },
        }
      : undefined,
}));
jest.mock('./kit-assets', () => ({
  materialiseKitAssets: () => Promise.resolve({}),
}));

function setup(
  port: Partial<SearchDirtyPort> | undefined,
  demoCreated: boolean,
) {
  const tx = { store: { update: jest.fn(() => Promise.resolve({})) } };
  const prisma = {
    creator: { findUnique: jest.fn(() => Promise.resolve({ id: 'c1' })) },
    store: {
      findUnique: jest.fn(() =>
        Promise.resolve({ id: 's1', language_config: null }),
      ),
    },
    $transaction: jest.fn((fn: (client: typeof tx) => Promise<unknown>) =>
      fn(tx),
    ),
  };
  const svc = new TemplatesService(
    prisma as unknown as PrismaService,
    {} as PublicStorage,
    port as SearchDirtyPort | undefined,
  );
  const createDemoData = jest.fn(() => Promise.resolve(demoCreated));
  (svc as unknown as { createDemoData: unknown }).createDemoData =
    createDemoData;
  return { svc, createDemoData };
}

const dirtyPort = () => ({
  markStoreDirty: jest.fn((_storeId: string) => Promise.resolve()),
});

describe('TemplatesService.importKit: search index dirty mark', () => {
  it('queues the store when demo products were created', async () => {
    const port = dirtyPort();
    const { svc, createDemoData } = setup(port, true);
    const result = await svc.importKit('u1', 'kit', { withDemoData: true });
    expect(result.demoDataCreated).toBe(true);
    expect(createDemoData).toHaveBeenCalledTimes(1);
    expect(port.markStoreDirty.mock.calls).toEqual([['s1']]);
  });

  it('queues nothing without demo data', async () => {
    const port = dirtyPort();
    const { svc, createDemoData } = setup(port, true);
    await svc.importKit('u1', 'kit', { withDemoData: false });
    expect(createDemoData).not.toHaveBeenCalled();
    expect(port.markStoreDirty).not.toHaveBeenCalled();

    const none = setup(port, false);
    await none.svc.importKit('u1', 'kit', { withDemoData: true });
    expect(port.markStoreDirty).not.toHaveBeenCalled();
  });

  it('a port that rejects or throws never fails the import; no port = as before', async () => {
    for (const port of [
      { markStoreDirty: () => Promise.reject(new Error('db down')) },
      {
        markStoreDirty: () => {
          throw new Error('broken port');
        },
      },
      undefined,
    ]) {
      const { svc } = setup(port, true);
      await expect(
        svc.importKit('u1', 'kit', { withDemoData: true }),
      ).resolves.toMatchObject({ demoDataCreated: true });
    }
  });
});
