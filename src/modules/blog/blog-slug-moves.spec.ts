import {
  blogAuthorPath,
  blogCategoryPath,
  blogIndexPath,
  blogPostPath,
  blogSlugMoves,
  blogTagPath,
} from '../../common/slug/slug-moves';

const strip = (m: { from: string; to: string }[]) =>
  m.map((x) => `${x.from} -> ${x.to}`);

describe('blog paths and blogSlugMoves (M184 §3.3, §9.4)', () => {
  it('path builders (encoded, optional locale prefix)', () => {
    expect(blogIndexPath()).toBe('/blog');
    expect(blogIndexPath('AR')).toBe('/ar/blog');
    expect(blogPostPath('hej')).toBe('/blog/hej');
    expect(blogPostPath('مرحبا', 'ar')).toBe(
      '/ar/blog/%d9%85%d8%b1%d8%ad%d8%a8%d8%a7',
    );
    expect(blogCategoryPath('stil', 'en')).toBe('/en/blog/category/stil');
    expect(blogTagPath('kaffe')).toBe('/blog/tag/kaffe');
    expect(blogAuthorPath('anna')).toBe('/blog/author/anna');
    expect(blogAuthorPath('åsa', 'en')).toBe('/en/blog/author/%c3%a5sa');
  });

  it('author slug change (M186): one slug moves in every public locale', () => {
    const moves = blogSlugMoves({
      primaryLocale: 'sv',
      kind: 'author',
      before: [
        { locale: 'sv', slug: 'anna' },
        { locale: 'en', slug: 'anna' },
      ],
      after: [
        { locale: 'sv', slug: 'anna-berg' },
        { locale: 'en', slug: 'anna-berg' },
      ],
    });
    expect(strip(moves)).toEqual([
      '/blog/author/anna -> /blog/author/anna-berg',
      '/en/blog/author/anna -> /en/blog/author/anna-berg',
    ]);
  });

  it('slug change in the primary and a secondary locale', () => {
    const moves = blogSlugMoves({
      primaryLocale: 'sv',
      kind: 'post',
      before: [
        { locale: 'sv', slug: 'gammal' },
        { locale: 'en', slug: 'old' },
      ],
      after: [
        { locale: 'sv', slug: 'ny' },
        { locale: 'en', slug: 'new' },
      ],
    });
    expect(strip(moves)).toEqual([
      '/blog/gammal -> /blog/ny',
      '/en/blog/old -> /en/blog/new',
      '/blog/old -> /blog/ny',
    ]);
  });

  it('a removed or hidden locale goes to the primary URL', () => {
    const moves = blogSlugMoves({
      primaryLocale: 'sv',
      kind: 'post',
      before: [
        { locale: 'sv', slug: 'inlagg' },
        { locale: 'ar', slug: 'maqal' },
      ],
      after: [{ locale: 'sv', slug: 'inlagg' }],
    });
    expect(strip(moves)).toEqual([
      '/ar/blog/maqal -> /blog/inlagg',
      '/blog/maqal -> /blog/inlagg',
    ]);
  });

  it('unchanged translations and slugs another locale still uses do not move', () => {
    expect(
      blogSlugMoves({
        primaryLocale: 'sv',
        kind: 'tag',
        before: [
          { locale: 'sv', slug: 'kaffe' },
          { locale: 'en', slug: 'kaffe' },
        ],
        after: [{ locale: 'sv', slug: 'kaffe' }],
      }).map((m) => m.from),
    ).toEqual(['/en/blog/tag/kaffe']);
    expect(
      blogSlugMoves({
        primaryLocale: 'sv',
        kind: 'category',
        before: [{ locale: 'sv', slug: 'a' }],
        after: [{ locale: 'sv', slug: 'a' }],
      }),
    ).toEqual([]);
  });

  it('no public translation left: no moves (removal redirects are separate)', () => {
    expect(
      blogSlugMoves({
        primaryLocale: 'sv',
        kind: 'post',
        before: [{ locale: 'sv', slug: 'a' }],
        after: [],
      }),
    ).toEqual([]);
  });

  it('without the primary locale the first public translation is the fallback', () => {
    const moves = blogSlugMoves({
      primaryLocale: 'sv',
      kind: 'category',
      before: [
        { locale: 'en', slug: 'old' },
        { locale: 'ar', slug: 'x' },
      ],
      after: [{ locale: 'en', slug: 'new' }],
    });
    expect(strip(moves)).toEqual([
      '/en/blog/category/old -> /en/blog/category/new',
      '/blog/category/old -> /en/blog/category/new',
      '/ar/blog/category/x -> /en/blog/category/new',
      '/blog/category/x -> /en/blog/category/new',
    ]);
  });
});
