import type { MarketContext } from '../markets/market-context';
import {
  IDS,
  buildBlog,
  errorOf,
  postDto,
  publishedPost,
  tr,
  viewers,
  type BlogWorld,
} from './testing/blog-harness.mockspec';

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

/** Keys that must never leave through a public payload. */
const PRIVATE_KEYS = [
  'store_id',
  'created_by',
  'external_ref',
  'status',
  'is_published',
  'body',
];

function deepKeys(v: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(v)) v.forEach((x) => deepKeys(x, out));
  else if (v && typeof v === 'object')
    for (const [k, x] of Object.entries(v)) {
      out.add(k);
      deepKeys(x, out);
    }
  return out;
}

describe('BlogPublicService (M184 §4.3)', () => {
  let w: BlogWorld;
  beforeEach(() => {
    w = buildBlog();
  });

  describe('visibility (D4)', () => {
    it('lists only published / past-due posts with a public translation in the locale', async () => {
      const pub = await publishedPost(
        w,
        { translations: [tr('sv', 'Synlig')] },
        ago(2),
      );
      await w.posts.create(
        IDS.ownerA,
        postDto({ translations: [tr('sv', 'Utkast')] }),
      );
      const future = await w.posts.create(
        IDS.ownerA,
        postDto({ translations: [tr('sv', 'Framtid')] }),
      );
      await w.posts.publish(
        IDS.ownerA,
        future.id,
        new Date(Date.now() + DAY).toISOString(),
      );
      const due = await w.posts.create(
        IDS.ownerA,
        postDto({ translations: [tr('sv', 'Förfallen')] }),
      );
      await w.posts.publish(
        IDS.ownerA,
        due.id,
        new Date(Date.now() + DAY).toISOString(),
      );
      w.db.blogPost.find((p) => p.id === due.id)!.published_at = new Date(
        Date.now() - 1000,
      );
      // Hidden translation and empty body never show.
      await publishedPost(
        w,
        {
          translations: [
            tr('sv', 'Gömd'),
            tr('en', 'Hidden', { is_published: false }),
          ],
        },
        ago(3),
      );
      const list = await w.pub.posts('alpha', {}, null);
      expect(list.items.map((p) => p.slug)).toEqual([
        'forfallen',
        'synlig',
        'gomd',
      ]);
      expect(list.items[1].id).toBe(pub);
      const en = await w.pub.posts('alpha', { locale: 'en' }, null);
      expect(en.items).toEqual([]);
      expect(list.index_locales).toEqual(['sv']);
      expect(list.total_pages).toBe(1);
      expect((await w.pub.posts('alpha', { locale: 'de' }, null)).locale).toBe(
        'sv',
      );
    });

    it('the payloads never carry private fields', async () => {
      await publishedPost(w, {
        translations: [tr('sv', 'Ett'), tr('en', 'One')],
      });
      const keysList = deepKeys(await w.pub.posts('alpha', {}, null));
      const keysPost = deepKeys(await w.pub.post('alpha', 'ett', {}, null));
      for (const k of PRIVATE_KEYS) expect(keysList.has(k)).toBe(false);
      for (const k of PRIVATE_KEYS.filter((x) => x !== 'body'))
        expect(keysPost.has(k)).toBe(false);
      expect(
        deepKeys(await w.pub.sitemap('alpha', {}, null)).has('store_id'),
      ).toBe(false);
    });

    it('unknown store 404 STOREFRONT, app off 404 BLOG_NOT_FOUND, other store data never mixes', async () => {
      expect(await errorOf(w.pub.posts('nope', {}, null))).toEqual({
        status: 404,
        code: 'STOREFRONT_STORE_NOT_FOUND',
      });
      await publishedPost(w, { translations: [tr('sv', 'Alfa')] });
      w.apps.enabled.delete(IDS.storeA);
      expect(await errorOf(w.pub.posts('alpha', {}, null))).toEqual({
        status: 404,
        code: 'BLOG_NOT_FOUND',
      });
      expect(await errorOf(w.pub.post('alpha', 'alfa', {}, null))).toEqual({
        status: 404,
        code: 'BLOG_NOT_FOUND',
      });
      expect((await w.pub.posts('beta', {}, null)).items).toEqual([]);
      expect(await errorOf(w.pub.post('beta', 'alfa', {}, null))).toEqual({
        status: 404,
        code: 'BLOG_NOT_FOUND',
      });
    });

    it('a draft store: closed to visitors (sitemap empty), open to its owner', async () => {
      await publishedPost(
        w,
        { translations: [tr('sv', 'Utkastbutik')] },
        undefined,
        IDS.ownerD,
      );
      expect(await errorOf(w.pub.posts('draft', {}, null))).toEqual({
        status: 404,
        code: 'BLOG_NOT_FOUND',
      });
      expect(
        await errorOf(w.pub.posts('draft', {}, viewers.ownerA as never)),
      ).toMatchObject({ status: 404 });
      expect((await w.pub.sitemap('draft', {}, null)).posts).toEqual([]);
      expect(
        (await w.pub.posts('draft', {}, viewers.ownerD as never)).total,
      ).toBe(1);
    });
  });

  describe('single post', () => {
    it('falls back to the primary locale, lists only public translations, prev/next', async () => {
      const oldest = ago(3);
      await publishedPost(
        w,
        {
          cover_url: '/uploads/content/aldst.webp',
          translations: [tr('sv', 'Äldst', { cover_alt: 'Gammal bild' })],
        },
        oldest,
      );
      const mid = await publishedPost(
        w,
        {
          translations: [
            tr('sv', 'Mitten'),
            tr('en', 'Middle'),
            tr('ar', 'وسط', { is_published: false }),
          ],
        },
        ago(2),
      );
      const newest = ago(1);
      await publishedPost(w, { translations: [tr('sv', 'Nyast')] }, newest);
      const sv = await w.pub.post('alpha', 'mitten', {}, null);
      // M185: prev / next carry the cover and the publish date (thumbnails).
      expect(sv.previous).toEqual({
        slug: 'aldst',
        title: 'Äldst',
        cover: { url: '/uploads/content/aldst.webp', alt: 'Gammal bild' },
        published_at: new Date(oldest).toISOString(),
      });
      expect(sv.next).toEqual({
        slug: 'nyast',
        title: 'Nyast',
        cover: null,
        published_at: new Date(newest).toISOString(),
      });
      expect(sv).toMatchObject({
        id: mid,
        locale: 'sv',
        preview: false,
        previous: { slug: 'aldst' },
        next: { slug: 'nyast' },
      });
      expect(sv.translations.map((t) => t.locale)).toEqual(['sv', 'en']);
      // Asking for Arabic (hidden) falls back to Swedish.
      const ar = await w.pub.post('alpha', 'mitten', { locale: 'ar' }, null);
      expect(ar).toMatchObject({ locale: 'sv', requested_locale: 'ar' });
      // English slug resolves with English content; neighbours only in English (none).
      const en = await w.pub.post('alpha', 'middle', { locale: 'en' }, null);
      expect(en).toMatchObject({
        locale: 'en',
        title: 'Middle',
        previous: null,
        next: null,
      });
      expect(await errorOf(w.pub.post('alpha', 'saknas', {}, null))).toEqual({
        status: 404,
        code: 'BLOG_NOT_FOUND',
      });
    });

    it('drafts: 404 to visitors and other owners, preview to the owner and admins', async () => {
      const d = await w.posts.create(
        IDS.ownerA,
        postDto({ translations: [tr('sv', 'Hemlig')] }),
      );
      expect(await errorOf(w.pub.post('alpha', 'hemlig', {}, null))).toEqual({
        status: 404,
        code: 'BLOG_NOT_FOUND',
      });
      expect(
        await errorOf(
          w.pub.post('alpha', 'hemlig', {}, viewers.ownerB as never),
        ),
      ).toMatchObject({ status: 404 });
      const own = await w.pub.post(
        'alpha',
        'hemlig',
        {},
        viewers.ownerA as never,
      );
      expect(own).toMatchObject({
        id: d.id,
        preview: true,
        translations: [],
        previous: null,
        next: null,
      });
      expect(
        (await w.pub.post('alpha', 'hemlig', {}, viewers.admin as never))
          .preview,
      ).toBe(true);
      // Never listed, even for the owner.
      expect(
        (await w.pub.posts('alpha', {}, viewers.ownerA as never)).total,
      ).toBe(0);
    });

    it('related posts: same category first, max 3, never itself', async () => {
      const c = await w.categories.create(IDS.ownerA, {
        parent_id: null,
        translations: [{ locale: 'sv', name: 'Mode' }],
      });
      for (let i = 1; i <= 3; i++)
        await publishedPost(
          w,
          { translations: [tr('sv', `Annan ${i}`)] },
          ago(i),
        );
      await publishedPost(
        w,
        { category_id: c.id, translations: [tr('sv', 'Syster')] },
        ago(10),
      );
      await publishedPost(
        w,
        { category_id: c.id, translations: [tr('sv', 'Huvud')] },
        ago(5),
      );
      const got = await w.pub.post('alpha', 'huvud', {}, null);
      expect(got.related_posts.map((p) => p.slug)).toEqual([
        'syster',
        'annan-1',
        'annan-2',
      ]);
      expect(got.category).toEqual({ slug: 'mode', name: 'Mode' });
    });
  });

  describe('archives and filters', () => {
    it('category archive covers the subtree; empty or untranslated categories 404', async () => {
      const top = await w.categories.create(IDS.ownerA, {
        parent_id: null,
        translations: [{ locale: 'sv', name: 'Stil' }],
      });
      const kid = await w.categories.create(IDS.ownerA, {
        parent_id: top.id,
        translations: [
          { locale: 'sv', name: 'Skor' },
          { locale: 'en', name: 'Shoes' },
        ],
      });
      await w.categories.create(IDS.ownerA, {
        parent_id: null,
        translations: [{ locale: 'sv', name: 'Tom' }],
      });
      await publishedPost(w, {
        category_id: kid.id,
        translations: [tr('sv', 'Sko'), tr('en', 'Shoe')],
      });
      const list = await w.pub.posts('alpha', { category: 'stil' }, null);
      expect(list.total).toBe(1);
      expect(list.category).toMatchObject({
        slug: 'stil',
        translations: [{ locale: 'sv', slug: 'stil' }],
        ancestors: [],
      });
      const shoes = await w.pub.posts(
        'alpha',
        { category: 'shoes', locale: 'en' },
        null,
      );
      // The English archive skips the untranslated parent.
      expect(shoes.category).toMatchObject({ slug: 'shoes', ancestors: [] });
      expect(
        (await w.pub.posts('alpha', { category: 'skor' }, null)).category
          ?.ancestors,
      ).toEqual([{ slug: 'stil', name: 'Stil' }]);
      expect(
        await errorOf(w.pub.posts('alpha', { category: 'tom' }, null)),
      ).toEqual({ status: 404, code: 'BLOG_NOT_FOUND' });
      expect(
        await errorOf(
          w.pub.posts('alpha', { category: 'stil', locale: 'en' }, null),
        ),
      ).toMatchObject({ status: 404 });
      const cats = await w.pub.categories('alpha', {}, null);
      expect(cats.map((x) => `${x.slug}:${x.depth}:${x.post_count}`)).toEqual([
        'stil:1:1',
        'skor:2:1',
      ]);
    });

    it('tag archive and the mutual exclusion of filters', async () => {
      const t = await w.tags.create(IDS.ownerA, {
        translations: [{ locale: 'sv', name: 'Kaffe' }],
      });
      await publishedPost(w, {
        tags: [{ id: t.id }],
        translations: [tr('sv', 'Bryggt')],
      });
      await publishedPost(w, { translations: [tr('sv', 'Annat')] });
      const list = await w.pub.posts('alpha', { tag: 'kaffe' }, null);
      expect(list.items.map((p) => p.slug)).toEqual(['bryggt']);
      expect(list.tag).toMatchObject({ slug: 'kaffe', name: 'Kaffe' });
      expect(
        await errorOf(w.pub.posts('alpha', { tag: 'kaffe', s: 'x' }, null)),
      ).toEqual({
        status: 400,
        code: 'BLOG_QUERY_INVALID',
      });
      expect(
        await errorOf(w.pub.posts('alpha', { tag: 'okänd' }, null)),
      ).toMatchObject({ status: 404 });
    });

    it('search treats % and _ literally and validates its length / page', async () => {
      await publishedPost(w, { translations: [tr('sv', '100% ull')] });
      await publishedPost(w, { translations: [tr('sv', 'Bomull')] });
      await publishedPost(w, { translations: [tr('sv', 'snake_case')] });
      expect(
        (await w.pub.posts('alpha', { s: '%' }, null)).items.map(
          (p) => p.title,
        ),
      ).toEqual(['100% ull']);
      expect(
        (await w.pub.posts('alpha', { s: '_' }, null)).items.map(
          (p) => p.title,
        ),
      ).toEqual(['snake_case']);
      expect((await w.pub.posts('alpha', { s: 'ULL' }, null)).total).toBe(2);
      expect((await w.pub.posts('alpha', { s: 'ull' }, null)).search).toEqual({
        q: 'ull',
      });
      expect(
        await errorOf(w.pub.posts('alpha', { s: '   ' }, null)),
      ).toMatchObject({ code: 'BLOG_QUERY_INVALID' });
      expect(
        await errorOf(w.pub.posts('alpha', { s: 'x'.repeat(101) }, null)),
      ).toMatchObject({ code: 'BLOG_QUERY_INVALID' });
      expect(
        await errorOf(w.pub.posts('alpha', { s: 'x', page: '999' }, null)),
      ).toMatchObject({ code: 'BLOG_QUERY_INVALID' });
    });

    it('sticky: featured posts on page 1 only, never repeated in items; paging', async () => {
      await publishedPost(
        w,
        { is_featured: true, translations: [tr('sv', 'Utvald')] },
        ago(9),
      );
      for (let i = 1; i <= 3; i++)
        await publishedPost(
          w,
          { translations: [tr('sv', `Vanlig ${i}`)] },
          ago(i),
        );
      const p1 = await w.pub.posts('alpha', { sticky: '1', limit: '2' }, null);
      expect(p1.sticky.map((p) => p.slug)).toEqual(['utvald']);
      expect(p1.items.map((p) => p.slug)).toEqual(['vanlig-1', 'vanlig-2']);
      expect(p1).toMatchObject({ total: 3, total_pages: 2 });
      const p2 = await w.pub.posts(
        'alpha',
        { sticky: '1', limit: '2', page: '2' },
        null,
      );
      expect(p2.sticky).toEqual([]);
      expect(p2.items.map((p) => p.slug)).toEqual(['vanlig-3']);
      const plain = await w.pub.posts('alpha', {}, null);
      expect(plain.sticky).toEqual([]);
      expect(plain.total).toBe(4);
      expect((await w.pub.posts('alpha', { featured: '1' }, null)).total).toBe(
        1,
      );
    });
  });

  describe('markets', () => {
    it('serves the market locales with the market default as fallback', async () => {
      await publishedPost(w, {
        translations: [tr('sv', 'Svensk'), tr('en', 'English')],
      });
      w.market.current = {
        defaultLocale: 'en',
        locales: [],
      } as unknown as MarketContext;
      const list = await w.pub.posts('alpha', { market: 'intl' }, null);
      expect(list).toMatchObject({
        locale: 'en',
        fallback_locale: 'en',
        index_locales: ['en'],
      });
      expect(list.items.map((p) => p.slug)).toEqual(['english']);
      // A Swedish slug is not served by the en-only market.
      expect(
        await errorOf(w.pub.post('alpha', 'svensk', { market: 'intl' }, null)),
      ).toMatchObject({ status: 404 });
    });
  });

  describe('sidebar and sitemap', () => {
    it('sidebar widgets: recent, categories (counts optional), tag cloud', async () => {
      w.apps.settings.set(IDS.storeA, {
        sidebar_widgets: ['recent', 'tags'],
        sidebar_recent_count: 2,
      });
      const t1 = await w.tags.create(IDS.ownerA, {
        translations: [{ locale: 'sv', name: 'Ett' }],
      });
      const t2 = await w.tags.create(IDS.ownerA, {
        translations: [{ locale: 'sv', name: 'Två' }],
      });
      await publishedPost(
        w,
        { tags: [{ id: t1.id }, { id: t2.id }], translations: [tr('sv', 'A')] },
        ago(3),
      );
      const bAt = ago(2);
      const cAt = ago(1);
      await publishedPost(
        w,
        {
          cover_url: '/uploads/content/b.webp',
          tags: [{ id: t2.id }],
          translations: [tr('sv', 'B')],
        },
        bAt,
      );
      await publishedPost(w, { translations: [tr('sv', 'C')] }, cAt);
      await w.posts.create(
        IDS.ownerA,
        postDto({ tags: [{ id: t1.id }], translations: [tr('sv', 'Utkast')] }),
      );
      const s = await w.pub.sidebar('alpha', {}, null);
      expect(s.widgets).toEqual(['recent', 'tags']);
      expect(s.recent?.map((r) => r.slug)).toEqual(['c', 'b']);
      // M185: recent items carry cover (null without one) and date.
      expect(s.recent).toEqual([
        {
          slug: 'c',
          title: 'C',
          cover: null,
          published_at: new Date(cAt).toISOString(),
        },
        {
          slug: 'b',
          title: 'B',
          cover: { url: '/uploads/content/b.webp', alt: null },
          published_at: new Date(bAt).toISOString(),
        },
      ]);
      expect(s.categories).toBeNull();
      expect(s.tags).toEqual([
        { slug: 'tva', name: 'Två', post_count: 2 },
        { slug: 'ett', name: 'Ett', post_count: 1 },
      ]);
    });

    it('sitemap lists public posts / terms per locale only', async () => {
      const c = await w.categories.create(IDS.ownerA, {
        parent_id: null,
        translations: [
          { locale: 'sv', name: 'Mode' },
          { locale: 'en', name: 'Fashion' },
        ],
      });
      const t = await w.tags.create(IDS.ownerA, {
        translations: [{ locale: 'sv', name: 'Ull' }],
      });
      const id = await publishedPost(w, {
        category_id: c.id,
        tags: [{ id: t.id }],
        translations: [
          tr('sv', 'Tröja'),
          tr('en', 'Sweater', { is_published: false }),
        ],
      });
      await w.posts.create(
        IDS.ownerA,
        postDto({ translations: [tr('sv', 'Utkast')] }),
      );
      const map = await w.pub.sitemap('alpha', {}, null);
      expect(map.index_locales).toEqual(['sv']);
      expect(map.posts).toEqual([
        expect.objectContaining({ id, slugs: { sv: 'troja' } }),
      ]);
      expect(map.categories).toEqual([
        expect.objectContaining({ id: c.id, slugs: { sv: 'mode' } }),
      ]);
      expect(map.tags).toEqual([
        expect.objectContaining({ id: t.id, slugs: { sv: 'ull' } }),
      ]);
      w.apps.enabled.delete(IDS.storeA);
      expect(await errorOf(w.pub.sitemap('alpha', {}, null))).toMatchObject({
        status: 404,
      });
    });
  });
});
