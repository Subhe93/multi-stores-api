import type { Prisma } from '@prisma/client';
import {
  DEFAULT_WRITE_PAUSE_MS,
  IMAGE_PILOT_MAX_MODELS,
  MAX_WRITE_PAUSE_MS,
  MIN_WRITE_PAUSE_MS,
  normalizeModelCodes,
  SUPPLIER_ORIGINS,
  type RunTrigger,
  type SupplierOrigin,
} from '../supplier-sync.constants';
import {
  GALLERY_CAP_DEFAULT,
  GALLERY_CAP_MAX,
  GALLERY_CAP_MIN,
  MEDIA_DAILY_MB_DEFAULT,
  MEDIA_DAILY_MB_MAX,
  MEDIA_DAILY_MB_MIN,
  MEDIA_MAX_FILES_DEFAULT,
  MEDIA_MAX_FILES_MAX,
  MEDIA_MODES,
  MEDIA_MODE_DEFAULT,
  MEDIA_PAUSE_MS_DEFAULT,
  MEDIA_PAUSE_MS_MAX,
  MEDIA_PAUSE_MS_MIN,
  MEDIA_PERMISSION_REFERENCE_MAX,
  MEDIA_PURGE_MODES,
  MEDIA_QUOTA_MB_DEFAULT,
  MEDIA_QUOTA_MB_MIN,
  MEDIA_RECHECK_DAYS_DEFAULT,
  MEDIA_RECHECK_DAYS_MAX,
  type GalleryKind,
  type MediaIssueCode,
  type MediaMode,
  type MediaModelAction,
  type MediaPermissionAllows,
  type MediaPurgeMode,
  type MediaRole,
  type MediaSourceStatus,
  type MediaStage,
} from './media.constants';

// Contracts of the MEDIA run (plans/namez-business/PHASE5-DESIGN.md): the
// connection settings and the permission record, the run options and the
// queued snapshot, the wanted set, the per-model state on SupplierModel,
// the ports of the fetcher, the pipeline, the storage, the ledger and the
// shop writer, and the views of the owner routes.
//
// The run makes no call to the supplier API and never reads the stored
// login. A media address is never logged in full: issues carry the file
// name at most.

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const intIn = (v: unknown, min: number, max: number): number | null =>
  typeof v === 'number' && Number.isFinite(v)
    ? Math.min(max, Math.max(min, Math.floor(v)))
    : null;
const textOf = (v: unknown): string | null =>
  typeof v === 'string' && v ? v : null;

// =============================================================================
// 1. Connection settings (flat `media_*` keys of SupplierConnection.config)
// =============================================================================

/**
 * The owner's record that the supplier's written permission exists
 * (section 3). The code cannot know what the supplier wrote; the record
 * makes the decision visible and dated.
 */
export interface MediaPermission {
  allows: MediaPermissionAllows;
  /** User id of the owner who confirmed. */
  confirmed_by: string;
  /** ISO time. */
  confirmed_at: string;
  /** For example "email from the supplier, 2026-12-xx"; at most 200 characters. */
  reference: string;
}

export function readMediaPermission(raw: unknown): MediaPermission | null {
  if (!isObject(raw)) return null;
  const allows =
    raw.allows === 'copy' ? 'copy' : raw.allows === 'link' ? 'link' : null;
  const by = textOf(raw.confirmed_by);
  const at = textOf(raw.confirmed_at);
  const reference = textOf(raw.reference);
  if (!allows || !by || !at || !reference) return null;
  if (Number.isNaN(Date.parse(at))) return null;
  return {
    allows,
    confirmed_by: by,
    confirmed_at: at,
    reference: reference.slice(0, MEDIA_PERMISSION_REFERENCE_MAX),
  };
}

/** `copy` needs a record that allows copy; `link` needs either. */
export function permissionCovers(
  mode: MediaMode,
  permission: MediaPermission | null,
): boolean {
  if (mode === 'off') return true;
  if (!permission) return false;
  return mode === 'link' || permission.allows === 'copy';
}

export interface MediaSettings {
  mode: MediaMode;
  permission: MediaPermission | null;
  gallery_cap: number;
  pause_ms: number;
  /** Bytes downloaded per connection in 24 h, in MB. */
  daily_mb: number;
  /** Bytes stored per connection, in MB. */
  quota_mb: number;
  /** 0 = never re-check. */
  recheck_days: number;
}

/**
 * The media settings of SupplierConnection.config with every default
 * filled in. Lenient, never throws; the default mode is 'off'. The quota is
 * not capped here: above MEDIA_QUOTA_MB_OWNER_MAX only the admin may set it
 * (the route checks).
 */
export function resolveMediaSettings(config: unknown): MediaSettings {
  const o = isObject(config) ? config : {};
  const mode =
    typeof o.media_mode === 'string' &&
    (MEDIA_MODES as readonly string[]).includes(o.media_mode)
      ? (o.media_mode as MediaMode)
      : MEDIA_MODE_DEFAULT;
  return {
    mode,
    permission: readMediaPermission(o.media_permission),
    gallery_cap:
      intIn(o.media_gallery_cap, GALLERY_CAP_MIN, GALLERY_CAP_MAX) ??
      GALLERY_CAP_DEFAULT,
    pause_ms:
      intIn(o.media_pause_ms, MEDIA_PAUSE_MS_MIN, MEDIA_PAUSE_MS_MAX) ??
      MEDIA_PAUSE_MS_DEFAULT,
    daily_mb:
      intIn(o.media_daily_mb, MEDIA_DAILY_MB_MIN, MEDIA_DAILY_MB_MAX) ??
      MEDIA_DAILY_MB_DEFAULT,
    quota_mb:
      intIn(o.media_quota_mb, MEDIA_QUOTA_MB_MIN, Number.MAX_SAFE_INTEGER) ??
      MEDIA_QUOTA_MB_DEFAULT,
    recheck_days:
      intIn(o.media_recheck_days, 0, MEDIA_RECHECK_DAYS_MAX) ??
      MEDIA_RECHECK_DAYS_DEFAULT,
  };
}

// =============================================================================
// 2. Run options and the queued snapshot (section 10.1)
// =============================================================================

export interface MediaRunOptions {
  /** The pilot allowlist; null = every imported model. */
  model_codes: string[] | null;
  origin: SupplierOrigin | null;
  max_files: number;
  recheck: boolean;
  retry_failed: boolean;
  purge: MediaPurgeMode;
  /** Dry run only: first bytes of up to 20 addresses. */
  sample_check: boolean;
  trigger: RunTrigger;
}

export const DEFAULT_MEDIA_OPTIONS: Readonly<MediaRunOptions> = Object.freeze({
  model_codes: null,
  origin: null,
  max_files: MEDIA_MAX_FILES_DEFAULT,
  recheck: false,
  retry_failed: false,
  purge: 'none',
  sample_check: true,
  trigger: 'manual',
});

/** Lenient reader of stored (or requested) MEDIA options; never throws. */
export function resolveMediaOptions(raw: unknown): MediaRunOptions {
  const o = isObject(raw) ? raw : {};
  return {
    model_codes: normalizeModelCodes(o.model_codes),
    origin:
      typeof o.origin === 'string' &&
      (SUPPLIER_ORIGINS as readonly string[]).includes(o.origin)
        ? (o.origin as SupplierOrigin)
        : null,
    max_files:
      intIn(o.max_files, 1, MEDIA_MAX_FILES_MAX) ?? MEDIA_MAX_FILES_DEFAULT,
    recheck: o.recheck === true,
    retry_failed: o.retry_failed === true,
    purge:
      typeof o.purge === 'string' &&
      (MEDIA_PURGE_MODES as readonly string[]).includes(o.purge)
        ? (o.purge as MediaPurgeMode)
        : 'none',
    sample_check: o.sample_check !== false,
    trigger: o.trigger === 'schedule' ? 'schedule' : 'manual',
  };
}

/** The bounded pilot: an allowlist of at most 50 models (no permission needed on a store that is not LIVE). */
export const isMediaPilot = (options: MediaRunOptions): boolean =>
  !!options.model_codes && options.model_codes.length <= IMAGE_PILOT_MAX_MODELS;

/**
 * The pilot is bounded over the life of the connection, not per run: the
 * models that already carry sync-owned pictures outside the list
 * (`outside`) count against the same 50. Without this, repeated pilots of
 * 50 could copy the whole catalogue before the supplier's permission is
 * recorded (security review M2). `outside` unknown (null) = no pilot.
 */
export const withinPilotBudget = (
  options: MediaRunOptions,
  outside: number | null,
): boolean =>
  isMediaPilot(options) &&
  outside !== null &&
  options.model_codes!.length + outside <= IMAGE_PILOT_MAX_MODELS;

/** What the API records under `options.queued` of a MEDIA run (R3). */
export interface MediaQueuedSettings {
  environment: string;
  mode: MediaMode;
  permission: MediaPermission | null;
  /** The run passed its limits as the bounded pilot (no permission record). */
  pilot: boolean;
  gallery_cap: number;
  pause_ms: number;
  daily_mb: number;
  quota_mb: number;
  recheck_days: number;
  write_pause_ms: number;
  /** The connector's exact media hosts when the run was queued. */
  media_hosts: string[];
  /** The whole successful production read the run plans from. */
  ledger_run_id: string;
  /** Apply only: the media dry run that allowed it. */
  dry_run_id: string | null;
}

/** `options.queued` of a MEDIA run row; null when a key is missing. */
export function storedMediaQueued(
  rawOptions: unknown,
): MediaQueuedSettings | null {
  if (!isObject(rawOptions)) return null;
  const q = rawOptions.queued;
  if (!isObject(q)) return null;
  const environment = textOf(q.environment);
  const ledgerRunId = textOf(q.ledger_run_id);
  if (!environment || !ledgerRunId) return null;
  if (
    typeof q.mode !== 'string' ||
    !(MEDIA_MODES as readonly string[]).includes(q.mode)
  ) {
    return null;
  }
  if (!Array.isArray(q.media_hosts)) return null;
  const hosts = q.media_hosts.filter(
    (h): h is string => typeof h === 'string' && !!h,
  );
  const s = resolveMediaSettings({
    media_mode: q.mode,
    media_permission: q.permission,
    media_gallery_cap: q.gallery_cap,
    media_pause_ms: q.pause_ms,
    media_daily_mb: q.daily_mb,
    media_quota_mb: q.quota_mb,
    media_recheck_days: q.recheck_days,
  });
  return {
    environment,
    mode: s.mode,
    permission: s.permission,
    pilot: q.pilot === true,
    gallery_cap: s.gallery_cap,
    pause_ms: s.pause_ms,
    daily_mb: s.daily_mb,
    quota_mb: s.quota_mb,
    recheck_days: s.recheck_days,
    write_pause_ms:
      intIn(q.write_pause_ms, MIN_WRITE_PAUSE_MS, MAX_WRITE_PAUSE_MS) ??
      DEFAULT_WRITE_PAUSE_MS,
    media_hosts: hosts,
    ledger_run_id: ledgerRunId,
    dry_run_id: textOf(q.dry_run_id),
  };
}

// =============================================================================
// 3. Wanted set and per-model state (sections 4, 9, 13)
// =============================================================================

/** One wanted address of one model. */
export interface WantedMediaItem {
  role: MediaRole;
  url: string;
  /** Gallery: the kind it came from. */
  gallery_kind?: GalleryKind;
  /** Color: the supplier colour code. */
  color_code?: string;
  /** Position inside its role. */
  position: number;
}

/** wantedMedia(model, variants, settings): the pure result for one model. */
export interface WantedModelMedia {
  model_code: string;
  gallery: WantedMediaItem[];
  /** By colour code, ascending. */
  colors: WantedMediaItem[];
  size_chart: WantedMediaItem[];
  /** Addresses refused by the rules of section 5.1 (counted, MEDIA_URL_REFUSED). */
  refused: number;
  /** Roles were cut at MODEL_MEDIA_MAX (MEDIA_MODEL_CAPPED). */
  capped: boolean;
  /** Variants of one colour carry different addresses (COLOR_IMAGE_VARIES). */
  color_varies: boolean;
  /** Swatch addresses seen (counted only, never fetched). */
  swatch_images: number;
}

/** An address the run wrote, and the source row it came from. */
export interface MediaAppliedRef {
  url: string;
  /** SupplierMediaSource.id */
  src: string;
}

/** SupplierModel.media_applied: what the media run last wrote. */
export interface MediaApplied {
  v: 1;
  mode: MediaMode;
  gallery: MediaAppliedRef[];
  /** By colour code. */
  colors: Record<string, MediaAppliedRef>;
  /** Stored size-chart addresses (copy mode only; read by the facts route). */
  size_chart: string[];
  /** What the owner removed: never added again. */
  dropped: { gallery: string[]; colors: string[] };
  /** Whole plans in a row whose wanted set was empty (MEDIA_EMPTY_CONFIRM_PLANS). */
  empty_plans: number;
}

const refOf = (v: unknown): MediaAppliedRef | null => {
  if (!isObject(v)) return null;
  const url = textOf(v.url);
  const src = textOf(v.src);
  return url && src ? { url, src } : null;
};
const textList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

/** SupplierModel.media_applied as stored -> typed. Lenient: null = nothing written. */
export function readMediaApplied(raw: unknown): MediaApplied | null {
  if (!isObject(raw) || raw.v !== 1) return null;
  const mode =
    typeof raw.mode === 'string' &&
    (MEDIA_MODES as readonly string[]).includes(raw.mode)
      ? (raw.mode as MediaMode)
      : 'off';
  const colors: Record<string, MediaAppliedRef> = {};
  if (isObject(raw.colors)) {
    for (const [code, v] of Object.entries(raw.colors)) {
      const ref = refOf(v);
      if (ref) colors[code] = ref;
    }
  }
  const dropped = isObject(raw.dropped) ? raw.dropped : {};
  return {
    v: 1,
    mode,
    gallery: Array.isArray(raw.gallery)
      ? raw.gallery.map(refOf).filter((r): r is MediaAppliedRef => r !== null)
      : [],
    colors,
    size_chart: textList(raw.size_chart),
    dropped: {
      gallery: textList(dropped.gallery),
      colors: textList(dropped.colors),
    },
    empty_plans:
      typeof raw.empty_plans === 'number' && raw.empty_plans >= 0
        ? Math.floor(raw.empty_plans)
        : 0,
  };
}

/** SupplierModel.media_lock: the owner manages the model's images. */
export interface MediaLock {
  at: string;
  by: string;
}

export function readMediaLock(raw: unknown): MediaLock | null {
  if (!isObject(raw)) return null;
  const at = textOf(raw.at);
  const by = textOf(raw.by);
  return at && by ? { at, by } : null;
}

/** Columns of a SupplierModel the media run reads (section 2). */
export const MEDIA_MODEL_SELECT = {
  id: true,
  supplier_code: true,
  origin: true,
  state: true,
  product_id: true,
  applied: true,
  raw: true,
  last_seen_run_id: true,
  media_applied: true,
  media_hash: true,
  media_lock: true,
  media_at: true,
  last_media_run_id: true,
  last_media_action: true,
} as const satisfies Prisma.SupplierModelSelect;
export type MediaModelRow = Prisma.SupplierModelGetPayload<{
  select: typeof MEDIA_MODEL_SELECT;
}>;

/** Columns of a SupplierVariant the media run reads. */
export const MEDIA_VARIANT_SELECT = {
  supplier_sku: true,
  model_code: true,
  color_code: true,
  size_code: true,
  state: true,
  raw: true,
} as const satisfies Prisma.SupplierVariantSelect;
export type MediaVariantRow = Prisma.SupplierVariantGetPayload<{
  select: typeof MEDIA_VARIANT_SELECT;
}>;

export type MediaSourceRow = Prisma.SupplierMediaSourceGetPayload<object>;
export type MediaBlobRow = Prisma.SupplierMediaBlobGetPayload<object>;

/**
 * The shop change of one model, computed against the rows read INSIDE the
 * model's transaction (section 10.5). Addresses only; order and featured
 * flag of an existing row are never changed.
 */
export interface MediaModelPlan {
  model_code: string;
  product_id: string;
  gallery: {
    /** New product-level rows, appended after the highest sort_order. */
    add: string[];
    /** Sync-owned rows whose address changes in place: from -> to. */
    replace: Array<{ from: string; to: string }>;
    /** Sync-owned addresses to remove. */
    remove: string[];
    /** Set the featured flag on the first row when the product has none. */
    feature_first: boolean;
  };
  /** imageMap changes by colour VALUE (applied.option_values.color[code]). */
  colors: {
    set: Record<string, string>;
    remove: string[];
  };
  /** The next SupplierModel.media_applied and media_hash. */
  next_applied: MediaApplied;
  next_hash: string;
}

export type MediaModelWriteResult =
  | { action: Exclude<MediaModelAction, 'ERROR'>; published: boolean }
  | {
      action: 'ERROR';
      code: MediaIssueCode | 'WRITE_FAILED';
      published: false;
    };

// =============================================================================
// 4. Ports (bound in the runner module only; never in SupplierSyncModule)
// =============================================================================

export interface MediaValidators {
  etag: string | null;
  last_modified: string | null;
}

export type MediaFetchResult =
  | {
      kind: 'ok';
      bytes: Buffer;
      /** Recorded, never trusted. */
      content_type: string | null;
      validators: MediaValidators;
      ms: number;
    }
  | { kind: 'not_modified'; ms: number }
  | { kind: 'gone'; status: 404 | 410; ms: number }
  | {
      kind: 'failed';
      code: MediaIssueCode;
      status: number | null;
      /** 5xx, 429, network: the run may try again (at most 2 retries per file). */
      retryable: boolean;
      retry_after_ms: number | null;
      ms: number;
    };

/**
 * The media client (media/media-http.ts): exact host list, https and 443
 * only, every DNS answer vetted per request, pinned socket, no redirect,
 * no credential ever (there is no parameter for one), size, type and time
 * caps. One request at a time; the caller paces.
 */
export abstract class MediaFetcher {
  abstract fetch(
    url: string,
    opts: {
      hosts: readonly string[];
      validators?: MediaValidators | null;
      signal: AbortSignal;
    },
  ): Promise<MediaFetchResult>;
  /** Dry run sample: the first bytes of one address (declared length, bytes seen). */
  abstract sample(
    url: string,
    opts: { hosts: readonly string[]; maxBytes: number; signal: AbortSignal },
  ): Promise<{ content_length: number | null; bytes_seen: number } | null>;
}

export interface EncodedImage {
  width: number;
  body: Buffer;
}

export type PipelineResult =
  | {
      ok: true;
      /** sha256 hex of the DOWNLOADED bytes. */
      sha256: string;
      width: number;
      height: number;
      /** Smallest first; the largest is min(1600, source width). */
      encoded: EncodedImage[];
    }
  | { ok: false; code: MediaIssueCode };

/** Sniff, header inspection, decode and WebP encode (media/image-pipeline.ts). */
export abstract class ImagePipeline {
  abstract process(
    bytes: Buffer,
    opts: { role: MediaRole; signal: AbortSignal },
  ): Promise<PipelineResult>;
}

/**
 * Storage under `uploads/presized/<store id>/` only (media/media-store.ts):
 * every key is asserted to start with the run's own prefix.
 */
export abstract class MediaStore {
  /** `uploads/presized/<store id>/<h>-p1_w<width>.webp` */
  abstract keyFor(storeId: string, sha256: string, width: number): string;
  abstract exists(storeId: string, key: string): Promise<boolean>;
  /** Writes one file; returns its public address (`/uploads/presized/...`). */
  abstract put(storeId: string, key: string, body: Buffer): Promise<string>;
  /** Every key under the store's prefix (paged by the implementation). */
  abstract list(storeId: string, signal: AbortSignal): Promise<string[]>;
  /** Never throws for a refused delete. */
  abstract delete(
    storeId: string,
    key: string,
  ): Promise<'deleted' | 'missing' | 'denied'>;
}

/** Source and blob rows of the app's own tables (media/media-ledger.ts). */
export abstract class MediaLedger {
  /** Upserts the planned addresses (new: PENDING; known: wanted_run_id). Returns id by address. */
  abstract planSources(input: {
    connection_id: string;
    store_id: string;
    run_id: string;
    urls: string[];
  }): Promise<Map<string, MediaSourceRow>>;
  /** Committed BEFORE the decode, with attempts + 1 (poison file rule). */
  abstract markFetching(
    sourceId: string,
    owner: string,
    runId: string,
  ): Promise<void>;
  /** One own-table transaction: blob insert or reuse, source STORED. */
  abstract storeBlob(input: {
    source_id: string;
    store_id: string;
    run_id: string;
    owner: string;
    sha256: string;
    key_base: string;
    widths: number[];
    bytes_total: number;
    bytes_source: number;
    width: number;
    height: number;
    validators: MediaValidators;
  }): Promise<MediaBlobRow>;
  abstract markSource(
    sourceId: string,
    status: Exclude<MediaSourceStatus, 'STORED' | 'FETCHING'>,
    errorCode: string | null,
  ): Promise<void>;
  /** Bytes fetched by the connection in the 24 h before `now`. */
  abstract bytesFetchedSince(
    connectionId: string,
    since: Date,
  ): Promise<number>;
  /** Bytes stored for the store (sum of bytes_total of live blobs). */
  abstract bytesStored(storeId: string): Promise<number>;
}

/**
 * The only writer of ProductImage rows and Product.variant_option_config
 * imageMap entries of the media run: one model per transaction, rows read
 * again inside it, scoped by the store's creator, assertOwned (section 10.5).
 */
export abstract class MediaShopWriter {
  abstract writeModel(
    scope: {
      run_id: string;
      owner: string;
      store_id: string;
      creator_id: string;
      connection_id: string;
    },
    plan: MediaModelPlan,
  ): Promise<MediaModelWriteResult>;
}

// The MEDIA executor port lives in media/media-run-executor.ts (runner
// only), for the same reason as the stock one.

// =============================================================================
// 5. Run state
// =============================================================================

export interface MediaCursor {
  stage: MediaStage;
  batch_i: number;
  total: number;
  files_done: number;
  bytes_done: number;
}

/** RunStats.media: counts only. */
export interface MediaRunStats {
  models: Record<MediaModelAction, number>;
  sources: Partial<Record<MediaSourceStatus, number>>;
  files_downloaded: number;
  reused_by_address: number;
  reused_by_content: number;
  bytes_downloaded: number;
  bytes_stored: number;
  refused: number;
  swatch_images: number;
  rechecked: number;
  /** Which budget ended the run, or null. */
  budget_reached: string | null;
  /** Wanted files not fetched yet (the next run continues). */
  remaining: number;
  guards: string[];
  index_products: number;
  revalidated: boolean;
  public_pending: boolean;
}

export const emptyMediaRunStats = (): MediaRunStats => ({
  models: { WRITE: 0, UNCHANGED: 0, LOCKED: 0, WAITING: 0, ERROR: 0 },
  sources: {},
  files_downloaded: 0,
  reused_by_address: 0,
  reused_by_content: 0,
  bytes_downloaded: 0,
  bytes_stored: 0,
  refused: 0,
  swatch_images: 0,
  rechecked: 0,
  budget_reached: null,
  remaining: 0,
  guards: [],
  index_products: 0,
  revalidated: false,
  public_pending: false,
});

// =============================================================================
// 6. Owner routes (section 17)
// =============================================================================

export interface MediaSummaryView {
  mode: MediaMode;
  /** Who and when confirmed; the reference text. */
  permission: MediaPermission | null;
  /** The connector's media hosts are confirmed by the probe. */
  hosts_verified: boolean;
  stored: { files: number; bytes: number };
  quota_bytes: number;
  fetched_24h_bytes: number;
  daily_bytes: number;
  sources_by_status: Partial<Record<MediaSourceStatus, number>>;
  reclaimable_bytes: number;
  last_run: { id: string; status: string; finished_at: string | null } | null;
}

/** One row of GET /media/sources. The address is shortened to its file name. */
export interface MediaSourceView {
  id: string;
  model_codes: string[];
  role: MediaRole | null;
  status: MediaSourceStatus;
  error_code: string | null;
  attempts: number;
  file_name: string;
}
