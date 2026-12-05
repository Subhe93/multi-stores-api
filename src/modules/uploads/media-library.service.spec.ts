/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument -- mocked Prisma arguments are untyped in tests */
import { UserRole } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import { MEDIA_LIBRARY_CONTENT_TYPES } from './media-library.config';
import {
  decodeCursor,
  encodeCursor,
  MediaLibraryService,
  mediaScopeWhere,
} from './media-library.service';

// M179 phase A: scope, switch, cursor, search and captions of GET /media.

const CREATOR_USER = { id: 'user-a', role: UserRole.CREATOR };
const PROVIDER_USER = { id: 'user-p', role: UserRole.PROVIDER };

interface Setup {
  /** Creator row of the caller (null = none). */
  creator?: {
    id: string;
    store: { id: string; language_config?: { primary_locale: string } } | null;
  } | null;
  provider?: { id: string } | null;
  files?: any[];
  products?: { id: string }[];
  images?: { url: string; product_id: string }[];
  translations?: { product_id: string; locale: string; title: string }[];
}

function fileRow(n: number, over: Record<string, unknown> = {}) {
  return {
    id: `file-${String(n).padStart(3, '0')}`,
    key: `/uploads/products/${String(n).padStart(3, '0')}.webp`,
    folder: 'products',
    size: 1000 + n,
    content_type: 'image/webp',
    width: 800,
    height: 600,
    original_name: null,
    created_at: new Date(Date.UTC(2026, 10, 1, 0, 0, n)),
    ...over,
  };
}

function setup(opts: Setup = {}) {
  const prisma = {
    creator: {
      findUnique: jest.fn(() => Promise.resolve(opts.creator ?? null)),
    },
    provider: {
      findUnique: jest.fn(() => Promise.resolve(opts.provider ?? null)),
    },
    uploadedFile: {
      findMany: jest.fn((args: any) =>
        Promise.resolve((opts.files ?? []).slice(0, args.take)),
      ),
    },
    product: {
      findMany: jest.fn((_args: any) => Promise.resolve(opts.products ?? [])),
    },
    productImage: {
      findMany: jest.fn((_args: any) => Promise.resolve(opts.images ?? [])),
    },
    productTranslation: {
      findMany: jest.fn((_args: any) =>
        Promise.resolve(opts.translations ?? []),
      ),
    },
  };
  const service = new MediaLibraryService(prisma as unknown as PrismaService);
  const listWhere = (call = 0) =>
    prisma.uploadedFile.findMany.mock.calls[call][0].where;
  return { prisma, service, listWhere };
}

const STORE_A = { id: 'creator-a', store: { id: 'store-a' } };

/** Fails when any value in the tree is `undefined` (a dropped filter). */
function expectNoUndefined(value: unknown, path = 'where'): void {
  if (value === undefined) throw new Error(`undefined at ${path}`);
  if (Array.isArray(value)) {
    value.forEach((v, i) => expectNoUndefined(v, `${path}[${i}]`));
  } else if (value && typeof value === 'object' && !(value instanceof Date)) {
    for (const [k, v] of Object.entries(value)) {
      expectNoUndefined(v, `${path}.${k}`);
    }
  }
}

describe('MediaLibraryService', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.MEDIA_LIBRARY_STORES = 'store-a,store-b';
    delete process.env.MEDIA_LIBRARY_PROVIDERS;
    delete process.env.PUBLIC_API_URL;
    delete process.env.API_PUBLIC_ORIGINS;
    delete process.env.MEDIA_BASE_URL;
  });
  afterAll(() => {
    process.env = saved;
  });

  describe('scope', () => {
    it('creator with a store: the store, plus own files without a store', async () => {
      const { service } = setup({ creator: STORE_A });
      const scope = await service.resolveScope(CREATOR_USER);
      expect(scope).toEqual({
        kind: 'store',
        storeId: 'store-a',
        userId: 'user-a',
        creatorId: 'creator-a',
        primaryLocale: undefined,
      });
      expect(mediaScopeWhere(scope)).toEqual({
        OR: [{ store_id: 'store-a' }, { user_id: 'user-a', store_id: null }],
      });
    });

    it('creator without a store: own files only, never "no filter"', async () => {
      const { service } = setup({ creator: { id: 'creator-a', store: null } });
      const scope = await service.resolveScope(CREATOR_USER);
      expect(scope).toEqual({
        kind: 'user',
        userId: 'user-a',
        creatorId: 'creator-a',
      });
      expect(mediaScopeWhere(scope)).toEqual({ user_id: 'user-a' });
    });

    it('creator account without a creator row: own files only', async () => {
      const { service } = setup({ creator: null });
      const scope = await service.resolveScope(CREATOR_USER);
      expect(scope).toEqual({ kind: 'user', userId: 'user-a' });
      expect(mediaScopeWhere(scope)).toEqual({ user_id: 'user-a' });
    });

    it('provider: own files only', async () => {
      const { service } = setup({ provider: { id: 'prov-1' } });
      const scope = await service.resolveScope(PROVIDER_USER);
      expect(scope).toEqual({
        kind: 'user',
        userId: 'user-p',
        providerId: 'prov-1',
      });
      expect(mediaScopeWhere(scope)).toEqual({ user_id: 'user-p' });
    });

    it('admin and customer have no scope', async () => {
      const { service } = setup();
      for (const role of [UserRole.ADMIN, UserRole.CUSTOMER]) {
        await expect(
          service.resolveScope({ id: 'u', role }),
        ).rejects.toMatchObject({ response: { code: 'MEDIA_LIBRARY_OFF' } });
      }
    });

    it('throws instead of building a filter from a missing id', async () => {
      const { service } = setup({ creator: STORE_A });
      await expect(
        service.resolveScope({ id: '', role: UserRole.CREATOR }),
      ).rejects.toThrow('missing user id');
      await expect(
        service.resolveScope({
          id: undefined as unknown as string,
          role: UserRole.CREATOR,
        }),
      ).rejects.toThrow('missing user id');
      expect(() =>
        mediaScopeWhere({
          kind: 'store',
          storeId: undefined as unknown as string,
          userId: 'user-a',
          creatorId: 'creator-a',
        }),
      ).toThrow('missing store id');
      expect(() =>
        mediaScopeWhere({
          kind: 'user',
          userId: undefined as unknown as string,
        }),
      ).toThrow('missing user id');
      expect(() => mediaScopeWhere({} as never)).toThrow('unknown scope');
    });
  });

  describe('switch', () => {
    it('creator: on only when the own store is in the list', async () => {
      expect(
        await setup({ creator: STORE_A }).service.isEnabled(CREATOR_USER),
      ).toBe(true);
      const other = setup({ creator: { id: 'c-z', store: { id: 'store-z' } } });
      expect(await other.service.isEnabled(CREATOR_USER)).toBe(false);
      process.env.MEDIA_LIBRARY_STORES = '*';
      expect(await other.service.isEnabled(CREATOR_USER)).toBe(true);
    });

    it('creator without a store: off, even with `*`', async () => {
      process.env.MEDIA_LIBRARY_STORES = '*';
      const { service } = setup({ creator: { id: 'creator-a', store: null } });
      expect(await service.isEnabled(CREATOR_USER)).toBe(false);
    });

    it('provider: follows the provider switch, not the store list', async () => {
      process.env.MEDIA_LIBRARY_STORES = '*';
      const { service } = setup({ provider: { id: 'prov-1' } });
      expect(await service.isEnabled(PROVIDER_USER)).toBe(false);
      process.env.MEDIA_LIBRARY_PROVIDERS = '1';
      expect(await service.isEnabled(PROVIDER_USER)).toBe(true);
    });

    it('admin and customer: always off', async () => {
      process.env.MEDIA_LIBRARY_STORES = '*';
      process.env.MEDIA_LIBRARY_PROVIDERS = '1';
      const { service } = setup();
      expect(await service.isEnabled({ id: 'a', role: UserRole.ADMIN })).toBe(
        false,
      );
      expect(
        await service.isEnabled({ id: 'c', role: UserRole.CUSTOMER }),
      ).toBe(false);
    });

    it('config: the switch and our upload hosts, as lowercase host[:port]', async () => {
      process.env.PUBLIC_API_URL = 'https://API.example.test/';
      process.env.API_PUBLIC_ORIGINS =
        'https://old-api.example.test, localhost:3001,https://api.example.test';
      process.env.MEDIA_BASE_URL = 'https://media.example.test';
      const { service } = setup({ creator: STORE_A });
      expect(await service.config(CREATOR_USER)).toEqual({
        enabled: true,
        upload_hosts: [
          'api.example.test',
          'old-api.example.test',
          'localhost:3001',
          'media.example.test',
        ],
      });
    });

    it('config: no host list when the library is off', async () => {
      process.env.PUBLIC_API_URL = 'https://api.example.test';
      const other = setup({ creator: { id: 'c-z', store: { id: 'store-z' } } });
      expect(await other.service.config(CREATOR_USER)).toEqual({
        enabled: false,
        upload_hosts: [],
      });
    });

    it('list answers 403 MEDIA_LIBRARY_OFF for a store not in the list', async () => {
      const { service, prisma } = setup({
        creator: { id: 'c-z', store: { id: 'store-z' } },
      });
      await expect(service.list(CREATOR_USER, {})).rejects.toMatchObject({
        status: 403,
        response: { code: 'MEDIA_LIBRARY_OFF' },
      });
      expect(prisma.uploadedFile.findMany).not.toHaveBeenCalled();
    });

    it('list answers 403 for a provider while providers are off', async () => {
      const { service, prisma } = setup({ provider: { id: 'prov-1' } });
      await expect(service.list(PROVIDER_USER, {})).rejects.toMatchObject({
        response: { code: 'MEDIA_LIBRARY_OFF' },
      });
      expect(prisma.uploadedFile.findMany).not.toHaveBeenCalled();
    });
  });

  describe('list filter', () => {
    it('always carries the scope, the role folders and the raster types', async () => {
      const { service, listWhere } = setup({ creator: STORE_A });
      await service.list(CREATOR_USER, {});
      const where = listWhere();
      expectNoUndefined(where);
      expect(where.AND[0]).toEqual({
        OR: [{ store_id: 'store-a' }, { user_id: 'user-a', store_id: null }],
      });
      expect(where.AND[1].folder.in).toEqual([
        'products',
        'custom-products',
        'custom-fields',
        'content',
        'imports',
        'page-blocks',
        'store-hero',
        'creator-categories',
      ]);
      // SVG / PDF / AI / MP4 rows can never come back.
      expect(where.AND[2]).toEqual({
        content_type: { in: [...MEDIA_LIBRARY_CONTENT_TYPES] },
      });
      expect(where.AND).toHaveLength(3);
    });

    it('never builds a filter with an undefined id, with search and cursor', async () => {
      const { service, prisma } = setup({
        creator: STORE_A,
        products: [{ id: 'p1' }],
        images: [{ url: '/uploads/products/001.webp', product_id: 'p1' }],
        files: [fileRow(1)],
      });
      const cursor = encodeCursor({
        created_at: new Date('2026-11-01T00:00:05.000Z'),
        id: 'file-005',
      });
      await service.list(CREATOR_USER, { q: 'mug', cursor, sort: 'oldest' });
      for (const model of [
        prisma.uploadedFile,
        prisma.product,
        prisma.productImage,
      ]) {
        expect(model.findMany).toHaveBeenCalled();
        for (const call of model.findMany.mock.calls) {
          expectNoUndefined(call[0].where);
        }
      }
    });

    it('provider: own files, products and content folders only', async () => {
      process.env.MEDIA_LIBRARY_PROVIDERS = '1';
      const { service, listWhere } = setup({ provider: { id: 'prov-1' } });
      await service.list(PROVIDER_USER, {});
      expect(listWhere().AND[0]).toEqual({ user_id: 'user-p' });
      expect(listWhere().AND[1].folder.in).toEqual(['products', 'content']);
    });

    it('narrows the folders by source; a group the role lacks returns nothing', async () => {
      const { service, listWhere } = setup({ creator: STORE_A });
      await service.list(CREATOR_USER, { source: 'imports' });
      expect(listWhere().AND[1].folder.in).toEqual(['imports']);

      process.env.MEDIA_LIBRARY_PROVIDERS = '1';
      const prov = setup({ provider: { id: 'prov-1' } });
      expect(
        await prov.service.list(PROVIDER_USER, { source: 'store' }),
      ).toEqual({ items: [], next_cursor: null });
      expect(prov.prisma.uploadedFile.findMany).not.toHaveBeenCalled();
    });

    it("a cursor made for store A is still filtered by store B's scope", async () => {
      const a = setup({ creator: STORE_A, files: [fileRow(1), fileRow(2)] });
      const first = await a.service.list(CREATOR_USER, { limit: 1 });
      expect(first.next_cursor).toEqual(expect.any(String));

      const b = setup({
        creator: { id: 'creator-b', store: { id: 'store-b' } },
      });
      await b.service.list(
        { id: 'user-b', role: UserRole.CREATOR },
        { cursor: first.next_cursor! },
      );
      const where = b.listWhere();
      expect(where.AND[0]).toEqual({
        OR: [{ store_id: 'store-b' }, { user_id: 'user-b', store_id: null }],
      });
      expect(JSON.stringify(where)).not.toContain('store-a');
      // The cursor only adds a position.
      expect(where.AND[3]).toEqual({
        OR: [
          { created_at: { lt: fileRow(1).created_at } },
          { created_at: fileRow(1).created_at, id: { lt: 'file-001' } },
        ],
      });
    });
  });

  describe('pagination', () => {
    it('reads limit + 1 rows, newest first, and returns a cursor while more exist', async () => {
      const files = [fileRow(3), fileRow(2), fileRow(1)];
      const { service, prisma } = setup({ creator: STORE_A, files });
      const res = await service.list(CREATOR_USER, { limit: 2 });
      const args = prisma.uploadedFile.findMany.mock.calls[0][0];
      expect(args.take).toBe(3);
      expect(args.orderBy).toEqual([{ created_at: 'desc' }, { id: 'desc' }]);
      expect(res.items.map((i) => i.id)).toEqual(['file-003', 'file-002']);
      expect(decodeCursor(res.next_cursor!)).toEqual({
        t: fileRow(2).created_at,
        i: 'file-002',
      });
    });

    it('next_cursor is null on the last page', async () => {
      const { service } = setup({
        creator: STORE_A,
        files: [fileRow(2), fileRow(1)],
      });
      const res = await service.list(CREATOR_USER, { limit: 2 });
      expect(res.items).toHaveLength(2);
      expect(res.next_cursor).toBeNull();
    });

    it('oldest first reverses the order and the cursor comparison', async () => {
      const { service, prisma, listWhere } = setup({ creator: STORE_A });
      const cursor = encodeCursor(fileRow(4));
      await service.list(CREATOR_USER, { sort: 'oldest', cursor });
      const args = prisma.uploadedFile.findMany.mock.calls[0][0];
      expect(args.orderBy).toEqual([{ created_at: 'asc' }, { id: 'asc' }]);
      expect(listWhere().AND[3]).toEqual({
        OR: [
          { created_at: { gt: fileRow(4).created_at } },
          { created_at: fileRow(4).created_at, id: { gt: 'file-004' } },
        ],
      });
    });

    it('defaults to 40 and caps the limit at 100', async () => {
      const { service, prisma } = setup({ creator: STORE_A });
      await service.list(CREATOR_USER, {});
      await service.list(CREATOR_USER, { limit: 5000 });
      await service.list(CREATOR_USER, { limit: 0 });
      const takes = prisma.uploadedFile.findMany.mock.calls.map(
        (c) => c[0].take,
      );
      expect(takes).toEqual([41, 101, 41]);
    });

    it('a malformed cursor is a 400 MEDIA_BAD_CURSOR before any query', async () => {
      const bad = [
        'not base64 !',
        Buffer.from('nope').toString('base64url'),
        Buffer.from('[]').toString('base64url'),
        Buffer.from('{"t":"yesterday","i":"x"}').toString('base64url'),
        Buffer.from('{"t":"2026-11-01T00:00:00.000Z"}').toString('base64url'),
        Buffer.from(
          '{"t":"2026-11-01T00:00:00.000Z","i":"a b; DROP"}',
        ).toString('base64url'),
        'A'.repeat(401),
      ];
      for (const cursor of bad) {
        const { service, prisma } = setup({ creator: STORE_A });
        await expect(
          service.list(CREATOR_USER, { cursor }),
        ).rejects.toMatchObject({
          status: 400,
          response: { code: 'MEDIA_BAD_CURSOR' },
        });
        expect(prisma.uploadedFile.findMany).not.toHaveBeenCalled();
      }
    });

    it('cursor round trip', () => {
      const row = fileRow(7);
      expect(decodeCursor(encodeCursor(row))).toEqual({
        t: row.created_at,
        i: row.id,
      });
    });
  });

  describe('search', () => {
    it('matches `%`, `_` and `\\` literally in the file name', async () => {
      const { service, listWhere, prisma } = setup({ creator: STORE_A });
      await service.list(CREATOR_USER, { q: '50%_off\\' });
      expect(listWhere().AND[3]).toEqual({
        OR: [
          {
            original_name: {
              contains: '50\\%\\_off\\\\',
              mode: 'insensitive',
            },
          },
        ],
      });
      const productWhere = prisma.product.findMany.mock.calls[0][0].where;
      expect(productWhere.AND[1].OR[0]).toEqual({
        sku: { contains: '50\\%\\_off\\\\', mode: 'insensitive' },
      });
    });

    it('adds the keys of a matching product, including an absolute legacy URL', async () => {
      process.env.PUBLIC_API_URL = 'https://api.example.test';
      const { service, listWhere, prisma } = setup({
        creator: STORE_A,
        products: [{ id: 'p1' }],
        images: [
          {
            url: 'https://api.example.test/uploads/products/abs.webp',
            product_id: 'p1',
          },
          { url: '/uploads/imports/rel.webp', product_id: 'p1' },
          // A foreign host is never turned into a key.
          {
            url: 'https://old.example.test/wp-content/uploads/2023/05/x.jpg',
            product_id: 'p1',
          },
        ],
      });
      await service.list(CREATOR_USER, { q: 'mug' });
      const productArgs = prisma.product.findMany.mock.calls[0][0];
      expect(productArgs.take).toBe(50);
      expect(productArgs.where.AND[0]).toEqual({ creator_id: 'creator-a' });
      expect(productArgs.where.AND[1].OR).toEqual([
        { sku: { contains: 'mug', mode: 'insensitive' } },
        {
          translations: {
            some: { title: { contains: 'mug', mode: 'insensitive' } },
          },
        },
      ]);
      expect(listWhere().AND[3].OR).toEqual([
        { original_name: { contains: 'mug', mode: 'insensitive' } },
        {
          key: {
            in: ['/uploads/products/abs.webp', '/uploads/imports/rel.webp'],
          },
        },
      ]);
      // The search is an extra condition: the scope is still the first one.
      expect(listWhere().AND[0]).toEqual({
        OR: [{ store_id: 'store-a' }, { user_id: 'user-a', store_id: null }],
      });
    });

    it('a provider searches the own products only', async () => {
      process.env.MEDIA_LIBRARY_PROVIDERS = '1';
      const { service, prisma } = setup({ provider: { id: 'prov-1' } });
      await service.list(PROVIDER_USER, { q: 'mug' });
      expect(prisma.product.findMany.mock.calls[0][0].where.AND[0]).toEqual({
        provider_id: 'prov-1',
      });
    });

    it('an account without a creator or provider row searches names only', async () => {
      process.env.MEDIA_LIBRARY_PROVIDERS = '1';
      const { service, prisma, listWhere } = setup({ provider: null });
      await service.list(PROVIDER_USER, { q: 'mug' });
      expect(prisma.product.findMany).not.toHaveBeenCalled();
      expect(prisma.productImage.findMany).not.toHaveBeenCalled();
      expect(listWhere().AND[3].OR).toHaveLength(1);
    });
  });

  describe('items', () => {
    it('maps a row to the MediaItem contract', async () => {
      const { service } = setup({
        creator: STORE_A,
        files: [
          fileRow(1, {
            folder: 'imports',
            key: '/uploads/imports/001.webp',
            original_name: 'red mug.jpg',
          }),
          fileRow(2, { width: null, height: null }),
        ],
      });
      const res = await service.list(CREATOR_USER, {});
      expect(res.items[0]).toEqual({
        id: 'file-001',
        url: '/uploads/imports/001.webp',
        kind: 'image',
        content_type: 'image/webp',
        width: 800,
        height: 600,
        size: 1001,
        name: 'red mug.jpg',
        folder: 'imports',
        source: 'imports',
        created_at: '2026-11-01T00:00:01.000Z',
        products: [],
        product_count: 0,
      });
      // No stored name: an empty string, never the UUID file name.
      expect(res.items[1]).toMatchObject({
        name: '',
        width: null,
        height: null,
        source: 'products',
      });
    });

    it('captions: at most two products, primary locale first, counted by key', async () => {
      process.env.PUBLIC_API_URL = 'https://api.example.test';
      const { service, prisma } = setup({
        creator: {
          id: 'creator-a',
          store: { id: 'store-a', language_config: { primary_locale: 'sv' } },
        },
        files: [fileRow(1), fileRow(2)],
        images: [
          { url: '/uploads/products/001.webp', product_id: 'p1' },
          // Variant row of the same product: counted once.
          { url: '/uploads/products/001.webp', product_id: 'p1' },
          {
            url: 'https://api.example.test/uploads/products/001.webp',
            product_id: 'p2',
          },
          { url: '/uploads/products/001.webp', product_id: 'p3' },
          // Ends with the key but belongs to a foreign host: ignored.
          {
            url: 'https://other.example.test/uploads/products/002.webp',
            product_id: 'p4',
          },
        ],
        translations: [
          { product_id: 'p1', locale: 'en', title: 'Mug' },
          { product_id: 'p1', locale: 'sv', title: 'Mugg' },
          { product_id: 'p2', locale: 'en', title: 'Cup' },
        ],
      });
      const res = await service.list(CREATOR_USER, {});
      expect(res.items[0].products).toEqual([
        { id: 'p1', title: 'Mugg' },
        { id: 'p2', title: 'Cup' },
      ]);
      expect(res.items[0].product_count).toBe(3);
      expect(res.items[1]).toMatchObject({ products: [], product_count: 0 });

      const imageArgs = prisma.productImage.findMany.mock.calls[0][0];
      expect(imageArgs.where.product).toEqual({ creator_id: 'creator-a' });
      expect(imageArgs.where.OR).toEqual([
        { url: { endsWith: '/uploads/products/001.webp' } },
        { url: { endsWith: '/uploads/products/002.webp' } },
      ]);
    });
  });
});
