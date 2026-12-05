/**
 * Pure rules of the media index backfill (M179 phase A, plan §3.1). No
 * database, no storage: `media-index-backfill.ts` loads the references and
 * the existing rows, this module decides what to write.
 *
 * Input: every reference to an upload URL found in the scanned sources,
 * across ALL stores and providers, with the owner of the record that holds
 * it; the `UploadedFile` rows of the referenced keys and of the target store.
 * Output: the rows to insert for ONE store, the rows of that store whose
 * pixel size is missing, and a report.
 *
 * Rules:
 *   - A value counts only when it is a relative `/uploads/...` URL or an
 *     absolute URL of one of OUR hosts (`extractUploadKey` with the known
 *     hosts). `https://<other host>/wp-content/uploads/...` is never a key.
 *   - The key must be `uploads/<folder>/<file>` with a folder the library
 *     lists for creators and a raster extension. Video posters, `.mp4`, SVG,
 *     kit assets (`template-imports/...`) and every other folder are skipped:
 *     a row there would enter the orphan sweep or the video quota.
 *   - A key is assigned only when every reference to it has the same owner
 *     and that owner is the target store. Two owners → not assigned, listed
 *     under `ambiguous`.
 *   - A key that already has a row is never inserted and never re-owned.
 *   - Several references to one key give one insert: `created_at` is the
 *     earliest reference date, the name comes from the earliest reference
 *     that has one (imported files: the source file name).
 */
import { UserRole } from '@prisma/client';
import { extractUploadKey } from '../../src/common/uploads/upload-url';
import {
  MEDIA_LIBRARY_CONTENT_TYPES,
  MEDIA_LIBRARY_FOLDERS,
  MEDIA_LIBRARY_RASTER_EXTS,
} from '../../src/modules/uploads/media-library.config';

// ── Arguments ───────────────────────────────────────────────────────────────

export interface Options {
  mode: 'dry-run' | 'apply';
  /** Target store id (required). */
  store: string;
  /** Most rows written in one run (inserts first, then size updates). */
  limit: number | null;
}

export function parseArgs(argv: string[]): Options {
  let mode: Options['mode'] = 'dry-run';
  let store = '';
  let limit: number | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = (flag: string): string => {
      if (a.startsWith(`${flag}=`)) return a.slice(flag.length + 1);
      const next = argv[++i];
      if (next === undefined) throw new Error(`${flag} needs a value`);
      return next;
    };
    if (a === '--dry-run') mode = 'dry-run';
    else if (a === '--apply') mode = 'apply';
    else if (a === '--store' || a.startsWith('--store='))
      store = value('--store').trim();
    else if (a === '--limit' || a.startsWith('--limit=')) {
      const n = Number(value('--limit'));
      if (!Number.isInteger(n) || n < 1)
        throw new Error('--limit needs a positive integer');
      limit = n;
    } else throw new Error(`Unknown argument: ${a}`);
  }
  if (!store) throw new Error('--store <id> is required');
  return { mode, store, limit };
}

// ── Types ───────────────────────────────────────────────────────────────────

export type ReferenceSource =
  | 'import-media'
  | 'product-image'
  | 'custom-product-image'
  | 'category-thumbnail'
  | 'variant-option-config';

/**
 * Who owns the record that holds a reference: `store:<id>`,
 * `provider:<user id>`, `creator:<id>` (a creator without a store) or
 * `platform` (a record with no owner). Only equality matters.
 */
export type OwnerKey = string;

export const storeOwner = (storeId: string): OwnerKey => `store:${storeId}`;
export const providerOwner = (userId: string): OwnerKey => `provider:${userId}`;
export const creatorOwner = (creatorId: string): OwnerKey =>
  `creator:${creatorId}`;
export const PLATFORM_OWNER: OwnerKey = 'platform';

export interface BackfillReference {
  source: ReferenceSource;
  /** The stored value, exactly as read. */
  value: string;
  owner: OwnerKey;
  /** Date of the record that holds the reference (ISO string or Date). */
  created_at: string | Date | null;
  /** Display name, when the source knows one (imported media). */
  original_name?: string | null;
}

export interface ExistingRow {
  /** `/uploads/<folder>/<file>`. */
  key: string;
  id?: string;
  store_id: string | null;
  user_id: string | null;
  content_type: string;
  width: number | null;
  /** Role of the uploading account, when it still exists. */
  uploader_role?: UserRole | null;
}

export interface PlanInput {
  storeId: string;
  references: readonly BackfillReference[];
  existing: readonly ExistingRow[];
  /** Our API hosts (`apiUploadHosts()`). */
  knownHosts: readonly string[];
}

export interface PlannedInsert {
  key: string;
  store_id: string;
  user_id: null;
  folder: string;
  content_type: string;
  original_name: string | null;
  /** ISO date; null = let the database default (now) apply. */
  created_at: string | null;
  sources: ReferenceSource[];
}

export interface PlannedSizeUpdate {
  key: string;
}

export type SkipReason =
  | 'not-own-upload-url'
  | 'nested-folder'
  | 'folder-not-listed'
  | 'not-raster';

export interface BackfillReport {
  references: number;
  keys: number;
  inserts: number;
  size_updates: number;
  /** Keys of the target store that already have a row. */
  already_indexed: number;
  /** Keys referenced by more than one owner (the target store among them). */
  ambiguous: { key: string; owners: OwnerKey[] }[];
  /** Values that are not a listable key, counted by reason. */
  skipped: Record<SkipReason, number>;
  /** A few examples per reason (the value is cut to 120 characters). */
  skipped_samples: Record<SkipReason, string[]>;
  /**
   * Rows an ADMIN uploaded without a store whose references all belong to
   * the target store. Only reported (candidates for phase B); never changed.
   */
  admin_rows_with_one_store: string[];
  /** Filled by the script: planned keys whose object is not in storage. */
  missing_object: string[];
}

export interface BackfillPlan {
  inserts: PlannedInsert[];
  sizeUpdates: PlannedSizeUpdate[];
  report: BackfillReport;
}

// ── Key rules ───────────────────────────────────────────────────────────────

const CONTENT_TYPE_BY_EXT: Readonly<Record<string, string>> = {
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
};

const LISTED_FOLDERS: readonly string[] =
  MEDIA_LIBRARY_FOLDERS[UserRole.CREATOR];

export type KeyDecision =
  | { ok: true; key: string; folder: string; content_type: string }
  | { ok: false; reason: SkipReason };

/** The library key of a stored value, or why it is not one. */
export function backfillKeyOf(
  value: unknown,
  knownHosts: readonly string[],
): KeyDecision {
  if (typeof value !== 'string') {
    return { ok: false, reason: 'not-own-upload-url' };
  }
  const objectKey = extractUploadKey(value, knownHosts);
  if (!objectKey) return { ok: false, reason: 'not-own-upload-url' };
  const segments = objectKey.split('/');
  // `uploads/<folder>/<file>` only; `uploads/template-imports/<store>/<file>`
  // (kit assets) and any deeper path are not library files.
  if (segments.length !== 3) return { ok: false, reason: 'nested-folder' };
  const folder = segments[1];
  if (!LISTED_FOLDERS.includes(folder)) {
    return { ok: false, reason: 'folder-not-listed' };
  }
  const file = segments[2];
  const dot = file.lastIndexOf('.');
  const ext = dot === -1 ? '' : file.slice(dot).toLowerCase();
  if (!MEDIA_LIBRARY_RASTER_EXTS.includes(ext)) {
    return { ok: false, reason: 'not-raster' };
  }
  return {
    ok: true,
    key: `/${objectKey}`,
    folder,
    content_type: CONTENT_TYPE_BY_EXT[ext],
  };
}

/** Every string leaf of a JSON value (option configs hold URLs anywhere). */
export function stringLeaves(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) stringLeaves(v, out);
  else if (value && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) {
      stringLeaves(v, out);
    }
  }
  return out;
}

function timeOf(value: string | Date | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const t = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isNaN(t) ? null : t;
}

// ── Plan ────────────────────────────────────────────────────────────────────

const SAMPLE_LIMIT = 5;

export function buildPlan(input: PlanInput): BackfillPlan {
  if (typeof input.storeId !== 'string' || !input.storeId) {
    throw new Error('buildPlan: storeId is required');
  }
  const target = storeOwner(input.storeId);
  const skipped: Record<SkipReason, number> = {
    'not-own-upload-url': 0,
    'nested-folder': 0,
    'folder-not-listed': 0,
    'not-raster': 0,
  };
  const samples: Record<SkipReason, string[]> = {
    'not-own-upload-url': [],
    'nested-folder': [],
    'folder-not-listed': [],
    'not-raster': [],
  };

  interface KeyState {
    folder: string;
    content_type: string;
    owners: Set<OwnerKey>;
    sources: Set<ReferenceSource>;
    earliest: number | null;
    name: string | null;
    nameAt: number | null;
  }
  const keys = new Map<string, KeyState>();

  for (const ref of input.references) {
    const decision = backfillKeyOf(ref.value, input.knownHosts);
    if (!decision.ok) {
      // Option configs are mostly labels: only a value that looks like an
      // upload URL is worth a line in the report.
      const looksLikeUpload =
        typeof ref.value === 'string' && ref.value.includes('/uploads/');
      if (ref.source !== 'variant-option-config' || looksLikeUpload) {
        skipped[decision.reason]++;
        if (samples[decision.reason].length < SAMPLE_LIMIT) {
          samples[decision.reason].push(String(ref.value).slice(0, 120));
        }
      }
      continue;
    }
    let state = keys.get(decision.key);
    if (!state) {
      state = {
        folder: decision.folder,
        content_type: decision.content_type,
        owners: new Set(),
        sources: new Set(),
        earliest: null,
        name: null,
        nameAt: null,
      };
      keys.set(decision.key, state);
    }
    state.owners.add(ref.owner);
    state.sources.add(ref.source);
    const at = timeOf(ref.created_at);
    if (at !== null && (state.earliest === null || at < state.earliest)) {
      state.earliest = at;
    }
    const name = typeof ref.original_name === 'string' ? ref.original_name : '';
    if (name) {
      const nameAt = at ?? Number.POSITIVE_INFINITY;
      const better =
        state.name === null ||
        nameAt < (state.nameAt ?? Number.POSITIVE_INFINITY) ||
        (nameAt === (state.nameAt ?? Number.POSITIVE_INFINITY) &&
          name < state.name);
      if (better) {
        state.name = name;
        state.nameAt = nameAt;
      }
    }
  }

  const existingByKey = new Map<string, ExistingRow>();
  for (const row of input.existing) existingByKey.set(row.key, row);

  const inserts: PlannedInsert[] = [];
  const ambiguous: { key: string; owners: OwnerKey[] }[] = [];
  const adminRows: string[] = [];
  let alreadyIndexed = 0;

  for (const key of [...keys.keys()].sort()) {
    const state = keys.get(key)!;
    if (!state.owners.has(target)) continue; // another owner's file
    const single = state.owners.size === 1;
    const row = existingByKey.get(key);
    if (row) {
      alreadyIndexed++;
      if (
        single &&
        row.store_id === null &&
        row.uploader_role === UserRole.ADMIN
      ) {
        adminRows.push(key);
      }
      continue;
    }
    if (!single) {
      ambiguous.push({ key, owners: [...state.owners].sort() });
      continue;
    }
    inserts.push({
      key,
      store_id: input.storeId,
      user_id: null,
      folder: state.folder,
      content_type: state.content_type,
      original_name: state.name,
      created_at:
        state.earliest === null ? null : new Date(state.earliest).toISOString(),
      sources: [...state.sources].sort(),
    });
  }

  const plannedKeys = new Set(inserts.map((i) => i.key));
  const sizeUpdates: PlannedSizeUpdate[] = input.existing
    .filter(
      (row) =>
        row.store_id === input.storeId &&
        row.width === null &&
        MEDIA_LIBRARY_CONTENT_TYPES.includes(row.content_type) &&
        !plannedKeys.has(row.key),
    )
    .map((row) => ({ key: row.key }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  return {
    inserts,
    sizeUpdates,
    report: {
      references: input.references.length,
      keys: keys.size,
      inserts: inserts.length,
      size_updates: sizeUpdates.length,
      already_indexed: alreadyIndexed,
      ambiguous,
      skipped,
      skipped_samples: samples,
      admin_rows_with_one_store: adminRows,
      missing_object: [],
    },
  };
}

/** Console summary of a plan (counts only; keys are in the JSON report). */
export function renderPlan(plan: BackfillPlan, storeId: string): string {
  const r = plan.report;
  const skippedTotal = Object.values(r.skipped).reduce((a, b) => a + b, 0);
  return [
    `Media index backfill for store ${storeId}`,
    `  references read:            ${r.references}`,
    `  distinct listable keys:     ${r.keys}`,
    `  rows to insert:             ${r.inserts}`,
    `  rows needing a pixel size:  ${r.size_updates}`,
    `  already indexed:            ${r.already_indexed}`,
    `  ambiguous (not assigned):   ${r.ambiguous.length}`,
    `  admin rows, one store:      ${r.admin_rows_with_one_store.length}`,
    `  skipped values:             ${skippedTotal}` +
      (skippedTotal
        ? ` (${Object.entries(r.skipped)
            .filter(([, n]) => n > 0)
            .map(([reason, n]) => `${reason}: ${n}`)
            .join(', ')})`
        : ''),
  ].join('\n');
}
