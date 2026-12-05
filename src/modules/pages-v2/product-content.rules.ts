/**
 * Rules of per-product page content (M180). Pure: no Prisma / Nest imports
 * (the only dependency besides the shared constants is the HTML sanitizer).
 *
 * A product owns at most one PRODUCT_CONTENT page. Its sections are root
 * rows from a fixed allow-list, capped in number, and never render an <h1>
 * (the product title is the page's only h1), neither through a heading
 * setting nor inside rich-text HTML. The product template may hold
 * one `product-content` slot section at its root, which marks where the
 * content is rendered.
 *
 * Every write path of the pages-v2 service (add, duplicate, tree reorder,
 * restore, publish, update) and the storefront read go through this module,
 * so the allow-list is checked in one place. Keys and limits come from
 * `@multi-stores/core/product-content` (shared with web and dashboard).
 */
import {
  isProductContentSectionAllowed,
  MAX_PRODUCT_CONTENT_SECTIONS,
  PRODUCT_CONTENT_APP_KEY,
  PRODUCT_CONTENT_KEPT_VERSIONS,
  PRODUCT_CONTENT_PAGE_TYPE,
  PRODUCT_CONTENT_SLOT_KEY,
} from '@multi-stores/core/product-content';
import { sanitizeProductContentHtml } from '../../common/html/creator-html';

export {
  isProductContentSectionAllowed,
  MAX_PRODUCT_CONTENT_SECTIONS,
  PRODUCT_CONTENT_APP_KEY,
  PRODUCT_CONTENT_KEPT_VERSIONS,
  PRODUCT_CONTENT_PAGE_TYPE,
  PRODUCT_CONTENT_SLOT_KEY,
};

/** Page type that may hold the slot section. */
export const PRODUCT_CONTENT_SLOT_PAGE_TYPE = 'PRODUCT_TEMPLATE';

export type ProductContentRuleErrorCode =
  | 'PRODUCT_CONTENT_SECTION_NOT_ALLOWED'
  | 'PRODUCT_CONTENT_TOO_MANY_SECTIONS'
  | 'PRODUCT_CONTENT_SLOT_NOT_ALLOWED';

export interface ProductContentRuleError {
  code: ProductContentRuleErrorCode;
  message: string;
  section_id?: string;
}

export function isProductContentPage(
  pageType: string | null | undefined,
): boolean {
  return pageType === PRODUCT_CONTENT_PAGE_TYPE;
}

export function isProductContentSlotKey(
  key: string | null | undefined,
): boolean {
  return key === PRODUCT_CONTENT_SLOT_KEY;
}

/**
 * Whether one more section may be placed on a content page.
 * `currentCount` = sections already on the page, not counting this one.
 * Returns null when it may.
 */
export function productContentSectionError(input: {
  section_key: string | null | undefined;
  parent_id?: string | null;
  currentCount: number;
}): ProductContentRuleError | null {
  if (!isProductContentSectionAllowed(input.section_key)) {
    return {
      code: 'PRODUCT_CONTENT_SECTION_NOT_ALLOWED',
      message: `Section "${input.section_key ?? ''}" cannot be used in product content`,
    };
  }
  if ((input.parent_id ?? null) !== null) {
    return {
      code: 'PRODUCT_CONTENT_SECTION_NOT_ALLOWED',
      message: 'Product content sections cannot be placed inside a container',
    };
  }
  if (input.currentCount >= MAX_PRODUCT_CONTENT_SECTIONS) {
    return {
      code: 'PRODUCT_CONTENT_TOO_MANY_SECTIONS',
      message: `Product content can hold at most ${MAX_PRODUCT_CONTENT_SECTIONS} sections`,
    };
  }
  return null;
}

/**
 * Checks a complete section list of a content page (publish, tree reorder):
 * every row an allowed key at the root, and no more rows than the cap.
 * Returns the first problem, or null.
 */
export function productContentListError(
  sections: readonly {
    id?: string;
    section_key: string;
    parent_id?: string | null;
  }[],
): ProductContentRuleError | null {
  for (const s of sections) {
    const err = productContentSectionError({
      section_key: s.section_key,
      parent_id: s.parent_id ?? null,
      currentCount: 0,
    });
    if (err) return s.id ? { ...err, section_id: s.id } : err;
  }
  if (sections.length > MAX_PRODUCT_CONTENT_SECTIONS) {
    return {
      code: 'PRODUCT_CONTENT_TOO_MANY_SECTIONS',
      message: `Product content can hold at most ${MAX_PRODUCT_CONTENT_SECTIONS} sections`,
    };
  }
  return null;
}

/**
 * Whether the slot section may be placed. Only meaningful for the slot key
 * (callers check isProductContentSlotKey first). `slotCount` = slot sections
 * already on the page, not counting this one. Returns null when it may.
 */
export function slotSectionError(input: {
  pageType: string | null | undefined;
  parent_id?: string | null;
  slotCount: number;
}): ProductContentRuleError | null {
  if (input.pageType !== PRODUCT_CONTENT_SLOT_PAGE_TYPE) {
    return {
      code: 'PRODUCT_CONTENT_SLOT_NOT_ALLOWED',
      message: 'The product content slot belongs on the product template only',
    };
  }
  if ((input.parent_id ?? null) !== null) {
    return {
      code: 'PRODUCT_CONTENT_SLOT_NOT_ALLOWED',
      message: 'The product content slot cannot be placed inside a container',
    };
  }
  if (input.slotCount >= 1) {
    return {
      code: 'PRODUCT_CONTENT_SLOT_NOT_ALLOWED',
      message: 'The product template already has a product content slot',
    };
  }
  return null;
}

/** Keys whose value picks an HTML tag for a heading or text line. */
function isHeadingTagKey(key: string): boolean {
  return (
    key === 'level' ||
    key === 'heading_level' ||
    key.endsWith('_level') ||
    key.endsWith('_tag')
  );
}

/**
 * Keys whose value is rich-text HTML that the storefront prints raw: the
 * `html` field of `rich-text` and, by the builder's naming rule, any
 * `*_html` field. Every other text field of the allowed sections is plain
 * text that React escapes, so it is left as it is.
 */
function isHtmlKey(key: string): boolean {
  return key === 'html' || key.endsWith('_html');
}

/**
 * Deep copy of `value`, safe for a product content page:
 *   - every heading-tag choice of `h1` becomes `h2`: `heading_level`, a
 *     block's `level`, and the `*_level` / `*_tag` fields (subheading_tag,
 *     eyebrow_tag), at any depth;
 *   - every rich-text HTML string (`html`, `*_html`, at any depth) goes
 *     through sanitizeProductContentHtml: `<h1>` becomes `<h2>` and active
 *     content (script, iframe, handlers) is dropped.
 * Other values are returned as they are. Idempotent.
 */
export function sanitizeContentHeadings<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((v) => sanitizeContentHeadings(v)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (
        typeof v === 'string' &&
        isHeadingTagKey(k) &&
        v.trim().toLowerCase() === 'h1'
      ) {
        out[k] = 'h2';
      } else if (typeof v === 'string' && isHtmlKey(k)) {
        out[k] = sanitizeProductContentHtml(v);
      } else {
        out[k] = sanitizeContentHeadings(v);
      }
    }
    return out as T;
  }
  return value;
}

/**
 * A content section with its settings and every translation's content
 * heading-sanitized (see sanitizeContentHeadings). Other fields are kept.
 */
export function sanitizeContentSection<
  T extends {
    settings?: unknown;
    translations?: readonly { content?: unknown }[] | null;
  },
>(section: T): T {
  const out: Record<string, unknown> = { ...section };
  if (section.settings !== undefined && section.settings !== null) {
    out.settings = sanitizeContentHeadings(section.settings);
  }
  if (Array.isArray(section.translations)) {
    out.translations = section.translations.map((t) =>
      t && typeof t === 'object' && 'content' in t
        ? { ...t, content: sanitizeContentHeadings(t.content) }
        : t,
    );
  }
  return out as T;
}

export interface PublicContentSection {
  id: string;
  parent_id: null;
  section_key: string;
  settings: unknown;
  sort_order: number;
  translations: { locale: string; content: unknown }[];
}

/**
 * The sections of a published content snapshot as the storefront may see
 * them: allowed keys only, root rows only, at most the cap, headings
 * sanitized, renumbered 0..n-1, and each section's translations reduced to
 * `locales` (requested locale and primary locales). When a section has
 * translations but none in `locales`, its first row is kept so the
 * renderer's "first row" fallback still has content.
 *
 * Snapshots are frozen, so this runs on every read: a snapshot published
 * under older (wider) rules never leaks a section the rules no longer allow.
 */
export function filterPublishedContentSections(
  snapshot: unknown,
  locales: readonly (string | null | undefined)[],
): PublicContentSection[] {
  const raw =
    snapshot && typeof snapshot === 'object'
      ? (snapshot as { sections?: unknown }).sections
      : null;
  if (!Array.isArray(raw)) return [];
  const wanted = new Set(
    locales
      .filter((l): l is string => typeof l === 'string' && l.trim() !== '')
      .map((l) => l.trim().toLowerCase()),
  );
  const out: PublicContentSection[] = [];
  for (const entry of raw) {
    if (out.length >= MAX_PRODUCT_CONTENT_SECTIONS) break;
    if (!entry || typeof entry !== 'object') continue;
    const s = entry as Record<string, unknown>;
    if (!isProductContentSectionAllowed(s.section_key)) continue;
    if ((s.parent_id ?? null) !== null) continue;
    // Publish snapshots carry no hidden rows; a restore point does.
    if (s.is_hidden === true) continue;
    const all = (Array.isArray(s.translations) ? s.translations : []).filter(
      (t): t is { locale: string; content: unknown } =>
        !!t &&
        typeof t === 'object' &&
        typeof (t as { locale?: unknown }).locale === 'string',
    );
    let kept = all.filter((t) => wanted.has(t.locale.toLowerCase()));
    if (kept.length === 0 && all.length > 0) kept = [all[0]];
    out.push({
      id: typeof s.id === 'string' ? s.id : `content-${out.length}`,
      parent_id: null,
      section_key: s.section_key,
      settings: sanitizeContentHeadings(s.settings ?? {}),
      sort_order: out.length,
      translations: kept.map((t) => ({
        locale: t.locale,
        content: sanitizeContentHeadings(t.content ?? {}),
      })),
    });
  }
  return out;
}
