import {
  IDS,
  buildBlog,
  errorOf,
  id,
  postDto,
  publishedPost,
  tr,
  type BlogWorld,
} from './testing/blog-harness.mockspec';

const PAST = '2026-01-01T10:00:00.000Z';

describe('BlogService (owner posts, M184 §4.2)', () => {
  let w: BlogWorld;
  beforeEach(() => {
    w = buildBlog();
  });

  describe('create / update', () => {
    it('creates a DRAFT with sanitised body, auto excerpt, reading time, slug', async () => {
      const post = await w.posts.create(
        IDS.ownerA,
        postDto({
          translations: [
            tr('sv', ' Hej  Världen ', {
              body: '<h1>Rubrik</h1><p>Lite text.</p><script>x</script><img src="/uploads/content/a.webp">',
              excerpt: '',
            }),
          ],
        }),
      );
      expect(post.status).toBe('DRAFT');
      expect(post.is_public).toBe(false);
      const t = post.translations[0];
      expect(t.title).toBe('Hej Världen');
      expect(t.slug).toBe('hej-varlden');
      expect(t.body).toBe(
        '<h2>Rubrik</h2><p>Lite text.</p><img src="/uploads/content/a.webp" />',
      );
      expect(t.excerpt).toBeNull();
      expect(t.auto_excerpt).toBe('Rubrik Lite text.');
      expect(t.reading_minutes).toBe(1);
      expect(t.images_without_alt).toBe(1);
      expect(w.db.blogPost[0].created_by).toBe(IDS.ownerA);
      expect(w.revalidation.revalidateStoreById).not.toHaveBeenCalled();
    });

    it('validates with coded errors', async () => {
      const cases: [Parameters<typeof postDto>[0], string][] = [
        [{ translations: [] }, 'BLOG_TITLE_REQUIRED'],
        [{ translations: [tr('sv', '   ')] }, 'BLOG_TITLE_REQUIRED'],
        [{ translations: [tr('sv', 'x'.repeat(201))] }, 'BLOG_TITLE_TOO_LONG'],
        [{ translations: [tr('de', 'Hallo')] }, 'BLOG_LOCALE_INVALID'],
        [
          { translations: [tr('sv', 'a'), tr('sv', 'b')] },
          'BLOG_LOCALE_DUPLICATE',
        ],
        [
          { translations: [tr('sv', 'a', { excerpt: 'e'.repeat(501) })] },
          'BLOG_TEXT_TOO_LONG',
        ],
        [
          { translations: [tr('sv', 'a', { meta_desc: 'e'.repeat(321) })] },
          'BLOG_TEXT_TOO_LONG',
        ],
        [{ author_name: 'n'.repeat(81) }, 'BLOG_TEXT_TOO_LONG'],
        [{ cover_url: 'https://evil.example/x.jpg' }, 'BLOG_COVER_INVALID'],
        [{ cover_url: '/uploads/../etc/passwd' }, 'BLOG_COVER_INVALID'],
        [
          {
            translations: [
              tr('sv', 'a', { body: `<p>${'x'.repeat(100_001)}</p>` }),
            ],
          },
          'BLOG_BODY_TOO_LONG',
        ],
        [
          {
            translations: [
              tr('sv', 'a', {
                body: Array.from(
                  { length: 21 },
                  (_, i) => `<a href="product:${id('q', i)}">p</a>`,
                ).join(''),
              }),
            ],
          },
          'BLOG_TOO_MANY_PRODUCT_EMBEDS',
        ],
        [
          {
            products: Array.from({ length: 9 }, (_, i) => ({
              kind: 'product' as const,
              id: id('q', i),
            })),
          },
          'BLOG_TOO_MANY_PRODUCTS',
        ],
        [{ category_id: id('x', 1) }, 'BLOG_CATEGORY_NOT_FOUND'],
      ];
      for (const [over, code] of cases) {
        expect(
          await errorOf(w.posts.create(IDS.ownerA, postDto(over))),
        ).toMatchObject({
          code,
        });
      }
      expect(w.db.blogPost).toHaveLength(0);
    });

    it('cover: own absolute upload URL collapses to /uploads', async () => {
      process.env.API_PUBLIC_URL ??= 'https://api.example.test';
      const post = await w.posts.create(
        IDS.ownerA,
        postDto({ cover_url: '/uploads/content/cover.webp' }),
      );
      expect(post.cover_url).toBe('/uploads/content/cover.webp');
    });

    it('related products: own product, custom product on a marketplace store; refused otherwise', async () => {
      const post = await w.posts.create(
        IDS.ownerA,
        postDto({
          products: [
            { kind: 'product', id: IDS.necklace },
            { kind: 'custom_product', id: IDS.mug },
            { kind: 'product', id: IDS.necklace },
          ],
        }),
      );
      expect(
        post.products.map((p) => `${p.kind}:${p.title}:${p.image_url}`),
      ).toEqual([
        'product:Halsband:/uploads/products/n.webp',
        'custom_product:Mugg:null',
      ]);
      // Another store's product.
      expect(
        await errorOf(
          w.posts.create(
            IDS.ownerA,
            postDto({ products: [{ kind: 'product', id: IDS.productB }] }),
          ),
        ),
      ).toEqual({ status: 404, code: 'BLOG_PRODUCT_NOT_FOUND' });
      // Custom products are not served on an INDEPENDENT store.
      expect(
        await errorOf(
          w.posts.create(
            IDS.ownerB,
            postDto({
              translations: [tr('en', 'Hello')],
              products: [{ kind: 'custom_product', id: IDS.mugB }],
            }),
          ),
        ),
      ).toEqual({ status: 404, code: 'BLOG_PRODUCT_NOT_FOUND' });
    });

    it('update replaces everything; a locale left out is deleted', async () => {
      const post = await w.posts.create(
        IDS.ownerA,
        postDto({
          translations: [
            tr('sv', 'Ett'),
            tr('en', 'One', { is_published: false }),
          ],
        }),
      );
      const updated = await w.posts.update(
        IDS.ownerA,
        post.id,
        postDto({
          expected_updated_at: post.updated_at,
          author_name: ' Alaa ',
          translations: [tr('sv', 'Ett igen', { slug: 'ett' })],
        }),
      );
      expect(updated.translations.map((t) => `${t.locale}:${t.slug}`)).toEqual([
        'sv:ett',
      ]);
      expect(updated.author_name).toBe('Alaa');
      expect(w.db.blogPostTranslation).toHaveLength(1);
    });

    it('expected_updated_at mismatch -> 409 BLOG_POST_CHANGED', async () => {
      const post = await w.posts.create(IDS.ownerA, postDto());
      expect(
        await errorOf(
          w.posts.update(
            IDS.ownerA,
            post.id,
            postDto({ expected_updated_at: '2020-01-01T00:00:00.000Z' }),
          ),
        ),
      ).toEqual({ status: 409, code: 'BLOG_POST_CHANGED' });
    });

    it('slugs: reserved words suffixed, same slug in two locales / stores', async () => {
      const a = await w.posts.create(
        IDS.ownerA,
        postDto({ translations: [tr('sv', 'Feed'), tr('en', 'Feed')] }),
      );
      expect(a.translations.map((t) => t.slug)).toEqual(['feed-2', 'feed-2']);
      const b = await w.posts.create(
        IDS.ownerA,
        postDto({ translations: [tr('sv', 'Feed')] }),
      );
      expect(b.translations[0].slug).toBe('feed-3');
      const c = await w.posts.create(
        IDS.ownerB,
        postDto({ translations: [tr('en', 'Feed')] }),
      );
      expect(c.translations[0].slug).toBe('feed-2');
    });

    it('a P2002 slug race is retried once and lands on the next free slug', async () => {
      let raced = false;
      w.prisma.beforeCreate.blogPostTranslation = () => {
        if (raced) return;
        raced = true;
        // Another request wins the slug between the check and the insert.
        w.prisma.commitOutside('blogPostTranslation', {
          id: 'race',
          post_id: id('z', 1),
          store_id: IDS.storeA,
          locale: 'sv',
          slug: 'hej-varlden',
        });
      };
      const post = await w.posts.create(IDS.ownerA, postDto());
      expect(post.translations[0].slug).toBe('hej-varlden-2');
    });

    it('featured: at most 3 per store', async () => {
      for (let i = 0; i < 3; i++)
        await w.posts.create(
          IDS.ownerA,
          postDto({ is_featured: true, translations: [tr('sv', `F${i}`)] }),
        );
      expect(
        await errorOf(
          w.posts.create(IDS.ownerA, postDto({ is_featured: true })),
        ),
      ).toEqual({ status: 409, code: 'BLOG_FEATURED_LIMIT' });
      // Updating one of the three keeps it featured.
      const first = w.db.blogPost[0] as { id: string };
      await expect(
        w.posts.update(
          IDS.ownerA,
          first.id,
          postDto({ is_featured: true, translations: [tr('sv', 'F0')] }),
        ),
      ).resolves.toMatchObject({ is_featured: true });
    });
  });

  describe('tags on the fly (D18)', () => {
    it('{ new_name, locale } creates once and re-uses the same slug in that locale', async () => {
      const a = await w.posts.create(
        IDS.ownerA,
        postDto({
          tags: [
            { new_name: 'Kaffe', locale: 'sv' },
            { new_name: 'Te', locale: 'sv' },
          ],
        }),
      );
      const b = await w.posts.create(
        IDS.ownerA,
        postDto({ tags: [{ new_name: 'kaffe ', locale: 'sv' }] }),
      );
      expect(w.db.blogTag).toHaveLength(2);
      expect(b.tags[0].id).toBe(a.tags[0].id);
      expect(a.tags.map((t) => t.translations[0].name)).toEqual([
        'Kaffe',
        'Te',
      ]);
      // Same word in another locale is another tag (tags are per-locale terms).
      await w.posts.create(
        IDS.ownerA,
        postDto({ tags: [{ new_name: 'Kaffe', locale: 'en' }] }),
      );
      expect(w.db.blogTag).toHaveLength(3);
    });

    it('{ id } of another store -> 404; too many / invalid names refused', async () => {
      const other = await w.posts.create(
        IDS.ownerB,
        postDto({
          translations: [tr('en', 'B')],
          tags: [{ new_name: 'Beta', locale: 'en' }],
        }),
      );
      expect(
        await errorOf(
          w.posts.create(
            IDS.ownerA,
            postDto({ tags: [{ id: other.tags[0].id }] }),
          ),
        ),
      ).toEqual({ status: 404, code: 'BLOG_TAG_NOT_FOUND' });
      expect(
        await errorOf(
          w.posts.create(
            IDS.ownerA,
            postDto({
              tags: Array.from({ length: 21 }, (_, i) => ({
                new_name: `t${i}`,
                locale: 'sv',
              })),
            }),
          ),
        ),
      ).toEqual({ status: 400, code: 'BLOG_TOO_MANY_TAGS' });
      expect(
        await errorOf(
          w.posts.create(
            IDS.ownerA,
            postDto({ tags: [{ new_name: '  ', locale: 'sv' }] }),
          ),
        ),
      ).toEqual({ status: 400, code: 'BLOG_TAG_INVALID' });
      expect(
        await errorOf(
          w.posts.create(
            IDS.ownerA,
            postDto({ tags: [{ new_name: 'x', locale: 'fr' }] }),
          ),
        ),
      ).toEqual({ status: 400, code: 'BLOG_LOCALE_INVALID' });
      // Nothing half-written: the failed writes rolled back their new tags.
      expect(
        w.db.blogTag.filter((t) => t.store_id === IDS.storeA),
      ).toHaveLength(0);
    });

    it('a P2002 race on a new tag re-reads the winner tag', async () => {
      const winner = id('w', 1);
      let raced = false;
      w.prisma.beforeCreate.blogTagTranslation = () => {
        if (raced) return;
        raced = true;
        w.prisma.commitOutside('blogTag', { id: winner, store_id: IDS.storeA });
        w.prisma.commitOutside('blogTagTranslation', {
          id: 'x',
          tag_id: winner,
          store_id: IDS.storeA,
          locale: 'sv',
          name: 'Kaffe',
          slug: 'kaffe',
        });
      };
      const post = await w.posts.create(
        IDS.ownerA,
        postDto({ tags: [{ new_name: 'Kaffe', locale: 'sv' }] }),
      );
      expect(post.tags.map((t) => t.id)).toEqual([winner]);
      expect(w.db.blogTag).toHaveLength(1);
    });
  });

  describe('publish / unpublish / delete', () => {
    it('publish needs a shown primary translation with title and body', async () => {
      const noPrimary = await w.posts.create(
        IDS.ownerA,
        postDto({ translations: [tr('en', 'Only en')] }),
      );
      expect(await errorOf(w.posts.publish(IDS.ownerA, noPrimary.id))).toEqual({
        status: 409,
        code: 'BLOG_PRIMARY_TRANSLATION_REQUIRED',
      });
      const hidden = await w.posts.create(
        IDS.ownerA,
        postDto({ translations: [tr('sv', 'Dold', { is_published: false })] }),
      );
      expect(
        await errorOf(w.posts.publish(IDS.ownerA, hidden.id)),
      ).toMatchObject({
        code: 'BLOG_PRIMARY_TRANSLATION_REQUIRED',
      });
      const empty = await w.posts.create(
        IDS.ownerA,
        postDto({ translations: [tr('sv', 'Tom', { body: '' })] }),
      );
      expect(
        await errorOf(w.posts.publish(IDS.ownerA, empty.id)),
      ).toMatchObject({
        code: 'BLOG_PRIMARY_TRANSLATION_REQUIRED',
      });
    });

    it('past or now -> PUBLISHED, future -> SCHEDULED, backdate kept, > 2 years refused', async () => {
      const post = await w.posts.create(IDS.ownerA, postDto());
      const now = await w.posts.publish(IDS.ownerA, post.id);
      expect(now).toMatchObject({ status: 'PUBLISHED', is_public: true });
      const back = await w.posts.publish(IDS.ownerA, post.id, PAST);
      expect(back).toMatchObject({ status: 'PUBLISHED', published_at: PAST });
      const future = new Date(Date.now() + 3600_000).toISOString();
      const sched = await w.posts.publish(IDS.ownerA, post.id, future);
      expect(sched).toMatchObject({
        status: 'SCHEDULED',
        is_public: false,
        published_at: future,
      });
      for (const bad of [
        'not a date',
        new Date(Date.now() + 3 * 366 * 86400_000).toISOString(),
      ])
        expect(
          await errorOf(w.posts.publish(IDS.ownerA, post.id, bad)),
        ).toEqual({
          status: 400,
          code: 'BLOG_SCHEDULE_INVALID',
        });
      expect(w.revalidation.revalidateStoreById).toHaveBeenCalledWith(
        IDS.storeA,
      );
    });

    it('a past-due SCHEDULED post counts as public (is_public, counts)', async () => {
      const post = await w.posts.create(IDS.ownerA, postDto());
      await w.posts.publish(
        IDS.ownerA,
        post.id,
        new Date(Date.now() + 3600_000).toISOString(),
      );
      w.db.blogPost[0].published_at = new Date(Date.now() - 1000);
      const got = await w.posts.get(IDS.ownerA, post.id);
      expect(got).toMatchObject({ status: 'SCHEDULED', is_public: true });
      const list = await w.posts.list(IDS.ownerA, {});
      expect(list.counts).toEqual({ DRAFT: 0, SCHEDULED: 0, PUBLISHED: 1 });
      expect(
        (await w.posts.list(IDS.ownerA, { status: 'PUBLISHED' })).total,
      ).toBe(1);
      expect(
        (await w.posts.list(IDS.ownerA, { status: 'SCHEDULED' })).total,
      ).toBe(0);
    });

    it('unpublish -> DRAFT with the date kept and a redirect to the blog index', async () => {
      const postId = await publishedPost(
        w,
        { translations: [tr('sv', 'Inlägg'), tr('en', 'Post')] },
        PAST,
      );
      const out = await w.posts.unpublish(IDS.ownerA, postId);
      expect(out).toMatchObject({
        status: 'DRAFT',
        published_at: PAST,
        is_public: false,
      });
      expect(w.moves()).toEqual([
        { from: '/blog/inlagg', to: '/blog' },
        { from: '/en/blog/post', to: '/en/blog' },
        { from: '/blog/post', to: '/blog' },
      ]);
    });

    it('unpublish with redirect none writes nothing; a draft never writes redirects', async () => {
      const postId = await publishedPost(w);
      await w.posts.unpublish(IDS.ownerA, postId, { kind: 'none' });
      const draft = await w.posts.create(
        IDS.ownerA,
        postDto({ translations: [tr('sv', 'Utkast')] }),
      );
      await w.posts.remove(IDS.ownerA, draft.id);
      expect(w.moves()).toEqual([]);
    });

    it('delete with redirect to a product uses its slug per locale', async () => {
      const postId = await publishedPost(w, {
        translations: [tr('sv', 'Inlägg'), tr('ar', 'مقال')],
      });
      await w.posts.remove(IDS.ownerA, postId, `product:${IDS.necklace}`);
      expect(w.moves()).toEqual([
        { from: '/blog/inlagg', to: '/products/halsband' },
        { from: '/ar/blog/%d9%85%d9%82%d8%a7%d9%84', to: '/products/halsband' },
        { from: '/blog/%d9%85%d9%82%d8%a7%d9%84', to: '/products/halsband' },
      ]);
      expect(w.db.blogPost).toHaveLength(0);
      expect(w.db.blogPostTranslation).toHaveLength(0);
    });

    it('removal targets must be of this store and public', async () => {
      const postId = await publishedPost(w);
      expect(
        await errorOf(
          w.posts.remove(IDS.ownerA, postId, `product:${IDS.productB}`),
        ),
      ).toEqual({
        status: 400,
        code: 'BLOG_REDIRECT_TARGET_INVALID',
      });
      expect(
        await errorOf(
          w.posts.remove(IDS.ownerA, postId, `product:${IDS.draftProduct}`),
        ),
      ).toMatchObject({
        code: 'BLOG_REDIRECT_TARGET_INVALID',
      });
      const cat = await w.categories.create(IDS.ownerA, {
        parent_id: null,
        translations: [{ locale: 'sv', name: 'Tom' }],
      });
      // A category without other public posts is not a live target.
      expect(
        await errorOf(w.posts.remove(IDS.ownerA, postId, `category:${cat.id}`)),
      ).toMatchObject({
        code: 'BLOG_REDIRECT_TARGET_INVALID',
      });
      expect(
        await errorOf(w.posts.remove(IDS.ownerA, postId, 'bogus')),
      ).toMatchObject({
        code: 'BLOG_REDIRECT_TARGET_INVALID',
      });
      expect(w.db.blogPost).toHaveLength(1);
    });

    it('delete with redirect to a category with other public posts', async () => {
      const cat = await w.categories.create(IDS.ownerA, {
        parent_id: null,
        translations: [{ locale: 'sv', name: 'Stil' }],
      });
      await publishedPost(w, {
        category_id: cat.id,
        translations: [tr('sv', 'Annat')],
      });
      const postId = await publishedPost(w, {
        translations: [tr('sv', 'Bort')],
      });
      await w.posts.remove(IDS.ownerA, postId, `category:${cat.id}`);
      expect(w.moves()).toEqual([
        { from: '/blog/bort', to: '/blog/category/stil' },
      ]);
    });

    it('re-publishing releases old redirects from its paths', async () => {
      const postId = await publishedPost(w, {}, PAST);
      await w.posts.unpublish(IDS.ownerA, postId);
      await w.posts.publish(IDS.ownerA, postId);
      const released = w.redirects.releaseLivePaths.mock.calls.at(-1)!;
      expect(released[1]).toEqual(
        expect.arrayContaining(['/blog/hej-varlden']),
      );
    });
  });

  describe('slug moves on save (§3.3)', () => {
    it('slug change, hidden and removed translation of a public post', async () => {
      const postId = await publishedPost(w, {
        translations: [tr('sv', 'Gammal'), tr('en', 'Old'), tr('ar', 'قديم')],
      });
      const cur = await w.posts.get(IDS.ownerA, postId);
      await w.posts.update(
        IDS.ownerA,
        postId,
        postDto({
          expected_updated_at: cur.updated_at,
          translations: [
            tr('sv', 'Ny', { slug: 'ny' }),
            tr('en', 'Old', { is_published: false }),
          ],
        }),
      );
      const moves = w.moves();
      expect(moves).toEqual(
        expect.arrayContaining([
          { from: '/blog/gammal', to: '/blog/ny' },
          { from: '/en/blog/old', to: '/blog/ny' },
          { from: '/blog/old', to: '/blog/ny' },
          { from: '/ar/blog/%d9%82%d8%af%d9%8a%d9%85', to: '/blog/ny' },
        ]),
      );
      expect(w.revalidation.revalidateStoreById).toHaveBeenCalled();
    });

    it('a slug another public post still serves is not redirected', async () => {
      await publishedPost(w, {
        translations: [tr('sv', 'Ny'), tr('en', 'Shared')],
      });
      const postId = await publishedPost(w, {
        translations: [tr('sv', 'Gammal')],
      });
      w.redirects.applySlugChangeRedirects.mockClear();
      await w.posts.update(
        IDS.ownerA,
        postId,
        postDto({
          translations: [
            tr('sv', 'Gammal'),
            tr('en', 'Shared x', { slug: 'shared-x' }),
          ],
        }),
      );
      // New translation only: nothing moved.
      expect(w.moves()).toEqual([]);
      // Rename sv slug to one the other post has in en: allowed (own domain),
      // and the old unprefixed slug moves.
      await w.posts.update(
        IDS.ownerA,
        postId,
        postDto({ translations: [tr('sv', 'Shared', { slug: 'shared' })] }),
      );
      expect(w.moves().map((m) => m.from)).toEqual([
        '/blog/gammal',
        '/en/blog/shared-x',
        '/blog/shared-x',
      ]);
    });

    it('edits of a draft write no redirects and revalidate nothing', async () => {
      const post = await w.posts.create(IDS.ownerA, postDto());
      await w.posts.update(
        IDS.ownerA,
        post.id,
        postDto({ translations: [tr('sv', 'Annan', { slug: 'annan' })] }),
      );
      expect(w.moves()).toEqual([]);
      expect(w.revalidation.revalidateStoreById).not.toHaveBeenCalled();
    });

    it('the primary language cannot be dropped while the post is live', async () => {
      const postId = await publishedPost(w, {
        translations: [tr('sv', 'A'), tr('en', 'B')],
      });
      expect(
        await errorOf(
          w.posts.update(
            IDS.ownerA,
            postId,
            postDto({ translations: [tr('en', 'B')] }),
          ),
        ),
      ).toEqual({ status: 409, code: 'BLOG_PRIMARY_TRANSLATION_REQUIRED' });
      // Hiding it is overridden (locked on while published).
      const out = await w.posts.update(
        IDS.ownerA,
        postId,
        postDto({ translations: [tr('sv', 'A', { is_published: false })] }),
      );
      expect(out.translations[0].is_published).toBe(true);
    });
  });

  describe('list (§4.2 GET /posts)', () => {
    it('filters, search, order and items shape', async () => {
      const cat = await w.categories.create(IDS.ownerA, {
        parent_id: null,
        translations: [{ locale: 'sv', name: 'Stil' }],
      });
      await w.posts.create(
        IDS.ownerA,
        postDto({ translations: [tr('sv', 'Första 100%')] }),
      );
      const b = await w.posts.create(
        IDS.ownerA,
        postDto({
          category_id: cat.id,
          translations: [tr('sv', 'Andra'), tr('en', 'Second')],
        }),
      );
      await w.posts.create(
        IDS.ownerB,
        postDto({ translations: [tr('en', 'Other store')] }),
      );
      // Newest edit first: make the order independent of the clock resolution.
      w.db.blogPost.find((p) => p.id === b.id)!.updated_at = new Date(
        Date.now() + 1000,
      );
      const all = await w.posts.list(IDS.ownerA, {});
      expect(all.total).toBe(2);
      expect(all.items[0]).toMatchObject({
        id: b.id,
        title: 'Andra',
        locales: ['sv', 'en'],
        category: { id: cat.id, name: 'Stil' },
      });
      expect(
        (await w.posts.list(IDS.ownerA, { category_id: cat.id })).total,
      ).toBe(1);
      expect(
        (await w.posts.list(IDS.ownerA, { missing_locale: 'en' })).total,
      ).toBe(1);
      expect((await w.posts.list(IDS.ownerA, { locale: 'en' })).total).toBe(1);
      expect((await w.posts.list(IDS.ownerA, { q: '100%' })).total).toBe(1);
      expect((await w.posts.list(IDS.ownerA, { q: '_' })).total).toBe(0);
      expect(
        (await w.posts.list(IDS.ownerA, { page: '2', limit: '1' })).items,
      ).toHaveLength(1);
    });
  });
});
