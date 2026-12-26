import { TranslationsService } from './translations.service';
import { TranslatableEntity } from './dto/translation.dto';
import type { PrismaService } from '../../prisma/prisma.service';
import type { SearchDirtyPort } from '../../common/ports/product-search.port';
import { storeRow, table } from '../../common/slug/__fixtures__/fake-slug-db';

// smart_search app: a translation written here changes the search documents
// of the store, so the store's index is queued (SEARCH_DIRTY_PORT).

type Row = Record<string, unknown>;

const dirtyPort = () => ({
  markStoreDirty: jest.fn(() => Promise.resolve()),
  markStoreSlugDirty: jest.fn(() => Promise.resolve()),
  markCreatorDirty: jest.fn((_creatorId: string) => Promise.resolve()),
  markAllStoresDirty: jest.fn(() => Promise.resolve()),
});

function setup(
  port: Partial<SearchDirtyPort> | undefined,
  owner: { product?: Row | null; customProduct?: Row | null } = {},
) {
  const done = jest.fn((_args: unknown) => Promise.resolve({}));
  const prisma = {
    store: table([storeRow('s1', 'c1', 'sv')]),
    product: {
      findUnique: jest.fn(() =>
        Promise.resolve(
          owner.product === undefined
            ? { creator_id: 'c1', provider_id: null }
            : owner.product,
        ),
      ),
      findMany: jest.fn(() => Promise.resolve([] as Row[])),
    },
    customProduct: {
      findUnique: jest.fn(() =>
        Promise.resolve(
          owner.customProduct === undefined
            ? { creator_id: 'c1' }
            : owner.customProduct,
        ),
      ),
      findMany: jest.fn(() => Promise.resolve([] as Row[])),
    },
    productTranslation: { ...table([]), upsert: done, create: done },
    customProductTranslation: { ...table([]), upsert: done, create: done },
    categoryTranslation: { upsert: done },
    staticPageTranslation: { upsert: done },
  };
  const svc = new TranslationsService(
    prisma as unknown as PrismaService,
    port as SearchDirtyPort | undefined,
  );
  const internals = svc as unknown as {
    saveTranslation(
      t: TranslatableEntity,
      id: string,
      locale: string,
      tr: Record<string, string>,
    ): Promise<void>;
    bulkTranslateProducts(c: string, s: string, t: string): Promise<Row>;
    bulkTranslateCustomProducts(c: string, s: string, t: string): Promise<Row>;
    translateFields(...args: unknown[]): Promise<Record<string, string>>;
  };
  internals.translateFields = jest.fn(() =>
    Promise.resolve({ title: 'Mug', description: '<p>d</p>' }),
  );
  return { svc, internals, prisma, done };
}

const TEXT = { title: 'Mug', description: 'd', name: 'Mugs', content: 'c' };

describe('TranslationsService: search index dirty mark', () => {
  it('a product translation queues the creator’s store', async () => {
    const port = dirtyPort();
    const { internals } = setup(port);
    await internals.saveTranslation(
      TranslatableEntity.PRODUCT,
      'p1',
      'en',
      TEXT,
    );
    expect(port.markCreatorDirty.mock.calls).toEqual([['c1']]);
    expect(port.markAllStoresDirty).not.toHaveBeenCalled();
  });

  it('a custom product translation queues the creator’s store', async () => {
    const port = dirtyPort();
    const { internals } = setup(port);
    await internals.saveTranslation(
      TranslatableEntity.CUSTOM_PRODUCT,
      'cp1',
      'en',
      TEXT,
    );
    expect(port.markCreatorDirty.mock.calls).toEqual([['c1']]);
  });

  it('a provider product has no store of its own: nothing is queued', async () => {
    const port = dirtyPort();
    const { internals } = setup(port, {
      product: { creator_id: null, provider_id: 'prov1' },
    });
    await internals.saveTranslation(
      TranslatableEntity.PRODUCT,
      'p1',
      'en',
      TEXT,
    );
    expect(port.markCreatorDirty).not.toHaveBeenCalled();
    expect(port.markAllStoresDirty).not.toHaveBeenCalled();
  });

  it('a platform category translation queues the stores with the app', async () => {
    const port = dirtyPort();
    const { internals } = setup(port);
    await internals.saveTranslation(
      TranslatableEntity.CATEGORY,
      'k1',
      'en',
      TEXT,
    );
    expect(port.markAllStoresDirty).toHaveBeenCalledTimes(1);
    expect(port.markCreatorDirty).not.toHaveBeenCalled();
  });

  it('a page translation queues nothing', async () => {
    const port = dirtyPort();
    const { internals } = setup(port);
    await internals.saveTranslation(
      TranslatableEntity.STATIC_PAGE,
      'pg1',
      'en',
      TEXT,
    );
    expect(port.markCreatorDirty).not.toHaveBeenCalled();
    expect(port.markAllStoresDirty).not.toHaveBeenCalled();
  });

  it('bulk auto-translate queues the store once, and only when something was written', async () => {
    const port = dirtyPort();
    const { internals, prisma } = setup(port);
    const source = { locale: 'sv', title: 'Mugg', description: '<p>d</p>' };
    prisma.product.findMany.mockResolvedValue([
      { id: 'p1', creator_id: 'c1', translations: [source] },
      { id: 'p2', creator_id: 'c1', translations: [source] },
      // Already translated: skipped.
      { id: 'p3', creator_id: 'c1', translations: [source, { locale: 'en' }] },
    ]);
    const products = await internals.bulkTranslateProducts('c1', 'sv', 'en');
    expect(products).toMatchObject({ translated: 2, skipped: 1 });
    expect(port.markCreatorDirty.mock.calls).toEqual([['c1']]);

    prisma.customProduct.findMany.mockResolvedValue([
      { id: 'cp1', creator_id: 'c1', translations: [source] },
    ]);
    const custom = await internals.bulkTranslateCustomProducts(
      'c1',
      'sv',
      'en',
    );
    expect(custom).toMatchObject({ translated: 1 });
    expect(port.markCreatorDirty).toHaveBeenCalledTimes(2);

    // Nothing left to translate: no mark.
    prisma.product.findMany.mockResolvedValue([
      { id: 'p3', creator_id: 'c1', translations: [source, { locale: 'en' }] },
    ]);
    await internals.bulkTranslateProducts('c1', 'sv', 'en');
    expect(port.markCreatorDirty).toHaveBeenCalledTimes(2);
  });

  it('a port that rejects or throws never fails the translation; no port = as before', async () => {
    for (const port of [
      { markCreatorDirty: () => Promise.reject(new Error('db down')) },
      {
        markCreatorDirty: () => {
          throw new Error('broken port');
        },
      },
      undefined,
    ]) {
      const { internals, done } = setup(port as Partial<SearchDirtyPort>);
      await expect(
        internals.saveTranslation(TranslatableEntity.PRODUCT, 'p1', 'en', TEXT),
      ).resolves.toBeUndefined();
      expect(done).toHaveBeenCalledTimes(1);
    }
  });
});
