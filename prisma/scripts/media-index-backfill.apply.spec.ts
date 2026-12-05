import {
  applyPlan,
  emptyApplyResult,
  MAX_CONSECUTIVE_ERRORS,
  type ApplyDeps,
  type ObjectResult,
} from './media-index-backfill.apply';
import type {
  BackfillPlan,
  BackfillReport,
  PlannedInsert,
} from './media-index-backfill.planner';

// M179 phase A: apply step of the media index backfill. The report must list
// every created key whatever stops the run, and `--limit` must not be used
// up by keys that fail on every run.

const key = (n: number) =>
  `/uploads/products/${String(n).padStart(4, '0')}.webp`;

const insertOf = (n: number): PlannedInsert => ({
  key: key(n),
  store_id: 'store-1',
  user_id: null,
  folder: 'products',
  content_type: 'image/webp',
  original_name: null,
  created_at: null,
  sources: ['product-image'],
});

const planOf = (
  inserts: number[],
  sizeUpdates: number[] = [],
): BackfillPlan => ({
  inserts: inserts.map(insertOf),
  sizeUpdates: sizeUpdates.map((n) => ({ key: key(n) })),
  report: {} as BackfillReport,
});

const OK: ObjectResult = {
  ok: true,
  info: { size: 10, width: 4, height: 3 },
};

function deps(over: Partial<ApplyDeps> = {}) {
  const inspected: string[] = [];
  const inspect = over.inspect ?? (() => Promise.resolve(OK));
  const d: ApplyDeps = {
    insertRow: () => Promise.resolve(true),
    setSize: () => Promise.resolve(true),
    ...over,
    inspect: (k) => {
      inspected.push(k);
      return inspect(k);
    },
  };
  return { d, inspected };
}

describe('media index backfill: applyPlan', () => {
  it('creates and sizes rows and reports their keys', async () => {
    const { d } = deps();
    const out = await applyPlan(d, planOf([1, 2], [3]), null);
    expect(out.created).toEqual([key(1), key(2)]);
    expect(out.sized).toEqual([key(3)]);
    expect(out.errors).toEqual([]);
    expect(out.not_processed).toBe(0);
    expect(out.aborted).toBeNull();
  });

  it('records a file whose read throws and goes on with the next one', async () => {
    const { d } = deps({
      inspect: (k) =>
        k === key(2)
          ? Promise.reject(new Error('503 from storage'))
          : Promise.resolve(OK),
    });
    const out = await applyPlan(d, planOf([1, 2, 3]), null);
    expect(out.created).toEqual([key(1), key(3)]);
    expect(out.errors).toEqual([{ key: key(2), message: '503 from storage' }]);
    expect(out.aborted).toBeNull();
  });

  it('records a file whose insert throws and goes on', async () => {
    const { d } = deps({
      insertRow: (insert) =>
        insert.key === key(1)
          ? Promise.reject(new Error('db error'))
          : Promise.resolve(true),
    });
    const out = await applyPlan(d, planOf([1, 2]), null);
    expect(out.created).toEqual([key(2)]);
    expect(out.errors.map((e) => e.key)).toEqual([key(1)]);
  });

  it('fills the result of the caller as it goes, so a stopped run keeps its created keys', async () => {
    // The script writes its report from this object in a `finally`.
    const result = emptyApplyResult();
    const total = MAX_CONSECUTIVE_ERRORS + 10;
    const { d } = deps({
      inspect: (k) =>
        k <= key(2)
          ? Promise.resolve(OK)
          : Promise.reject(new Error('network down')),
    });
    const returned = await applyPlan(
      d,
      planOf(Array.from({ length: total }, (_, i) => i + 1)),
      null,
      result,
    );
    expect(returned).toBe(result);
    // Rows 1 and 2 were created before the storage went away.
    expect(result.created).toEqual([key(1), key(2)]);
    // The run stops after N failures in a row instead of trying all files.
    expect(result.errors).toHaveLength(MAX_CONSECUTIVE_ERRORS);
    expect(result.aborted).toContain('network down');
    expect(result.not_processed).toBe(total - 2 - MAX_CONSECUTIVE_ERRORS);
  });

  it('does not stop for failures that are not in a row', async () => {
    const n = MAX_CONSECUTIVE_ERRORS * 4;
    const { d } = deps({
      inspect: (k) =>
        Number(k.slice(-9, -5)) % 2
          ? Promise.reject(new Error('flaky'))
          : Promise.resolve(OK),
    });
    const out = await applyPlan(
      d,
      planOf(Array.from({ length: n }, (_, i) => i + 1)),
      null,
    );
    expect(out.aborted).toBeNull();
    expect(out.created).toHaveLength(n / 2);
    expect(out.errors).toHaveLength(n / 2);
  });

  it('keeps the result when the pause hook throws', async () => {
    const { d } = deps({
      afterEach: () => Promise.reject(new Error('stdout closed')),
    });
    const out = await applyPlan(d, planOf([1, 2]), null);
    expect(out.created).toEqual([key(1), key(2)]);
  });

  it('spends --limit only on written rows, so failing keys do not block the rest', async () => {
    // The first 50 planned keys (sorted) have no object in storage.
    const { d, inspected } = deps({
      inspect: (k) =>
        k <= key(50)
          ? Promise.resolve({ ok: false, reason: 'missing' })
          : Promise.resolve(OK),
    });
    const all = Array.from({ length: 200 }, (_, i) => i + 1);
    const out = await applyPlan(d, planOf(all), 50);
    expect(out.missing).toHaveLength(50);
    // The run got past them and wrote its 50 rows.
    expect(out.created).toEqual(all.slice(50, 100).map(key));
    expect(inspected).toHaveLength(100);
    expect(out.not_processed).toBe(100);
  });

  it('does not count an already present row or an unreadable object against --limit', async () => {
    const { d } = deps({
      inspect: (k) =>
        k === key(1)
          ? Promise.resolve({ ok: false, reason: 'unreadable' })
          : Promise.resolve(OK),
      insertRow: (insert) => Promise.resolve(insert.key !== key(2)),
    });
    const out = await applyPlan(d, planOf([1, 2, 3, 4], [5]), 2);
    expect(out.unreadable).toEqual([key(1)]);
    expect(out.conflicts).toEqual([key(2)]);
    expect(out.created).toEqual([key(3), key(4)]);
    // The size update is left for the next run.
    expect(out.sized).toEqual([]);
    expect(out.not_processed).toBe(1);
  });

  it('counts size updates against --limit as well', async () => {
    const { d } = deps();
    const out = await applyPlan(d, planOf([1], [2, 3]), 2);
    expect(out.created).toEqual([key(1)]);
    expect(out.sized).toEqual([key(2)]);
    expect(out.not_processed).toBe(1);
  });
});
