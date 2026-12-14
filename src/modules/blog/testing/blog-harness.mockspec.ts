/* eslint-disable @typescript-eslint/no-unsafe-assignment -- test doubles */
/**
 * Shared harness of the blog specs (M184): the real blog services over the
 * in-memory Prisma double, with doubles for StoreApps, Redirects,
 * Revalidation, Markets and the storefront gate.
 *
 * World: store A (`alpha`, LIVE, MARKETPLACE, primary sv, secondary en + ar)
 * owned by owner A; store B (`beta`, LIVE, INDEPENDENT, primary en) owned by
 * owner B; store D (`draft`, DRAFT, primary sv) owned by owner D. The blog
 * app is on for all three unless `enabled` says otherwise.
 */
import { HttpException } from '@nestjs/common';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { RevalidationService } from '../../../common/revalidation/revalidation.service';
import type { RedirectsService } from '../../redirects/redirects.service';
import type { StoreAppsService } from '../../store-apps/store-apps.service';
import type { MarketsContextService } from '../../markets/markets-context.service';
import type { StorefrontGateService } from '../../storefront/storefront-gate.service';
import type { MarketContext } from '../../markets/market-context';
import { BlogStoreService } from '../blog-store.service';
import { BlogService } from '../blog.service';
import { BlogTagsService } from '../blog-tags.service';
import { BlogCategoriesService } from '../blog-categories.service';
import { BlogAuthorsService } from '../blog-authors.service';
import { BlogPublicService } from '../blog-public.service';
import { BlogScheduleService } from '../blog-schedule.service';
import type { BlogPostWriteInput } from '../blog.types';
import { emptyDb, FakePrisma, type FakeDb } from './blog-fake-db.mockspec';

/** Deterministic uuid: `id('a', 1)`. */
export function id(group: string, n: number): string {
  const g = group.charCodeAt(0).toString(16).padStart(2, '0');
  return `${g}000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

export const IDS = {
  storeA: id('s', 1),
  storeB: id('s', 2),
  storeD: id('s', 4),
  creatorA: id('c', 1),
  creatorB: id('c', 2),
  creatorD: id('c', 4),
  ownerA: id('u', 1),
  ownerB: id('u', 2),
  ownerD: id('u', 4),
  admin: id('u', 9),
  necklace: id('p', 1),
  draftProduct: id('p', 2),
  productB: id('p', 20),
  mug: id('m', 1),
  mugB: id('m', 2),
} as const;

export function seedWorld(): FakeDb {
  const db = emptyDb();
  db.store.push(
    {
      id: IDS.storeA,
      slug: 'alpha',
      creator_id: IDS.creatorA,
      store_type: 'MARKETPLACE',
      status: 'LIVE',
    },
    {
      id: IDS.storeB,
      slug: 'beta',
      creator_id: IDS.creatorB,
      store_type: 'INDEPENDENT',
      status: 'LIVE',
    },
    {
      id: IDS.storeD,
      slug: 'draft',
      creator_id: IDS.creatorD,
      store_type: 'MARKETPLACE',
      status: 'DRAFT',
    },
  );
  db.storeLanguageConfig.push(
    {
      id: id('l', 1),
      store_id: IDS.storeA,
      primary_locale: 'sv',
      secondary_locales: ['en', 'ar'],
    },
    {
      id: id('l', 2),
      store_id: IDS.storeB,
      primary_locale: 'en',
      secondary_locales: [],
    },
    {
      id: id('l', 4),
      store_id: IDS.storeD,
      primary_locale: 'sv',
      secondary_locales: ['en'],
    },
  );
  db.creator.push(
    { id: IDS.creatorA, user_id: IDS.ownerA },
    { id: IDS.creatorB, user_id: IDS.ownerB },
    { id: IDS.creatorD, user_id: IDS.ownerD },
  );
  db.product.push(
    { id: IDS.necklace, creator_id: IDS.creatorA, status: 'PUBLISHED' },
    { id: IDS.draftProduct, creator_id: IDS.creatorA, status: 'DRAFT' },
    { id: IDS.productB, creator_id: IDS.creatorB, status: 'PUBLISHED' },
  );
  db.productTranslation.push(
    {
      id: id('t', 1),
      product_id: IDS.necklace,
      locale: 'sv',
      title: 'Halsband',
      slug: 'halsband',
    },
    {
      id: id('t', 2),
      product_id: IDS.necklace,
      locale: 'en',
      title: 'Necklace',
      slug: 'necklace',
    },
    {
      id: id('t', 3),
      product_id: IDS.productB,
      locale: 'en',
      title: 'Beta',
      slug: 'beta-product',
    },
  );
  db.productImage.push({
    id: id('i', 1),
    product_id: IDS.necklace,
    url: '/uploads/products/n.webp',
    sort_order: 0,
  });
  db.customProduct.push(
    { id: IDS.mug, creator_id: IDS.creatorA, status: 'PUBLISHED' },
    { id: IDS.mugB, creator_id: IDS.creatorB, status: 'PUBLISHED' },
  );
  db.customProductTranslation.push({
    id: id('t', 10),
    custom_product_id: IDS.mug,
    locale: 'sv',
    title: 'Mugg',
    slug: 'mugg',
  });
  return db;
}

const OWNER_OF: Record<string, string> = {
  [IDS.storeA]: IDS.ownerA,
  [IDS.storeB]: IDS.ownerB,
  [IDS.storeD]: IDS.ownerD,
};

export interface Viewer {
  id: string;
  role: 'CREATOR' | 'ADMIN' | 'CUSTOMER';
}

export const viewers = {
  ownerA: { id: IDS.ownerA, role: 'CREATOR' } as Viewer,
  ownerB: { id: IDS.ownerB, role: 'CREATOR' } as Viewer,
  ownerD: { id: IDS.ownerD, role: 'CREATOR' } as Viewer,
  admin: { id: IDS.admin, role: 'ADMIN' } as Viewer,
};

export function buildBlog(
  opts: { enabled?: string[]; settings?: Record<string, unknown> } = {},
) {
  const db = seedWorld();
  const prisma = new FakePrisma(db);
  const enabled = new Set(opts.enabled ?? [IDS.storeA, IDS.storeB, IDS.storeD]);
  const settings = new Map<string, Record<string, unknown>>();
  if (opts.settings) settings.set(IDS.storeA, opts.settings);
  const apps = {
    enabled,
    settings,
    storeOfCreator: jest.fn((userId: string) => {
      const creator = db.creator.find((c) => c.user_id === userId);
      const store = db.store.find((s) => s.creator_id === creator?.id);
      if (!store)
        return Promise.reject(
          new HttpException(
            { code: 'STORE_NOT_FOUND', message: 'Store not found' },
            404,
          ),
        );
      return Promise.resolve({ id: store.id, store_type: store.store_type });
    }),
    enabledOrUnknown: jest.fn((storeId: string, key: string) =>
      Promise.resolve(key === 'blog' && enabled.has(storeId)),
    ),
    isEnabled: jest.fn((storeId: string, key: string) =>
      Promise.resolve(key === 'blog' && enabled.has(storeId)),
    ),
    getSettings: jest.fn((storeId: string, key: string) =>
      Promise.resolve(
        key === 'blog' && enabled.has(storeId)
          ? (settings.get(storeId) ?? {})
          : null,
      ),
    ),
  };
  const redirects = {
    storeLocales: jest.fn((storeId: string) => {
      const cfg = db.storeLanguageConfig.find((c) => c.store_id === storeId);
      return Promise.resolve({
        primary_locale: cfg?.primary_locale ?? 'en',
        prefixes: cfg?.secondary_locales ?? [],
      });
    }),
    applySlugChangeRedirects: jest.fn((..._a: unknown[]) =>
      Promise.resolve(null),
    ),
    releaseLivePaths: jest.fn((..._a: unknown[]) => Promise.resolve(0)),
  };
  const revalidation = {
    revalidateStoreById: jest.fn((_storeId: string) => Promise.resolve()),
  };
  const market: { current: MarketContext | null } = { current: null };
  const markets = {
    resolve: jest.fn((..._a: unknown[]) => Promise.resolve(market.current)),
  };
  const isOwnerOrAdmin = (storeId: string, v: Viewer | null | undefined) =>
    !!v &&
    (v.role === 'ADMIN' ||
      (v.role === 'CREATOR' && OWNER_OF[storeId] === v.id));
  const gate = {
    allows: jest.fn(
      (store: { id: string; status?: string }, v: Viewer | null) =>
        Promise.resolve(store.status === 'LIVE' || isOwnerOrAdmin(store.id, v)),
    ),
    isOwnerOrAdmin: jest.fn((storeId: string, v: Viewer | null) =>
      Promise.resolve(isOwnerOrAdmin(storeId, v)),
    ),
  };
  const p = prisma as unknown as PrismaService;
  const store = new BlogStoreService(
    p,
    apps as unknown as StoreAppsService,
    redirects as unknown as RedirectsService,
    revalidation as unknown as RevalidationService,
  );
  const tags = new BlogTagsService(p, store);
  const categories = new BlogCategoriesService(p, store);
  const authors = new BlogAuthorsService(p, store);
  const posts = new BlogService(p, store, tags, categories, authors);
  const pub = new BlogPublicService(
    p,
    apps as unknown as StoreAppsService,
    markets as unknown as MarketsContextService,
    gate as unknown as StorefrontGateService,
  );
  const schedule = new BlogScheduleService(
    p,
    revalidation as unknown as RevalidationService,
    store,
  );
  /** All redirect moves written so far, flattened. */
  const moves = () =>
    redirects.applySlugChangeRedirects.mock.calls.flatMap(
      (c) => c[1] as { from: string; to: string }[],
    );
  return {
    db,
    prisma,
    apps,
    redirects,
    revalidation,
    markets,
    market,
    gate,
    store,
    tags,
    categories,
    authors,
    posts,
    pub,
    schedule,
    moves,
  };
}

export type BlogWorld = ReturnType<typeof buildBlog>;

/** A post write with sensible defaults (one Swedish translation). */
export function postDto(
  over: Partial<BlogPostWriteInput> = {},
): BlogPostWriteInput {
  return {
    category_id: null,
    cover_url: null,
    author_name: null,
    is_featured: false,
    tags: [],
    products: [],
    translations: [
      {
        locale: 'sv',
        title: 'Hej världen',
        body: '<p>Första inlägget.</p>',
        is_published: true,
      },
    ],
    ...over,
  };
}

/** A translation entry for postDto. */
export function tr(
  locale: string,
  title: string,
  over: Partial<BlogPostWriteInput['translations'][number]> = {},
): BlogPostWriteInput['translations'][number] {
  return {
    locale,
    title,
    body: `<p>${title} text.</p>`,
    is_published: true,
    ...over,
  };
}

/** `{ status, code }` of a rejected promise (null when it resolved). */
export async function errorOf(
  p: Promise<unknown>,
): Promise<{ status: number; code: string | null } | null> {
  try {
    await p;
    return null;
  } catch (err) {
    if (err instanceof HttpException) {
      const r = err.getResponse() as { code?: string };
      return { status: err.getStatus(), code: r?.code ?? null };
    }
    throw err;
  }
}

/** Creates and publishes a post of store A; returns its id. */
export async function publishedPost(
  w: BlogWorld,
  over: Partial<BlogPostWriteInput> = {},
  publishedAt?: string,
  owner: string = IDS.ownerA,
): Promise<string> {
  const created = await w.posts.create(owner, postDto(over));
  await w.posts.publish(owner, created.id, publishedAt);
  return created.id;
}
