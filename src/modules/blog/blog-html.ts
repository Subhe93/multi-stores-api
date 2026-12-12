import { PRODUCT_REF_RE } from '@multi-stores/core/link-ref';
import { htmlToPlainText } from '../feeds/feed-text';
import { BLOG_LIMITS } from './blog.types';

// M184: pure helpers over the SANITISED body HTML of a blog post translation
// (sanitizeBlogHtml output): product references, reading time, the automatic
// excerpt (D22) and the alt-text warning count. No I/O.

const ELLIPSIS = '…';

// The product embed of §9.4 (exact markup, written by the dashboard editor).
const PRODUCT_EMBED_RE =
  /<figure class="ms-product-embed">[\s\S]*?<\/figure>/gi;
// Elements whose text is not prose: media, captions, tables.
const NON_PROSE_RE =
  /<(iframe|video|figcaption|table|script|style)\b[^>]*>[\s\S]*?<\/\1>/gi;
const HREF_RE = /\shref="([^"]*)"/gi;
const IMG_RE = /<img\b([^>]*)>/gi;

/** Plain text of a body: tags stripped, entities decoded, one space between words. */
export function blogBodyText(html: string | null | undefined): string {
  if (!html) return '';
  return htmlToPlainText(html, Number.MAX_SAFE_INTEGER)
    .replace(/\s+/g, ' ')
    .trim();
}

/** Whitespace-separated words of a text. */
function words(text: string): string[] {
  return text.split(/\s+/).filter(Boolean);
}

/** `max(1, ceil(words / 200))` over the tag-stripped body (D10). */
export function readingMinutes(html: string | null | undefined): number {
  const n = words(blogBodyText(html)).length;
  return Math.max(1, Math.ceil(n / BLOG_LIMITS.reading_words_per_minute));
}

/**
 * Automatic excerpt (D22, WordPress `wp_trim_excerpt`): product embeds,
 * media, captions and tables removed, tags stripped, entities decoded,
 * whitespace collapsed, the first 55 words plus "…" when cut, at most 500
 * characters. Plain text; '' for an empty body.
 */
export function autoExcerpt(html: string | null | undefined): string {
  if (!html) return '';
  const prose = html.replace(PRODUCT_EMBED_RE, ' ').replace(NON_PROSE_RE, ' ');
  const all = words(blogBodyText(prose));
  if (!all.length) return '';
  const cut = all.length > BLOG_LIMITS.auto_excerpt_words;
  let text = all.slice(0, BLOG_LIMITS.auto_excerpt_words).join(' ');
  const max = BLOG_LIMITS.excerpt_max;
  if ([...text].length > max - 1) {
    const chars = [...text].slice(0, max - 1).join('');
    const space = chars.lastIndexOf(' ');
    text = (space > max * 0.6 ? chars.slice(0, space) : chars).trimEnd();
    return `${text}${ELLIPSIS}`;
  }
  return cut ? `${text}${ELLIPSIS}` : text;
}

/** Distinct lower-case product ids of `href="product:<uuid>"` links, document order. */
export function blogProductRefs(html: string | null | undefined): string[] {
  if (!html) return [];
  const out = new Set<string>();
  for (const m of html.matchAll(HREF_RE)) {
    const ref = PRODUCT_REF_RE.exec(m[1].trim());
    if (ref) out.add(ref[1].toLowerCase());
  }
  return [...out];
}

function attr(attrs: string, name: string): string | null {
  const m = new RegExp(`\\s${name}="([^"]*)"`, 'i').exec(attrs);
  return m ? m[1] : null;
}

/** Body images without a (non-blank) alt text: the publish warning of §5.1. */
export function imagesWithoutAlt(html: string | null | undefined): number {
  if (!html) return 0;
  let n = 0;
  for (const m of html.matchAll(IMG_RE)) {
    const alt = attr(m[1], 'alt');
    if (!alt || !alt.trim()) n++;
  }
  return n;
}

/** `src` of the first body image (OG / JSON-LD fallback), or null. */
export function firstImageUrl(html: string | null | undefined): string | null {
  if (!html) return null;
  for (const m of html.matchAll(IMG_RE)) {
    const src = attr(m[1], 'src');
    if (src && src.trim()) return src.trim();
  }
  return null;
}
