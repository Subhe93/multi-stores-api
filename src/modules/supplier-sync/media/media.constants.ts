import type { IssueLevel } from '../supplier-sync.constants';

// Constants of the MEDIA run (plans/namez-business/PHASE5-DESIGN.md):
// modes, caps, stored widths, fetch rules, budgets, guards, statuses and
// issue codes. The default mode is 'off'; without a recorded permission
// only an allowlist of at most IMAGE_PILOT_MAX_MODELS (50) models on a
// store that is not LIVE may run.

// -- Modes (section 3) ---------------------------------------------------------

export const MEDIA_MODES = ['off', 'link', 'copy'] as const;
export type MediaMode = (typeof MEDIA_MODES)[number];
export const MEDIA_MODE_DEFAULT: MediaMode = 'off';
/** What a permission record allows. */
export const MEDIA_PERMISSION_ALLOWS = ['link', 'copy'] as const;
export type MediaPermissionAllows = (typeof MEDIA_PERMISSION_ALLOWS)[number];
export const MEDIA_PERMISSION_REFERENCE_MAX = 200;

// -- Wanted set (section 4.1) ----------------------------------------------------

export const MEDIA_ROLES = ['gallery', 'color', 'size_chart'] as const;
export type MediaRole = (typeof MEDIA_ROLES)[number];
/** Order of the gallery kinds of `raw.images_by_kind`. */
export const GALLERY_KIND_ORDER = [
  'model',
  'views',
  'details',
  'other',
  'child',
] as const;
export type GalleryKind = (typeof GALLERY_KIND_ORDER)[number];
export const GALLERY_CAP_PER_KIND: Readonly<Record<GalleryKind, number>> = {
  model: 2,
  views: 4,
  details: 3,
  other: 2,
  child: 1,
};
export const GALLERY_CAP_DEFAULT = 8;
export const GALLERY_CAP_MIN = 4;
export const GALLERY_CAP_MAX = 12;
/** Gallery cap in `link` mode. */
export const GALLERY_CAP_LINK = 5;
export const COLOR_IMAGES_MAX = 60;
export const SIZE_CHART_MAX = 2;
/** Addresses per model after de-duplication; above it roles are cut. */
export const MODEL_MEDIA_MAX = 70;

// -- Stored form (section 6) -----------------------------------------------------

export const MEDIA_POLICY = 'p1' as const;
export const MEDIA_WIDTHS = [320, 640, 960, 1600] as const;
export const SIZE_CHART_WIDTHS = [960, 1600] as const;
export const MEDIA_WEBP_QUALITY = 80;
export const MEDIA_WEBP_EFFORT = 4;
/** Key prefix: `uploads/presized/<store id>/<h>-p1_w<width>.webp`. */
export const MEDIA_KEY_ROOT = 'uploads/presized';
/** Folder argument of PublicStorage.put: `presized/<store id>`. */
export const MEDIA_STORAGE_FOLDER = 'presized';
/** Hex characters of the content hash in the key. */
export const MEDIA_KEY_HASH_LENGTH = 40;

// -- Fetcher (section 5) -----------------------------------------------------------

export const MEDIA_URL_MAX = 1_024;
export const MEDIA_ALLOWED_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp'] as const;
export const MEDIA_ACCEPT = 'image/jpeg,image/png,image/webp';
export const MEDIA_USER_AGENT = 'ShopsDoorSupplierSync/1.0';
export const MEDIA_MAX_BYTES = 15 * 1024 * 1024;
export const MEDIA_MIN_BYTES = 512;
export const MEDIA_CONNECT_TIMEOUT_MS = 10_000;
export const MEDIA_HEADERS_TIMEOUT_MS = 15_000;
export const MEDIA_IDLE_TIMEOUT_MS = 15_000;
export const MEDIA_TOTAL_TIMEOUT_MS = 45_000;
export const MEDIA_PAUSE_MS_DEFAULT = 500;
export const MEDIA_PAUSE_MS_MIN = 250;
export const MEDIA_PAUSE_MS_MAX = 5_000;
export const MEDIA_RETRY_WAITS_MS = [2_000, 8_000] as const;
export const MEDIA_MAX_RETRY_AFTER_MS = 120_000;
/** Failed files in a row that stop the run (MEDIA_FAILURE_STREAK). */
export const MEDIA_FAILURE_STREAK_MAX = 20;
/** 403 answers in a row that stop the run. */
export const MEDIA_FORBIDDEN_STREAK_MAX = 20;
/** 429 answers in one run that stop it (MEDIA_RATE_LIMITED). */
export const MEDIA_RATE_LIMITED_MAX = 3;

// -- Decoding (section 5.4) ----------------------------------------------------------

export const MEDIA_MAX_PIXELS = 25_000_000;
export const MEDIA_MAX_SIDE = 12_000;
export const MEDIA_MIN_SIDE = 200;
export const MEDIA_DECODE_TIMEOUT_S = 20;
/** A source found FETCHING with this many attempts is quarantined (poison file). */
export const MEDIA_POISON_ATTEMPTS = 2;

// -- Budgets (section 5.3) -------------------------------------------------------------

export const MEDIA_MAX_FILES_DEFAULT = 4_000;
export const MEDIA_MAX_FILES_MAX = 10_000;
export const MEDIA_RUN_MAX_BYTES = 2 * 1024 * 1024 * 1024;
export const MEDIA_RUN_MAX_MS = 120 * 60 * 1000;
export const MEDIA_DAILY_MB_DEFAULT = 3 * 1024;
export const MEDIA_DAILY_MB_MIN = 512;
export const MEDIA_DAILY_MB_MAX = 10 * 1024;
export const MEDIA_QUOTA_MB_DEFAULT = 6 * 1024;
export const MEDIA_QUOTA_MB_MIN = 512;
/** Above this the platform admin must raise the quota. */
export const MEDIA_QUOTA_MB_OWNER_MAX = 10 * 1024;
export const MEDIA_RECHECKS_PER_RUN = 500;
export const MEDIA_RECHECK_DAYS_DEFAULT = 30;
export const MEDIA_RECHECK_DAYS_MAX = 365;
/** Dry run sample check: first bytes of up to this many addresses. */
export const MEDIA_SAMPLE_FILES = 20;
export const MEDIA_SAMPLE_BYTES = 64 * 1024;

// -- Batches, cursor, guards (sections 10, 11) -----------------------------------------

export const MEDIA_PLAN_BATCH_MODELS = 25;
export const MEDIA_WORK_BATCH_MODELS = 10;
/** Cursor and heartbeat at least every this many files inside a batch. */
export const MEDIA_CURSOR_EVERY_FILES = 20;
/** GUARD_MEDIA_REMOVAL: share of imported models losing their featured sync image ... */
export const MEDIA_GUARD_FEATURED_SHARE = 0.1;
/** ... or share of all sync-owned references removed ... */
export const MEDIA_GUARD_REFS_SHARE = 0.2;
/** ... judged only when at least this many models have media. */
export const MEDIA_GUARD_MIN_MODELS = 100;
/** Whole plans in a row that must agree before a model drops to no pictures. */
export const MEDIA_EMPTY_CONFIRM_PLANS = 2;
/** Purge: blobs unreferenced longer than this. */
export const MEDIA_PURGE_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const MEDIA_PURGE_BATCH = 200;
export const MEDIA_PURGE_MODES = ['none', 'unreferenced', 'all'] as const;
export type MediaPurgeMode = (typeof MEDIA_PURGE_MODES)[number];

/** Report key of the media block in SupplierSyncRun.report. */
export const REPORT_KEY_MEDIA = 'media';
/** Report key of the dry run's preview. */
export const REPORT_KEY_MEDIA_PREVIEW = 'media_preview';

// -- Statuses and actions (section 9) ----------------------------------------------------

export const MEDIA_SOURCE_KINDS = ['image'] as const;
export type MediaSourceKind = (typeof MEDIA_SOURCE_KINDS)[number];
export const MEDIA_SOURCE_STATUSES = [
  'PENDING',
  'FETCHING',
  'STORED',
  'SOURCE_GONE',
  'FAILED',
  'SKIPPED',
  'QUARANTINED',
] as const;
export type MediaSourceStatus = (typeof MEDIA_SOURCE_STATUSES)[number];
/** A model is written only when every wanted source is in one of these. */
export const MEDIA_FINAL_STATUSES = [
  'STORED',
  'SOURCE_GONE',
  'FAILED',
  'SKIPPED',
  'QUARANTINED',
] as const satisfies readonly MediaSourceStatus[];
export const MEDIA_BLOB_STATES = [
  'STORED',
  'LOST',
  'DELETE_PENDING',
  'DELETED',
  'DELETE_DENIED',
] as const;
export type MediaBlobState = (typeof MEDIA_BLOB_STATES)[number];
export const MEDIA_MODEL_ACTIONS = [
  'WRITE',
  'UNCHANGED',
  'LOCKED',
  'WAITING',
  'ERROR',
] as const;
export type MediaModelAction = (typeof MEDIA_MODEL_ACTIONS)[number];

export const MEDIA_STAGES = ['plan', 'models', 'finalize', 'report'] as const;
export type MediaStage = (typeof MEDIA_STAGES)[number];

// -- Issue codes (section 18) ------------------------------------------------------------

export const MEDIA_ISSUE_CODES = [
  'MEDIA_URL_REFUSED',
  'MEDIA_REDIRECT',
  'MEDIA_PRIVATE_ADDRESS',
  'MEDIA_TOO_LARGE',
  'MEDIA_TOO_SMALL',
  'MEDIA_TYPE',
  'MEDIA_DECODE_FAILED',
  'MEDIA_POISON',
  'MEDIA_SOURCE_GONE',
  'MEDIA_FETCH_FAILED',
  'MEDIA_FAILURE_STREAK',
  'MEDIA_RATE_LIMITED',
  'MEDIA_QUOTA',
  'MEDIA_BUDGET_REACHED',
  'MEDIA_LOST',
  'MEDIA_MODEL_CAPPED',
  'COLOR_IMAGE_VARIES',
  'COLOR_VALUE_UNMAPPED',
  'MEDIA_LOCKED',
  'MEDIA_OWNER_REMOVED',
  'GUARD_MEDIA_REMOVAL',
  'MEDIA_DELETE_DENIED',
  'WRITE_LOCK_TIMEOUT',
  // Shared with phase 2 (same code, same dashboard text).
  'GUARD_APP_OFF',
  'GUARD_STORE_UNREADABLE',
] as const;
export type MediaIssueCode = (typeof MEDIA_ISSUE_CODES)[number];

export const MEDIA_ISSUE_LEVEL: Readonly<Record<MediaIssueCode, IssueLevel>> = {
  MEDIA_URL_REFUSED: 'WARN',
  MEDIA_REDIRECT: 'WARN',
  MEDIA_PRIVATE_ADDRESS: 'ERROR',
  MEDIA_TOO_LARGE: 'WARN',
  MEDIA_TOO_SMALL: 'INFO',
  MEDIA_TYPE: 'WARN',
  MEDIA_DECODE_FAILED: 'WARN',
  MEDIA_POISON: 'ERROR',
  MEDIA_SOURCE_GONE: 'INFO',
  MEDIA_FETCH_FAILED: 'WARN',
  MEDIA_FAILURE_STREAK: 'ERROR',
  MEDIA_RATE_LIMITED: 'ERROR',
  MEDIA_QUOTA: 'WARN',
  MEDIA_BUDGET_REACHED: 'INFO',
  MEDIA_LOST: 'WARN',
  MEDIA_MODEL_CAPPED: 'INFO',
  COLOR_IMAGE_VARIES: 'INFO',
  COLOR_VALUE_UNMAPPED: 'INFO',
  MEDIA_LOCKED: 'INFO',
  MEDIA_OWNER_REMOVED: 'INFO',
  GUARD_MEDIA_REMOVAL: 'ERROR',
  MEDIA_DELETE_DENIED: 'WARN',
  WRITE_LOCK_TIMEOUT: 'WARN',
  GUARD_APP_OFF: 'ERROR',
  GUARD_STORE_UNREADABLE: 'ERROR',
};

/** Run errors (`CODE: text`) that end a media run FAILED. */
export const MEDIA_RUN_ERROR_CODES = [
  'MEDIA_FAILURE_STREAK',
  'MEDIA_RATE_LIMITED',
  'GUARD_MEDIA_REMOVAL',
  'GUARD_APP_OFF',
  'GUARD_STORE_UNREADABLE',
  // The stored-bytes quota was already exceeded before the run.
  'MEDIA_QUOTA',
] as const;
