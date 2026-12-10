import {
  MEDIA_GUARD_FEATURED_SHARE,
  MEDIA_GUARD_MIN_MODELS,
  MEDIA_GUARD_REFS_SHARE,
  type MediaMode,
} from '../media/media.constants';
import {
  permissionCovers,
  withinPilotBudget,
  type MediaQueuedSettings,
  type MediaRunOptions,
} from '../media/media.types';
import type { ShapesSource } from '../connectors/supplier-connector';
import { readQualifies, type ReadFacts } from './apply-guards';

// The checks of a MEDIA run in the runner (PHASE5-DESIGN 10.2 and 10.4).
// The API refuses the same cases when it queues; the runner checks them
// again from the run row's snapshot, so a run queued by an older API, or a
// row edited by hand, can never go beyond what the design allows.

export interface MediaPreflightInput {
  dry: boolean;
  options: MediaRunOptions;
  queued: MediaQueuedSettings;
  /** Environments whose data may feed shop tables. */
  write_environments: readonly string[];
  /** The connector's media host list was confirmed by the probe. */
  hosts_source: ShapesSource;
  /** Exact media hosts the fetcher may use (connector ∩ snapshot). */
  hosts: readonly string[];
  /** Null: the store row could not be read. */
  store: { live: boolean } | null;
  app_on: boolean;
  storage_driver: 'local' | 's3' | null;
  /** The read the ledger was filled by (queued.ledger_run_id). */
  read: ReadFacts | null;
  /** Status of the dry run an apply names (null: none, or not found). */
  dry_run_status: string | null;
  /**
   * Models of the connection that already carry sync-owned pictures and are
   * not in the run's list (null: not read). They count against the pilot's
   * 50 (withinPilotBudget).
   */
  pilot_models_outside: number | null;
}

/**
 * `CODE: text` of a refusal that ends the run FAILED before anything is
 * planned, or null. The pilot (an allowlist of at most 50 models, counted
 * with the models that already carry sync pictures) on a store
 * that is not LIVE needs no permission record and may use unconfirmed hosts
 * and local storage, as in phase 2.
 */
export function mediaPreflight(i: MediaPreflightInput): string | null {
  const { options, queued } = i;
  const pilot =
    withinPilotBudget(options, i.pilot_models_outside) &&
    i.store !== null &&
    !i.store.live;
  if (!i.app_on) {
    return 'SUPPLIER_APP_OFF: the supplier sync app is not in effect for this store';
  }
  if (!i.store) {
    return 'GUARD_STORE_UNREADABLE: the store of this connection could not be read';
  }
  if (!i.write_environments.includes(queued.environment)) {
    return 'SUPPLIER_ENV_DEVELOPMENT: the ledger was filled from a test environment of the supplier';
  }
  if (queued.mode === 'off' && options.purge === 'none') {
    return 'SUPPLIER_MEDIA_MODE_OFF: the media mode of this connection is off';
  }
  if (options.purge === 'all' && queued.mode !== 'off') {
    return 'SUPPLIER_RUN_OPTIONS_INVALID: a purge of every file needs the media mode off';
  }
  if (
    queued.mode !== 'off' &&
    !permissionCovers(queued.mode, queued.permission) &&
    !pilot
  ) {
    return 'SUPPLIER_MEDIA_PERMISSION_REQUIRED: no recorded permission of the supplier covers this media mode';
  }
  if (queued.mode !== 'off' && !i.hosts.length) {
    return 'SUPPLIER_MEDIA_HOSTS_UNVERIFIED: the connector names no media host the run may download from';
  }
  if (queued.mode !== 'off' && i.hosts_source !== 'probe' && !pilot) {
    return 'SUPPLIER_MEDIA_HOSTS_UNVERIFIED: the media hosts are not confirmed by the probe; only an allowlist of at most 50 models may run';
  }
  if (queued.mode === 'copy' && i.storage_driver === 'local' && !pilot) {
    return 'SUPPLIER_MEDIA_STORAGE_LOCAL: a copy beyond the pilot allowlist is refused while the files would land on the server disk';
  }
  if (queued.mode !== 'off' && !readQualifies(i.read)) {
    return 'SUPPLIER_LEDGER_STALE: the run names no whole successful read of the supplier to plan from';
  }
  if (
    queued.mode !== 'off' &&
    i.read &&
    !i.write_environments.includes(i.read.environment ?? '')
  ) {
    return 'SUPPLIER_ENV_DEVELOPMENT: the ledger was filled from a test environment of the supplier';
  }
  if (
    !i.dry &&
    queued.mode !== 'off' &&
    !pilot &&
    i.dry_run_status !== 'SUCCEEDED'
  ) {
    return 'SUPPLIER_MEDIA_DRY_RUN_REQUIRED: an apply beyond the pilot needs a successful media dry run first';
  }
  return null;
}

export interface MediaGuardCounts {
  /** Models of the plan that had sync-owned media. */
  models_with_media: number;
  /** Imported models of the connection. */
  imported_models: number;
  /** Models whose featured sync image the plan removes. */
  featured_lost: number;
  sync_refs: number;
  removed_refs: number;
}

export interface MediaGuardResult {
  code: 'GUARD_MEDIA_REMOVAL';
  blocking: boolean;
  detail: Record<string, number>;
}

/**
 * GUARD_MEDIA_REMOVAL (10.4), the media twin of PHASE2 R1: more than 10 % of
 * the imported models would lose their featured sync image, or more than
 * 20 % of all sync-owned references would be removed. Judged only when at
 * least 100 models have media, and never for a switch to mode off (the
 * removal is what the owner asked for).
 */
export function evaluateMediaGuards(
  counts: MediaGuardCounts,
  mode: MediaMode,
): MediaGuardResult[] {
  if (mode === 'off') return [];
  if (counts.models_with_media < MEDIA_GUARD_MIN_MODELS) return [];
  const featuredShare =
    counts.imported_models > 0
      ? counts.featured_lost / counts.imported_models
      : 0;
  const refsShare =
    counts.sync_refs > 0 ? counts.removed_refs / counts.sync_refs : 0;
  if (
    featuredShare > MEDIA_GUARD_FEATURED_SHARE ||
    refsShare > MEDIA_GUARD_REFS_SHARE
  ) {
    return [
      {
        code: 'GUARD_MEDIA_REMOVAL',
        blocking: true,
        detail: {
          models_with_media: counts.models_with_media,
          imported_models: counts.imported_models,
          featured_lost: counts.featured_lost,
          sync_refs: counts.sync_refs,
          removed_refs: counts.removed_refs,
        },
      },
    ];
  }
  return [];
}

export function emptyGuardCounts(): MediaGuardCounts {
  return {
    models_with_media: 0,
    imported_models: 0,
    featured_lost: 0,
    sync_refs: 0,
    removed_refs: 0,
  };
}
