import type { SlugDb } from '../../common/slug/wp-slug';
import { blogSlugBase, resolveBlogSlug, uniqueBlogSlug } from './blog-slugs';
import { FakePrisma, emptyDb } from './testing/blog-fake-db.mockspec';

function world() {
  const db = emptyDb();
  db.blogPostTranslation.push(
    { id: 't1', post_id: 'p1', store_id: 's1', locale: 'sv', slug: 'hej' },
    { id: 't2', post_id: 'p2', store_id: 's2', locale: 'sv', slug: 'taken' },
  );
  db.blogTagTranslation.push({
    id: 'g1',
    tag_id: 'tag1',
    store_id: 's1',
    locale: 'sv',
    slug: 'kaffe',
  });
  return new FakePrisma(db) as unknown as SlugDb;
}

describe('blog slugs (M184 §3.3)', () => {
  it('WP sanitizing with the translation locale; title fallback; id fallback', () => {
    expect(
      blogSlugBase({ kind: 'post', title: 'Hej Världen!', locale: 'sv' }).slug,
    ).toBe('hej-varlden');
    expect(
      blogSlugBase({
        kind: 'post',
        sent: 'Egen Slug',
        title: 'x',
        locale: 'en',
      }).slug,
    ).toBe('egen-slug');
    expect(
      blogSlugBase({
        kind: 'tag',
        title: '!!!',
        locale: 'en',
        id: 'abcdef12-0000',
      }).slug,
    ).toBe('tag-abcdef12');
    // Unchanged stored slug is kept as is.
    expect(
      blogSlugBase({
        kind: 'post',
        sent: 'straße',
        title: 'x',
        locale: 'de',
        stored: 'straße',
      }),
    ).toEqual({ slug: 'straße', keep: true });
  });

  it('reserved post slugs get -2; terms have no reserved list', async () => {
    const db = world();
    for (const w of ['category', 'tag', 'feed', 'page', 'search', 'author'])
      expect(await uniqueBlogSlug(db, 'post', 's1', 'sv', w, null)).toBe(
        `${w}-2`,
      );
    expect(await uniqueBlogSlug(db, 'category', 's1', 'sv', 'feed', null)).toBe(
      'feed',
    );
    expect(await uniqueBlogSlug(db, 'post', 's1', 'sv', '2024', null)).toBe(
      '2024',
    );
  });

  it('unique per (store, locale): same slug fine in another locale / store / for itself', async () => {
    const db = world();
    expect(await uniqueBlogSlug(db, 'post', 's1', 'sv', 'hej', null)).toBe(
      'hej-2',
    );
    expect(await uniqueBlogSlug(db, 'post', 's1', 'en', 'hej', null)).toBe(
      'hej',
    );
    expect(await uniqueBlogSlug(db, 'post', 's2', 'sv', 'hej', null)).toBe(
      'hej',
    );
    expect(await uniqueBlogSlug(db, 'post', 's1', 'sv', 'hej', 'p1')).toBe(
      'hej',
    );
    expect(await uniqueBlogSlug(db, 'tag', 's1', 'sv', 'kaffe', null)).toBe(
      'kaffe-2',
    );
    expect(
      await resolveBlogSlug(db, {
        kind: 'post',
        storeId: 's1',
        locale: 'sv',
        title: 'Hej',
      }),
    ).toBe('hej-2');
  });
});
