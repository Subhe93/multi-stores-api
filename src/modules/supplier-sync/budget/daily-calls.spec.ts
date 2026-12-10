import {
  DAILY_WINDOW_MS,
  dailyCalls,
  loadDailyCalls,
  plannedScheduledCalls,
  reservedCalls,
  runCallsOf,
} from './daily-calls';

// T-U9 (PHASE4-DESIGN 17): the daily call budget of a connection.

const H = 60 * 60 * 1000;
const now = new Date('2026-12-10T12:00:00Z');
const at = (hoursAgo: number) => new Date(now.getTime() - hoursAgo * H);

describe('dailyCalls', () => {
  it('sums the calls of the runs of the last 24 h only', () => {
    const r = dailyCalls({
      runs: [
        { created_at: at(25), calls: 500 },
        { created_at: at(23), calls: 100 },
        { created_at: at(1), calls: 50 },
      ],
      now,
      cap: 600,
      reserved: 0,
      planned: 90,
    });
    expect(r.used).toBe(150);
    expect(r.allowed).toBe(true);
    expect(r.frees_at).toBeNull();
  });

  it('a manual run is refused when the reserve of the night does not fit', () => {
    const runs = [{ created_at: at(10), calls: 400 }];
    expect(dailyCalls({ runs, now, cap: 600, reserved: 0, planned: 90 }).allowed).toBe(true);
    const manual = dailyCalls({ runs, now, cap: 600, reserved: 172, planned: 90 });
    expect(manual.allowed).toBe(false);
    // The 400 calls leave the window 24 h after their run started.
    expect(manual.frees_at!.getTime()).toBe(at(10).getTime() + DAILY_WINDOW_MS + 1);
  });

  it('a scheduled run is checked against the cap alone', () => {
    const runs = [{ created_at: at(10), calls: 500 }];
    expect(dailyCalls({ runs, now, cap: 600, reserved: 0, planned: 86 }).allowed).toBe(true);
    expect(dailyCalls({ runs, now, cap: 600, reserved: 0, planned: 101 }).allowed).toBe(false);
  });

  it('names the earliest time enough of the window is free', () => {
    const r = dailyCalls({
      runs: [
        { created_at: at(20), calls: 200 },
        { created_at: at(15), calls: 200 },
        { created_at: at(5), calls: 190 },
      ],
      now,
      cap: 600,
      reserved: 0,
      planned: 150,
    });
    expect(r.allowed).toBe(false);
    // Dropping the first run frees 200: 390 + 150 <= 600.
    expect(r.frees_at!.getTime()).toBe(at(20).getTime() + DAILY_WINDOW_MS + 1);
  });

  it('never when even an empty window is too small', () => {
    const r = dailyCalls({ runs: [], now, cap: 100, reserved: 50, planned: 90 });
    expect(r.allowed).toBe(false);
    expect(r.frees_at).toBeNull();
  });
});

describe('planned and reserved calls', () => {
  it('plans 86 calls per language for a catalogue run, 1 + warehouses for stock', () => {
    expect(plannedScheduledCalls('CATALOG', { langs: 1, warehouses: 0 })).toBe(86);
    expect(plannedScheduledCalls('CATALOG', { langs: 2, warehouses: 0 })).toBe(172);
    expect(plannedScheduledCalls('STOCK', { langs: 1, warehouses: 3 })).toBe(4);
  });

  it('reserves the enabled schedules due in the next 24 h', () => {
    const rows = [
      { kind: 'CATALOG' as const, enabled: true, due_at: new Date(now.getTime() + 14 * H) },
      { kind: 'STOCK' as const, enabled: true, due_at: new Date(now.getTime() + 30 * H) },
      { kind: 'STOCK' as const, enabled: false, due_at: new Date(now.getTime() + H) },
    ];
    expect(reservedCalls(rows, now, { langs: 2, warehouses: 1 })).toBe(172);
    const short = [{ kind: 'STOCK' as const, enabled: true, due_at: new Date(now.getTime() + H) }];
    expect(reservedCalls(short, now, { langs: 1, warehouses: 1, stock_interval_h: 6 })).toBe(8);
  });

  it('reads stats.calls.total, 0 when unreadable', () => {
    expect(runCallsOf({ calls: { total: 12 } })).toBe(12);
    expect(runCallsOf({ calls: {} })).toBe(0);
    expect(runCallsOf(null)).toBe(0);
  });
});

describe('loadDailyCalls', () => {
  it('reads the window with one query and the connection cap', async () => {
    const findMany = jest.fn().mockResolvedValue([
      { created_at: at(2), stats: { calls: { total: 550 } } },
    ]);
    const r = await loadDailyCalls({ supplierSyncRun: { findMany } } as never, {
      connection_id: 'c1',
      config: { calls_per_day: 700 },
      now,
      planned: 100,
      reserved: 0,
    });
    expect(r).toMatchObject({ used: 550, cap: 700, allowed: true });
    expect(findMany).toHaveBeenCalledTimes(1);
    const where = findMany.mock.calls[0][0].where;
    expect(where.connection_id).toBe('c1');
    expect(where.created_at.gt.getTime()).toBe(now.getTime() - DAILY_WINDOW_MS);
  });
});
