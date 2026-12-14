import { GUARDS_METADATA } from '@nestjs/common/constants';
import { REQUIRE_APP_KEY } from '../../common/decorators';
import { RequireAppGuard } from '../../common/guards/require-app.guard';
import { STORE_APPS } from '../../common/store-apps/store-apps.registry';
import { validateStoreAppSettings } from '../../common/store-apps/settings-validators';
import type { PrismaService } from '../../prisma/prisma.service';
import { RedirectsService } from '../redirects/redirects.service';
import { livePathCandidate } from '../redirects/redirect-live-content';
import { BlogOwnerController } from './blog-owner.controller';
import { BlogStorefrontController } from './blog-storefront.controller';
import { BLOG_SCHEDULE_TASK } from './blog-schedule.service';
import {
  IDS,
  buildBlog,
  errorOf,
  postDto,
  publishedPost,
  tr,
} from './testing/blog-harness.mockspec';

const DAY = 86_400_000;

describe('blog schedule task (M184 §4.7)', () => {
  it('flips due SCHEDULED posts, keeps future ones, revalidates each store once', async () => {
    const w = buildBlog();
    const a1 = await w.posts.create(
      IDS.ownerA,
      postDto({ translations: [tr('sv', 'Ett')] }),
    );
    const a2 = await w.posts.create(
      IDS.ownerA,
      postDto({ translations: [tr('sv', 'Två')] }),
    );
    const a3 = await w.posts.create(
      IDS.ownerA,
      postDto({ translations: [tr('sv', 'Tre')] }),
    );
    const b1 = await w.posts.create(
      IDS.ownerB,
      postDto({ translations: [tr('en', 'One')] }),
    );
    const later = new Date(Date.now() + DAY).toISOString();
    for (const [o, p] of [
      [IDS.ownerA, a1],
      [IDS.ownerA, a2],
      [IDS.ownerA, a3],
      [IDS.ownerB, b1],
    ] as const)
      await w.posts.publish(o, p.id, later);
    const now = new Date(Date.now() + 2 * DAY);
    w.db.blogPost.find((p) => p.id === a3.id)!.published_at = new Date(
      Date.now() + 5 * DAY,
    );
    w.revalidation.revalidateStoreById.mockClear();

    expect(await w.schedule.run(now, { dryRun: true })).toEqual({
      purged: 3,
      skipped: 0,
      errors: 0,
    });
    expect(w.db.blogPost.filter((p) => p.status === 'PUBLISHED')).toHaveLength(
      0,
    );

    expect(await w.schedule.run(now, { limit: 2 })).toMatchObject({
      purged: 2,
    });
    expect(await w.schedule.run(now, {})).toMatchObject({
      purged: 1,
      errors: 0,
    });
    const status = (id: string) =>
      w.db.blogPost.find((p) => p.id === id)!.status as string;
    expect([
      status(a1.id),
      status(a2.id),
      status(b1.id),
      status(a3.id),
    ]).toEqual(['PUBLISHED', 'PUBLISHED', 'PUBLISHED', 'SCHEDULED']);
    expect(
      w.revalidation.revalidateStoreById.mock.calls.map((c) => c[0]).sort(),
    ).toEqual([IDS.storeA, IDS.storeB].sort());
    expect(await w.schedule.run(now, {})).toEqual({
      purged: 0,
      skipped: 0,
      errors: 0,
    });
    // A failing purge counts as an error and does not throw.
    w.db.blogPost.find((p) => p.id === a3.id)!.published_at = new Date(
      Date.now(),
    );
    w.revalidation.revalidateStoreById.mockRejectedValueOnce(new Error('down'));
    expect(await w.schedule.run(now, {})).toEqual({
      purged: 1,
      skipped: 0,
      errors: 1,
    });
  });

  it('registers on the retention scheduler under its key', () => {
    const w = buildBlog();
    const retention = { registerTask: jest.fn() };
    (w.schedule as unknown as { retention: unknown }).retention = retention;
    w.schedule.onModuleInit();
    expect(retention.registerTask).toHaveBeenCalledWith(
      expect.objectContaining({ key: BLOG_SCHEDULE_TASK }),
    );
    expect(BLOG_SCHEDULE_TASK).toBe('blog.scheduled-publish');
  });
});

describe('blog authorization wiring (M184 §4.2)', () => {
  const proto = BlogOwnerController.prototype as unknown as Record<
    string,
    unknown
  >;
  const methods = Object.getOwnPropertyNames(proto).filter(
    (m) => m !== 'constructor',
  );
  const requiresApp = (m: string) =>
    Reflect.getMetadata(REQUIRE_APP_KEY, proto[m] as object) === 'blog' &&
    (
      (Reflect.getMetadata(GUARDS_METADATA, proto[m] as object) as unknown[]) ??
      []
    ).includes(RequireAppGuard);

  it('every owner write needs the app; reads and deletes do not', () => {
    const writes = [
      'createPost',
      'updatePost',
      'publish',
      'unpublish',
      'createCategory',
      'orderCategories',
      'updateCategory',
      'createTag',
      'updateTag',
      'createAuthor',
      'updateAuthor',
    ];
    const gated = methods.filter(requiresApp).sort();
    expect(gated).toEqual(writes.filter((m) => methods.includes(m)).sort());
    expect(gated.length).toBeGreaterThanOrEqual(11);
    // M186 author routes are wired (reads / delete without the app guard).
    for (const m of ['listAuthors', 'getAuthor', 'removeAuthor'])
      expect(methods).toContain(m);
    for (const m of methods.filter((x) => /^(list|get|remove)/.test(x)))
      expect(requiresApp(m)).toBe(false);
  });

  it('the owner controller is creator-only; the storefront controller never needs the app guard', () => {
    const guards = Reflect.getMetadata(
      GUARDS_METADATA,
      BlogOwnerController,
    ) as unknown[];
    expect(guards).toHaveLength(2);
    expect(Reflect.getMetadata('roles', BlogOwnerController)).toEqual([
      'CREATOR',
    ]);
    const sp = BlogStorefrontController.prototype as unknown as Record<
      string,
      unknown
    >;
    for (const m of Object.getOwnPropertyNames(sp).filter(
      (x) => x !== 'constructor',
    ))
      expect(
        Reflect.getMetadata(REQUIRE_APP_KEY, sp[m] as object),
      ).toBeUndefined();
  });

  it('a creator without a store gets 404; ids of another store answer 404', async () => {
    const w = buildBlog();
    const id = await publishedPost(w, { translations: [tr('sv', 'Min')] });
    expect(await errorOf(w.posts.list(IDS.admin, {}))).toMatchObject({
      status: 404,
    });
    expect(await errorOf(w.posts.get(IDS.ownerB, id))).toEqual({
      status: 404,
      code: 'BLOG_POST_NOT_FOUND',
    });
    expect(
      await errorOf(
        w.posts.update(
          IDS.ownerB,
          id,
          postDto({ translations: [tr('en', 'x')] }),
        ),
      ),
    ).toMatchObject({
      status: 404,
    });
    expect(await errorOf(w.posts.publish(IDS.ownerB, id))).toMatchObject({
      status: 404,
    });
    expect(await errorOf(w.posts.unpublish(IDS.ownerB, id))).toMatchObject({
      status: 404,
    });
    expect(await errorOf(w.posts.remove(IDS.ownerB, id))).toMatchObject({
      status: 404,
    });
    expect(w.db.blogPost.find((p) => p.id === id)?.status).toBe('PUBLISHED');
  });
});

describe('blog app registration', () => {
  it('is in the registry, standalone, with a strict settings validator', () => {
    expect(STORE_APPS.blog).toMatchObject({
      requires_independent: false,
      depends_on: [],
    });
    expect(validateStoreAppSettings('blog', { posts_per_page: 10 })).toEqual(
      [],
    );
    expect(
      validateStoreAppSettings('blog', { posts_per_page: 0 }).length,
    ).toBeGreaterThan(0);
    expect(
      validateStoreAppSettings('blog', { nope: true }).length,
    ).toBeGreaterThan(0);
  });
});

describe('redirects: blog paths are live content (M184 §6.4)', () => {
  it('maps blog path shapes', () => {
    expect(livePathCandidate('/blog')).toEqual({
      kind: 'blog',
      target: 'index',
      slug: null,
    });
    expect(livePathCandidate('/en/blog/feed')).toEqual({
      kind: 'blog',
      target: 'index',
      slug: null,
    });
    expect(livePathCandidate('/blog/hej')).toEqual({
      kind: 'blog',
      target: 'post',
      slug: 'hej',
    });
    expect(livePathCandidate('/blog/tag/kaffe')).toEqual({
      kind: 'blog',
      target: 'tag',
      slug: 'kaffe',
    });
    expect(livePathCandidate('/blog/category/mode')).toEqual({
      kind: 'blog',
      target: 'category',
      slug: 'mode',
    });
    expect(livePathCandidate('/blog/author/anna')).toEqual({
      kind: 'blog',
      target: 'author',
      slug: 'anna',
    });
    expect(livePathCandidate('/sv/blog/author/anna')).toEqual({
      kind: 'blog',
      target: 'author',
      slug: 'anna',
    });
    expect(livePathCandidate('/blog/author')).toBeNull();
    expect(livePathCandidate('/blog/category')).toBeNull();
    expect(livePathCandidate('/blog/a/b/c')).toBeNull();
  });

  function build(app: { available: boolean; enabled: boolean } | null) {
    // Batched lookups: one findMany per kind returning the slugs in use.
    const slugsIn =
      (have: string[]) => (a: { where: { slug: { in: string[] } } }) =>
        Promise.resolve(
          a.where.slug.in
            .filter((s) => have.includes(s))
            .map((slug) => ({
              slug,
            })),
        );
    const prisma = {
      storeApp: { findUnique: jest.fn(() => Promise.resolve(app)) },
      blogPostTranslation: { findMany: jest.fn(slugsIn(['hej', 'tva'])) },
      blogCategoryTranslation: { findMany: jest.fn(slugsIn(['mode'])) },
      blogTagTranslation: { findMany: jest.fn(slugsIn([])) },
      blogAuthor: { findMany: jest.fn(slugsIn(['anna'])) },
    };
    return {
      prisma,
      svc: new RedirectsService(prisma as unknown as PrismaService),
    };
  }

  it('marks the index and existing public slugs only while the app is on', async () => {
    const paths = [
      '/blog',
      '/en/blog/hej',
      '/blog/gone',
      '/blog/category/mode',
      '/blog/tag/x',
      '/sv/blog/author/anna',
      '/blog/author/nobody',
    ];
    const { svc, prisma } = build({ available: true, enabled: true });
    const live = await svc.liveContentAt(IDS.storeA, paths);
    expect([...live.keys()].sort()).toEqual([
      '/blog',
      '/blog/category/mode',
      '/en/blog/hej',
      '/sv/blog/author/anna',
    ]);
    expect(prisma.blogAuthor.findMany).toHaveBeenCalledTimes(1);
    expect(live.get('/blog')).toBe('blog');
    const postWhere = (
      prisma.blogPostTranslation.findMany.mock.calls[0] as unknown[]
    )[0] as {
      where: Record<string, unknown>;
    };
    expect(postWhere.where).toMatchObject({
      store_id: IDS.storeA,
      is_published: true,
    });
    // One query per kind however many paths (review: no N+1 on bulk uploads).
    const many = build({ available: true, enabled: true });
    const bulk = Array.from({ length: 50 }, (_, i) => `/blog/post-${i}`);
    const res = await many.svc.liveContentAt(IDS.storeA, [
      ...bulk,
      '/blog/tva',
      '/sv/blog/tag/y',
    ]);
    expect([...res.keys()]).toEqual(['/blog/tva']);
    expect(many.prisma.blogPostTranslation.findMany).toHaveBeenCalledTimes(1);
    expect(many.prisma.blogTagTranslation.findMany).toHaveBeenCalledTimes(1);
    expect(many.prisma.blogCategoryTranslation.findMany).not.toHaveBeenCalled();
    expect(many.prisma.blogAuthor.findMany).not.toHaveBeenCalled();
    for (const off of [
      null,
      { available: true, enabled: false },
      { available: false, enabled: true },
    ]) {
      const b = build(off);
      expect((await b.svc.liveContentAt(IDS.storeA, paths)).size).toBe(0);
    }
  });
});
