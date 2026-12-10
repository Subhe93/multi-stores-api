import { canonicalJson } from '../connectors/normalize.util';
import { readOptionConfig } from '../apply/option-builder';
import {
  MEDIA_EMPTY_CONFIRM_PLANS,
  type MediaIssueCode,
  type MediaMode,
  type MediaSourceStatus,
} from './media.constants';
import { mediaTargetHash, type MediaTarget } from './media-hash';
import { wantedUrls } from './media-wanted';
import type {
  MediaApplied,
  MediaAppliedRef,
  MediaLock,
  MediaModelPlan,
  WantedModelMedia,
} from './media.types';

// The planner of one model (PHASE5-DESIGN sections 4, 12 and 13). Pure: the
// wanted set, the source rows, what the run wrote before and the shop rows
// in; what to write out.
//
// Ownership is decided per ADDRESS, never per row id (a dashboard save
// recreates every image row):
//   - a product image whose address is not one the run wrote is the owner's:
//     never updated, moved, un-featured or deleted;
//   - an address the run wrote that is no longer on the product was removed
//     by the owner: its source goes to `dropped.gallery`, never added again;
//   - `imageMap[value]` equal to what the run wrote for the colour is the
//     run's; different or deleted is the owner's (`dropped.colors`);
//   - order and featured flag of an existing row are never written;
//   - a lock on the model stops everything.

/** A source row as the planner needs it. */
export interface PlannerSource {
  id: string;
  status: MediaSourceStatus;
  /**
   * The address a product would carry for it: copy mode, the largest stored
   * file of its blob (null while none is stored); link mode, the supplier's
   * address itself.
   */
  address: string | null;
}

export interface ShopImageRow {
  id: string;
  url: string;
  sort_order: number;
  is_featured: boolean;
}

/** The product as read under the store's creator (product-level images only). */
export interface MediaShopState {
  product_id: string;
  status: string;
  images: ShopImageRow[];
  config: unknown;
}

/** What phase 2 wrote that the media run reads (SupplierModel.applied.product). */
export interface ImportFacts {
  image_mode: 'none' | 'supplier_url';
  color_option: string | null;
  /** Colour code -> colour value as the import wrote it. */
  color_values: Record<string, string>;
}

export interface MediaPlanInput {
  mode: MediaMode;
  wanted: WantedModelMedia;
  /** By supplier address. */
  sources: ReadonlyMap<string, PlannerSource>;
  applied: MediaApplied | null;
  lock: MediaLock | null;
  previous_hash: string | null;
  imported: ImportFacts | null;
  shop: MediaShopState | null;
  /** Suffixes of the supplier's media hosts (adoption of the phase 2 pilot rows). */
  media_host_suffixes: readonly string[];
  /** False when the ledger read did not finish its MISSING sweep: nothing is removed. */
  removals_allowed: boolean;
}

/** The plan as the writer executes it: the contract plan plus what it was made from. */
export interface MediaWritePlan extends MediaModelPlan {
  /** Name of the colour option entry of the config (null: no colour option). */
  color_option: string | null;
  /**
   * For every colour value the plan sets or removes: the imageMap entry the
   * plan was made from (null = absent). Inside the transaction an entry that
   * differs is the owner's and is left alone.
   */
  colors_before: Record<string, string | null>;
}

export interface MediaPlanIssue {
  code: MediaIssueCode;
  count: number;
}

/** Counters the removal guard adds up over the whole plan (section 10.4). */
export interface MediaGuardFacts {
  /** The model had sync-owned references before this plan. */
  had_media: boolean;
  /** Sync-owned references (gallery rows and colour entries) on the product. */
  sync_refs: number;
  /** Of those, how many this plan would remove. */
  removed_refs: number;
  /** The product's featured image is a sync-owned one this plan removes. */
  loses_featured: boolean;
}

export type MediaPlanOutcome =
  | { action: 'LOCKED'; issues: MediaPlanIssue[]; guard: MediaGuardFacts }
  | {
      action: 'WAITING';
      /** Wanted sources not fetched yet. */
      pending: number;
      /** Ledger-only update (the "two plans agree" counter), or null. */
      ledger: MediaApplied | null;
      issues: MediaPlanIssue[];
      guard: MediaGuardFacts;
    }
  | {
      action: 'UNCHANGED';
      hash: string;
      issues: MediaPlanIssue[];
      guard: MediaGuardFacts;
    }
  | {
      action: 'WRITE';
      plan: MediaWritePlan;
      /** The plan changes shop rows (not only the ledger). */
      shop_change: boolean;
      issues: MediaPlanIssue[];
      guard: MediaGuardFacts;
    };

const FINAL: ReadonlySet<MediaSourceStatus> = new Set([
  'STORED',
  'SOURCE_GONE',
  'FAILED',
  'SKIPPED',
  'QUARANTINED',
]);

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function onSupplierHost(url: string, suffixes: readonly string[]): boolean {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    return (
      u.protocol === 'https:' &&
      suffixes.some((s) => host.endsWith(s.toLowerCase()))
    );
  } catch {
    return false;
  }
}

export function emptyApplied(mode: MediaMode): MediaApplied {
  return {
    v: 1,
    mode,
    gallery: [],
    colors: {},
    size_chart: [],
    dropped: { gallery: [], colors: [] },
    empty_plans: 0,
  };
}

/** The colour entry's imageMap of a stored option config (copy, own keys only). */
function imageMapOf(config: unknown, name: string | null): Record<string, string> | null {
  if (name === null) return null;
  const entry = readOptionConfig(config).find((e) => e.name === name);
  if (!entry) return null;
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  const map = (entry as Record<string, unknown>).imageMap;
  if (isObject(map)) {
    for (const [k, v] of Object.entries(map)) {
      if (typeof v === 'string') out[k] = v;
    }
  }
  return out;
}

/**
 * Plans one model. Order of the decisions:
 *   1. lock -> LOCKED;
 *   2. guard facts (computed before anything waits, so a dry run counts them);
 *   3. copy mode: a wanted source still PENDING / FETCHING -> WAITING (a
 *      product never shows half a gallery that grows picture by picture);
 *   4. a wanted set that dropped from some pictures to none waits until
 *      MEDIA_EMPTY_CONFIRM_PLANS whole plans in a row agree (not for mode off);
 *   5. equal target hash -> UNCHANGED (shop rows not compared);
 *   6. the address diff against the shop rows.
 */
export function planModelMedia(input: MediaPlanInput): MediaPlanOutcome {
  const { mode, wanted, applied, shop, imported } = input;
  const issues: MediaPlanIssue[] = [];
  const issue = (code: MediaIssueCode, count = 1) => {
    if (count > 0) issues.push({ code, count });
  };
  issue('MEDIA_URL_REFUSED', wanted.refused);
  if (wanted.capped) issue('MEDIA_MODEL_CAPPED');
  if (wanted.color_varies) issue('COLOR_IMAGE_VARIES');

  const prev = applied;
  const adopting =
    prev === null && imported?.image_mode === 'supplier_url' && shop !== null;
  const shopImages = shop
    ? [...shop.images].sort((a, b) => a.sort_order - b.sort_order)
    : [];
  const shopUrls = new Set(shopImages.map((i) => i.url));
  const colorMap = shop ? imageMapOf(shop.config, imported?.color_option ?? null) : null;
  const colorValues = imported?.color_values ?? {};

  // -- Sync-owned references found on the product ------------------------------
  const prevDropped = new Set(prev?.dropped.gallery ?? []);
  const dropped = {
    gallery: new Set(prev?.dropped.gallery ?? []),
    colors: new Set(prev?.dropped.colors ?? []),
  };
  let ownerRemoved = 0;
  const syncGallery: MediaAppliedRef[] = [];
  if (adopting) {
    for (const img of shopImages) {
      if (onSupplierHost(img.url, input.media_host_suffixes)) {
        syncGallery.push({ url: img.url, src: input.sources.get(img.url)?.id ?? '' });
      }
    }
  } else if (prev) {
    for (const ref of prev.gallery) {
      if (shop && !shopUrls.has(ref.url)) {
        if (!dropped.gallery.has(ref.src)) ownerRemoved += 1;
        dropped.gallery.add(ref.src);
      } else {
        syncGallery.push(ref);
      }
    }
  }
  // Colour codes whose current entry is still what the run wrote (or adopted).
  const syncColors = new Map<string, MediaAppliedRef>();
  for (const [code, value] of Object.entries(colorValues)) {
    const cur = colorMap && Object.hasOwn(colorMap, value) ? colorMap[value] : undefined;
    const p = prev?.colors[code];
    if (p) {
      if (cur === p.url) syncColors.set(code, p);
      else if (colorMap !== null) {
        if (!dropped.colors.has(code)) ownerRemoved += 1;
        dropped.colors.add(code);
      }
    } else if (
      adopting &&
      typeof cur === 'string' &&
      onSupplierHost(cur, input.media_host_suffixes)
    ) {
      syncColors.set(code, { url: cur, src: input.sources.get(cur)?.id ?? '' });
    }
  }
  issue('MEDIA_OWNER_REMOVED', ownerRemoved);

  // -- Guard facts ----------------------------------------------------------------
  const wantedSrc = new Set<string>();
  if (mode !== 'off') {
    for (const url of wantedUrls(wanted)) {
      const s = input.sources.get(url);
      if (s) wantedSrc.add(s.id);
    }
  }
  const wantedColorCodes = new Set(
    mode === 'off' ? [] : wanted.colors.map((c) => c.color_code ?? ''),
  );
  const removedGallery = syncGallery.filter((r) => !wantedSrc.has(r.src));
  const removedColors = [...syncColors.entries()].filter(
    ([code, ref]) => !wantedColorCodes.has(code) || !wantedSrc.has(ref.src),
  );
  const featured = shopImages.find((i) => i.is_featured)?.url ?? null;
  const guard: MediaGuardFacts = {
    had_media: syncGallery.length + syncColors.size > 0,
    sync_refs: syncGallery.length + syncColors.size,
    removed_refs: removedGallery.length + removedColors.length,
    loses_featured:
      featured !== null && removedGallery.some((r) => r.url === featured),
  };

  if (input.lock) {
    return { action: 'LOCKED', issues: [{ code: 'MEDIA_LOCKED', count: 1 }], guard };
  }

  // -- Waiting for files ---------------------------------------------------------
  if (mode === 'copy') {
    let pending = 0;
    for (const url of wantedUrls(wanted)) {
      const s = input.sources.get(url);
      if (!s || !FINAL.has(s.status)) pending += 1;
    }
    if (pending > 0) {
      return { action: 'WAITING', pending, ledger: null, issues, guard };
    }
  }

  // -- Target addresses ----------------------------------------------------------
  const resolve = (url: string): { src: string; address: string } | null => {
    const s = input.sources.get(url);
    if (!s) return null;
    const address = mode === 'link' ? url : s.address;
    return address ? { src: s.id, address } : null;
  };
  const targetGallery: Array<{ src: string; address: string }> = [];
  const targetColors: Record<string, { src: string; address: string }> = {};
  const targetChart: string[] = [];
  if (mode !== 'off') {
    for (const item of wanted.gallery) {
      const r = resolve(item.url);
      if (!r || prevDropped.has(r.src)) continue;
      if (targetGallery.some((t) => t.address === r.address)) continue;
      targetGallery.push(r);
    }
    for (const item of wanted.colors) {
      const r = resolve(item.url);
      if (r && item.color_code) targetColors[item.color_code] = r;
    }
    if (mode === 'copy') {
      for (const item of wanted.size_chart) {
        const r = resolve(item.url);
        if (r && !targetChart.includes(r.address)) targetChart.push(r.address);
      }
    }
  }
  const removals = input.removals_allowed || mode === 'off';
  // The hash is taken over what the run WANTS, with the drops it knew
  // before this plan: the shop rows play no part, so an equal hash means
  // they are not even compared.
  const target: MediaTarget = {
    mode,
    gallery: targetGallery.map((t) => [t.src, t.address]),
    colors: Object.fromEntries(
      Object.entries(targetColors).map(([c, t]) => [c, [t.src, t.address]]),
    ),
    size_chart: targetChart,
    removals,
  };
  const hash = mediaTargetHash(target);

  // -- "All pictures gone" needs two whole plans that agree ---------------------
  const targetEmpty =
    targetGallery.length === 0 && Object.keys(targetColors).length === 0;
  const prevHadAny =
    !!prev && (prev.gallery.length > 0 || Object.keys(prev.colors).length > 0);
  let emptyPlans = 0;
  if (mode !== 'off' && targetEmpty && prevHadAny) {
    emptyPlans = (prev?.empty_plans ?? 0) + 1;
    if (emptyPlans < MEDIA_EMPTY_CONFIRM_PLANS) {
      return {
        action: 'WAITING',
        pending: 0,
        ledger: { ...prev!, empty_plans: emptyPlans },
        issues,
        guard,
      };
    }
  }

  if (hash === input.previous_hash && prev !== null && !adopting) {
    return { action: 'UNCHANGED', hash, issues, guard };
  }
  if (!shop) {
    // The product is gone: nothing to write to; the ledger keeps its state.
    return { action: 'UNCHANGED', hash, issues, guard };
  }

  // Drops found in this plan (the owner removed a picture since the last write).
  for (let i = targetGallery.length - 1; i >= 0; i--) {
    if (dropped.gallery.has(targetGallery[i].src)) targetGallery.splice(i, 1);
  }

  // -- Gallery diff -----------------------------------------------------------------
  const targetBySrc = new Map(targetGallery.map((t) => [t.src, t]));
  const used = new Set<string>();
  const nextBySrc = new Map<string, MediaAppliedRef>();
  const replace: Array<{ from: string; to: string }> = [];
  const removeCandidates: Array<{ ref: MediaAppliedRef; index: number }> = [];
  syncGallery.forEach((ref, index) => {
    const t = ref.src ? targetBySrc.get(ref.src) : undefined;
    if (t && !used.has(t.src)) {
      used.add(t.src);
      if (t.address !== ref.url) replace.push({ from: ref.url, to: t.address });
      nextBySrc.set(t.src, { url: t.address, src: t.src });
    } else {
      removeCandidates.push({ ref, index });
    }
  });
  const additions = targetGallery.filter(
    (t) => !used.has(t.src) && !shopUrls.has(t.address),
  );
  const remove: string[] = [];
  const kept: MediaAppliedRef[] = [];
  for (const { ref, index } of removeCandidates) {
    if (!removals) {
      kept.push(ref);
      continue;
    }
    // An address replaced by another in the same role and position is
    // updated in place (order, featured flag and alt text kept).
    const at = additions.findIndex((a) => targetGallery.indexOf(a) === index);
    if (at >= 0) {
      const a = additions.splice(at, 1)[0];
      used.add(a.src);
      replace.push({ from: ref.url, to: a.address });
      nextBySrc.set(a.src, { url: a.address, src: a.src });
    } else {
      remove.push(ref.url);
    }
  }
  for (const a of additions) {
    used.add(a.src);
    nextBySrc.set(a.src, { url: a.address, src: a.src });
  }
  const nextGallery: MediaAppliedRef[] = [];
  for (const t of targetGallery) {
    const ref = nextBySrc.get(t.src);
    if (ref) nextGallery.push(ref);
  }
  for (const ref of kept) {
    if (ref.src && !nextGallery.some((r) => r.url === ref.url)) nextGallery.push(ref);
  }

  // -- Colour images ----------------------------------------------------------------
  const set: Record<string, string> = {};
  const removeValues: string[] = [];
  const before: Record<string, string | null> = {};
  const nextColors: Record<string, MediaAppliedRef> = {};
  let unmapped = 0;
  const codes = new Set([...Object.keys(targetColors), ...syncColors.keys()]);
  for (const code of [...codes].sort()) {
    const t = targetColors[code];
    const value = Object.hasOwn(colorValues, code) ? colorValues[code] : undefined;
    if (value === undefined || colorMap === null) {
      if (t) unmapped += 1;
      continue;
    }
    if (dropped.colors.has(code)) continue;
    const cur = Object.hasOwn(colorMap, value) ? colorMap[value] : undefined;
    const mine = syncColors.get(code);
    if (t) {
      if (cur === undefined) {
        set[value] = t.address;
        before[value] = null;
        nextColors[code] = { url: t.address, src: t.src };
      } else if (mine) {
        if (cur !== t.address) {
          set[value] = t.address;
          before[value] = cur;
        }
        nextColors[code] = { url: t.address, src: t.src };
      }
      // Otherwise the owner's own picture for this value: left alone.
    } else if (mine) {
      if (removals) {
        removeValues.push(value);
        before[value] = cur ?? null;
      } else {
        nextColors[code] = mine;
      }
    }
  }
  issue('COLOR_VALUE_UNMAPPED', unmapped);

  const nextApplied: MediaApplied = {
    v: 1,
    mode,
    gallery: nextGallery,
    colors: nextColors,
    size_chart: targetChart,
    dropped: {
      gallery: [...dropped.gallery].filter(Boolean).sort(),
      colors: [...dropped.colors].sort(),
    },
    empty_plans: targetEmpty && prevHadAny ? emptyPlans : 0,
  };

  const shopChange =
    additions.length > 0 ||
    replace.length > 0 ||
    remove.length > 0 ||
    Object.keys(set).length > 0 ||
    removeValues.length > 0;
  const plan: MediaWritePlan = {
    model_code: wanted.model_code,
    product_id: shop.product_id,
    gallery: {
      add: additions.map((a) => a.address),
      replace,
      remove,
      feature_first: additions.length > 0 || remove.length > 0 || replace.length > 0,
    },
    colors: { set, remove: removeValues },
    next_applied: nextApplied,
    next_hash: hash,
    color_option: imported?.color_option ?? null,
    colors_before: before,
  };
  if (
    !shopChange &&
    prev !== null &&
    canonicalJson(prev) === canonicalJson(nextApplied) &&
    hash === input.previous_hash
  ) {
    return { action: 'UNCHANGED', hash, issues, guard };
  }
  return { action: 'WRITE', plan, shop_change: shopChange, issues, guard };
}
