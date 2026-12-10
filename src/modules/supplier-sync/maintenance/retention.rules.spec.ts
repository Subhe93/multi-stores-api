import { MAINTENANCE_DELETE_DELEGATES, RETENTION } from './maintenance.types';
import {
  isOrphanConnection,
  isWholeRead,
  issueRunsToScan,
  keptRuns,
  missingVariantDeletable,
  reportsToPrune,
  runsToDelete,
  type RetentionRun,
} from './retention.rules';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// T-U10 (PHASE4-DESIGN 17): the retention rules.

const DAY = 24 * 60 * 60 * 1000;
const now = new Date('2026-12-10T12:00:00Z');
const ago = (days: number) => new Date(now.getTime() - days * DAY);

let seq = 0;
const run = (over: Partial<RetentionRun> = {}): RetentionRun => ({
  id: `r${String(++seq).padStart(4, '0')}`,
  kind: 'IMPORT',
  mode: 'APPLY',
  status: 'FAILED',
  created_at: ago(1),
  has_report: true,
  options: {},
  ...over,
});

describe('keptRuns', () => {
  it('keeps the newest reports, issues and rows, and the special runs', () => {
    const runs: RetentionRun[] = [];
    for (let i = 0; i < 60; i++) runs.push(run({ created_at: ago(500 - i) }));
    const lastDry = run({ mode: 'DRY_RUN', status: 'SUCCEEDED', created_at: ago(600) });
    const whole = run({ status: 'SUCCEEDED', kind: 'CATALOG', created_at: ago(700) });
    const stockOk = run({ kind: 'STOCK', status: 'SUCCEEDED', created_at: ago(800) });
    const named = run({ created_at: ago(900) });
    const active = run({ status: 'QUEUED', created_at: ago(1000) });
    runs.push(lastDry, whole, stockOk, named, active);
    const kept = keptRuns(runs, [named.id, null]);
    expect(kept.reports.size).toBeGreaterThanOrEqual(RETENTION.report_keep_newest);
    const newest = [...runs].sort((a, b) => b.created_at.getTime() - a.created_at.getTime());
    for (const r of newest.slice(0, RETENTION.run_keep_newest)) expect(kept.rows.has(r.id)).toBe(true);
    for (const r of newest.slice(0, RETENTION.issue_keep_newest_runs)) {
      expect(kept.issues.has(r.id)).toBe(true);
    }
    for (const r of [lastDry, whole, stockOk, named, active]) {
      expect(kept.rows.has(r.id)).toBe(true);
      expect(kept.reports.has(r.id)).toBe(true);
    }
    expect(kept.rows.has(newest[RETENTION.run_keep_newest].id)).toBe(false);
  });
});

describe('isWholeRead', () => {
  it('a successful import or catalogue run without a model limit, not from the ledger', () => {
    expect(isWholeRead(run({ status: 'SUCCEEDED' }))).toBe(true);
    expect(isWholeRead(run({ status: 'SUCCEEDED', kind: 'CATALOG' }))).toBe(true);
    expect(isWholeRead(run({ status: 'SUCCEEDED', options: { model_limit: 10 } }))).toBe(false);
    expect(isWholeRead(run({ status: 'SUCCEEDED', options: { source: 'ledger' } }))).toBe(false);
    expect(isWholeRead(run({ status: 'SUCCEEDED', kind: 'STOCK' }))).toBe(false);
    expect(isWholeRead(run({ status: 'FAILED' }))).toBe(false);
  });
});

describe('reportsToPrune', () => {
  it('prunes after 30 days, after 14 for a clean scheduled run', () => {
    const filler = Array.from({ length: 12 }, () => run({ created_at: ago(0.5) }));
    const old = run({ created_at: ago(31) });
    const young = run({ created_at: ago(29) });
    const cleanSched = run({
      status: 'SUCCEEDED',
      kind: 'STOCK',
      created_at: ago(15),
      options: { trigger: 'schedule' },
    });
    const newerStockOk = run({ status: 'SUCCEEDED', kind: 'STOCK', created_at: ago(2) });
    const failedSched = run({ created_at: ago(15), options: { trigger: 'schedule' } });
    const noReport = run({ created_at: ago(40), has_report: false });
    const runs = [...filler, old, young, cleanSched, newerStockOk, failedSched, noReport];
    const ids = reportsToPrune(runs, keptRuns(runs, []), now);
    expect(ids).toContain(old.id);
    expect(ids).toContain(cleanSched.id);
    expect(ids).not.toContain(young.id);
    expect(ids).not.toContain(failedSched.id);
    expect(ids).not.toContain(noReport.id);
  });

  it('never prunes an always-kept report', () => {
    const only = run({ created_at: ago(100) });
    expect(reportsToPrune([only], keptRuns([only], []), now)).toEqual([]);
  });
});

describe('issues and run rows', () => {
  it('scans the issues of runs older than 14 days outside the newest ten', () => {
    const runs = [
      ...Array.from({ length: 9 }, () => run({ created_at: ago(20) })),
      run({ created_at: ago(30) }),
      run({ created_at: ago(5) }),
    ];
    const kept = keptRuns(runs, []);
    const scan = issueRunsToScan(runs, kept, now);
    expect(scan).toHaveLength(1);
    expect(scan[0]).toBe(runs.find((r) => r.created_at.getTime() === ago(30).getTime())!.id);
  });

  it('deletes run rows after 400 days outside every kept set', () => {
    const runs = [
      ...Array.from({ length: 50 }, () => run({ created_at: ago(10) })),
      run({ created_at: ago(401) }),
      run({ created_at: ago(399) }),
      run({ created_at: ago(450), status: 'RUNNING' }),
    ];
    const ids = runsToDelete(runs, keptRuns(runs, []), now);
    expect(ids).toEqual([runs[50].id]);
  });
});

describe('missing variants and orphans', () => {
  it('a MISSING variant after 180 days, only when its shop variant is gone or inactive', () => {
    const ledger = { state: 'MISSING', last_seen_at: ago(181), variant_id: 'v1' };
    expect(missingVariantDeletable(ledger, null, now)).toBe(true);
    expect(missingVariantDeletable(ledger, { is_active: false }, now)).toBe(true);
    expect(missingVariantDeletable(ledger, { is_active: true }, now)).toBe(false);
    expect(missingVariantDeletable({ ...ledger, last_seen_at: ago(179) }, null, now)).toBe(false);
    expect(missingVariantDeletable({ ...ledger, state: 'ACTIVE' }, null, now)).toBe(false);
    expect(missingVariantDeletable({ ...ledger, variant_id: null }, null, now)).toBe(true);
  });

  it('an existing store is never an orphan; a gone one after 30 days', () => {
    expect(isOrphanConnection({ store_exists: true, updated_at: ago(400) }, now)).toBe(false);
    expect(isOrphanConnection({ store_exists: false, updated_at: ago(29) }, now)).toBe(false);
    expect(isOrphanConnection({ store_exists: false, updated_at: ago(31) }, now)).toBe(true);
  });
});

describe('maintenance writes only the app tables (static)', () => {
  it('deletes and updates through the listed delegates only', () => {
    const src = readFileSync(join(__dirname, 'supplier-maintenance.ts'), 'utf8');
    const writes = [...src.matchAll(/\b(?:tx|this\.prisma)\.(\w+)\.(deleteMany|delete|updateMany|update|create|upsert)\b/g)];
    expect(writes.length).toBeGreaterThan(0);
    for (const [, delegate] of writes) {
      expect(MAINTENANCE_DELETE_DELEGATES as readonly string[]).toContain(delegate);
    }
    expect(src).not.toMatch(/\$executeRaw|\$queryRawUnsafe|\$executeRawUnsafe/);
    expect(src).not.toMatch(/\b(?:product|productVariant|store)\.(?:delete|update|create|upsert)/);
  });
});
