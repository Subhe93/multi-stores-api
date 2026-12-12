import {
  IDS,
  buildBlog,
  errorOf,
  publishedPost,
  tr,
  type BlogWorld,
} from './testing/blog-harness.mockspec';

const cat = (
  w: BlogWorld,
  name: string,
  parent_id: string | null = null,
  extra = {},
) =>
  w.categories.create(IDS.ownerA, {
    parent_id,
    translations: [{ locale: 'sv', name, ...extra }],
  });

describe('BlogCategoriesService (M184 D19)', () => {
  let w: BlogWorld;
  beforeEach(() => {
    w = buildBlog();
  });

  it('creates a tree in order, takes the store lock, revalidates', async () => {
    const a = await cat(w, 'Stil');
    const b = await cat(w, 'Kläder', a.id);
    const c = await cat(w, 'Jackor', b.id);
    const d = await cat(w, 'Mat');
    expect(c).toMatchObject({ depth: 3, parent_id: b.id });
    const list = await w.categories.list(IDS.ownerA);
    expect(list.map((x) => `${x.translations[0].slug}:${x.depth}`)).toEqual([
      'stil:1',
      'klader:2',
      'jackor:3',
      'mat:1',
    ]);
    expect(d.sort_order).toBe(1);
    expect(w.prisma.$executeRaw).toHaveBeenCalled();
    expect(w.revalidation.revalidateStoreById).toHaveBeenCalledWith(IDS.storeA);
  });

  it('refuses self / descendant parents, depth 4 (also by moving a subtree) and foreign parents', async () => {
    const a = await cat(w, 'A');
    const b = await cat(w, 'B', a.id);
    const c = await cat(w, 'C', b.id);
    const x = await cat(w, 'X');
    const y = await cat(w, 'Y', x.id);
    expect(await errorOf(cat(w, 'D', c.id))).toEqual({
      status: 400,
      code: 'BLOG_CATEGORY_TOO_DEEP',
    });
    const move = (id: string, parent: string | null) =>
      w.categories.update(IDS.ownerA, id, {
        parent_id: parent,
        translations: [{ locale: 'sv', name: 'Same' }],
      });
    expect(await errorOf(move(a.id, a.id))).toEqual({
      status: 400,
      code: 'BLOG_CATEGORY_PARENT_INVALID',
    });
    expect(await errorOf(move(a.id, c.id))).toEqual({
      status: 400,
      code: 'BLOG_CATEGORY_PARENT_INVALID',
    });
    // Subtree b (2 levels) under y (depth 2) = 4 levels.
    expect(await errorOf(move(b.id, y.id))).toEqual({
      status: 400,
      code: 'BLOG_CATEGORY_TOO_DEEP',
    });
    const other = await w.categories.create(IDS.ownerB, {
      parent_id: null,
      translations: [{ locale: 'en', name: 'Beta' }],
    });
    expect(await errorOf(cat(w, 'Z', other.id))).toEqual({
      status: 400,
      code: 'BLOG_CATEGORY_PARENT_INVALID',
    });
    expect(await errorOf(cat(w, 'Z', 'not-a-uuid'))).toEqual({
      status: 400,
      code: 'BLOG_CATEGORY_PARENT_INVALID',
    });
    // Moving the leaf c under x is fine (2 + 1 = 3 levels), and changes no URL.
    w.redirects.applySlugChangeRedirects.mockClear();
    await expect(
      w.categories.update(IDS.ownerA, c.id, {
        parent_id: y.id,
        translations: [{ locale: 'sv', name: 'C' }],
      }),
    ).resolves.toMatchObject({ depth: 3, parent_id: y.id });
    expect(w.moves()).toEqual([]);
  });

  it('validates names, locales and the 100-category limit', async () => {
    expect(
      await errorOf(
        w.categories.create(IDS.ownerA, { parent_id: null, translations: [] }),
      ),
    ).toEqual({ status: 400, code: 'BLOG_TERM_TRANSLATION_REQUIRED' });
    expect(await errorOf(cat(w, '  '))).toEqual({
      status: 400,
      code: 'BLOG_CATEGORY_NAME_REQUIRED',
    });
    expect(await errorOf(cat(w, 'n'.repeat(81)))).toEqual({
      status: 400,
      code: 'BLOG_TEXT_TOO_LONG',
    });
    expect(
      await errorOf(cat(w, 'ok', null, { description: 'd'.repeat(1001) })),
    ).toMatchObject({
      code: 'BLOG_TEXT_TOO_LONG',
    });
    expect(
      await errorOf(
        w.categories.create(IDS.ownerA, {
          parent_id: null,
          translations: [{ locale: 'fr', name: 'x' }],
        }),
      ),
    ).toMatchObject({ code: 'BLOG_LOCALE_INVALID' });
    for (let i = 0; i < 100; i++)
      w.db.blogCategory.push({
        id: `c${i}`,
        store_id: IDS.storeA,
        parent_id: null,
        sort_order: i,
      });
    expect(await errorOf(cat(w, 'Too many'))).toEqual({
      status: 409,
      code: 'BLOG_CATEGORY_LIMIT',
    });
  });

  it('reorder needs exactly the children of the parent', async () => {
    const a = await cat(w, 'A');
    const b = await cat(w, 'B');
    const c = await cat(w, 'C', a.id);
    const out = await w.categories.reorder(IDS.ownerA, {
      parent_id: null,
      ids: [b.id, a.id],
    });
    expect(out.filter((x) => x.depth === 1).map((x) => x.id)).toEqual([
      b.id,
      a.id,
    ]);
    for (const ids of [[a.id], [a.id, b.id, c.id], [a.id, a.id]])
      expect(
        await errorOf(
          w.categories.reorder(IDS.ownerA, { parent_id: null, ids }),
        ),
      ).toEqual({
        status: 400,
        code: 'BLOG_CATEGORY_ORDER_INVALID',
      });
  });

  it('delete re-parents children, clears posts and redirects to the parent or /blog', async () => {
    const a = await cat(w, 'Stil');
    const b = await cat(w, 'Kläder', a.id);
    const c = await cat(w, 'Jackor', b.id);
    await publishedPost(w, {
      category_id: a.id,
      translations: [tr('sv', 'Topp')],
    });
    const inB = await publishedPost(w, {
      category_id: b.id,
      translations: [tr('sv', 'Mitten')],
    });
    await w.categories.remove(IDS.ownerA, b.id);
    expect(w.db.blogCategory.find((x) => x.id === c.id)?.parent_id).toBe(a.id);
    expect(w.db.blogPost.find((p) => p.id === inB)?.category_id).toBeNull();
    expect(w.moves()).toEqual([
      { from: '/blog/category/klader', to: '/blog/category/stil' },
    ]);
    // A root without a public parent goes to the blog index.
    w.redirects.applySlugChangeRedirects.mockClear();
    await w.categories.remove(IDS.ownerA, a.id);
    expect(w.moves()).toEqual([{ from: '/blog/category/stil', to: '/blog' }]);
    expect(w.db.blogCategory.find((x) => x.id === c.id)?.parent_id).toBeNull();
  });

  it('renaming a category with public posts writes 301s; an empty one does not', async () => {
    const a = await cat(w, 'Stil');
    const empty = await cat(w, 'Tom');
    await publishedPost(w, { category_id: a.id });
    w.redirects.applySlugChangeRedirects.mockClear();
    await w.categories.update(IDS.ownerA, a.id, {
      parent_id: null,
      translations: [{ locale: 'sv', name: 'Mode', slug: 'mode' }],
    });
    await w.categories.update(IDS.ownerA, empty.id, {
      parent_id: null,
      translations: [{ locale: 'sv', name: 'Tom2', slug: 'tom2' }],
    });
    expect(w.moves()).toEqual([
      { from: '/blog/category/stil', to: '/blog/category/mode' },
    ]);
  });

  it('another store cannot see, edit or delete my categories', async () => {
    const a = await cat(w, 'Stil');
    expect(await w.categories.list(IDS.ownerB)).toEqual([]);
    expect(
      await errorOf(
        w.categories.update(IDS.ownerB, a.id, {
          parent_id: null,
          translations: [{ locale: 'en', name: 'x' }],
        }),
      ),
    ).toEqual({ status: 404, code: 'BLOG_CATEGORY_NOT_FOUND' });
    expect(await errorOf(w.categories.remove(IDS.ownerB, a.id))).toEqual({
      status: 404,
      code: 'BLOG_CATEGORY_NOT_FOUND',
    });
  });

  it('stale expected_updated_at -> 409 BLOG_CATEGORY_CHANGED', async () => {
    const a = await cat(w, 'Stil');
    expect(
      await errorOf(
        w.categories.update(IDS.ownerA, a.id, {
          expected_updated_at: '2020-01-01T00:00:00.000Z',
          parent_id: null,
          translations: [{ locale: 'sv', name: 'x' }],
        }),
      ),
    ).toEqual({ status: 409, code: 'BLOG_CATEGORY_CHANGED' });
  });
});

describe('BlogTagsService (M184 D18)', () => {
  let w: BlogWorld;
  beforeEach(() => {
    w = buildBlog();
  });

  it('create / list (name order in the locale, counts) / update', async () => {
    const t1 = await w.tags.create(IDS.ownerA, {
      translations: [
        { locale: 'sv', name: 'Öl' },
        { locale: 'en', name: 'Beer' },
      ],
    });
    await w.tags.create(IDS.ownerA, {
      translations: [{ locale: 'sv', name: 'Kaffe' }],
    });
    await publishedPost(w, { tags: [{ id: t1.id }] });
    const list = await w.tags.list(IDS.ownerA, { locale: 'sv' });
    expect(
      list.items.map((t) => `${t.translations[0].name}:${t.post_count}`),
    ).toEqual(['Kaffe:0', 'Öl:1']);
    expect((await w.tags.list(IDS.ownerA, { q: 'bee' })).total).toBe(1);
    expect((await w.tags.list(IDS.ownerA, { locale: 'en' })).total).toBe(1);
    const up = await w.tags.update(IDS.ownerA, t1.id, {
      expected_updated_at: t1.updated_at,
      translations: [{ locale: 'sv', name: 'Öl', description: 'Om öl' }],
    });
    expect(up.translations).toEqual([
      { locale: 'sv', name: 'Öl', slug: 'ol', description: 'Om öl' },
    ]);
  });

  it('a name another tag has in that locale -> 409 BLOG_TAG_NAME_TAKEN', async () => {
    await w.tags.create(IDS.ownerA, {
      translations: [{ locale: 'sv', name: 'Kaffe' }],
    });
    expect(
      await errorOf(
        w.tags.create(IDS.ownerA, {
          translations: [{ locale: 'sv', name: 'kaffe' }],
        }),
      ),
    ).toEqual({ status: 409, code: 'BLOG_TAG_NAME_TAKEN' });
    await expect(
      w.tags.create(IDS.ownerA, {
        translations: [{ locale: 'en', name: 'Kaffe' }],
      }),
    ).resolves.toBeDefined();
  });

  it('delete unlinks posts and redirects the public tag URLs to the blog', async () => {
    const t = await w.tags.create(IDS.ownerA, {
      translations: [
        { locale: 'sv', name: 'Kaffe' },
        { locale: 'en', name: 'Coffee' },
      ],
    });
    const postId = await publishedPost(w, {
      tags: [{ id: t.id }],
      translations: [tr('sv', 'Inlägg'), tr('en', 'Post')],
    });
    w.redirects.applySlugChangeRedirects.mockClear();
    await w.tags.remove(IDS.ownerA, t.id);
    expect(w.moves()).toEqual([
      { from: '/blog/tag/kaffe', to: '/blog' },
      { from: '/en/blog/tag/coffee', to: '/en/blog' },
    ]);
    expect(w.db.blogPostTag.filter((x) => x.post_id === postId)).toEqual([]);
    expect(w.revalidation.revalidateStoreById).toHaveBeenCalled();
  });

  it('tag limit and cross-store isolation', async () => {
    const t = await w.tags.create(IDS.ownerA, {
      translations: [{ locale: 'sv', name: 'A' }],
    });
    expect(await errorOf(w.tags.remove(IDS.ownerB, t.id))).toEqual({
      status: 404,
      code: 'BLOG_TAG_NOT_FOUND',
    });
    expect((await w.tags.list(IDS.ownerB, {})).total).toBe(0);
    for (let i = 0; i < 2000; i++)
      w.db.blogTag.push({ id: `t${i}`, store_id: IDS.storeA });
    expect(
      await errorOf(
        w.tags.create(IDS.ownerA, {
          translations: [{ locale: 'sv', name: 'B' }],
        }),
      ),
    ).toEqual({ status: 409, code: 'BLOG_TAG_LIMIT' });
    expect(
      await errorOf(
        w.tags.create(IDS.ownerA, {
          translations: [{ locale: 'sv', name: 'n'.repeat(51) }],
        }),
      ),
    ).toEqual({ status: 400, code: 'BLOG_TAG_INVALID' });
  });
});
