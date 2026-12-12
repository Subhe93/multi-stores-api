import {
  sanitizeBlogHtml,
  sanitizeCreatorHtml,
} from '../../common/html/creator-html';
import {
  autoExcerpt,
  blogBodyText,
  blogProductRefs,
  firstImageUrl,
  imagesWithoutAlt,
  readingMinutes,
} from './blog-html';

const P1 = '0a0b0c0d-1111-4222-8333-444455556666';
const P2 = '1a0b0c0d-1111-4222-8333-444455556666';
const EMBED = `<figure class="ms-product-embed"><a href="product:${P1}">Necklace</a></figure>`;

describe('sanitizeBlogHtml (M184 D7)', () => {
  it('keeps the product embed figure exactly (§9.4 markup)', () => {
    expect(sanitizeBlogHtml(EMBED)).toBe(EMBED);
  });

  it('keeps inline product links and drops a malformed product: href', () => {
    const out = sanitizeBlogHtml(
      `<p><a href="product:${P2}">x</a> <a href="product:javascript:alert(1)">y</a></p>`,
    );
    expect(out).toContain(`href="product:${P2}"`);
    expect(out).not.toContain('javascript');
  });

  it('drops script, on* handlers, javascript: URLs and foreign iframes', () => {
    const out = sanitizeBlogHtml(
      '<p onclick="x()">a</p><script>alert(1)</script>' +
        '<a href="javascript:alert(1)">b</a>' +
        '<iframe src="https://evil.example/x"></iframe>',
    );
    expect(out).not.toMatch(/script|onclick|javascript|evil/);
    expect(out).toContain('<p>a</p>');
  });

  it('keeps a YouTube embed and an uploaded video (full media profile)', () => {
    const out = sanitizeBlogHtml(
      '<iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ"></iframe>' +
        '<video controls src="/uploads/content/v.mp4"></video>',
    );
    expect(out).toContain('<iframe');
    expect(out).toContain('<video');
  });

  it('turns h1 into h2 (the post title is the page h1)', () => {
    expect(sanitizeBlogHtml('<h1>Title</h1><p>x</p>')).toBe(
      '<h2>Title</h2><p>x</p>',
    );
  });

  it('is idempotent and gives "" for empty input', () => {
    const once = sanitizeBlogHtml(
      `<h1>A</h1><p style="color: red; position: fixed">b</p>${EMBED}<img src="/uploads/content/a.webp" alt="x">`,
    );
    expect(sanitizeBlogHtml(once)).toBe(once);
    expect(sanitizeBlogHtml('')).toBe('');
    expect(sanitizeBlogHtml('   ')).toBe('');
    expect(sanitizeBlogHtml(null)).toBe('');
    expect(sanitizeBlogHtml('<script>x</script>')).toBe('');
  });

  it('does not pollute the cached legacy static-page profile (h1 stays there)', () => {
    sanitizeBlogHtml('<h1>Blog</h1>');
    expect(
      sanitizeCreatorHtml('<h1>Page</h1>', { media: 'full', linkRefs: true }),
    ).toBe('<h1>Page</h1>');
    sanitizeBlogHtml('<h1>Blog again</h1>');
    expect(
      sanitizeCreatorHtml('<h1>Page</h1>', { media: 'full', linkRefs: true }),
    ).toBe('<h1>Page</h1>');
  });
});

describe('blog-html helpers', () => {
  it('blogProductRefs: distinct lower-case ids in document order', () => {
    const html = sanitizeBlogHtml(
      `${EMBED}<p><a href="product:${P2.toUpperCase()}">b</a><a href="product:${P1}">again</a><a href="/x">no</a></p>`,
    );
    expect(blogProductRefs(html)).toEqual([P1, P2]);
    expect(blogProductRefs('')).toEqual([]);
  });

  it('readingMinutes: min 1, 200 words a minute, Arabic counts words', () => {
    expect(readingMinutes('')).toBe(1);
    expect(readingMinutes('<p>one two</p>')).toBe(1);
    const words = (n: number) =>
      Array.from({ length: n }, () => 'ord').join(' ');
    expect(readingMinutes(`<p>${words(200)}</p>`)).toBe(1);
    expect(readingMinutes(`<p>${words(401)}</p>`)).toBe(3);
    const arabic = Array.from({ length: 250 }, () => 'كلمة').join(' ');
    expect(readingMinutes(`<p>${arabic}</p>`)).toBe(2);
  });

  it('autoExcerpt: 55 words + ellipsis, embeds / media / tables removed', () => {
    const words = Array.from({ length: 60 }, (_, i) => `w${i}`).join(' ');
    const html = `${EMBED}<p>${words}</p><table><tr><td>cell</td></tr></table><iframe src="https://www.youtube-nocookie.com/embed/x"></iframe>`;
    const out = autoExcerpt(html);
    expect(out.startsWith('w0 w1')).toBe(true);
    expect(out.endsWith('w54…')).toBe(true);
    expect(out).not.toMatch(/Necklace|cell/);
  });

  it('autoExcerpt: short body unchanged, entities decoded, "" when empty', () => {
    expect(autoExcerpt('<p>Fish &amp; chips</p>')).toBe('Fish & chips');
    expect(autoExcerpt('')).toBe('');
    expect(autoExcerpt(EMBED)).toBe('');
  });

  it('autoExcerpt: at most 500 characters', () => {
    const long = Array.from({ length: 55 }, () => 'x'.repeat(20)).join(' ');
    const out = autoExcerpt(`<p>${long}</p>`);
    expect([...out].length).toBeLessThanOrEqual(500);
    expect(out.endsWith('…')).toBe(true);
  });

  it('imagesWithoutAlt and firstImageUrl', () => {
    const html =
      '<img src="/uploads/a.webp" alt="A"><img src="/uploads/b.webp"><img src="/uploads/c.webp" alt=" ">';
    expect(imagesWithoutAlt(html)).toBe(2);
    expect(firstImageUrl(html)).toBe('/uploads/a.webp');
    expect(firstImageUrl('<p>x</p>')).toBeNull();
  });

  it('blogBodyText strips tags and collapses whitespace', () => {
    expect(blogBodyText('<h2>A</h2>\n<p>b   c</p>')).toBe('A b c');
  });
});
