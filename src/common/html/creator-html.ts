import sanitizeHtml from 'sanitize-html';
import {
  isStoreLinkRef,
  PRODUCT_REF_RE,
  STORE_LINK_REF_KINDS,
} from '@multi-stores/core/link-ref';
import {
  isRteEmbedPoster,
  isRteUploadPath,
  normalizeEmbedUrl,
  RTE_VIDEO_FORBIDDEN_ATTRS,
  type RteMediaMode,
} from '@multi-stores/core/rich-content';
import {
  normalizeUploadUrl,
  normalizeUploadUrlsInText,
} from '../uploads/upload-url';
import { apiUploadHosts } from '../uploads/upload-url.transform';

/**
 * Write-time sanitizer for creator-authored HTML that the storefront renders
 * with `dangerouslySetInnerHTML` (product description / short_description,
 * product FAQ answers, category / collection descriptions, the store
 * description and legacy static page content).
 *
 * The profile keeps what the dashboard Tiptap editor produces (block and
 * inline formatting, links, images, tables, embedded video) and drops every
 * active-content vector: `script` / `style` tags, `on*` handlers, `form` /
 * `input` / `object` / `embed`, `javascript:` and `data:` URLs, inline
 * styles outside a small allowlist, and `iframe`s whose src is not an https
 * YouTube / Vimeo embed. External links that open in a new tab get
 * `rel="noopener noreferrer"`.
 *
 * M176 media profiles (`opts.media`, per field):
 *   - `'full'`: product / custom-product descriptions, whose storefront
 *     render sites go through `RichHtml` (consent facade for embeds).
 *     `iframe` (canonical YouTube-nocookie / Vimeo player URL only),
 *     `video` and `source` are kept.
 *   - `'images'`: a `RichHtml`-rendered field without embeds (provider
 *     product descriptions). `iframe` / `video` / `source` are dropped.
 *   - `'none'` / omitted: every other field. Their render sites print the
 *     HTML raw, so `iframe` / `video` / `source` are dropped as well (review
 *     R1: no third-party iframe without the consent facade). `img` stays
 *     allowed there, as it always was (imported content carries images).
 * `'images'` and `'full'` also collapse absolute upload URLs of our own API
 * hosts to the relative `/uploads/...` form; `'none'` does not, because a
 * raw render site cannot resolve a relative upload path.
 *
 * The WooCommerce importer has its own sanitizer
 * (`modules/importer/html/html-sanitizer.ts`); this one is for the dashboard
 * write paths and the one-off `prisma/scripts/sanitize-existing-html.ts`.
 * Pure and stateless: one shared options object serves every call.
 */

const ALLOWED_TAGS = [
  'p',
  'br',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'strong',
  'b',
  'em',
  'i',
  'u',
  's',
  'blockquote',
  'ul',
  'ol',
  'li',
  'a',
  'img',
  'figure',
  'figcaption',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'hr',
  'span',
  'div',
  'code',
  'pre',
  'sub',
  'sup',
  'mark',
] as const;

/** Embedded media tags, allowed only in the `'full'` media profile. */
const EMBED_TAGS = ['video', 'source', 'iframe'] as const;

/** Attributes allowed on every tag; URL-bearing ones are scheme-checked. */
const GLOBAL_ATTRIBUTES = ['class', 'title', 'style'] as const;

const ALLOWED_ATTRIBUTES: sanitizeHtml.IOptions['allowedAttributes'] = {
  '*': [...GLOBAL_ATTRIBUTES],
  a: ['href', 'target', 'rel'],
  img: ['src', 'alt', 'width', 'height', 'loading', 'decoding'],
  video: [
    'src',
    'controls',
    'poster',
    'width',
    'height',
    'preload',
    'playsinline',
  ],
  source: ['src'],
  // `data-poster` is the only data-* attribute anywhere; its value is
  // checked by the iframe transform (strict poster path), not by a scheme.
  iframe: [
    'src',
    'width',
    'height',
    'title',
    'loading',
    'allowfullscreen',
    'data-poster',
  ],
  // Numbered lists keep their start and numbering style (editor output).
  ol: ['start', 'type'],
  th: ['colspan', 'rowspan'],
  td: ['colspan', 'rowspan'],
};

/** Hosts whose https embeds are kept in `<iframe src>` (subdomains included). */
const IFRAME_DOMAINS = ['youtube.com', 'youtube-nocookie.com', 'vimeo.com'];

const COLOR_RE =
  /^(#[0-9a-f]{3,8}|rgba?\([\d\s.,%]+\)|hsla?\([\d\s.,%]+\)|[a-z]{3,20})$/i;

/** Elements whose text content is dropped together with the element. */
const NON_TEXT_TAGS = [
  'script',
  'style',
  'textarea',
  'option',
  'select',
  'noscript',
  'template',
  'iframe',
  'object',
  'embed',
  'svg',
  'math',
  'head',
  'title',
  'xmp',
  'noembed',
  'noframes',
  'canvas',
  'button',
  // Only matters where `video` is not an allowed tag: its fallback text goes
  // with it.
  'video',
];

const BASE_OPTIONS: sanitizeHtml.IOptions = {
  allowedAttributes: ALLOWED_ATTRIBUTES,
  // Same scheme policy as the importer: no javascript:, no data: (not even
  // data:image on <img>), no vbscript:. Relative URLs stay as they are.
  allowedSchemes: ['http', 'https', 'mailto', 'tel'],
  allowedSchemesByTag: { iframe: ['https'] },
  allowedSchemesAppliedToAttributes: ['href', 'src', 'poster'],
  allowProtocolRelative: false,
  allowedIframeDomains: IFRAME_DOMAINS,
  allowIframeRelativeUrls: false,
  allowedStyles: {
    '*': {
      'text-align': [/^(left|right|center|justify|start|end)$/i],
      color: [COLOR_RE],
      'background-color': [COLOR_RE],
      'font-weight': [/^(normal|bold|bolder|lighter|[1-9]00)$/i],
    },
  },
  disallowedTagsMode: 'discard',
  nonTextTags: NON_TEXT_TAGS,
  // `source` is a void element too; sanitize-html's default list lacks it.
  selfClosing: [
    'img',
    'br',
    'hr',
    'area',
    'base',
    'basefont',
    'input',
    'link',
    'meta',
    'source',
  ],
  // An <iframe> / <img> / <source> whose URL was rejected is dropped as a
  // whole instead of being kept as an empty element.
  exclusiveFilter: (frame) => {
    if (
      frame.tag === 'iframe' ||
      frame.tag === 'img' ||
      frame.tag === 'source'
    ) {
      return !frame.attribs.src;
    }
    return false;
  },
};

type Transformer = (
  tagName: string,
  attribs: sanitizeHtml.Attributes,
) => sanitizeHtml.Tag;

/** Keeps `name` only when its value is one of `values` (case-insensitive). */
function keepEnum(
  attribs: Record<string, string>,
  name: string,
  values: readonly string[],
): void {
  const v = attribs[name];
  if (v === undefined) return;
  const lower = v.trim().toLowerCase();
  if (values.includes(lower)) attribs[name] = lower;
  else delete attribs[name];
}

/** Keeps a pixel dimension attribute only when it is a plain integer. */
function keepPixels(attribs: Record<string, string>, name: string): void {
  const v = attribs[name];
  if (v === undefined) return;
  const t = v.trim();
  if (/^\d{1,5}$/.test(t)) attribs[name] = t;
  else delete attribs[name];
}

/** `loading` / `decoding` hints limited to their real values. */
function imgAttribs(
  tagName: string,
  attribs: sanitizeHtml.Attributes,
): sanitizeHtml.Tag {
  const kept: Record<string, string> = { ...attribs };
  keepEnum(kept, 'loading', ['lazy', 'eager']);
  keepEnum(kept, 'decoding', ['async', 'auto', 'sync']);
  return { tagName, attribs: kept };
}

/**
 * Embed by link (M176 contract). The src is replaced by the canonical embed
 * URL of the shared parser (`youtube.com/embed/<id>` becomes
 * `www.youtube-nocookie.com/embed/<id>`, a Vimeo privacy hash is kept as
 * `?h=<hash>&dnt=1`); a src the parser refuses is removed, which drops the
 * whole iframe (exclusiveFilter). `data-poster` survives only in the exact
 * stored-poster shape (`/uploads/video-posters/<uuid>.webp`); `allow`,
 * `sandbox`, `srcdoc` and every other attribute never pass the allowlist.
 */
function iframeAttribs(
  tagName: string,
  attribs: sanitizeHtml.Attributes,
): sanitizeHtml.Tag {
  const kept: Record<string, string> = { ...attribs };
  const src = normalizeEmbedUrl(attribs.src);
  if (src) kept.src = src;
  else delete kept.src;
  const poster = attribs['data-poster'];
  if (poster !== undefined) {
    const trimmed = poster.trim();
    if (isRteEmbedPoster(trimmed)) kept['data-poster'] = trimmed;
    else delete kept['data-poster'];
  }
  if (attribs.allowfullscreen !== undefined) kept.allowfullscreen = '';
  keepEnum(kept, 'loading', ['lazy', 'eager']);
  keepPixels(kept, 'width');
  keepPixels(kept, 'height');
  return { tagName, attribs: kept };
}

/**
 * Keeps a media URL attribute only when it points into our own storage: a
 * relative `/uploads/...` path, or an absolute URL of one of our API hosts
 * (collapsed to the relative form). Anything else is removed, so a visitor's
 * browser never contacts a third-party host for an uploaded video.
 */
function keepOwnUpload(attribs: Record<string, string>, name: string): void {
  const v = attribs[name];
  if (v === undefined) return;
  const path = normalizeUploadUrl(v.trim(), apiUploadHosts());
  if (isRteUploadPath(path)) attribs[name] = path;
  else delete attribs[name];
}

/** `<source>` of an uploaded video: own storage only. */
function sourceAttribs(
  tagName: string,
  attribs: sanitizeHtml.Attributes,
): sanitizeHtml.Tag {
  const kept: Record<string, string> = { ...attribs };
  keepOwnUpload(kept, 'src');
  return { tagName, attribs: kept };
}

/** Numbered list: `start` as an integer, `type` as one of 1 / a / A / i / I. */
function olAttribs(
  tagName: string,
  attribs: sanitizeHtml.Attributes,
): sanitizeHtml.Tag {
  const kept: Record<string, string> = { ...attribs };
  if (kept.start !== undefined) {
    const t = kept.start.trim();
    if (/^-?\d{1,6}$/.test(t)) kept.start = t;
    else delete kept.start;
  }
  if (kept.type !== undefined) {
    const t = kept.type.trim();
    if (/^[1aAiI]$/.test(t)) kept.type = t;
    else delete kept.type;
  }
  return { tagName, attribs: kept };
}

/**
 * Uploaded video (M176 contract): `src` and `poster` are own-storage paths
 * only (a video left with no source is dropped afterwards), never `autoplay`, `loop` or `muted` (also
 * absent from the allowlist; removed here so the rule does not depend on
 * it), boolean attributes normalised to the bare form, `preload` limited to
 * its real values.
 */
function videoAttribs(
  tagName: string,
  attribs: sanitizeHtml.Attributes,
): sanitizeHtml.Tag {
  const kept: Record<string, string> = { ...attribs };
  for (const name of RTE_VIDEO_FORBIDDEN_ATTRS) delete kept[name];
  keepOwnUpload(kept, 'src');
  keepOwnUpload(kept, 'poster');
  if (attribs.controls !== undefined) kept.controls = '';
  if (attribs.playsinline !== undefined) kept.playsinline = '';
  keepEnum(kept, 'preload', ['none', 'metadata', 'auto']);
  keepPixels(kept, 'width');
  keepPixels(kept, 'height');
  return { tagName, attribs: kept };
}

/** `product:<uuid>` hrefs of the link-reference profile (M165). */
function linkRefAnchorAttribs(
  tagName: string,
  attribs: sanitizeHtml.Attributes,
): sanitizeHtml.Tag {
  const out = anchorAttribs(tagName, attribs);
  const href = out.attribs.href;
  if (href !== undefined && /^\s*product:/i.test(href)) {
    if (PRODUCT_REF_RE.test(href.trim())) {
      out.attribs.href = href.trim();
    } else {
      delete out.attribs.href;
    }
  }
  return out;
}

/**
 * The ONE transform map every profile is built from (review R3): a profile
 * may swap the `a` entry, but can never lose the iframe / video / img rules
 * by replacing the map.
 */
const SHARED_TRANSFORMS: Readonly<Record<string, Transformer>> = {
  a: anchorAttribs,
  img: imgAttribs,
  iframe: iframeAttribs,
  video: videoAttribs,
  source: sourceAttribs,
  ol: olAttribs,
};

/** Normalises target / rel on links (shared by every profile). */
function anchorAttribs(
  tagName: string,
  attribs: sanitizeHtml.Attributes,
): sanitizeHtml.Tag {
  const kept: Record<string, string> = { ...attribs };
  const blank = attribs.target === '_blank';
  if (attribs.target !== undefined && !blank) delete kept.target;
  const rel = new Set(
    (attribs.rel ?? '')
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => /^(nofollow|noopener|noreferrer)$/.test(t)),
  );
  if (blank) {
    rel.add('noopener');
    rel.add('noreferrer');
  }
  if (rel.size) kept.rel = [...rel].sort().join(' ');
  else delete kept.rel;
  return { tagName, attribs: kept };
}

/** Field-level media profile; see the header comment. */
export type CreatorHtmlMedia = RteMediaMode;

export interface CreatorHtmlOptions {
  /**
   * M165 link-reference profile (legacy static page content only, rendered
   * through the storefront link rewriter): `href="product:<uuid>"` is kept.
   * The scheme is allowed on <a href> only, and a `product:` href that does
   * not match the strict grammar (e.g. `product:javascript:...`) is dropped.
   */
  linkRefs?: boolean;
  /** Default `'none'`: no iframe / video (the field is rendered raw). */
  media?: CreatorHtmlMedia;
}

// The sanitizer output is well formed and escapes `<` / `>` inside attribute
// values, so these two patterns see whole elements.
const IFRAME_BODY_RE = /<iframe((?:\s[^>]*)?)>[\s\S]*?<\/iframe>/g;
const VIDEO_RE = /<video((?:\s[^>]*)?)>([\s\S]*?)<\/video>/g;

const PROFILE_CACHE = new Map<string, sanitizeHtml.IOptions>();

/** The sanitize-html options of one (media, linkRefs) profile, built once. */
function profileOptions(
  media: CreatorHtmlMedia,
  linkRefs: boolean,
): sanitizeHtml.IOptions {
  const cacheKey = `${media}:${linkRefs ? 1 : 0}`;
  const cached = PROFILE_CACHE.get(cacheKey);
  if (cached) return cached;
  const options: sanitizeHtml.IOptions = {
    ...BASE_OPTIONS,
    allowedTags:
      media === 'full' ? [...ALLOWED_TAGS, ...EMBED_TAGS] : [...ALLOWED_TAGS],
    allowedSchemesByTag: linkRefs
      ? {
          ...(BASE_OPTIONS.allowedSchemesByTag as Record<string, string[]>),
          a: [...(BASE_OPTIONS.allowedSchemes as string[]), 'product'],
        }
      : BASE_OPTIONS.allowedSchemesByTag,
    transformTags: {
      ...SHARED_TRANSFORMS,
      ...(linkRefs ? { a: linkRefAnchorAttribs } : {}),
    },
  };
  PROFILE_CACHE.set(cacheKey, options);
  return options;
}

/**
 * Sanitizes creator HTML for storage. `linkRefs` keeps valid
 * `product:<uuid>` hrefs (M165, legacy static pages only); `media` picks the
 * field's media profile (default `'none'`). `null` / `undefined` /
 * whitespace-only input, and input that is empty after sanitizing, give
 * `null`. Idempotent: sanitizing the output again returns it unchanged.
 */
export function sanitizeCreatorHtml(
  html: string | null | undefined,
  opts?: CreatorHtmlOptions,
): string | null {
  if (html == null) return null;
  if (html.trim() === '') return null;
  const media: CreatorHtmlMedia = opts?.media ?? 'none';
  let out = sanitizeHtml(
    html,
    profileOptions(media, opts?.linkRefs === true),
  ).trim();
  if (media === 'full' && out !== '') {
    // An iframe never keeps a body: fallback text would be escaped again on
    // every pass (the sanitizer must stay idempotent), and nothing renders it.
    out = out.replace(IFRAME_BODY_RE, '<iframe$1></iframe>');
    // A video with neither its own `src` nor a `<source>` plays nothing.
    out = out
      .replace(VIDEO_RE, (whole: string, attrs: string, body: string) =>
        /\ssrc="/.test(attrs) || /<source\s/.test(body) ? whole : '',
      )
      .trim();
  }
  if (media !== 'none' && out !== '') {
    // Stored HTML stays host-independent (S3 rule: the DB keeps /uploads
    // URLs); RichHtml resolves src / poster / href at render time.
    out = normalizeUploadUrlsInText(out, apiUploadHosts()).text;
  }
  return out === '' ? null : out;
}

/**
 * Media profile of a PRODUCT description by who owns the product (owner
 * decision 2026-12-05): a provider's description reaches every store that
 * sells the product, so providers get images only; creator and platform
 * products get the full profile.
 */
export function productDescriptionMedia(owner: {
  provider_id?: string | null;
  creator_id?: string | null;
}): CreatorHtmlMedia {
  return owner.provider_id && !owner.creator_id ? 'images' : 'full';
}

/** `<kind>:<uuid>` store link references on `<a href>` (M165 grammar). */
function storeLinkRefAnchorAttribs(
  tagName: string,
  attribs: sanitizeHtml.Attributes,
): sanitizeHtml.Tag {
  const out = anchorAttribs(tagName, attribs);
  const href = out.attribs.href;
  if (href !== undefined && /^\s*(product|collection|page):/i.test(href)) {
    if (isStoreLinkRef(href)) out.attribs.href = href.trim();
    else delete out.attribs.href;
  }
  return out;
}

let productContentOptions: sanitizeHtml.IOptions | null = null;

/**
 * Sanitizer for the rich-text HTML of a per-product content section (M180).
 * The storefront prints that HTML raw next to the buy area, so it gets the
 * no-media profile (no `script` / `style` / `iframe` / `video`, no `on*`
 * handlers, no `javascript:` URLs; decision D3: no third-party HTML in
 * product content) with two differences:
 *   - `<h1>` becomes `<h2>`: the product title is the page's only h1;
 *   - `product:` / `collection:` / `page:` link references in the strict
 *     `<kind>:<uuid>` grammar stay on `<a href>`, because the storefront
 *     rewrites them like every builder link.
 * Unlike sanitizeCreatorHtml an empty result is `''`, not `null` (the value
 * lives inside section JSON). Idempotent.
 */
export function sanitizeProductContentHtml(html: string): string {
  if (html.trim() === '') return html;
  if (!productContentOptions) {
    productContentOptions = {
      ...BASE_OPTIONS,
      allowedTags: ALLOWED_TAGS.filter((t) => t !== 'h1'),
      allowedSchemesByTag: {
        ...(BASE_OPTIONS.allowedSchemesByTag as Record<string, string[]>),
        a: [
          ...(BASE_OPTIONS.allowedSchemes as string[]),
          ...STORE_LINK_REF_KINDS,
        ],
      },
      transformTags: {
        ...SHARED_TRANSFORMS,
        a: storeLinkRefAnchorAttribs,
        h1: 'h2',
      },
    };
  }
  return sanitizeHtml(html, productContentOptions).trim();
}

let blogOptions: sanitizeHtml.IOptions | null = null;

/**
 * Sanitizer for the body of a blog post translation (M184, D7). Its own
 * module-level options object (never the cached `profileOptions` entry, which
 * the legacy static pages share): the `('full', linkRefs)` profile, i.e.
 * YouTube / Vimeo iframes and uploaded video (rendered through `RichHtml`
 * with the consent facade) and `href="product:<uuid>"` links (the product
 * embed figure `<figure class="ms-product-embed"><a href="product:…">` and
 * inline product links), with `<h1>` turned into `<h2>` because the post
 * title is the page's h1. Own upload URLs collapse to `/uploads/...`.
 * Empty input or an empty result gives `''`. Idempotent.
 */
export function sanitizeBlogHtml(html: string | null | undefined): string {
  if (html == null || html.trim() === '') return '';
  if (!blogOptions) {
    blogOptions = {
      ...BASE_OPTIONS,
      allowedTags: [...ALLOWED_TAGS, ...EMBED_TAGS].filter((t) => t !== 'h1'),
      allowedSchemesByTag: {
        ...(BASE_OPTIONS.allowedSchemesByTag as Record<string, string[]>),
        a: [...(BASE_OPTIONS.allowedSchemes as string[]), 'product'],
      },
      transformTags: {
        ...SHARED_TRANSFORMS,
        a: linkRefAnchorAttribs,
        h1: 'h2',
      },
    };
  }
  let out = sanitizeHtml(html, blogOptions).trim();
  if (out === '') return '';
  out = out.replace(IFRAME_BODY_RE, '<iframe$1></iframe>');
  out = out
    .replace(VIDEO_RE, (whole: string, attrs: string, body: string) =>
      /\ssrc="/.test(attrs) || /<source\s/.test(body) ? whole : '',
    )
    .trim();
  if (out === '') return '';
  return normalizeUploadUrlsInText(out, apiUploadHosts()).text;
}
