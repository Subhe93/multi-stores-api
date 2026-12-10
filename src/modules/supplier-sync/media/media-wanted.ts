import {
  COLOR_IMAGES_MAX,
  GALLERY_CAP_LINK,
  GALLERY_CAP_PER_KIND,
  GALLERY_KIND_ORDER,
  MODEL_MEDIA_MAX,
  SIZE_CHART_MAX,
  type MediaMode,
} from './media.constants';
import { checkMediaUrl } from './media-url';
import type {
  MediaApplied,
  WantedMediaItem,
  WantedModelMedia,
} from './media.types';

// The wanted set of one model (PHASE5-DESIGN 4.1). Pure: the ledger row of
// the model, its ledger variants and the settings in, the addresses out.

export interface WantedSettings {
  mode: MediaMode;
  /** Gallery cap of the connection (4 to 12); `link` mode caps at 5. */
  gallery_cap: number;
  /** The connector's exact media hosts. */
  hosts: readonly string[];
  /** API hosts of the connector: never a media host. */
  apiHosts: readonly string[];
}

export interface WantedModelInput {
  supplier_code: string;
  raw: unknown;
}

export interface WantedVariantInput {
  supplier_sku: string;
  color_code: string | null;
  state: string;
  raw: unknown;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
const byText = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;

/**
 * wantedMedia(model, variants, settings):
 *   - gallery: `raw.images_by_kind` in the order model, views, details,
 *     other, child; per-kind caps; duplicates dropped; the gallery cap;
 *   - color: per colour code (ascending), the `raw.image` of the first
 *     ACTIVE variant in item-code order (the order phase 2 uses for every
 *     "first") that has one; a colour whose variants are all inactive keeps
 *     its picture only when the run wrote one before (`previous`);
 *   - size_chart: `raw.measure_images` (copy mode only), at most 2;
 *   - main image: a model without a gallery image takes its first colour's
 *     picture as its only gallery entry;
 *   - at most 70 distinct addresses: size chart cut first, then colours from
 *     the end, then the gallery from the end.
 * Every address must pass checkMediaUrl (exact host list); refused ones are
 * counted. Swatch addresses are counted, never wanted.
 */
export function wantedMedia(
  model: WantedModelInput,
  variants: readonly WantedVariantInput[],
  settings: WantedSettings,
  previous: MediaApplied | null = null,
): WantedModelMedia {
  const raw = isObject(model.raw) ? model.raw : {};
  const byKind = isObject(raw.images_by_kind) ? raw.images_by_kind : {};
  let refused = 0;
  const valid = (url: string): boolean => {
    const ok = checkMediaUrl(url, {
      hosts: settings.hosts,
      apiHosts: settings.apiHosts,
    }).ok;
    if (!ok) refused += 1;
    return ok;
  };

  // -- Gallery ----------------------------------------------------------------
  const cap = Math.max(
    1,
    settings.mode === 'link'
      ? Math.min(settings.gallery_cap, GALLERY_CAP_LINK)
      : settings.gallery_cap,
  );
  const seen = new Set<string>();
  let gallery: WantedMediaItem[] = [];
  for (const kind of GALLERY_KIND_ORDER) {
    let taken = 0;
    for (const url of strings(byKind[kind])) {
      if (gallery.length >= cap || taken >= GALLERY_CAP_PER_KIND[kind]) break;
      if (seen.has(url)) continue;
      if (!valid(url)) continue;
      seen.add(url);
      taken += 1;
      gallery.push({
        role: 'gallery',
        url,
        gallery_kind: kind,
        position: gallery.length,
      });
    }
  }

  // -- Colours ----------------------------------------------------------------
  const sorted = [...variants].sort((a, b) =>
    byText(a.supplier_sku, b.supplier_sku),
  );
  const byColor = new Map<string, WantedVariantInput[]>();
  for (const v of sorted) {
    if (typeof v.color_code !== 'string' || v.color_code === '') continue;
    const list = byColor.get(v.color_code) ?? [];
    list.push(v);
    byColor.set(v.color_code, list);
  }
  let colorVaries = false;
  const swatches = new Set<string>();
  for (const v of sorted) {
    const sw = isObject(v.raw) ? v.raw.color_swatch_url : null;
    if (typeof sw === 'string' && sw) swatches.add(sw);
  }
  const imageOf = (v: WantedVariantInput): string | null => {
    const img = isObject(v.raw) ? v.raw.image : null;
    return typeof img === 'string' && img ? img : null;
  };
  let colors: WantedMediaItem[] = [];
  for (const code of [...byColor.keys()].sort(byText)) {
    if (colors.length >= COLOR_IMAGES_MAX) break;
    const list = byColor.get(code)!;
    const active = list.filter((v) => v.state === 'ACTIVE');
    const pool =
      active.length > 0
        ? active
        : previous && Object.hasOwn(previous.colors, code)
          ? list
          : [];
    let chosen: string | null = null;
    for (const v of pool) {
      const img = imageOf(v);
      if (img === null) continue;
      if (chosen === null) {
        // Checked once per distinct address (a refusal is counted once).
        if (!valid(img)) continue;
        chosen = img;
      } else if (img !== chosen) {
        colorVaries = true;
      }
    }
    if (chosen !== null) {
      colors.push({
        role: 'color',
        url: chosen,
        color_code: code,
        position: colors.length,
      });
    }
  }

  // -- Size chart (copy mode only: the facts route reads stored files) -------
  let sizeChart: WantedMediaItem[] = [];
  if (settings.mode === 'copy') {
    const chartSeen = new Set<string>();
    for (const url of strings(raw.measure_images)) {
      if (sizeChart.length >= SIZE_CHART_MAX) break;
      if (chartSeen.has(url) || !valid(url)) continue;
      chartSeen.add(url);
      sizeChart.push({ role: 'size_chart', url, position: sizeChart.length });
    }
  }

  // -- Main image fallback ----------------------------------------------------
  if (gallery.length === 0 && colors.length > 0) {
    gallery = [{ role: 'gallery', url: colors[0].url, position: 0 }];
  }

  // -- Hard cap on distinct addresses -----------------------------------------
  let capped = false;
  const distinct = (): number =>
    new Set([...gallery, ...colors, ...sizeChart].map((i) => i.url)).size;
  while (distinct() > MODEL_MEDIA_MAX) {
    capped = true;
    if (sizeChart.length) sizeChart = sizeChart.slice(0, -1);
    else if (colors.length) colors = colors.slice(0, -1);
    else gallery = gallery.slice(0, -1);
  }

  return {
    model_code: model.supplier_code,
    gallery,
    colors,
    size_chart: sizeChart,
    refused,
    capped,
    color_varies: colorVaries,
    swatch_images: swatches.size,
  };
}

/** Every distinct address of a wanted set, main image first. */
export function wantedUrls(w: WantedModelMedia): string[] {
  const out: string[] = [];
  for (const item of [...w.gallery, ...w.colors, ...w.size_chart]) {
    if (!out.includes(item.url)) out.push(item.url);
  }
  return out;
}
