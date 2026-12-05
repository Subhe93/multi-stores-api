import 'reflect-metadata';
import { ServiceUnavailableException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { UserRole } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  TranslateHtmlDto,
  TranslationsController,
} from './translations.controller';
import {
  HTML_TRANSLATE_MAX_CHARS,
  HTML_TRANSLATE_MAX_SEGMENTS,
  TranslationsService,
} from './translations.service';
import {
  decodeHtmlEntities,
  escapeHtmlText,
  htmlTagSignature,
  planHtmlTranslation,
} from './html-translate';
import { TranslatableEntity } from './dto/translation.dto';
import { UserThrottlerGuard } from '../../common/guards/user-throttler.guard';
import type { PrismaService } from '../../prisma/prisma.service';

// M176: tag-preserving machine translation. The provider only sees plain
// text; tags and attributes come back byte for byte. Fixtures are synthetic.

const POSTER =
  '/uploads/video-posters/0f8b2c4e-1a2b-4c3d-8e9f-a0b1c2d3e4f5.webp';
const IMG = '/uploads/content/3d1f0c52-7a6b-4e0d-9c1a-5b2e8f7a6c4d.webp';
const VIDEO = '/uploads/content/9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d.mp4';
const YT = 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ';
const VIMEO = 'https://player.vimeo.com/video/123456789?h=abcdef1234&amp;dnt=1';

const RICH =
  '<h2>Alpha beta</h2>' +
  '<p>Gamma <strong>delta</strong> epsilon <a href="https://host.test/x?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">zeta</a>.</p>' +
  `<img class="rte-img rte-align-center rte-size-50" src="${IMG}" alt="Eta theta" width="800" height="600" loading="lazy" decoding="async" />` +
  `<figure class="rte-figure rte-align-end rte-size-75"><img class="rte-img" src="${IMG}" alt="" width="800" height="600" loading="lazy" decoding="async" /><figcaption>Iota kappa</figcaption></figure>` +
  `<iframe src="${YT}" width="560" height="315" title="Lambda" loading="lazy" allowfullscreen data-poster="${POSTER}"></iframe>` +
  `<iframe src="${VIMEO}" width="560" height="315" allowfullscreen></iframe>` +
  `<video class="rte-video" src="${VIDEO}" controls preload="metadata" playsinline poster="${POSTER}" width="1280" height="720"></video>` +
  '<table><tbody><tr><th colspan="2"><p>Mu</p></th></tr><tr><td><p>12</p></td><td><p>Nu xi</p></td></tr></tbody></table>' +
  '<pre><code>keep &lt;this&gt; text</code></pre>';

describe('planHtmlTranslation', () => {
  it('units are the text runs and non-empty alt texts, nothing else', () => {
    const plan = planHtmlTranslation(RICH);
    expect(plan.units).toEqual([
      'Alpha beta',
      'Gamma',
      'delta',
      'epsilon',
      'zeta',
      'Eta theta',
      'Iota kappa',
      'Mu',
      'Nu xi',
    ]);
    expect(plan.chars).toBe(plan.units.join('').length);
    for (const unit of plan.units) {
      expect(unit).not.toMatch(/[<>]|uploads|rte-|https?:/);
    }
  });

  it('an identity render gives the input back', () => {
    expect(planHtmlTranslation(RICH).render((t) => t)).toBe(RICH);
    expect(planHtmlTranslation(RICH).render(() => undefined)).toBe(RICH);
  });

  it('translated text replaces text and alt; every tag and attribute stays', () => {
    const out = planHtmlTranslation(RICH).render((t) => `[${t}]`);
    expect(htmlTagSignature(out)).toBe(htmlTagSignature(RICH));
    expect(out).toContain('<h2>[Alpha beta]</h2>');
    expect(out).toContain(
      '<p>[Gamma] <strong>[delta]</strong> [epsilon] <a href="https://host.test/x?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">[zeta]</a>.</p>',
    );
    expect(out).toContain(`src="${IMG}" alt="[Eta theta]" width="800"`);
    expect(out).toContain('alt="" width="800"');
    expect(out).toContain('<figcaption>[Iota kappa]</figcaption>');
    expect(out).toContain(
      `title="Lambda" loading="lazy" allowfullscreen data-poster="${POSTER}"`,
    );
    expect(out).toContain(`<iframe src="${VIMEO}"`);
    expect(out).toContain(
      `poster="${POSTER}" width="1280" height="720"></video>`,
    );
    expect(out).toContain('<td><p>12</p></td><td><p>[Nu xi]</p></td>');
    expect(out).toContain('<pre><code>keep &lt;this&gt; text</code></pre>');
  });

  it('a reply cannot add markup or break out of an attribute', () => {
    const src = `<p>Alpha</p><img src="${IMG}" alt="Beta" />`;
    const out = planHtmlTranslation(src).render((t) =>
      t === 'Alpha'
        ? '<script>alert(1)</script><img src=x onerror=alert(1)>'
        : '"><script>alert(1)</script><img src="x',
    );
    expect(out).toBe(
      '<p>&lt;script&gt;alert(1)&lt;/script&gt;&lt;img src=x onerror=alert(1)&gt;</p>' +
        `<img src="${IMG}" alt="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;img src=&quot;x" />`,
    );
    expect(htmlTagSignature(out)).toBe(htmlTagSignature(src));
  });

  it('provider entities are decoded once, then escaped', () => {
    const out = planHtmlTranslation('<p>Alpha</p>').render(
      () => 'it&#39;s &quot;A&quot; &amp; B &lt;b&gt;',
    );
    expect(out).toBe('<p>it\'s "A" &amp; B &lt;b&gt;</p>');
  });

  it('spacing around inline tags and entities in the source survive', () => {
    const src = '<p> Alpha&nbsp;<em>beta</em>  gamma &amp; delta </p>';
    const plan = planHtmlTranslation(src);
    expect(plan.units).toEqual(['Alpha', 'beta', 'gamma & delta']);
    expect(plan.render((t) => t.toUpperCase())).toBe(
      '<p> ALPHA&nbsp;<em>BETA</em>  GAMMA &amp; DELTA </p>',
    );
  });

  it('identical text is one unit; numbers and punctuation are not sent', () => {
    const plan = planHtmlTranslation(
      '<ul><li>Alpha</li><li>Alpha</li><li>12 x 30</li><li>100 %</li><li>—</li></ul>',
    );
    expect(plan.units).toEqual(['Alpha', '12 x 30']);
  });

  it('non-latin text is a unit', () => {
    expect(planHtmlTranslation('<p>نص تجريبي</p>').units).toEqual([
      'نص تجريبي',
    ]);
  });

  it('helpers', () => {
    expect(
      decodeHtmlEntities('&amp;&lt;&gt;&quot;&#39;&#x41;&nbsp;&bogus;'),
    ).toBe('&<>"\'A\u00a0&bogus;');
    expect(escapeHtmlText('a<b>&"c\u00a0')).toBe('a&lt;b&gt;&amp;"c&nbsp;');
    expect(escapeHtmlText('a"b', true)).toBe('a&quot;b');
  });
});

describe('TranslationsService.translateHtml', () => {
  const fetchMock = jest.fn();
  const realFetch = global.fetch;
  beforeAll(() => {
    global.fetch = fetchMock as unknown as typeof fetch;
  });
  afterAll(() => {
    global.fetch = realFetch;
  });
  beforeEach(() => fetchMock.mockReset());

  const sent = () =>
    (fetchMock.mock.calls as unknown[][]).map((c) =>
      decodeURIComponent(
        /[?&]q=([^&]*)/.exec(String(c[0]))![1].replace(/\+/g, ' '),
      ),
    );
  /** Provider that answers `[text]` for every query. */
  const echo = (wrap: (q: string) => string = (q) => `[${q}]`) =>
    fetchMock.mockImplementation((url: string) => {
      const q = decodeURIComponent(/[?&]q=([^&]*)/.exec(url)![1]);
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            responseStatus: 200,
            responseData: { translatedText: wrap(q) },
          }),
      });
    });

  const service = (prisma: Partial<PrismaService> = {}) =>
    new TranslationsService(prisma as PrismaService);

  it('translates text, alt and caption; media markup is untouched', async () => {
    echo();
    const res = await service().translateHtml(RICH, 'sv', 'en', {
      media: 'full',
    });
    expect(res.skipped).toBeNull();
    expect(res.segments).toBe(9);
    const out = res.translated!;
    expect(htmlTagSignature(out)).toBe(htmlTagSignature(RICH));
    expect(out).toContain('<h2>[Alpha beta]</h2>');
    expect(out).toContain(`alt="[Eta theta]"`);
    expect(out).toContain('<figcaption>[Iota kappa]</figcaption>');
    expect(out).toContain(
      `<iframe src="${YT}" width="560" height="315" title="Lambda" loading="lazy" allowfullscreen data-poster="${POSTER}"></iframe>`,
    );
    expect(out).toContain(
      `<iframe src="${VIMEO}" width="560" height="315" allowfullscreen></iframe>`,
    );
    expect(out).toContain(
      `<video class="rte-video" src="${VIDEO}" controls preload="metadata" playsinline poster="${POSTER}" width="1280" height="720"></video>`,
    );
    expect(out).toContain('class="rte-img rte-align-center rte-size-50"');
    // The provider never saw a tag, a URL or a class name.
    for (const q of sent()) expect(q).not.toMatch(/[<>]|uploads|rte-|youtube/);
    expect(sent().sort()).toEqual(
      [
        'Alpha beta',
        'Gamma',
        'delta',
        'epsilon',
        'zeta',
        'Eta theta',
        'Iota kappa',
        'Mu',
        'Nu xi',
      ].sort(),
    );
  });

  it('media only: nothing is sent, the HTML is copied', async () => {
    const html = `<img class="rte-img" src="${IMG}" alt="" width="1" height="1" /><iframe src="${YT}"></iframe>`;
    const res = await service().translateHtml(html, 'sv', 'en', {
      media: 'full',
    });
    expect(res).toEqual({ translated: html, skipped: null, segments: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('the profile applies: a provider gets no embed or video back', async () => {
    echo();
    const res = await service().translateSingleHtml(
      `<p>Alpha</p><iframe src="${YT}"></iframe><video src="${VIDEO}" controls></video><img src="${IMG}" alt="Beta" />`,
      'sv',
      'en',
      UserRole.PROVIDER,
    );
    expect(res.translated).toBe(
      `<p>[Alpha]</p><img src="${IMG}" alt="[Beta]" />`,
    );
    const creator = await service().translateSingleHtml(
      `<p>Alpha</p><iframe src="${YT}"></iframe>`,
      'sv',
      'en',
      UserRole.CREATOR,
    );
    expect(creator.translated).toBe(
      `<p>[Alpha]</p><iframe src="${YT}"></iframe>`,
    );
    const none = await service().translateSingleHtml(
      `<p>Alpha</p><iframe src="${YT}"></iframe>`,
      'sv',
      'en',
      UserRole.CREATOR,
      'none',
    );
    expect(none.translated).toBe('<p>[Alpha]</p>');
  });

  it('unsanitized input is sanitized before anything is sent', async () => {
    echo();
    const res = await service().translateHtml(
      '<p onclick="x()">Alpha</p><script>Beta()</script><iframe src="https://evil.test/x">Gamma</iframe>',
      'sv',
      'en',
      { media: 'full' },
    );
    expect(res.translated).toBe('<p>[Alpha]</p>');
    expect(sent()).toEqual(['Alpha']);
  });

  it('hostile provider output stays text', async () => {
    echo(() => '<img src=x onerror=alert(1)><iframe src="https://evil.test">');
    const res = await service().translateHtml(
      `<p>Alpha</p><img src="${IMG}" alt="Beta" />`,
      'sv',
      'en',
      { media: 'full' },
    );
    expect(res.skipped).toBeNull();
    expect(res.translated).toBe(
      '<p>&lt;img src=x onerror=alert(1)&gt;&lt;iframe src="https://evil.test"&gt;</p>' +
        `<img src="${IMG}" alt="&lt;img src=x onerror=alert(1)&gt;&lt;iframe src=&quot;https://evil.test&quot;&gt;" />`,
    );
  });

  it('too many text runs: skipped with a reason, provider not called', async () => {
    const html = Array.from(
      { length: HTML_TRANSLATE_MAX_SEGMENTS + 1 },
      (_, i) => `<p>Alpha ${i} beta${'x'.repeat(i % 3)}${i}z</p>`,
    ).join('');
    const res = await service().translateHtml(html, 'sv', 'en', {
      media: 'full',
    });
    expect(res.translated).toBeNull();
    expect(res.skipped).toMatchObject({
      code: 'TRANSLATION_HTML_TOO_MANY_SEGMENTS',
      params: {
        segments: HTML_TRANSLATE_MAX_SEGMENTS + 1,
        max_segments: HTML_TRANSLATE_MAX_SEGMENTS,
      },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('too much text: skipped with a reason, provider not called', async () => {
    const html = `<p>${'alpha '.repeat(HTML_TRANSLATE_MAX_CHARS / 6 + 10)}</p>`;
    const res = await service().translateHtml(html, 'sv', 'en', {});
    expect(res.translated).toBeNull();
    expect(res.skipped).toMatchObject({
      code: 'TRANSLATION_HTML_TOO_LONG',
      params: { max_chars: HTML_TRANSLATE_MAX_CHARS },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a provider failure on any segment throws TRANSLATION_UNAVAILABLE (nothing partial)', async () => {
    let n = 0;
    fetchMock.mockImplementation(() => {
      const call = ++n;
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve(
            call === 2
              ? { responseStatus: 429, responseData: { translatedText: 'x' } }
              : { responseStatus: 200, responseData: { translatedText: 'ok' } },
          ),
      });
    });
    await expect(
      service().translateHtml(
        '<p>Alpha</p><p>Beta</p><p>Gamma</p>',
        'sv',
        'en',
      ),
    ).rejects.toMatchObject({ response: { code: 'TRANSLATION_UNAVAILABLE' } });
    fetchMock.mockReset();
    fetchMock.mockRejectedValue(new Error('network'));
    await expect(
      service().translateHtml('<p>Alpha</p>', 'sv', 'en'),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('a provider service notice is a failure, never stored as text', async () => {
    echo(
      () =>
        'MYMEMORY WARNING: YOU USED ALL AVAILABLE FREE TRANSLATIONS FOR TODAY',
    );
    await expect(
      service().translateHtml('<p>Alpha</p>', 'sv', 'en'),
    ).rejects.toMatchObject({ response: { code: 'TRANSLATION_UNAVAILABLE' } });
    await expect(
      service().translateSingleText('Alpha', 'sv', 'en'),
    ).rejects.toMatchObject({ response: { code: 'TRANSLATION_UNAVAILABLE' } });
  });

  it('plain translate-text still strips tags (unchanged)', async () => {
    echo();
    await expect(
      service().translateSingleText('<p>Alpha <b>beta</b></p>', 'sv', 'en'),
    ).resolves.toEqual({ translated: '[Alpha beta]' });
  });
});

describe('auto-translate of a product keeps the description markup', () => {
  const fetchMock = jest.fn();
  const realFetch = global.fetch;
  beforeAll(() => {
    global.fetch = fetchMock as unknown as typeof fetch;
  });
  afterAll(() => {
    global.fetch = realFetch;
  });
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockImplementation((url: string) => {
      const q = decodeURIComponent(/[?&]q=([^&]*)/.exec(url)![1]);
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            responseStatus: 200,
            responseData: { translatedText: `[${q}]` },
          }),
      });
    });
  });

  function setup(
    owner: { creator_id: string | null; provider_id: string | null },
    description: string,
  ) {
    const upsert = jest.fn().mockResolvedValue({});
    const prisma = {
      product: { findUnique: jest.fn().mockResolvedValue(owner) },
      productTranslation: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ title: 'Alpha', description }),
        upsert,
      },
    } as unknown as PrismaService;
    const svc = new TranslationsService(prisma);
    // Slug resolution has its own spec; it is not what is under test here.
    (
      svc as unknown as { translatedSlug: () => Promise<string> }
    ).translatedSlug = () => Promise.resolve('slug');
    return { svc, upsert };
  }

  /** The `create` branch of the first upsert. */
  const created = (upsert: jest.Mock) =>
    (
      upsert.mock.calls as unknown as [{ create: Record<string, string> }][]
    )[0][0].create;

  const dto = {
    entity_type: TranslatableEntity.PRODUCT,
    entity_id: 'p1',
    source_locale: 'sv',
    target_locale: 'en',
  };
  const html = `<p>Beta</p><img class="rte-img rte-size-50" src="${IMG}" alt="Gamma" width="8" height="8" /><iframe src="${YT}" data-poster="${POSTER}"></iframe>`;

  it('creator product: text translated, image and embed stored as they were', async () => {
    const { svc, upsert } = setup(
      { creator_id: 'c1', provider_id: null },
      html,
    );
    const res = await svc.autoTranslate(dto, 'u1', UserRole.ADMIN);
    const expected = `<p>[Beta]</p><img class="rte-img rte-size-50" src="${IMG}" alt="[Gamma]" width="8" height="8" /><iframe src="${YT}" data-poster="${POSTER}"></iframe>`;
    expect(res.translated).toEqual({ title: '[Alpha]', description: expected });
    expect(res.skipped_fields).toEqual({});
    expect(created(upsert)).toMatchObject({
      title: '[Alpha]',
      description: expected,
    });
  });

  it('provider product: the stored translation has no embed', async () => {
    const { svc, upsert } = setup(
      { creator_id: null, provider_id: 'pr1' },
      html,
    );
    await svc.autoTranslate(dto, 'u1', UserRole.ADMIN);
    expect(created(upsert).description).toBe(
      `<p>[Beta]</p><img class="rte-img rte-size-50" src="${IMG}" alt="[Gamma]" width="8" height="8" />`,
    );
  });

  it('a description too long to translate is kept whole and reported', async () => {
    const long = `<p>${'alpha '.repeat(2000)}</p><iframe src="${YT}"></iframe>`;
    const { svc, upsert } = setup(
      { creator_id: 'c1', provider_id: null },
      long,
    );
    const res = await svc.autoTranslate(dto, 'u1', UserRole.ADMIN);
    expect(res.skipped_fields).toEqual({
      description: 'TRANSLATION_HTML_TOO_LONG',
    });
    expect(res.translated.title).toBe('[Alpha]');
    // Source HTML, media included; only the title went to the provider.
    expect(created(upsert).description).toContain(
      `<iframe src="${YT}"></iframe>`,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('provider down: the description keeps the source HTML and says so', async () => {
    const { svc, upsert } = setup(
      { creator_id: 'c1', provider_id: null },
      html,
    );
    fetchMock.mockReset();
    fetchMock.mockRejectedValue(new Error('network'));
    const res = await svc.autoTranslate(dto, 'u1', UserRole.ADMIN);
    expect(res.skipped_fields).toEqual({
      description: 'TRANSLATION_UNAVAILABLE',
    });
    expect(created(upsert).description).toBe(html);
  });
});

describe('bulk translate leaves an untranslatable description for a later run', () => {
  const fetchMock = jest.fn();
  const realFetch = global.fetch;
  beforeAll(() => {
    global.fetch = fetchMock as unknown as typeof fetch;
  });
  afterAll(() => {
    global.fetch = realFetch;
  });
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockImplementation((url: string) => {
      const q = decodeURIComponent(/[?&]q=([^&]*)/.exec(url)![1]);
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            responseStatus: 200,
            responseData: { translatedText: `[${q}]` },
          }),
      });
    });
  });

  // A 27-row, 3-column table: 81 text runs, one above the segment bound.
  const table = `<table><tbody>${Array.from(
    { length: 27 },
    (_, r) =>
      `<tr>${[0, 1, 2].map((c) => `<td><p>cell r${r} c${c} x</p></td>`).join('')}</tr>`,
  ).join('')}</tbody></table>`;

  it('no target row for the kept product; it is named in the result', async () => {
    const create = jest.fn().mockResolvedValue({});
    const row = (title: string, description: string) => ({
      locale: 'sv',
      title,
      description,
    });
    const prisma = {
      store: {
        findUnique: jest.fn().mockResolvedValue({
          id: 's1',
          creator: { id: 'c1', user_id: 'u1' },
          language_config: { primary_locale: 'sv' },
        }),
      },
      product: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'p-small',
            creator_id: 'c1',
            provider_id: null,
            translations: [row('Alpha', '<p>Beta</p>')],
          },
          {
            id: 'p-table',
            creator_id: 'c1',
            provider_id: null,
            translations: [row('Gamma', table)],
          },
        ]),
      },
      productTranslation: { create },
    } as unknown as PrismaService;
    const svc = new TranslationsService(prisma);
    (
      svc as unknown as { translatedSlug: () => Promise<string> }
    ).translatedSlug = () => Promise.resolve('slug');

    const res = await svc.bulkTranslate(
      { store_id: 's1', target_locale: 'en', entity_types: ['products'] },
      'u1',
      UserRole.CREATOR,
    );
    expect(res.results.products).toEqual({
      total: 2,
      translated: 1,
      skipped: 1,
      kept_html: 1,
      kept_html_items: [
        {
          id: 'p-table',
          title: 'Gamma',
          code: 'TRANSLATION_HTML_TOO_MANY_SEGMENTS',
        },
      ],
    });
    // Only the translated product got an `en` row; the other stays
    // untranslated, so the overview does not list `en` as done for it.
    expect(create).toHaveBeenCalledTimes(1);
    const data = (
      create.mock.calls as unknown as [{ data: Record<string, string> }][]
    )[0][0].data;
    expect(data).toMatchObject({
      product_id: 'p-small',
      locale: 'en',
      title: '[Alpha]',
      description: '<p>[Beta]</p>',
    });
  });
});

describe('translate-html route', () => {
  const errorsOf = async (body: Record<string, unknown>) =>
    (await validate(plainToInstance(TranslateHtmlDto, body))).map(
      (e) => e.property,
    );

  it('validates locales, the media mode and the size', async () => {
    expect(
      await errorsOf({
        html: '<p>x</p>',
        source_locale: 'sv',
        target_locale: 'en',
      }),
    ).toEqual([]);
    expect(
      await errorsOf({
        html: '<p>x</p>',
        source_locale: 'sv',
        target_locale: 'en',
        media: 'images',
      }),
    ).toEqual([]);
    expect(
      await errorsOf({
        html: 'x'.repeat(100_001),
        source_locale: 'xx',
        target_locale: 'en|de',
        media: 'everything',
      }),
    ).toEqual(['html', 'source_locale', 'target_locale', 'media']);
  });

  it('is throttled per user and open to providers', () => {
    const handler = (
      TranslationsController.prototype as unknown as Record<string, object>
    ).translateHtml;
    expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toEqual([
      UserThrottlerGuard,
    ]);
    expect(Reflect.getMetadata('THROTTLER:LIMITdefault', handler)).toBe(20);
    expect(Reflect.getMetadata('THROTTLER:TTLdefault', handler)).toBe(60000);
    expect(Reflect.getMetadata('roles', handler)).toEqual(
      expect.arrayContaining([
        UserRole.PROVIDER,
        UserRole.CREATOR,
        UserRole.ADMIN,
      ]),
    );
  });
});
