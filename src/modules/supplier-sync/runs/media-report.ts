import {
  REPORT_KEY_MEDIA,
  REPORT_KEY_MEDIA_PREVIEW,
  type MediaMode,
  type MediaModelAction,
} from '../media/media.constants';
import type { MediaRunOptions, MediaRunStats } from '../media/media.types';
import type { MediaGuardResult } from './media-guards';

// The report of a MEDIA run (PHASE5-DESIGN 18): counts only. No address
// (not even a file name), no credential (there is none in this run), no
// supplier free text, no price.

/** What a dry run would do (the block `media_preview`). */
export interface MediaPreview {
  models: number;
  to_download: number;
  already_stored: number;
  locked: number;
  waiting: number;
  write: number;
  unchanged: number;
  /** Sync-owned references the plan would remove. */
  removals: number;
  featured_lost: number;
  refused: number;
  swatch_images: number;
  /** Dry run sample: first bytes of up to 20 addresses. */
  sample: { files: number; avg_bytes: number } | null;
  /** to_download x the sample's average (null without a sample). */
  estimated_bytes: number | null;
}

export const emptyPreview = (): MediaPreview => ({
  models: 0,
  to_download: 0,
  already_stored: 0,
  locked: 0,
  waiting: 0,
  write: 0,
  unchanged: 0,
  removals: 0,
  featured_lost: 0,
  refused: 0,
  swatch_images: 0,
  sample: null,
  estimated_bytes: null,
});

export interface MediaPurgeCounts {
  checked: number;
  deleted: number;
  missing: number;
  denied: number;
  kept_referenced: number;
}

export const emptyPurgeCounts = (): MediaPurgeCounts => ({
  checked: 0,
  deleted: 0,
  missing: 0,
  denied: 0,
  kept_referenced: 0,
});

/** p50 / p95 of a sample of durations (ms); zeros for an empty sample. */
export function percentiles(values: readonly number[]): { p50: number; p95: number } {
  if (!values.length) return { p50: 0, p95: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) =>
    sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
  return { p50: Math.round(at(0.5)), p95: Math.round(at(0.95)) };
}

export interface MediaReportInput {
  connector: string;
  environment: string;
  mode: MediaMode;
  dry: boolean;
  pilot: boolean;
  options: MediaRunOptions;
  stats: MediaRunStats;
  /** From the ledger (a resumed run counts exactly). */
  models: Record<MediaModelAction, number>;
  sources: Record<string, number>;
  guards: MediaGuardResult[];
  preview: MediaPreview | null;
  purge: MediaPurgeCounts | null;
  failed_code: string | null;
  stage_ms: Record<string, number>;
  times: { download: number[]; encode: number[] };
  unreferenced: { marked: number; cleared: number } | null;
}

export function buildMediaReport(input: MediaReportInput): {
  report: Record<string, unknown>;
  bytes: number;
} {
  const s = input.stats;
  const files = s.files_downloaded;
  const writtenModels = input.models.WRITE + input.models.UNCHANGED;
  const block = {
    mode: input.mode,
    pilot: input.pilot,
    options: {
      model_codes: input.options.model_codes?.length ?? null,
      origin: input.options.origin,
      max_files: input.options.max_files,
      recheck: input.options.recheck,
      retry_failed: input.options.retry_failed,
      purge: input.options.purge,
      trigger: input.options.trigger,
    },
    models: input.models,
    sources: input.sources,
    files: {
      downloaded: s.files_downloaded,
      reused_by_address: s.reused_by_address,
      reused_by_content: s.reused_by_content,
      rechecked: s.rechecked,
      refused: s.refused,
      swatch_images: s.swatch_images,
    },
    bytes: {
      downloaded: s.bytes_downloaded,
      stored: s.bytes_stored,
      avg_stored_per_file: files > 0 ? Math.round(s.bytes_stored / files) : 0,
      avg_stored_per_model:
        writtenModels > 0 ? Math.round(s.bytes_stored / writtenModels) : 0,
    },
    times: {
      download_ms: percentiles(input.times.download),
      encode_ms: percentiles(input.times.encode),
    },
    budget_reached: s.budget_reached,
    remaining: s.remaining,
    guards: input.guards.map((g) => ({ code: g.code, blocking: g.blocking, ...g.detail })),
    index_products: s.index_products,
    revalidated: s.revalidated,
    unreferenced: input.unreferenced,
    purge: input.purge,
    stage_ms: input.stage_ms,
  };
  const report: Record<string, unknown> = {
    v: 1,
    kind: 'MEDIA',
    mode: input.dry ? 'DRY_RUN' : 'APPLY',
    connector: input.connector,
    environment: input.environment,
    failed_code: input.failed_code,
    [REPORT_KEY_MEDIA]: block,
    ...(input.preview ? { [REPORT_KEY_MEDIA_PREVIEW]: input.preview } : {}),
  };
  const bytes = Buffer.byteLength(JSON.stringify(report));
  return { report, bytes };
}
