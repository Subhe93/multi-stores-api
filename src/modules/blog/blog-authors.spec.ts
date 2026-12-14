import { blogSlugBase } from './blog-slugs';
import { typedNameKey, typedNameRef } from './blog-authors.service';
import type { BlogAuthorWriteInput } from './blog.types';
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

// M186 owner side of blog authors (plans/blog/M186-BLOG-AUTHORS-SCHEMA-DESIGN.md §2.4, §3).

const dto = (
  over: Partial<BlogAuthorWriteInput> = {},
): BlogAuthorWriteInput => ({
  name: 'Anna Berg',
  translations: [],
  ...over,
});

const make = (
  w: BlogWorld,
  over: Partial<BlogAuthorWriteInput> = {},
  owner: string = IDS.ownerA,
) => w.authors.create(owner, dto(over));

/** Tagged-template calls of the fake `$executeRaw`: `{ sql, values }`. */
function rawCalls(w: BlogWorld): { sql: string; values: unknown[] }[] {
  return w.prisma.$executeRaw.mock.calls
    .filter((c) => Array.isArray(c[0]) && 'raw' in (c[0] as object))
    .map((c) => ({
      sql: (c[0] as string[]).join('?'),
      values: c.slice(1),
    }));
}

describe('BlogAuthorsService: create (M186 §3.5)', () => {
  let w: BlogWorld;
  beforeEach(() => {
    w = buildBlog();
  });

  it('derives the slug from the name in the primary locale and suffixes collisions', async () => {
    const a = await make(w);
    expect(a).toMatchObject({
      name: 'Anna Berg',
      slug: 'anna-berg',
      avatar_url: null,
      links: {},
      sort_order: 0,
      post_count: 0,
      public_locales: [],
      translations: [],
    });
    const b = await make(w);
    expect(b.slug).toBe('anna-berg-2');
    // Swedish transliteration of the primary locale (store A is sv).
    const c = await make(w, { name: 'Åsa Öberg' });
    expect(c.slug).toBe(
      blogSlugBase({ kind: 'author', title: 'Åsa Öberg', locale: 'sv' }).slug,
    );
    // Released paths: every served locale of the one slug.
    expect(w.redirects.releaseLivePaths).toHaveBeenCalledWith(
      IDS.storeA,
      expect.arrayContaining([
        '/blog/author/anna-berg',
        '/en/blog/author/anna-berg',
        '/ar/blog/author/anna-berg',
      ]),
      { localePrefixes: false },
    );
    // No revalidation: the author has no public post yet.
    expect(w.revalidation.revalidateStoreById).not.toHaveBeenCalled();
  });

  it('a sent slug another author uses is 409 BLOG_AUTHOR_SLUG_TAKEN', async () => {
    await make(w, { slug: 'anna' });
    expect(await errorOf(make(w, { name: 'Other', slug: 'anna' }))).toEqual({
      status: 409,
      code: 'BLOG_AUTHOR_SLUG_TAKEN',
    });
    // The same slug in another store is fine.
    const other = await make(w, { slug: 'anna' }, IDS.ownerB);
    expect(other.slug).toBe('anna');
  });

  it('validates the name, texts, locales and the store limit', async () => {
    expect(await errorOf(make(w, { name: '   ' }))).toEqual({
      status: 400,
      code: 'BLOG_AUTHOR_NAME_REQUIRED',
    });
    expect(await errorOf(make(w, { name: 'x'.repeat(81) }))).toEqual({
      status: 400,
      code: 'BLOG_TEXT_TOO_LONG',
    });
    const t = (over: Record<string, unknown>) =>
      make(w, { translations: [{ locale: 'sv', ...over }] });
    expect(await errorOf(t({ name: 'n'.repeat(81) }))).toEqual({
      status: 400,
      code: 'BLOG_TEXT_TOO_LONG',
    });
    expect(await errorOf(t({ job_title: 'j'.repeat(101) }))).toEqual({
      status: 400,
      code: 'BLOG_TEXT_TOO_LONG',
    });
    expect(await errorOf(t({ bio: 'b'.repeat(1001) }))).toEqual({
      status: 400,
      code: 'BLOG_TEXT_TOO_LONG',
    });
    expect(
      await errorOf(make(w, { translations: [{ locale: 'de' }] })),
    ).toEqual({ status: 400, code: 'BLOG_LOCALE_INVALID' });
    expect(
      await errorOf(
        make(w, {
          translations: [
            { locale: 'sv', bio: 'a' },
            { locale: 'sv', bio: 'b' },
          ],
        }),
      ),
    ).toEqual({ status: 400, code: 'BLOG_LOCALE_DUPLICATE' });
    // 1000 characters of bio and a multi-line bio are fine.
    const ok = await t({ bio: 'Rad ett\nRad två', job_title: 'Redaktör' });
    expect(ok.translations).toEqual([
      {
        locale: 'sv',
        name: null,
        job_title: 'Redaktör',
        bio: 'Rad ett\nRad två',
      },
    ]);
    for (let i = 0; i < 199; i++)
      w.db.blogAuthor.push({
        id: id('z', i + 1),
        store_id: IDS.storeA,
        name: `Seed ${i}`,
        slug: `seed-${i}`,
        avatar_url: null,
        links: {},
        sort_order: 0,
        external_ref: null,
        created_at: new Date(),
        updated_at: new Date(),
      });
    expect(
      w.db.blogAuthor.filter((a) => a.store_id === IDS.storeA),
    ).toHaveLength(200);
    expect(await errorOf(make(w, { name: 'Too many' }))).toEqual({
      status: 409,
      code: 'BLOG_AUTHOR_LIMIT',
    });
  });

  it('validates profile links per key and stores them in key order', async () => {
    const bad = async (key: string, value: string) => {
      try {
        await make(w, { links: { [key]: value } });
        return null;
      } catch (err) {
        return (err as { getResponse(): unknown }).getResponse();
      }
    };
    for (const [key, value] of [
      ['website', 'javascript:alert(1)'],
      ['instagram', 'ftp://instagram.com/anna'],
      ['linkedin', 'https://user:pw@linkedin.com/in/anna'],
      ['x', 'https://localhost/anna'],
      ['youtube', 'instagram.com/anna'],
      ['facebook', `https://facebook.com/${'a'.repeat(480)}`],
    ])
      expect(await bad(key, value)).toMatchObject({
        code: 'BLOG_AUTHOR_LINK_INVALID',
        params: { field: `links.${key}` },
      });
    const a = await make(w, {
      links: {
        youtube: ' https://youtube.com/@anna ',
        website: 'https://anna.se',
        x: '',
        instagram: null,
      },
    });
    expect(a.links).toEqual({
      website: 'https://anna.se/',
      youtube: 'https://youtube.com/@anna',
    });
    expect(Object.keys(a.links)).toEqual(['website', 'youtube']);
  });

  it('accepts an own upload as avatar and refuses an external URL', async () => {
    expect(
      await errorOf(make(w, { avatar_url: 'https://evil.example/a.png' })),
    ).toEqual({ status: 400, code: 'BLOG_AUTHOR_AVATAR_INVALID' });
    const a = await make(w, { avatar_url: '/uploads/content/a.webp' });
    expect(a.avatar_url).toBe('/uploads/content/a.webp');
  });

  it('clamps sort_order to 0..9999', async () => {
    expect((await make(w, { name: 'A', sort_order: -5 })).sort_order).toBe(0);
    expect((await make(w, { name: 'B', sort_order: 123456 })).sort_order).toBe(
      9999,
    );
  });
});

describe('BlogAuthorsService: update / delete (M186 §3.5)', () => {
  let w: BlogWorld;
  beforeEach(() => {
    w = buildBlog();
  });

  it('PUT replaces every field and the full translation set', async () => {
    const a = await make(w, {
      avatar_url: '/uploads/content/a.webp',
      links: { website: 'https://anna.se' },
      sort_order: 3,
      translations: [
        { locale: 'sv', job_title: 'Redaktör' },
        { locale: 'en', job_title: 'Editor' },
      ],
    });
    const b = await w.authors.update(IDS.ownerA, a.id, {
      expected_updated_at: a.updated_at,
      name: 'Anna Berg',
      slug: a.slug,
      translations: [{ locale: 'ar', name: 'آنا', bio: 'سيرة' }],
    });
    expect(b).toMatchObject({
      slug: 'anna-berg',
      avatar_url: null,
      links: {},
      sort_order: 0,
      translations: [
        { locale: 'ar', name: 'آنا', job_title: null, bio: 'سيرة' },
      ],
    });
    expect(
      w.db.blogAuthorTranslation.filter((t) => t.author_id === a.id),
    ).toHaveLength(1);
  });

  it('expected_updated_at mismatch is 409 BLOG_AUTHOR_CHANGED', async () => {
    const a = await make(w);
    expect(
      await errorOf(
        w.authors.update(IDS.ownerA, a.id, {
          ...dto(),
          expected_updated_at: '2020-01-01T00:00:00.000Z',
        }),
      ),
    ).toEqual({ status: 409, code: 'BLOG_AUTHOR_CHANGED' });
  });

  it('a slug change of a public author writes 301s for each public locale and revalidates', async () => {
    const a = await make(w);
    await publishedPost(w, {
      author_id: a.id,
      translations: [tr('sv', 'Hej'), tr('en', 'Hi')],
    });
    w.redirects.applySlugChangeRedirects.mockClear();
    w.revalidation.revalidateStoreById.mockClear();
    const b = await w.authors.update(IDS.ownerA, a.id, {
      ...dto(),
      slug: 'anna',
    });
    expect(b.slug).toBe('anna');
    expect(b.public_locales).toEqual(['sv', 'en']);
    expect(w.moves()).toEqual([
      { from: '/blog/author/anna-berg', to: '/blog/author/anna' },
      { from: '/en/blog/author/anna-berg', to: '/en/blog/author/anna' },
    ]);
    expect(w.revalidation.revalidateStoreById).toHaveBeenCalledWith(IDS.storeA);
  });

  it('a non-public author changes slug without redirects or revalidation', async () => {
    const a = await make(w);
    // Draft post: never makes the author public.
    await w.posts.create(IDS.ownerA, postDto({ author_id: a.id }));
    w.redirects.applySlugChangeRedirects.mockClear();
    const b = await w.authors.update(IDS.ownerA, a.id, {
      ...dto(),
      slug: 'ny',
    });
    expect(b.slug).toBe('ny');
    expect(b.post_count).toBe(1);
    expect(b.public_locales).toEqual([]);
    expect(w.moves()).toEqual([]);
    expect(w.revalidation.revalidateStoreById).not.toHaveBeenCalled();
  });

  it('delete: 301 to the blog index per public locale, posts fall back to the store, updated_at kept', async () => {
    const a = await make(w);
    const postId = await publishedPost(w, {
      author_id: a.id,
      translations: [tr('sv', 'Hej'), tr('en', 'Hi')],
    });
    const before = (
      w.db.blogPost.find((p) => p.id === postId)!.updated_at as Date
    ).getTime();
    w.redirects.applySlugChangeRedirects.mockClear();
    w.revalidation.revalidateStoreById.mockClear();
    w.prisma.$executeRaw.mockClear();
    w.prisma.blogPost.updateMany.mockClear();
    expect(await w.authors.remove(IDS.ownerA, a.id)).toEqual({ deleted: true });
    expect(w.moves()).toEqual([
      { from: '/blog/author/anna-berg', to: '/blog' },
      { from: '/en/blog/author/anna-berg', to: '/en/blog' },
    ]);
    const raw = rawCalls(w);
    expect(raw).toHaveLength(1);
    expect(raw[0].sql).toContain('SET "author_name" = NULL');
    expect(raw[0].values).toEqual([IDS.storeA, a.id]);
    expect(w.prisma.blogPost.updateMany).not.toHaveBeenCalled();
    const post = w.db.blogPost.find((p) => p.id === postId)!;
    expect(post.author_id).toBeNull();
    expect((post.updated_at as Date).getTime()).toBe(before);
    expect(w.db.blogAuthor).toHaveLength(0);
    expect(w.revalidation.revalidateStoreById).toHaveBeenCalledWith(IDS.storeA);
  });

  it('store B cannot read, write or delete an author of store A', async () => {
    const a = await make(w, { translations: [{ locale: 'sv', bio: 'x' }] });
    const nf = { status: 404, code: 'BLOG_AUTHOR_NOT_FOUND' };
    expect(await errorOf(w.authors.get(IDS.ownerB, a.id))).toEqual(nf);
    expect(await errorOf(w.authors.update(IDS.ownerB, a.id, dto()))).toEqual(
      nf,
    );
    expect(await errorOf(w.authors.remove(IDS.ownerB, a.id))).toEqual(nf);
    expect(await errorOf(w.authors.get(IDS.ownerA, 'not-a-uuid'))).toEqual(nf);
    expect((await w.authors.list(IDS.ownerB, {})).items).toEqual([]);
    expect(w.db.blogAuthor).toHaveLength(1);
    expect(w.db.blogAuthorTranslation).toHaveLength(1);
  });
});

describe('BlogAuthorsService: owner list (M186 §3.1)', () => {
  it('orders by sort_order then name, filters by q, counts posts', async () => {
    const w = buildBlog();
    const b = await make(w, { name: 'Bertil', sort_order: 1 });
    const c = await make(w, {
      name: 'Cecilia',
      translations: [{ locale: 'ar', name: 'سيسيليا' }],
    });
    const a = await make(w, { name: 'Anna', sort_order: 1 });
    await publishedPost(w, {
      author_id: a.id,
      translations: [tr('sv', 'Ett'), tr('ar', 'واحد')],
    });
    await w.posts.create(IDS.ownerA, postDto({ author_id: a.id }));
    const list = await w.authors.list(IDS.ownerA, {});
    expect(list.items.map((x) => x.name)).toEqual([
      'Cecilia',
      'Anna',
      'Bertil',
    ]);
    expect(list.total).toBe(3);
    const anna = list.items.find((x) => x.id === a.id)!;
    expect(anna.post_count).toBe(2);
    expect(anna.public_locales).toEqual(['sv', 'ar']);
    expect(list.items.find((x) => x.id === b.id)!.post_count).toBe(0);
    // q matches the base name or a translation name, case-insensitively.
    expect(
      (await w.authors.list(IDS.ownerA, { q: 'سيسي' })).items.map((x) => x.id),
    ).toEqual([c.id]);
    expect(
      (await w.authors.list(IDS.ownerA, { q: 'BERT' })).items.map((x) => x.id),
    ).toEqual([b.id]);
    const paged = await w.authors.list(IDS.ownerA, { page: '2', limit: '2' });
    expect(paged.items.map((x) => x.name)).toEqual(['Bertil']);
  });
});

describe('post writes with an author (M186 §3.5)', () => {
  let w: BlogWorld;
  beforeEach(() => {
    w = buildBlog();
  });

  it('own author ok, foreign 404, undefined keeps, null clears; owner read shows it', async () => {
    const a = await make(w);
    const foreign = await make(w, {}, IDS.ownerB);
    const post = await w.posts.create(IDS.ownerA, postDto({ author_id: a.id }));
    expect(post.author_id).toBe(a.id);
    expect(post.author).toEqual({
      id: a.id,
      name: 'Anna Berg',
      slug: 'anna-berg',
      avatar_url: null,
    });
    expect(
      await errorOf(
        w.posts.create(IDS.ownerA, postDto({ author_id: foreign.id })),
      ),
    ).toEqual({ status: 404, code: 'BLOG_AUTHOR_NOT_FOUND' });
    expect(
      await errorOf(w.posts.create(IDS.ownerA, postDto({ author_id: 'nope' }))),
    ).toEqual({ status: 404, code: 'BLOG_AUTHOR_NOT_FOUND' });
    const kept = await w.posts.update(IDS.ownerA, post.id, {
      ...postDto(),
      expected_updated_at: post.updated_at,
    });
    expect(kept.author_id).toBe(a.id);
    const cleared = await w.posts.update(IDS.ownerA, post.id, {
      ...postDto({ author_id: null }),
    });
    expect(cleared.author_id).toBeNull();
    expect(cleared.author).toBeNull();
    const list = await w.posts.list(IDS.ownerA, {});
    expect(list.items[0].author).toBeNull();
  });

  it('list filter author_id: own id, `none`, foreign 404', async () => {
    const a = await make(w);
    const p1 = await w.posts.create(IDS.ownerA, postDto({ author_id: a.id }));
    const p2 = await w.posts.create(IDS.ownerA, postDto());
    const byAuthor = await w.posts.list(IDS.ownerA, { author_id: a.id });
    expect(byAuthor.items.map((x) => x.id)).toEqual([p1.id]);
    expect(byAuthor.items[0].author).toEqual({ id: a.id, name: 'Anna Berg' });
    const none = await w.posts.list(IDS.ownerA, { author_id: 'none' });
    expect(none.items.map((x) => x.id)).toEqual([p2.id]);
    const foreign = await make(w, {}, IDS.ownerB);
    expect(
      await errorOf(w.posts.list(IDS.ownerA, { author_id: foreign.id })),
    ).toEqual({ status: 404, code: 'BLOG_AUTHOR_NOT_FOUND' });
  });

  it('an author deleted between the check and the write (P2003) is 404, not 500', async () => {
    jest.spyOn(w.authors, 'assertOwn').mockResolvedValue(undefined);
    expect(
      await errorOf(
        w.posts.create(IDS.ownerA, postDto({ author_id: id('x', 1) })),
      ),
    ).toEqual({ status: 404, code: 'BLOG_AUTHOR_NOT_FOUND' });
    expect(w.db.blogPost).toHaveLength(0);
  });

  it('a post saved with only a typed name is linked to an author of that name', async () => {
    const post = await w.posts.create(
      IDS.ownerA,
      postDto({ author_name: '  Sara Lind ' }),
    );
    expect(w.db.blogAuthor).toHaveLength(1);
    const author = w.db.blogAuthor[0];
    expect(author).toMatchObject({
      store_id: IDS.storeA,
      name: 'Sara Lind',
      slug: 'sara-lind',
      external_ref: typedNameRef('sara lind'),
    });
    const link = rawCalls(w).find((c) => c.sql.includes('SET "author_id"'));
    expect(link?.values).toEqual([author.id, IDS.storeA, [post.id]]);
    expect(post.author_name).toBe('Sara Lind');
  });

  it('an explicit "no author" is never re-converted from the kept typed name', async () => {
    const a = await make(w, { name: 'Anna' });
    // A converted post: entity linked, typed name kept as the fallback.
    const post = await w.posts.create(
      IDS.ownerA,
      postDto({ author_id: a.id, author_name: 'Anna' }),
    );
    const convert = jest.spyOn(w.authors, 'convertTypedNames');
    const cleared = await w.posts.update(IDS.ownerA, post.id, {
      ...postDto({ author_id: null, author_name: 'Anna' }),
    });
    expect(convert).not.toHaveBeenCalled();
    expect(cleared.author_id).toBeNull();
    expect(cleared.author_name).toBeNull();
    expect(w.db.blogPost[0].author_name).toBeNull();
    // A new post with an explicit null and a typed name stays unlinked too.
    await w.posts.create(
      IDS.ownerA,
      postDto({ author_id: null, author_name: 'Anna' }),
    );
    expect(convert).not.toHaveBeenCalled();
  });
});

describe('BlogAuthorsService.convertTypedNames (M186 §2.4)', () => {
  const seedPost = (
    w: BlogWorld,
    n: number,
    name: string | null,
    store: string = IDS.storeA,
  ) =>
    w.db.blogPost.push({
      id: id('q', n),
      store_id: store,
      status: 'DRAFT',
      published_at: null,
      category_id: null,
      cover_url: null,
      author_name: name,
      author_id: null,
      is_featured: false,
      external_ref: null,
      created_by: null,
      created_at: new Date(Date.UTC(2026, 0, n)),
      updated_at: new Date(Date.UTC(2026, 0, n)),
    });

  it('one author per case-insensitive name, distinct slugs, raw links, idempotent', async () => {
    const w = buildBlog();
    seedPost(w, 1, 'Anna');
    seedPost(w, 2, 'ANNA ');
    seedPost(w, 3, 'Anna!');
    seedPost(w, 4, 'Anna 2');
    seedPost(w, 5, '   ');
    seedPost(w, 6, 'Åsa');
    seedPost(w, 7, 'Bob', IDS.storeB);
    const updatedBefore = w.db.blogPost.map((p) =>
      (p.updated_at as Date).getTime(),
    );
    const r = await w.authors.convertTypedNames();
    expect(r.created).toBe(5);
    const a = w.db.blogAuthor.filter((x) => x.store_id === IDS.storeA);
    expect(a.map((x) => x.name as string)).toEqual([
      'Anna',
      'Anna!',
      'Anna 2',
      'Åsa',
    ]);
    const slugs = a.map((x) => x.slug as string);
    expect(new Set(slugs).size).toBe(4);
    expect(slugs[0]).toBe('anna');
    expect(slugs[3]).toBe(
      blogSlugBase({ kind: 'author', title: 'Åsa', locale: 'sv' }).slug,
    );
    expect(w.db.blogAuthor.find((x) => x.store_id === IDS.storeB)?.name).toBe(
      'Bob',
    );
    const links = rawCalls(w).filter((c) => c.sql.includes('SET "author_id"'));
    expect(links).toHaveLength(5);
    expect(links[0].sql).not.toContain('lower(');
    expect(links[0].sql).toContain('= ANY(');
    // Linked by post id: both spellings of "Anna" share one author.
    expect(links[0].values).toEqual([
      a[0].id,
      IDS.storeA,
      [id('q', 1), id('q', 2)],
    ]);
    // Raw SQL only: no Prisma update moved any post's updated_at.
    expect(w.db.blogPost.map((p) => (p.updated_at as Date).getTime())).toEqual(
      updatedBefore,
    );
    // Second run (rows still unlinked in this fake): reuses, creates nothing.
    const again = await w.authors.convertTypedNames();
    expect(again.created).toBe(0);
    expect(w.db.blogAuthor).toHaveLength(5);
    expect(typedNameKey('  ÅSA ')).toBe('åsa');
  });

  it('links by id where Postgres lower() and JS disagree (Greek sigma, Turkish I)', async () => {
    const w = buildBlog();
    seedPost(w, 1, 'ΟΔΟΣ');
    seedPost(w, 2, 'οδος');
    seedPost(w, 3, 'İpek');
    const r = await w.authors.convertTypedNames(IDS.storeA);
    expect(r.created).toBe(2);
    const links = rawCalls(w).filter((c) => c.sql.includes('SET "author_id"'));
    expect(links.map((c) => c.values[2])).toEqual([
      [id('q', 1), id('q', 2)],
      [id('q', 3)],
    ]);
  });

  it('a post write links every unlinked post of the store with that name', async () => {
    const w = buildBlog();
    seedPost(w, 1, 'Anna');
    seedPost(w, 2, 'anna ');
    seedPost(w, 3, 'Bob');
    await w.authors.convertTypedNames(IDS.storeA, undefined, {
      postId: id('q', 2),
    });
    const links = rawCalls(w).filter((c) => c.sql.includes('SET "author_id"'));
    expect(links).toHaveLength(1);
    expect(links[0].values[2]).toEqual([id('q', 1), id('q', 2)]);
  });

  it('reuses an existing author with the same base name', async () => {
    const w = buildBlog();
    const anna = await make(w, { name: 'anna berg' });
    seedPost(w, 1, 'Anna Berg');
    const r = await w.authors.convertTypedNames(IDS.storeA);
    expect(r.created).toBe(0);
    const link = rawCalls(w).find((c) => c.sql.includes('SET "author_id"'));
    expect(link?.values[0]).toBe(anna.id);
  });

  it('the 200-author limit logs and skips the name', async () => {
    const w = buildBlog();
    for (let i = 0; i < 200; i++)
      w.db.blogAuthor.push({
        id: id('z', i + 1),
        store_id: IDS.storeA,
        name: `Seed ${i}`,
        slug: `seed-${i}`,
        avatar_url: null,
        links: {},
        sort_order: 0,
        external_ref: null,
        created_at: new Date(),
        updated_at: new Date(),
      });
    seedPost(w, 1, 'Newcomer');
    const warn = jest
      .spyOn(
        (w.authors as unknown as { logger: { warn: (m: string) => void } })
          .logger,
        'warn',
      )
      .mockImplementation(() => undefined);
    const r = await w.authors.convertTypedNames();
    expect(r).toEqual({ created: 0, linked: 0 });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(IDS.storeA));
  });

  it('bootstrap: counts first, converts under the advisory lock, never throws', async () => {
    const w = buildBlog();
    await w.authors.onApplicationBootstrap();
    expect(w.prisma.$queryRaw).not.toHaveBeenCalled();
    seedPost(w, 1, 'Anna');
    // Lock not granted (another instance converts): nothing happens.
    await w.authors.onApplicationBootstrap();
    expect(w.prisma.$queryRaw).toHaveBeenCalledTimes(1);
    expect(w.db.blogAuthor).toHaveLength(0);
    w.prisma.$queryRaw.mockResolvedValueOnce([{ locked: true }] as never);
    await w.authors.onApplicationBootstrap();
    expect(w.db.blogAuthor).toHaveLength(1);
    w.prisma.blogPost.count.mockRejectedValueOnce(new Error('db down'));
    const error = jest
      .spyOn(
        (w.authors as unknown as { logger: { error: (m: string) => void } })
          .logger,
        'error',
      )
      .mockImplementation(() => undefined);
    await expect(w.authors.onApplicationBootstrap()).resolves.toBeUndefined();
    expect(error).toHaveBeenCalled();
  });
});
