import { SUPPORTED_LOCALES } from '../markets/market.types';
import type { BlogWidget } from './blog.types';

// Settings of the `blog` store app (M184 §4.1), kept in StoreApp.settings and
// never exposed in the storefront apps payload (the public blog routes return
// the `BlogMeta` the pages need). Two readers like the other apps: a lenient
// parse for the runtime (odd values fall back to the default, never throws)
// and a strict validation of the dashboard write (PUT /stores/my/apps/blog ->
// STORE_APP_SETTINGS_INVALID). Every key is optional on write.

export const BLOG_WIDGETS: readonly BlogWidget[] = Object.freeze([
  'search',
  'recent',
  'categories',
  'tags',
]);

export const BLOG_POSTS_PER_PAGE = { min: 6, max: 48, default: 12 } as const;
export const BLOG_RECENT_COUNT = { min: 1, max: 10, default: 5 } as const;
export const BLOG_TAG_LIMIT = { min: 5, max: 45, default: 45 } as const;
export const BLOG_SETTINGS_TITLE_MAX = 80;
export const BLOG_SETTINGS_DESCRIPTION_MAX = 300;

export interface BlogSettings {
  title: Record<string, string>;
  description: Record<string, string>;
  show_author: boolean;
  show_reading_time: boolean;
  show_share: boolean;
  posts_per_page: number;
  sidebar_widgets: BlogWidget[];
  sidebar_recent_count: number;
  sidebar_category_counts: boolean;
  sidebar_tag_limit: number;
}

const BOOLEAN_KEYS = [
  'show_author',
  'show_reading_time',
  'show_share',
  'sidebar_category_counts',
] as const;

const INT_KEYS = {
  posts_per_page: BLOG_POSTS_PER_PAGE,
  sidebar_recent_count: BLOG_RECENT_COUNT,
  sidebar_tag_limit: BLOG_TAG_LIMIT,
} as const;

const KNOWN_KEYS = new Set<string>([
  'title',
  'description',
  ...BOOLEAN_KEYS,
  ...Object.keys(INT_KEYS),
  'sidebar_widgets',
]);

const LOCALES = new Set<string>(SUPPORTED_LOCALES);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function inRange(v: unknown, r: { min: number; max: number }): v is number {
  return (
    typeof v === 'number' && Number.isInteger(v) && v >= r.min && v <= r.max
  );
}

function localeTexts(raw: unknown, max: number): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isRecord(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (!LOCALES.has(k) || typeof v !== 'string') continue;
    const t = v.trim();
    if (t && [...t].length <= max) out[k] = t;
  }
  return out;
}

function widgetList(raw: unknown): BlogWidget[] | null {
  if (!Array.isArray(raw)) return null;
  const out: BlogWidget[] = [];
  for (const w of raw) {
    if (!(BLOG_WIDGETS as readonly unknown[]).includes(w)) return null;
    if (out.includes(w as BlogWidget)) return null;
    out.push(w as BlogWidget);
  }
  return out;
}

/** Lenient read with defaults (§4.1). */
export function normalizeBlogSettings(raw: unknown): BlogSettings {
  const r = isRecord(raw) ? raw : {};
  return {
    title: localeTexts(r.title, BLOG_SETTINGS_TITLE_MAX),
    description: localeTexts(r.description, BLOG_SETTINGS_DESCRIPTION_MAX),
    show_author: r.show_author !== false,
    show_reading_time: r.show_reading_time !== false,
    show_share: r.show_share !== false,
    posts_per_page: inRange(r.posts_per_page, BLOG_POSTS_PER_PAGE)
      ? r.posts_per_page
      : BLOG_POSTS_PER_PAGE.default,
    sidebar_widgets: widgetList(r.sidebar_widgets) ?? [...BLOG_WIDGETS],
    sidebar_recent_count: inRange(r.sidebar_recent_count, BLOG_RECENT_COUNT)
      ? r.sidebar_recent_count
      : BLOG_RECENT_COUNT.default,
    sidebar_category_counts: r.sidebar_category_counts !== false,
    sidebar_tag_limit: inRange(r.sidebar_tag_limit, BLOG_TAG_LIMIT)
      ? r.sidebar_tag_limit
      : BLOG_TAG_LIMIT.default,
  };
}

/** Strict validation of a settings write: known keys, exact types and ranges. */
export function validateBlogSettings(raw: unknown): {
  ok: boolean;
  errors: string[];
} {
  if (!isRecord(raw)) {
    return { ok: false, errors: ['settings must be an object.'] };
  }
  const errors: string[] = [];
  for (const key of Object.keys(raw)) {
    if (!KNOWN_KEYS.has(key)) errors.push(`Unknown setting "${key}".`);
  }
  for (const key of BOOLEAN_KEYS) {
    if (key in raw && typeof raw[key] !== 'boolean')
      errors.push(`${key} must be true or false.`);
  }
  for (const [key, range] of Object.entries(INT_KEYS)) {
    if (key in raw && !inRange(raw[key], range))
      errors.push(`${key} must be a whole number ${range.min}..${range.max}.`);
  }
  for (const [key, max] of [
    ['title', BLOG_SETTINGS_TITLE_MAX],
    ['description', BLOG_SETTINGS_DESCRIPTION_MAX],
  ] as const) {
    if (!(key in raw)) continue;
    const v = raw[key];
    if (!isRecord(v)) {
      errors.push(`${key} must be an object of language texts.`);
      continue;
    }
    for (const [locale, text] of Object.entries(v)) {
      if (!LOCALES.has(locale))
        errors.push(`${key}: unknown language "${locale}".`);
      else if (typeof text !== 'string')
        errors.push(`${key}.${locale} must be text.`);
      else if ([...text.trim()].length > max)
        errors.push(`${key}.${locale} is longer than ${max} characters.`);
    }
  }
  if ('sidebar_widgets' in raw && widgetList(raw.sidebar_widgets) === null) {
    errors.push(
      'sidebar_widgets must list distinct widgets of search, recent, categories, tags.',
    );
  }
  return { ok: errors.length === 0, errors };
}
