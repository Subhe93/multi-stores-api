import { CategoriesService } from './categories.service';
import type { PrismaService } from '../../prisma/prisma.service';
import type { SearchDirtyPort } from '../../common/ports/product-search.port';

// smart_search app: the name of a platform category is a search word of the
// products of every store, so a change queues the stores with the app
// (bounded inside the port).

function setup(port?: Partial<SearchDirtyPort>) {
  const row = { id: 'k1', slug: 'mugs', translations: [] };
  const prisma = {
    category: {
      create: jest.fn(() => Promise.resolve(row)),
      update: jest.fn(() => Promise.resolve(row)),
      delete: jest.fn(() => Promise.resolve(row)),
      findFirst: jest.fn(() => Promise.resolve(null)),
      findUnique: jest.fn(() => Promise.resolve(null)),
    },
    categoryTranslation: { deleteMany: jest.fn() },
  };
  return {
    prisma,
    svc: new CategoriesService(
      prisma as unknown as PrismaService,
      port as SearchDirtyPort | undefined,
    ),
  };
}

const dirtyPort = () => ({
  markAllStoresDirty: jest.fn(() => Promise.resolve()),
});

describe('CategoriesService: search index dirty mark', () => {
  it('update with new names queues the stores with the app', async () => {
    const port = dirtyPort();
    const { svc } = setup(port);
    await svc.update('k1', {
      translations: [{ locale: 'sv', name: 'Muggar' }],
    } as never);
    expect(port.markAllStoresDirty).toHaveBeenCalledTimes(1);
  });

  it('update without names (order, state, slug) queues nothing', async () => {
    const port = dirtyPort();
    const { svc } = setup(port);
    await svc.update('k1', { sort_order: 3 } as never);
    expect(port.markAllStoresDirty).not.toHaveBeenCalled();
  });

  it('delete queues the stores with the app, after the row is gone', async () => {
    const port = dirtyPort();
    const { svc, prisma } = setup(port);
    prisma.category.delete.mockRejectedValueOnce(new Error('still used'));
    await expect(svc.delete('k1')).rejects.toThrow('still used');
    expect(port.markAllStoresDirty).not.toHaveBeenCalled();
    await svc.delete('k1');
    expect(port.markAllStoresDirty).toHaveBeenCalledTimes(1);
  });

  it('create queues nothing: no product is in a new category', async () => {
    const port = dirtyPort();
    const { svc } = setup(port);
    await svc.create({
      slug: 'mugs',
      translations: [{ locale: 'en', name: 'Mugs' }],
    } as never);
    expect(port.markAllStoresDirty).not.toHaveBeenCalled();
  });

  it('a port that rejects or throws never fails the write; no port = as before', async () => {
    for (const port of [
      { markAllStoresDirty: () => Promise.reject(new Error('db down')) },
      {
        markAllStoresDirty: () => {
          throw new Error('broken port');
        },
      },
      undefined,
    ]) {
      const { svc } = setup(port);
      await expect(svc.delete('k1')).resolves.toMatchObject({ id: 'k1' });
    }
  });
});
