import {
  buildEmbedUrl,
  RTE_CONTENT_UPLOAD_FOLDER,
  rteMediaClass,
  RTE_FIGURE_CLASS,
  RTE_IMG_CLASS,
  RTE_VIDEO_CLASS,
} from '@multi-stores/core/rich-content';
import {
  type CreatorHtmlOptions,
  productDescriptionMedia,
  sanitizeCreatorHtml,
} from './creator-html';

// M176: the stored-markup contract of the rich-text editor. Every node the
// editor emits must survive the sanitizer of a media field and be stable
// when sanitized again; every field that is rendered raw on the storefront
// must never keep an iframe or a video. Fixtures are synthetic.

const FULL: CreatorHtmlOptions = { media: 'full' };
const IMAGES: CreatorHtmlOptions = { media: 'images' };
const POSTER =
  '/uploads/video-posters/0f8b2c4e-1a2b-4c3d-8e9f-a0b1c2d3e4f5.webp';
const IMG_SRC = `/uploads/${RTE_CONTENT_UPLOAD_FOLDER}/3d1f0c52-7a6b-4e0d-9c1a-5b2e8f7a6c4d.webp`;
const VIDEO_SRC = `/uploads/${RTE_CONTENT_UPLOAD_FOLDER}/9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d.mp4`;
const YT = buildEmbedUrl({ kind: 'youtube', id: 'dQw4w9WgXcQ' })!;
const VIMEO = buildEmbedUrl({
  kind: 'vimeo',
  id: '123456789',
  hash: 'abcdef1234',
})!;
/** How the sanitizer writes `&` inside an attribute value. */
const attr = (url: string) => url.replace(/&/g, '&amp;');

/** sanitize(x) === expected, and sanitizing the result again changes nothing. */
function expectStable(
  input: string,
  expected: string,
  opts: CreatorHtmlOptions = FULL,
) {
  const once = sanitizeCreatorHtml(input, opts);
  expect(once).toBe(expected);
  expect(sanitizeCreatorHtml(once, opts)).toBe(once);
}

describe('stored-markup contract round-trip (media: full)', () => {
  const imgClass = rteMediaClass(RTE_IMG_CLASS, { align: 'center', size: 50 });

  it('image with align and size classes', () => {
    expectStable(
      `<img class="${imgClass}" src="${IMG_SRC}" alt="A &amp; B" width="1600" height="900" loading="lazy" decoding="async">`,
      `<img class="${imgClass}" src="${IMG_SRC}" alt="A &amp; B" width="1600" height="900" loading="lazy" decoding="async" />`,
    );
  });

  it('every align and size preset survives as a class', () => {
    for (const align of ['start', 'center', 'end'] as const) {
      for (const size of [25, 50, 75, 100] as const) {
        const cls = rteMediaClass(RTE_IMG_CLASS, { align, size });
        const html = `<img class="${cls}" src="${IMG_SRC}" alt="" width="10" height="10" loading="lazy" decoding="async" />`;
        expectStable(html, html);
      }
    }
  });

  it('image without a size class keeps its attribute size (R5: no preset is added)', () => {
    const html =
      '<p>x<img src="/uploads/imports/x.webp" alt="" width="150" height="150" />x</p>';
    expectStable(html, html);
    expect(sanitizeCreatorHtml(html, FULL)).not.toContain('rte-size-');
  });

  it('captioned image (figure + figcaption)', () => {
    const figClass = rteMediaClass(RTE_FIGURE_CLASS, {
      align: 'end',
      size: 75,
    });
    const html =
      `<figure class="${figClass}"><img class="${RTE_IMG_CLASS}" src="${IMG_SRC}" alt="x" width="800" height="600" loading="lazy" decoding="async" />` +
      '<figcaption>x <strong>y</strong></figcaption></figure>';
    expectStable(html, html);
  });

  it('linked image', () => {
    const html = `<a href="https://example.test/x" target="_blank" rel="noopener noreferrer"><img class="${RTE_IMG_CLASS}" src="${IMG_SRC}" alt="x" width="300" height="225" loading="lazy" decoding="async" /></a>`;
    expectStable(html, html);
  });

  it('YouTube embed with a poster', () => {
    const html = `<iframe src="${YT}" width="560" height="315" title="x" loading="lazy" allowfullscreen data-poster="${POSTER}"></iframe>`;
    expectStable(html, html);
  });

  it('Vimeo embed keeps the privacy hash and dnt (R4)', () => {
    const html = `<iframe src="${attr(VIMEO)}" width="560" height="315" title="x" loading="lazy" allowfullscreen></iframe>`;
    expect(VIMEO).toBe(
      'https://player.vimeo.com/video/123456789?h=abcdef1234&dnt=1',
    );
    expectStable(html, html);
    // Unescaped ampersand in the source view gives the same stored value.
    expectStable(html.replace('&amp;', '&'), html);
  });

  it('uploaded video', () => {
    const html = `<video class="${RTE_VIDEO_CLASS}" src="${VIDEO_SRC}" controls preload="metadata" playsinline poster="${POSTER}" width="1280" height="720"></video>`;
    expectStable(html, html);
  });

  it('embed and video nested in blocks (paragraph, figure, table cell, list)', () => {
    const iframe = `<iframe src="${YT}" width="560" height="315" allowfullscreen></iframe>`;
    const html =
      `<p>${iframe}</p><figure>${iframe}<figcaption>x</figcaption></figure>` +
      `<table><tbody><tr><td>${iframe}</td></tr></tbody></table><ul><li>${iframe}</li></ul>`;
    expectStable(html, html);
  });

  it('table output is stable (cell paragraphs, spans, header row)', () => {
    const table =
      '<table><tbody><tr><th colspan="1" rowspan="1"><p>x</p></th><th colspan="2" rowspan="1"><p>x</p></th></tr>' +
      '<tr><td colspan="1" rowspan="2"><p>x</p></td><td colspan="1" rowspan="1"><p><img src="/uploads/imports/x.webp" alt="x" width="64" height="64" /></p></td></tr></tbody></table>';
    expectStable(table, table);
    // What the Table node would add is stripped once and then stays gone.
    expectStable(
      '<table style="min-width: 50px"><colgroup><col style="min-width: 25px"><col></colgroup><tbody><tr><td colwidth="120"><p>x</p></td></tr></tbody></table>',
      '<table><tbody><tr><td><p>x</p></td></tr></tbody></table>',
    );
  });

  it('imported shapes are unchanged', () => {
    const shapes = [
      '<h2>x</h2><p>x <strong>x</strong> <a href="https://host.test/x">x</a></p><p><a href="https://host.test/x.jpg"><img src="/uploads/imports/x.webp" alt="x" width="300" height="225" /></a></p><ul><li>x</li><li>x</li></ul>',
      '<div><h4>x</h4><table><thead><tr><th>x</th><th>x</th></tr></thead><tbody><tr><td>x</td><td><img src="/uploads/imports/x.webp" alt="x" width="64" height="64" /></td></tr></tbody></table></div><hr /><h5>x</h5><blockquote><p>x</p></blockquote>',
      '<p>x<img src="/uploads/imports/x.webp" alt="" width="150" height="150" />x<br />x <span>x</span></p><h6>x</h6><ol><li><em>x</em></li></ol>',
    ];
    for (const html of shapes) {
      expectStable(html, html);
      expectStable(html, html, IMAGES);
      expectStable(html, html, {});
    }
  });
});

describe('normalisation (media: full)', () => {
  it('youtube.com/embed becomes youtube-nocookie, extra query dropped', () => {
    expectStable(
      '<iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ?start=30&amp;si=abc"></iframe>',
      `<iframe src="${YT}"></iframe>`,
    );
    expectStable(
      '<iframe src="https://youtube.com/embed/dQw4w9WgXcQ"></iframe>',
      `<iframe src="${YT}"></iframe>`,
    );
  });

  it('an http or protocol-relative embed is stored as the https canonical URL', () => {
    for (const src of [
      'http://www.youtube.com/embed/dQw4w9WgXcQ',
      '//www.youtube.com/embed/dQw4w9WgXcQ',
    ]) {
      expectStable(
        `<iframe src="${src}"></iframe>`,
        `<iframe src="${YT}"></iframe>`,
      );
    }
  });

  it('a Vimeo page URL with a hash becomes the player URL', () => {
    expectStable(
      '<iframe src="https://vimeo.com/123456789/abcdef1234"></iframe>',
      `<iframe src="${attr(VIMEO)}"></iframe>`,
    );
  });

  it('an absolute upload URL of our API host becomes relative (src, poster, href)', () => {
    expectStable(
      `<p><img src="http://localhost:3001${IMG_SRC}" alt="x"><a href="http://localhost:3001/uploads/general/x.pdf">x</a></p>` +
        `<video src="http://localhost:3001${VIDEO_SRC}" poster="http://localhost:3001${POSTER}" controls></video>`,
      `<p><img src="${IMG_SRC}" alt="x" /><a href="/uploads/general/x.pdf">x</a></p>` +
        `<video src="${VIDEO_SRC}" poster="${POSTER}" controls></video>`,
    );
    const saved = process.env.PUBLIC_API_URL;
    process.env.PUBLIC_API_URL = 'https://api.host.test';
    try {
      expectStable(
        `<img src="https://api.host.test${IMG_SRC}">`,
        `<img src="${IMG_SRC}" />`,
        IMAGES,
      );
    } finally {
      if (saved === undefined) delete process.env.PUBLIC_API_URL;
      else process.env.PUBLIC_API_URL = saved;
    }
  });

  it('a foreign host with an /uploads/ path is left alone (hotlinks stay)', () => {
    const html = '<img src="https://other.test/uploads/content/x.webp" />';
    expectStable(html, html);
  });

  it('boolean attributes are written bare whatever value they came with', () => {
    expectStable(
      `<iframe src="${YT}" allowfullscreen="true"></iframe>`,
      `<iframe src="${YT}" allowfullscreen></iframe>`,
    );
    expectStable(
      `<video src="${VIDEO_SRC}" controls="controls" playsinline="1"></video>`,
      `<video src="${VIDEO_SRC}" controls playsinline></video>`,
    );
  });
});

describe('stays forbidden (media: full)', () => {
  const s = (html: string) => sanitizeCreatorHtml(html, FULL);

  it('data: and javascript: URLs', () => {
    expect(s('<img src="data:image/png;base64,AAAA">')).toBeNull();
    expect(s('<img src="javascript:alert(1)">')).toBeNull();
    expect(
      s(`<video src="data:video/mp4;base64,AAAA" controls></video>`),
    ).toBeNull();
    expect(
      s(`<video src="${VIDEO_SRC}" poster="javascript:alert(1)"></video>`),
    ).toBe(`<video src="${VIDEO_SRC}"></video>`);
    expect(s('<iframe src="javascript:alert(1)"></iframe>')).toBeNull();
    expect(s('<iframe src="data:text/html,x"></iframe>')).toBeNull();
  });

  it('srcset and sizes', () => {
    expect(
      s(`<img src="${IMG_SRC}" srcset="https://evil.test/x 2x" sizes="100vw">`),
    ).toBe(`<img src="${IMG_SRC}" />`);
  });

  it('any data-* attribute other than a valid iframe data-poster', () => {
    expect(
      s(`<img src="${IMG_SRC}" data-poster="${POSTER}" data-id="1">`),
    ).toBe(`<img src="${IMG_SRC}" />`);
    expect(s(`<p data-poster="${POSTER}" data-x="1">x</p>`)).toBe('<p>x</p>');
    expect(
      s(`<video src="${VIDEO_SRC}" data-poster="${POSTER}"></video>`),
    ).toBe(`<video src="${VIDEO_SRC}"></video>`);
    expect(s(`<iframe src="${YT}" data-x="1" data-src="x"></iframe>`)).toBe(
      `<iframe src="${YT}"></iframe>`,
    );
  });

  it.each([
    '/uploads/video-posters/x.webp',
    '/uploads/../etc/passwd',
    '/uploads/video-posters/../../x.webp',
    '/uploads/content/0f8b2c4e-1a2b-4c3d-8e9f-a0b1c2d3e4f5.webp',
    '/uploads/video-posters/0F8B2C4E-1A2B-4C3D-8E9F-A0B1C2D3E4F5.webp',
    '/uploads/video-posters/0f8b2c4e-1a2b-4c3d-8e9f-a0b1c2d3e4f5.png',
    `https://evil.test${POSTER}`,
    `//evil.test${POSTER}`,
    `${POSTER}?x=1`,
    `${POSTER});background:url(https://evil.test/x`,
    'javascript:alert(1)',
    'data:image/png;base64,AAAA',
    '',
  ])('data-poster %p is dropped, the embed stays', (poster) => {
    expect(
      s(
        `<iframe src="${YT}" data-poster="${poster.replace(/"/g, '&quot;')}"></iframe>`,
      ),
    ).toBe(`<iframe src="${YT}"></iframe>`);
  });

  it('autoplay, loop and muted on a video', () => {
    expect(
      s(`<video src="${VIDEO_SRC}" controls autoplay loop muted></video>`),
    ).toBe(`<video src="${VIDEO_SRC}" controls></video>`);
    expect(
      s(`<video src="${VIDEO_SRC}" AUTOPLAY="" Loop="1" MUTED></video>`),
    ).toBe(`<video src="${VIDEO_SRC}"></video>`);
    expect(s(`<video src="${VIDEO_SRC}" preload="evil"></video>`)).toBe(
      `<video src="${VIDEO_SRC}"></video>`,
    );
  });

  it('iframe allow, sandbox, srcdoc, name and frameborder', () => {
    expect(
      s(
        `<iframe src="${YT}" allow="autoplay; camera" sandbox="allow-scripts" srcdoc="x" name="n" frameborder="0" style="position:fixed"></iframe>`,
      ),
    ).toBe(`<iframe src="${YT}"></iframe>`);
  });

  it('autoplay smuggled through the embed URL is dropped', () => {
    expect(
      s(
        '<iframe src="https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1&amp;mute=1"></iframe>',
      ),
    ).toBe(`<iframe src="${YT}"></iframe>`);
    expect(
      s(
        '<iframe src="https://player.vimeo.com/video/123456789?autoplay=1&amp;h=abcdef1234"></iframe>',
      ),
    ).toBe(`<iframe src="${attr(VIMEO)}"></iframe>`);
  });

  it.each([
    'https://evil.test/embed/dQw4w9WgXcQ',
    'https://www.youtube.com.evil.test/embed/dQw4w9WgXcQ',
    'https://evil.test/?https://www.youtube.com/embed/dQw4w9WgXcQ',
    'https://www.youtube.com@evil.test/embed/dQw4w9WgXcQ',
    'https://www.youtube.com/embed/videoseries?list=PLx',
    'https://www.youtube.com/embed/short',
    'https://www.dailymotion.com/embed/video/x1',
    'https://www.google.com/maps/embed?pb=x',
    '/uploads/content/x.html',
  ])('iframe src %p is dropped with its iframe', (src) => {
    expect(s(`<p>x</p><iframe src="${src}">fallback</iframe>`)).toBe(
      '<p>x</p>',
    );
  });

  it('styles beyond the four allowed ones (width, float, margin)', () => {
    expect(
      s(
        `<img src="${IMG_SRC}" style="width: 50%; float: right; margin: 0 auto; text-align: center">`,
      ),
    ).toBe(`<img src="${IMG_SRC}" style="text-align:center" />`);
  });

  it('script, handlers, object and embed', () => {
    expect(
      s(
        `<img src="${IMG_SRC}" onerror="alert(1)" onload="x()"><script>alert(1)</script><object data="x"></object><embed src="x">`,
      ),
    ).toBe(`<img src="${IMG_SRC}" />`);
    expect(s(`<video src="${VIDEO_SRC}" onplay="x()"></video>`)).toBe(
      `<video src="${VIDEO_SRC}"></video>`,
    );
  });

  it('non-numeric sizes on an embed or a video', () => {
    expect(s(`<iframe src="${YT}" width="100%" height="1e9"></iframe>`)).toBe(
      `<iframe src="${YT}"></iframe>`,
    );
  });
});

describe('uploaded video is own storage only (media: full)', () => {
  const s = (html: string) => sanitizeCreatorHtml(html, FULL);

  it('drops a video whose src is on another host', () => {
    expect(
      s(
        '<p>x</p><video src="https://evil.example/t.mp4" poster="https://evil.example/p.png" controls></video>',
      ),
    ).toBe('<p>x</p>');
    expect(
      s('<video controls><source src="https://evil.example/t.mp4"></video>'),
    ).toBeNull();
  });

  it('drops a foreign poster and keeps the own video', () => {
    expect(
      s(
        `<video src="${VIDEO_SRC}" poster="https://evil.example/p.png" controls></video>`,
      ),
    ).toBe(`<video src="${VIDEO_SRC}" controls></video>`);
  });

  it('refuses traversal in an upload path', () => {
    expect(
      s('<video src="/uploads/../secret.mp4" controls></video>'),
    ).toBeNull();
    expect(
      s(
        `<video src="${VIDEO_SRC}" poster="/uploads/../x.webp" controls></video>`,
      ),
    ).toBe(`<video src="${VIDEO_SRC}" controls></video>`);
  });

  it('keeps an own <source> and drops a foreign one', () => {
    expectStable(
      `<video controls><source src="${VIDEO_SRC}"><source src="https://evil.example/t.webm"></video>`,
      `<video controls><source src="${VIDEO_SRC}" /></video>`,
    );
  });

  it('collapses an own absolute URL before the check', () => {
    expectStable(
      `<video src="http://localhost:3001${VIDEO_SRC}" controls></video>`,
      `<video src="${VIDEO_SRC}" controls></video>`,
    );
  });
});

describe('idempotence of editor shapes (media: full)', () => {
  it('an iframe never keeps fallback content', () => {
    expectStable(
      `<iframe src="${YT}">&lt;b&gt;x</iframe>`,
      `<iframe src="${YT}"></iframe>`,
    );
    expectStable(
      `<p>a</p><iframe src="${YT}"><b>x</b> text</iframe><p>b</p>`,
      `<p>a</p><iframe src="${YT}"></iframe><p>b</p>`,
    );
  });

  it('table footer survives', () => {
    const html =
      '<table><thead><tr><th>H</th></tr></thead><tbody><tr><td>a</td></tr></tbody><tfoot><tr><td>f</td></tr></tfoot></table>';
    expectStable(html, html);
  });

  it('numbered list keeps start and type, and only valid values', () => {
    expectStable(
      '<ol start="3" type="a"><li><p>three</p></li></ol>',
      '<ol start="3" type="a"><li><p>three</p></li></ol>',
    );
    expectStable(
      '<ol start="x" type="javascript"><li>one</li></ol>',
      '<ol><li>one</li></ol>',
    );
  });
});

describe('fields rendered raw never keep an embed or a video (R1)', () => {
  const embed = `<iframe src="${YT}" width="560" height="315" allowfullscreen data-poster="${POSTER}">fallback</iframe>`;
  const video = `<video class="${RTE_VIDEO_CLASS}" src="${VIDEO_SRC}" controls><source src="/v.mp4">fallback</video>`;
  const text = '<p>x</p>';

  it.each<[string, CreatorHtmlOptions | undefined]>([
    ['default (no options)', undefined],
    ['media none', { media: 'none' }],
    ['media images (provider description)', IMAGES],
    ['linkRefs (static pages)', { linkRefs: true }],
    ['linkRefs + images', { linkRefs: true, media: 'images' }],
  ])('%s drops iframe, video and source with their content', (_n, opts) => {
    const out = sanitizeCreatorHtml(text + embed + video, opts);
    expect(out).toBe(text);
    expect(sanitizeCreatorHtml(out, opts)).toBe(out);
  });

  it('they still keep images, as before', () => {
    const img = `<img class="${RTE_IMG_CLASS}" src="${IMG_SRC}" alt="x" width="10" height="10" loading="lazy" decoding="async" />`;
    expect(sanitizeCreatorHtml(img)).toBe(img);
    expect(sanitizeCreatorHtml(img, IMAGES)).toBe(img);
  });

  it('default profile keeps an absolute upload URL (a raw render site cannot resolve a relative one)', () => {
    const html = `<img src="http://localhost:3001${IMG_SRC}" />`;
    expect(sanitizeCreatorHtml(html)).toBe(html);
    expect(sanitizeCreatorHtml(html, IMAGES)).toBe(`<img src="${IMG_SRC}" />`);
  });
});

describe('link-ref profile shares the media transforms (R3)', () => {
  const REF = 'product:0f8b2c4e-1a2b-4c3d-8e9f-a0b1c2d3e4f5';
  const BOTH: CreatorHtmlOptions = { linkRefs: true, media: 'full' };

  it('linkRefs + full: the iframe rules still apply', () => {
    expect(
      sanitizeCreatorHtml(
        `<a href="${REF}">x</a><iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ" data-poster="/uploads/../x.webp" allow="autoplay"></iframe>`,
        BOTH,
      ),
    ).toBe(`<a href="${REF}">x</a><iframe src="${YT}"></iframe>`);
    expect(
      sanitizeCreatorHtml(
        `<iframe src="${YT}" data-poster="${POSTER}"></iframe>`,
        BOTH,
      ),
    ).toBe(`<iframe src="${YT}" data-poster="${POSTER}"></iframe>`);
    expect(
      sanitizeCreatorHtml('<iframe src="https://evil.test/x"></iframe>', BOTH),
    ).toBeNull();
  });

  it('linkRefs + full: video rules still apply', () => {
    expect(
      sanitizeCreatorHtml(
        `<video src="${VIDEO_SRC}" autoplay muted loop controls></video>`,
        BOTH,
      ),
    ).toBe(`<video src="${VIDEO_SRC}" controls></video>`);
  });

  it('linkRefs alone: a data-poster never survives unchecked (iframe is gone)', () => {
    expect(
      sanitizeCreatorHtml(
        `<p>x</p><iframe src="${YT}" data-poster="/uploads/../x"></iframe>`,
        { linkRefs: true },
      ),
    ).toBe('<p>x</p>');
  });

  it('the product: scheme stays limited to the linkRefs profile', () => {
    expect(sanitizeCreatorHtml(`<a href="${REF}">x</a>`, FULL)).toBe(
      '<a>x</a>',
    );
    expect(
      sanitizeCreatorHtml(
        `<img src="${REF}"><iframe src="${REF}"></iframe>`,
        BOTH,
      ),
    ).toBeNull();
  });

  it('link normalisation is the same in every profile', () => {
    for (const opts of [FULL, IMAGES, BOTH, { linkRefs: true }, {}]) {
      expect(
        sanitizeCreatorHtml('<a href="/p" target="_blank">x</a>', opts),
      ).toBe('<a href="/p" target="_blank" rel="noopener noreferrer">x</a>');
    }
  });
});

describe('productDescriptionMedia', () => {
  it('provider products get images only, everything else the full profile', () => {
    expect(
      productDescriptionMedia({ provider_id: 'p', creator_id: null }),
    ).toBe('images');
    expect(
      productDescriptionMedia({ provider_id: null, creator_id: 'c' }),
    ).toBe('full');
    expect(productDescriptionMedia({ provider_id: 'p', creator_id: 'c' })).toBe(
      'full',
    );
    expect(productDescriptionMedia({})).toBe('full');
  });
});
