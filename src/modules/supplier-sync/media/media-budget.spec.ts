import { MediaBudget, MediaStreaks } from './media-budget';
import type { MediaFetchResult } from './media.types';

// T-U7: each budget ends the fetching cleanly; counters survive a resume;
// the 24-hour window; the stop rules.

const MB = 1024 * 1024;
const base = {
  max_files: 10,
  daily_mb: 100,
  quota_mb: 200,
  files_done: 0,
  bytes_done: 0,
  fetched_24h: 0,
  stored: 0,
  started_at: 0,
};

describe('MediaBudget (T-U7)', () => {
  it('stops at the file budget of the run, counting earlier attempts', () => {
    const b = new MediaBudget({ ...base, files_done: 9 });
    expect(b.blocked(0)).toBeNull();
    b.recordDownload(1000);
    expect(b.blocked(0)).toBe('files');
    expect(b.filesDone).toBe(10);
  });

  it('stops at the byte budget of the run', () => {
    const b = new MediaBudget({ ...base, run_max_bytes: 5 * MB });
    b.recordDownload(5 * MB);
    expect(b.blocked(0)).toBe('bytes');
  });

  it('stops at the wall time of the fetch work', () => {
    const b = new MediaBudget({ ...base, run_max_ms: 1000, started_at: 100 });
    expect(b.blocked(1099)).toBeNull();
    expect(b.blocked(1100)).toBe('time');
  });

  it('stops at the 24-hour budget of the connection (window read at the start)', () => {
    const b = new MediaBudget({ ...base, fetched_24h: 99 * MB });
    expect(b.blocked(0)).toBeNull();
    b.recordDownload(MB);
    expect(b.blocked(0)).toBe('daily');
  });

  it('stops at the stored-bytes quota and knows when it was already exceeded', () => {
    const b = new MediaBudget({ ...base, stored: 199 * MB });
    expect(b.quotaExceeded()).toBe(false);
    b.recordStored(MB);
    expect(b.blocked(0)).toBe('quota');
    expect(new MediaBudget({ ...base, stored: 300 * MB }).quotaExceeded()).toBe(true);
  });

  it('allows at most 500 re-checks per run', () => {
    const b = new MediaBudget(base);
    for (let i = 0; i < 500; i++) b.recordRecheck();
    expect(b.recheckAllowed()).toBe(false);
  });
});

describe('MediaStreaks (5.2 stop rules)', () => {
  const ok: MediaFetchResult = { kind: 'ok', bytes: Buffer.alloc(1), content_type: null, validators: { etag: null, last_modified: null }, ms: 1 };
  const fail = (status: number | null): MediaFetchResult => ({
    kind: 'failed',
    code: 'MEDIA_FETCH_FAILED',
    status,
    retryable: status !== 403,
    retry_after_ms: null,
    ms: 1,
  });

  it('20 failed files in a row stop the run; a success resets the streak', () => {
    const s = new MediaStreaks();
    for (let i = 0; i < 19; i++) expect(s.record(fail(500), 0)).toBeNull();
    expect(s.record(ok, 0)).toBeNull();
    for (let i = 0; i < 19; i++) expect(s.record(fail(null), 0)).toBeNull();
    expect(s.record(fail(null), 0)).toBe('MEDIA_FAILURE_STREAK');
  });

  it('20 answers 403 in a row stop the run', () => {
    const s = new MediaStreaks();
    for (let i = 0; i < 19; i++) s.record(fail(403), 0);
    expect(s.record(fail(403), 0)).toBe('MEDIA_FAILURE_STREAK');
  });

  it('three 429 answers in one run stop it, whatever came between', () => {
    const s = new MediaStreaks();
    expect(s.record(ok, 2)).toBeNull();
    expect(s.record(ok, 0)).toBeNull();
    expect(s.record(ok, 1)).toBe('MEDIA_RATE_LIMITED');
  });

  it('a gone file is not a failure', () => {
    const s = new MediaStreaks();
    for (let i = 0; i < 30; i++) {
      expect(s.record({ kind: 'gone', status: 404, ms: 1 }, 0)).toBeNull();
    }
  });
});
