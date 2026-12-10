import {
  MEDIA_FAILURE_STREAK_MAX,
  MEDIA_FORBIDDEN_STREAK_MAX,
  MEDIA_RATE_LIMITED_MAX,
  MEDIA_RECHECKS_PER_RUN,
  MEDIA_RUN_MAX_BYTES,
  MEDIA_RUN_MAX_MS,
} from './media.constants';
import type { MediaFetchResult } from './media.types';

// Budgets and stop rules of a MEDIA run (PHASE5-DESIGN 5.2, 5.3, 11).
//
// Budgets end the fetching cleanly: the run ends SUCCEEDED with
// `stats.media.remaining > 0` and the reason; the next run continues. The
// counters of files and bytes live in `stats.media` and survive a resume, so
// three attempts cannot spend three budgets. The 24-hour byte budget is a sum
// over the source rows fetched in the window (read once per attempt).
//
// Stop rules end the run FAILED: 20 failed files in a row
// (MEDIA_FAILURE_STREAK), 20 answers 403 in a row (the host refuses us, same
// code), three 429 answers in one run (MEDIA_RATE_LIMITED).

export type MediaBudgetReason =
  | 'files'
  | 'bytes'
  | 'time'
  | 'daily'
  | 'quota';

const MB = 1024 * 1024;

export interface MediaBudgetInput {
  /** Run option `max_files`. */
  max_files: number;
  /** Connection settings in MB. */
  daily_mb: number;
  quota_mb: number;
  /** Counters stored with the run (earlier attempts included). */
  files_done: number;
  bytes_done: number;
  /** Bytes the connection fetched in the 24 hours before the attempt started. */
  fetched_24h: number;
  /** Bytes stored for the store now. */
  stored: number;
  /** Start of this attempt's fetch work (ms). */
  started_at: number;
  /** Test overrides. */
  run_max_bytes?: number;
  run_max_ms?: number;
}

export class MediaBudget {
  private files: number;
  private bytes: number;
  private daily: number;
  private stored: number;
  private rechecks = 0;
  private readonly runMaxBytes: number;
  private readonly runMaxMs: number;

  constructor(private readonly input: MediaBudgetInput) {
    this.files = input.files_done;
    this.bytes = input.bytes_done;
    this.daily = input.fetched_24h;
    this.stored = input.stored;
    this.runMaxBytes = input.run_max_bytes ?? MEDIA_RUN_MAX_BYTES;
    this.runMaxMs = input.run_max_ms ?? MEDIA_RUN_MAX_MS;
  }

  /** The stored-bytes quota was already exceeded when the run started. */
  quotaExceeded(): boolean {
    return this.stored >= this.input.quota_mb * MB;
  }

  /** Why no further file may be downloaded now, or null. */
  blocked(now: number): MediaBudgetReason | null {
    if (this.stored >= this.input.quota_mb * MB) return 'quota';
    if (this.files >= this.input.max_files) return 'files';
    if (this.bytes >= this.runMaxBytes) return 'bytes';
    if (now - this.input.started_at >= this.runMaxMs) return 'time';
    if (this.daily >= this.input.daily_mb * MB) return 'daily';
    return null;
  }

  /** A re-check of a stored file is still allowed in this run. */
  recheckAllowed(): boolean {
    return this.rechecks < MEDIA_RECHECKS_PER_RUN;
  }

  recordRecheck(): void {
    this.rechecks += 1;
  }

  /** One request that downloaded `bytes` (also a failed one that read a body). */
  recordDownload(bytes: number): void {
    this.files += 1;
    this.bytes += Math.max(0, bytes);
    this.daily += Math.max(0, bytes);
  }

  recordStored(bytes: number): void {
    this.stored += Math.max(0, bytes);
  }

  get filesDone(): number {
    return this.files;
  }

  get bytesDone(): number {
    return this.bytes;
  }
}

export type MediaStopCode = 'MEDIA_FAILURE_STREAK' | 'MEDIA_RATE_LIMITED';

/** The stop rules over the files of one run. */
export class MediaStreaks {
  private failures = 0;
  private forbidden = 0;
  private rateLimited = 0;

  constructor(initialRateLimited = 0) {
    this.rateLimited = initialRateLimited;
  }

  /** Records the final result of one file (after its retries). */
  record(
    result: MediaFetchResult,
    rateLimitedAnswers: number,
  ): MediaStopCode | null {
    this.rateLimited += rateLimitedAnswers;
    if (this.rateLimited >= MEDIA_RATE_LIMITED_MAX) return 'MEDIA_RATE_LIMITED';
    if (result.kind === 'failed') {
      this.failures += 1;
      this.forbidden = result.status === 403 ? this.forbidden + 1 : 0;
    } else {
      this.failures = 0;
      this.forbidden = 0;
    }
    if (this.forbidden >= MEDIA_FORBIDDEN_STREAK_MAX) return 'MEDIA_FAILURE_STREAK';
    if (this.failures >= MEDIA_FAILURE_STREAK_MAX) return 'MEDIA_FAILURE_STREAK';
    return null;
  }

  /** A file whose download worked but whose decode failed breaks no streak. */
  recordDecodeFailure(): void {
    this.failures = 0;
    this.forbidden = 0;
  }

  get rateLimitedTotal(): number {
    return this.rateLimited;
  }
}
