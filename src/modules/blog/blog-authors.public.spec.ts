import type { BlogAuthorWriteInput } from './blog.types';
import {
  IDS,
  buildBlog,
  errorOf,
  id,
  postDto,
  publishedPost,
  tr,
  viewers,
  type BlogWorld,
} from './testing/blog-harness.mockspec';

// M186 public reads of blog authors (plans/blog/M186-BLOG-AUTHORS-SCHEMA-DESIGN.md §4).

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

const author = (w: BlogWorld, over: Partial<BlogAuthorWriteInput> = {}) =>
  w.authors.create(IDS.ownerA, {
    name: 'Anna Berg',
    avatar_url: '/uploads/content/a.webp',
    links: {
      linkedin: 'https://linkedin.com/in/anna',
      website: 'https://anna.se',
    },
    translations: [
      { locale: 'sv', job_title: 'Redaktör', bio: 'Skriver om presenter.' },
      { locale: 'ar', name: 'آنا بيرغ' },
    ],
    ...over,
  });

describe('BlogPublicService authors (M186 §4.2)', () => {
  let w: BlogWorld;
  beforeEach(() => {
    w = buildBlog();
  });

  it('?author= lists the posts of the author with the PublicAuthor head', async () => {
    const a = await author(w);
    const p1 = await publishedPost(
      w,
      { author_id: a.id, translations: [tr('sv', 'Ett'), tr('ar', 'واحد')] },
      ago(2),
    );
    await publishedPost(w, { translations: [tr('sv', 'Annan')] }, ago(1));
    const list = await w.pub.posts(
      'alpha',
      { locale: 'sv', author: 'anna-berg' },
      null,
    );
    expect(list.items.map((x) => x.id)).toEqual([p1]);
    expect(list.total).toBe(1);
    expect(list.author).toEqual({
      id: a.id,
      slug: 'anna-berg',
      name: 'Anna Berg',
      avatar: { url: '/uploads/content/a.webp', width: null, height: null },
      job_title: 'Redaktör',
      bio: 'Skriver om presenter.',
      links: [
        { kind: 'website', url: 'https://anna.se/' },
        { kind: 'linkedin', url: 'https://linkedin.com/in/anna' },
      ],
      post_count: 1,
      translations: [
        { locale: 'sv', slug: 'anna-berg' },
        { locale: 'ar', slug: 'anna-berg' },
      ],
      created_at: expect.any(String) as string,
      updated_at: expect.any(String) as string,
    });
    // Arabic: translation name override; job title / bio not cross-filled.
    const ar = await w.pub.posts(
      'alpha',
      { locale: 'ar', author: 'anna-berg' },
      null,
    );
    expect(ar.author).toMatchObject({
      name: 'آنا بيرغ',
      job_title: null,
      bio: null,
      post_count: 1,
    });
    // Other filters keep author null.
    expect(
      (await w.pub.posts('alpha', { locale: 'sv' }, null)).author,
    ).toBeNull();
  });

  it('404 for an unknown author or one without a public post in the locale; case-insensitive slug; exclusive filters', async () => {
    const a = await author(w);
    await publishedPost(w, { author_id: a.id }, ago(1));
    expect(
      await errorOf(
        w.pub.posts('alpha', { locale: 'sv', author: 'nobody' }, null),
      ),
    ).toEqual({ status: 404, code: 'BLOG_NOT_FOUND' });
    expect(
      await errorOf(
        w.pub.posts('alpha', { locale: 'en', author: 'anna-berg' }, null),
      ),
    ).toEqual({ status: 404, code: 'BLOG_NOT_FOUND' });
    const upper = await w.pub.posts(
      'alpha',
      { locale: 'sv', author: 'ANNA-Berg' },
      null,
    );
    expect(upper.author?.slug).toBe('anna-berg');
    for (const extra of [{ tag: 'x' }, { category: 'y' }, { s: 'z' }])
      expect(
        await errorOf(
          w.pub.posts(
            'alpha',
            { locale: 'sv', author: 'anna-berg', ...extra },
            null,
          ),
        ),
      ).toEqual({ status: 400, code: 'BLOG_QUERY_INVALID' });
    // Another store's author slug is unknown here.
    await w.authors.create(IDS.ownerB, {
      name: 'Beta Writer',
      translations: [],
    });
    expect(
      await errorOf(
        w.pub.posts('alpha', { locale: 'sv', author: 'beta-writer' }, null),
      ),
    ).toEqual({ status: 404, code: 'BLOG_NOT_FOUND' });
  });

  it('draft and future posts never make an author public', async () => {
    const a = await author(w);
    await w.posts.create(IDS.ownerA, postDto({ author_id: a.id }));
    const future = await w.posts.create(
      IDS.ownerA,
      postDto({ author_id: a.id, translations: [tr('sv', 'Sen')] }),
    );
    await w.posts.publish(
      IDS.ownerA,
      future.id,
      new Date(Date.now() + DAY).toISOString(),
    );
    expect(
      await errorOf(
        w.pub.posts('alpha', { locale: 'sv', author: 'anna-berg' }, null),
      ),
    ).toEqual({ status: 404, code: 'BLOG_NOT_FOUND' });
    expect((await w.pub.sitemap('alpha', {}, null)).authors).toEqual([]);
  });

  it('cards carry the author: entity, typed name or null (the store)', async () => {
    const a = await author(w);
    await publishedPost(
      w,
      {
        author_id: a.id,
        translations: [tr('sv', 'Entitet'), tr('ar', 'كيان')],
      },
      ago(3),
    );
    const typed = await publishedPost(
      w,
      { translations: [tr('sv', 'Typad')] },
      ago(2),
    );
    // Typed name left unlinked (an M184 row before the conversion ran).
    w.db.blogPost.find((p) => p.id === typed)!.author_name = ' Sara ';
    await publishedPost(w, { translations: [tr('sv', 'Butik')] }, ago(1));
    const list = await w.pub.posts('alpha', { locale: 'sv' }, null);
    expect(list.items.map((c) => [c.title, c.author])).toEqual([
      ['Butik', null],
      ['Typad', { slug: null, name: 'Sara' }],
      ['Entitet', { slug: 'anna-berg', name: 'Anna Berg' }],
    ]);
    const ar = await w.pub.posts('alpha', { locale: 'ar' }, null);
    expect(ar.items[0].author).toEqual({ slug: 'anna-berg', name: 'آنا بيرغ' });
  });

  it('post: author in the served locale, cover and avatar dimensions from UploadedFile', async () => {
    const a = await author(w);
    await publishedPost(
      w,
      {
        author_id: a.id,
        cover_url: '/uploads/content/c1.webp',
        translations: [tr('sv', 'Med omslag')],
      },
      ago(1),
    );
    w.db.uploadedFile.push({
      id: id('f', 1),
      key: '/uploads/content/c1.webp',
      width: 1600,
      height: 900,
    });
    const post = await w.pub.post(
      'alpha',
      'med-omslag',
      { locale: 'sv' },
      null,
    );
    expect(post.cover).toEqual({
      url: '/uploads/content/c1.webp',
      alt: null,
      width: 1600,
      height: 900,
    });
    expect(post.author).toMatchObject({
      slug: 'anna-berg',
      name: 'Anna Berg',
      job_title: 'Redaktör',
      avatar: { url: '/uploads/content/a.webp', width: null, height: null },
      post_count: 1,
      translations: [{ locale: 'sv', slug: 'anna-berg' }],
    });
    expect(post.author_name).toBeNull();
    // A post without an author entity.
    await publishedPost(w, { translations: [tr('sv', 'Utan')] }, ago(1));
    const plain = await w.pub.post('alpha', 'utan', { locale: 'sv' }, null);
    expect(plain.author).toBeNull();
    expect(plain.cover).toBeNull();
  });

  it('owner preview of a draft post shows the author with post_count 0', async () => {
    const a = await author(w);
    await w.posts.create(
      IDS.ownerA,
      postDto({ author_id: a.id, translations: [tr('sv', 'Utkast')] }),
    );
    const post = await w.pub.post(
      'alpha',
      'utkast',
      { locale: 'sv' },
      viewers.ownerA,
    );
    expect(post.preview).toBe(true);
    expect(post.author).toMatchObject({ slug: 'anna-berg', post_count: 0 });
  });

  it('sitemap lists authors with one slug per locale of their public posts', async () => {
    const a = await author(w);
    const b = await author(w, { name: 'Bertil', translations: [] });
    await publishedPost(
      w,
      { author_id: a.id, translations: [tr('sv', 'Ett'), tr('en', 'One')] },
      ago(5),
    );
    await publishedPost(
      w,
      { author_id: a.id, translations: [tr('sv', 'Två')] },
      ago(1),
    );
    const map = await w.pub.sitemap('alpha', {}, null);
    expect(map.authors).toHaveLength(1);
    const entry = map.authors[0];
    expect(entry.id).toBe(a.id);
    expect(entry.slugs).toEqual({ sv: 'anna-berg', en: 'anna-berg' });
    // lastmod = newest of the posts and the author row.
    const authorRow = w.db.blogAuthor.find((x) => x.id === a.id)!;
    const newestPost = Math.max(
      ...w.db.blogPost
        .filter((p) => p.author_id === a.id)
        .map((p) =>
          Math.max(
            (p.updated_at as Date).getTime(),
            (p.published_at as Date).getTime(),
          ),
        ),
    );
    expect(Date.parse(entry.lastmod as string)).toBe(
      Math.max(newestPost, (authorRow.updated_at as Date).getTime()),
    );
    expect(map.authors.some((x) => x.id === b.id)).toBe(false);
  });
});
