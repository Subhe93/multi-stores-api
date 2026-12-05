import {
  filterPublishedContentSections,
  MAX_PRODUCT_CONTENT_SECTIONS,
  PRODUCT_CONTENT_SLOT_KEY,
  productContentListError,
  productContentSectionError,
  sanitizeContentHeadings,
  sanitizeContentSection,
  slotSectionError,
} from './product-content.rules';
import { PRODUCT_LAYOUT_BLOCK_KEYS, requiresProductLayoutApp } from './section-tree';

// Rules of per-product page content (M180): allow-list, root only, cap,
// slot placement, heading sanitizing and the public snapshot filter.

describe('productContentSectionError', () => {
  it('accepts an allowed key at the root under the cap', () => {
    expect(
      productContentSectionError({ section_key: 'rich-text', parent_id: null, currentCount: 0 }),
    ).toBeNull();
    expect(
      productContentSectionError({
        section_key: 'faq-list',
        currentCount: MAX_PRODUCT_CONTENT_SECTIONS - 1,
      }),
    ).toBeNull();
  });

  it.each([
    'hero-banner',
    'layout-columns',
    'embed-code',
    'featured-products',
    'product-page',
    'layout-row',
    'header-bar',
    PRODUCT_CONTENT_SLOT_KEY,
    'not-a-section',
    '',
  ])('refuses the excluded or unknown key %p', (key) => {
    expect(
      productContentSectionError({ section_key: key, parent_id: null, currentCount: 0 })?.code,
    ).toBe('PRODUCT_CONTENT_SECTION_NOT_ALLOWED');
  });

  it('refuses a missing key', () => {
    expect(productContentSectionError({ section_key: null, currentCount: 0 })?.code).toBe(
      'PRODUCT_CONTENT_SECTION_NOT_ALLOWED',
    );
  });

  it('refuses a parent, even for an allowed key', () => {
    expect(
      productContentSectionError({ section_key: 'rich-text', parent_id: 'row1', currentCount: 0 })
        ?.code,
    ).toBe('PRODUCT_CONTENT_SECTION_NOT_ALLOWED');
  });

  it('refuses once the cap is reached', () => {
    expect(
      productContentSectionError({
        section_key: 'rich-text',
        parent_id: null,
        currentCount: MAX_PRODUCT_CONTENT_SECTIONS,
      })?.code,
    ).toBe('PRODUCT_CONTENT_TOO_MANY_SECTIONS');
  });
});

describe('productContentListError', () => {
  const row = (id: string, section_key = 'rich-text', parent_id: string | null = null) => ({
    id,
    section_key,
    parent_id,
  });

  it('accepts a full list of allowed root rows', () => {
    const rows = Array.from({ length: MAX_PRODUCT_CONTENT_SECTIONS }, (_, i) => row(`s${i}`));
    expect(productContentListError(rows)).toBeNull();
    expect(productContentListError([])).toBeNull();
  });

  it('names the first offending row', () => {
    expect(productContentListError([row('a'), row('b', 'hero-banner'), row('c', 'embed-code')])).toMatchObject({
      code: 'PRODUCT_CONTENT_SECTION_NOT_ALLOWED',
      section_id: 'b',
    });
    expect(productContentListError([row('a'), row('b', 'rich-text', 'a')])).toMatchObject({
      code: 'PRODUCT_CONTENT_SECTION_NOT_ALLOWED',
      section_id: 'b',
    });
  });

  it('refuses one row past the cap', () => {
    const rows = Array.from({ length: MAX_PRODUCT_CONTENT_SECTIONS + 1 }, (_, i) => row(`s${i}`));
    expect(productContentListError(rows)?.code).toBe('PRODUCT_CONTENT_TOO_MANY_SECTIONS');
  });
});

describe('slotSectionError', () => {
  it('accepts the first slot at the root of the product template', () => {
    expect(slotSectionError({ pageType: 'PRODUCT_TEMPLATE', parent_id: null, slotCount: 0 })).toBeNull();
  });

  it.each(['HOME', 'STATIC', 'LANDING', 'HEADER', 'FOOTER', 'CATALOG_TEMPLATE', 'COLLECTION_TEMPLATE', 'PRODUCT_CONTENT', null, undefined])(
    'refuses the slot on page type %p',
    (pageType) => {
      expect(slotSectionError({ pageType, parent_id: null, slotCount: 0 })?.code).toBe(
        'PRODUCT_CONTENT_SLOT_NOT_ALLOWED',
      );
    },
  );

  it('refuses a nested slot', () => {
    expect(
      slotSectionError({ pageType: 'PRODUCT_TEMPLATE', parent_id: 'col1', slotCount: 0 })?.code,
    ).toBe('PRODUCT_CONTENT_SLOT_NOT_ALLOWED');
  });

  it('refuses a second slot', () => {
    expect(
      slotSectionError({ pageType: 'PRODUCT_TEMPLATE', parent_id: null, slotCount: 1 })?.code,
    ).toBe('PRODUCT_CONTENT_SLOT_NOT_ALLOWED');
  });

  it('the slot key needs no product_layout app', () => {
    expect(PRODUCT_LAYOUT_BLOCK_KEYS).not.toContain(PRODUCT_CONTENT_SLOT_KEY);
    expect(requiresProductLayoutApp(PRODUCT_CONTENT_SLOT_KEY)).toBe(false);
  });
});

describe('heading sanitizing', () => {
  it('turns heading_level h1 into h2 and keeps other levels', () => {
    expect(sanitizeContentHeadings({ heading_level: 'h1', columns: 3 })).toEqual({
      heading_level: 'h2',
      columns: 3,
    });
    expect(sanitizeContentHeadings({ heading_level: 'H1 ' })).toEqual({ heading_level: 'h2' });
    expect(sanitizeContentHeadings({ heading_level: 'h3' })).toEqual({ heading_level: 'h3' });
  });

  it('turns a block level h1 into h2 at any depth', () => {
    expect(
      sanitizeContentHeadings({
        blocks: [
          { type: 'heading', level: 'h1', text: 'A' },
          { type: 'heading', level: 'h3', text: 'B' },
          { type: 'group', items: [{ level: 'h1' }] },
        ],
      }),
    ).toEqual({
      blocks: [
        { type: 'heading', level: 'h2', text: 'A' },
        { type: 'heading', level: 'h3', text: 'B' },
        { type: 'group', items: [{ level: 'h2' }] },
      ],
    });
  });

  it('covers the other tag choices and leaves plain text alone', () => {
    expect(
      sanitizeContentHeadings({
        subheading_tag: 'h1',
        eyebrow_tag: 'h1',
        title_level: 'h1',
        heading: 'h1',
        text: 'h1',
        level: 1,
      }),
    ).toEqual({
      subheading_tag: 'h2',
      eyebrow_tag: 'h2',
      title_level: 'h2',
      heading: 'h1',
      text: 'h1',
      level: 1,
    });
  });

  it('does not change its input', () => {
    const input = { heading_level: 'h1', blocks: [{ level: 'h1' }] };
    sanitizeContentHeadings(input);
    expect(input).toEqual({ heading_level: 'h1', blocks: [{ level: 'h1' }] });
  });

  it('sanitizeContentSection covers settings and every translation', () => {
    const out = sanitizeContentSection({
      id: 's1',
      section_key: 'rich-text',
      settings: { heading_level: 'h1' },
      translations: [
        { locale: 'en', content: { heading: 'Hi', blocks: [{ level: 'h1' }] } },
        { locale: 'sv', content: { heading_level: 'h1' } },
      ],
    });
    expect(out).toEqual({
      id: 's1',
      section_key: 'rich-text',
      settings: { heading_level: 'h2' },
      translations: [
        { locale: 'en', content: { heading: 'Hi', blocks: [{ level: 'h2' }] } },
        { locale: 'sv', content: { heading_level: 'h2' } },
      ],
    });
  });

  it('sanitizeContentSection keeps absent fields absent', () => {
    expect(sanitizeContentSection({ is_hidden: true } as { is_hidden: boolean; settings?: unknown })).toEqual({
      is_hidden: true,
    });
  });
});

describe('rich-text HTML sanitizing', () => {
  const UUID = '11111111-1111-4111-8111-111111111111';

  it('turns an h1 inside content.html into an h2, attributes kept', () => {
    expect(
      sanitizeContentHeadings({
        html: '<h1>Second title</h1><p>text</p><H1 class="x" style="text-align:center">Loud</H1>',
      }),
    ).toEqual({
      html: '<h2>Second title</h2><p>text</p><h2 class="x" style="text-align:center">Loud</h2>',
    });
  });

  it('keeps h2 / h3 and ordinary editor markup as they are', () => {
    const html =
      '<h2>Title</h2><h3>Sub</h3><p>One <strong>two</strong> <em>three</em></p>' +
      '<ul><li>a</li></ul><img src="https://cdn.example.com/a.jpg" alt="a" />';
    expect(sanitizeContentHeadings({ html })).toEqual({ html });
  });

  it('drops scripts, iframes, handlers and javascript: URLs', () => {
    const out = sanitizeContentHeadings({
      html:
        '<p onclick="x()">Hi</p><script>alert(1)</script>' +
        '<iframe src="https://www.youtube.com/embed/abc"></iframe>' +
        '<a href="javascript:alert(1)">bad</a><style>p{}</style>',
    }) as { html: string };
    expect(out.html).toBe('<p>Hi</p><a>bad</a>');
  });

  it('keeps store link references and ordinary links', () => {
    const html =
      `<p><a href="product:${UUID}">p</a><a href="collection:${UUID}">c</a>` +
      `<a href="page:${UUID}#top">g</a><a href="/about">in</a><a href="https://example.com/">out</a></p>`;
    expect(sanitizeContentHeadings({ html })).toEqual({ html });
    expect(
      sanitizeContentHeadings({ html: '<a href="product:javascript:alert(1)">x</a>' }),
    ).toEqual({ html: '<a>x</a>' });
  });

  it('covers *_html keys at any depth and is idempotent', () => {
    const once = sanitizeContentHeadings({
      tabs: [{ body_html: '<h1>A</h1><script>x</script>' }],
      html: '<h1>Tom &amp; Co</h1>',
    });
    expect(once).toEqual({
      tabs: [{ body_html: '<h2>A</h2>' }],
      html: '<h2>Tom &amp; Co</h2>',
    });
    expect(sanitizeContentHeadings(once)).toEqual(once);
  });

  it('leaves plain-text fields and non-string html values alone', () => {
    const input = {
      heading: 'Size & fit <h1>',
      body: 'a < b & c',
      answer: '<h1>not html</h1>',
      html: null,
      items: [{ text: 'x & y' }],
    };
    expect(sanitizeContentHeadings(input)).toEqual(input);
    expect(sanitizeContentHeadings({ html: '' })).toEqual({ html: '' });
  });

  it('sanitizeContentSection and the public filter both clean content.html', () => {
    const section = {
      id: 's1',
      section_key: 'rich-text',
      parent_id: null,
      settings: {},
      translations: [{ locale: 'en', content: { html: '<h1>T</h1><script>x</script><p>b</p>' } }],
    };
    expect(sanitizeContentSection(section).translations[0].content).toEqual({
      html: '<h2>T</h2><p>b</p>',
    });
    // A snapshot frozen before this rule existed is cleaned on every read.
    const [pub] = filterPublishedContentSections({ sections: [section] }, ['en']);
    expect(pub.translations).toEqual([{ locale: 'en', content: { html: '<h2>T</h2><p>b</p>' } }]);
  });
});

describe('filterPublishedContentSections', () => {
  const tr = (locale: string, heading = locale) => ({ locale, content: { heading } });
  const sec = (id: string, section_key: string, extra: Record<string, unknown> = {}) => ({
    id,
    parent_id: null,
    section_key,
    settings: {},
    sort_order: 7,
    translations: [tr('sv'), tr('en'), tr('de')],
    ...extra,
  });

  it('keeps allowed root rows in order, renumbered, with requested and primary locale only', () => {
    const out = filterPublishedContentSections(
      {
        sections: [
          sec('a', 'rich-text', { settings: { heading_level: 'h1' } }),
          sec('b', 'hero-banner'),
          sec('c', 'faq-list', { parent_id: 'a' }),
          sec('d', 'embed-code'),
          sec('e', PRODUCT_CONTENT_SLOT_KEY),
          sec('f', 'image-with-text', {
            translations: [{ locale: 'de', content: { blocks: [{ level: 'h1' }] } }],
          }),
          sec('g', 'spacer', { translations: [] }),
          sec('h', 'video', { is_hidden: true }),
        ],
      },
      ['en', 'sv'],
    );
    expect(out).toEqual([
      {
        id: 'a',
        parent_id: null,
        section_key: 'rich-text',
        settings: { heading_level: 'h2' },
        sort_order: 0,
        translations: [tr('sv'), tr('en')],
      },
      {
        id: 'f',
        parent_id: null,
        section_key: 'image-with-text',
        settings: {},
        sort_order: 1,
        // Neither wanted locale exists: the first row is kept, sanitized.
        translations: [{ locale: 'de', content: { blocks: [{ level: 'h2' }] } }],
      },
      { id: 'g', parent_id: null, section_key: 'spacer', settings: {}, sort_order: 2, translations: [] },
    ]);
  });

  it('matches locales without regard to case and ignores empty ones', () => {
    const out = filterPublishedContentSections({ sections: [sec('a', 'rich-text')] }, ['EN', undefined, '', null]);
    expect(out[0].translations.map((t) => t.locale)).toEqual(['en']);
  });

  it('stops at the cap', () => {
    const sections = Array.from({ length: MAX_PRODUCT_CONTENT_SECTIONS + 5 }, (_, i) => sec(`s${i}`, 'spacer'));
    const out = filterPublishedContentSections({ sections }, ['en']);
    expect(out).toHaveLength(MAX_PRODUCT_CONTENT_SECTIONS);
    expect(out[out.length - 1].sort_order).toBe(MAX_PRODUCT_CONTENT_SECTIONS - 1);
  });

  it.each([null, undefined, 'x', 3, {}, { sections: 'x' }, { sections: [null, 'x', 1] }])(
    'answers no sections for the malformed snapshot %p',
    (snapshot) => {
      expect(filterPublishedContentSections(snapshot, ['en'])).toEqual([]);
    },
  );
});
