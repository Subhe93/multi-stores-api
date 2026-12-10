import {
  catalogTryAllowed,
  isLateCatalogSlot,
  jitterMinutes,
  nextBaseSlot,
  nextDue,
  stockMinIntervalH,
  wallOf,
  zonedInstant,
} from './next-due';
import {
  DEFAULT_CATALOG_SCHEDULE,
  DEFAULT_STOCK_SCHEDULE,
  type CatalogScheduleSettings,
  type StockScheduleSettings,
} from './schedule.types';

// T-U4 (PHASE4-DESIGN 17): the next slot of a schedule.

const TZ = 'Europe/Stockholm';
const catalog = (over: Partial<CatalogScheduleSettings> = {}): CatalogScheduleSettings => ({
  ...DEFAULT_CATALOG_SCHEDULE,
  days: [...DEFAULT_CATALOG_SCHEDULE.days],
  jitter_min: 0,
  ...over,
});
const stock = (over: Partial<StockScheduleSettings> = {}): StockScheduleSettings => ({
  ...DEFAULT_STOCK_SCHEDULE,
  jitter_min: 0,
  ...over,
});
const iso = (d: Date) => d.toISOString();

describe('zonedInstant', () => {
  it('converts a winter and a summer wall time of Stockholm', () => {
    expect(iso(zonedInstant({ year: 2026, month: 12, day: 10, hour: 2, minute: 30 }, TZ))).toBe(
      '2026-12-10T01:30:00.000Z',
    );
    expect(iso(zonedInstant({ year: 2026, month: 7, day: 10, hour: 2, minute: 30 }, TZ))).toBe(
      '2026-07-10T00:30:00.000Z',
    );
  });

  it('moves a wall time that does not exist (clocks forward) one hour later', () => {
    // 2026-03-29: 02:00 CET -> 03:00 CEST.
    expect(iso(zonedInstant({ year: 2026, month: 3, day: 29, hour: 2, minute: 30 }, TZ))).toBe(
      '2026-03-29T01:30:00.000Z',
    );
  });

  it('takes the first instant of a wall time that exists twice (clocks back)', () => {
    // 2026-10-25: 03:00 CEST -> 02:00 CET; 02:30 happens at 00:30Z and 01:30Z.
    expect(iso(zonedInstant({ year: 2026, month: 10, day: 25, hour: 2, minute: 30 }, TZ))).toBe(
      '2026-10-25T00:30:00.000Z',
    );
  });

  it('round-trips through wallOf', () => {
    const at = zonedInstant({ year: 2026, month: 1, day: 31, hour: 23, minute: 59 }, TZ);
    const w = wallOf(at, TZ);
    expect([w.year, w.month, w.day, w.hour, w.minute]).toEqual([2026, 1, 31, 23, 59]);
  });
});

describe('nextDue: catalogue', () => {
  const base = { kind: 'CATALOG' as const, connectionId: 'conn-a' };

  it('is the next 02:30 local after `after`', () => {
    const d = nextDue({ ...base, settings: catalog(), after: new Date('2026-12-09T12:00:00Z') });
    expect(iso(d)).toBe('2026-12-10T01:30:00.000Z');
  });

  it('is today when the time has not passed yet', () => {
    const d = nextDue({ ...base, settings: catalog(), after: new Date('2026-12-09T00:00:00Z') });
    expect(iso(d)).toBe('2026-12-09T01:30:00.000Z');
  });

  it('crosses the spring clock change', () => {
    const d = nextDue({ ...base, settings: catalog(), after: new Date('2026-03-28T12:00:00Z') });
    expect(iso(d)).toBe('2026-03-29T01:30:00.000Z');
    const after = nextDue({ ...base, settings: catalog(), after: d });
    // 02:30 CEST on the 30th.
    expect(iso(after)).toBe('2026-03-30T00:30:00.000Z');
  });

  it('crosses the autumn clock change', () => {
    const d = nextDue({ ...base, settings: catalog(), after: new Date('2026-10-24T12:00:00Z') });
    expect(iso(d)).toBe('2026-10-25T00:30:00.000Z');
    const after = nextDue({ ...base, settings: catalog(), after: d });
    expect(iso(after)).toBe('2026-10-26T01:30:00.000Z');
  });

  it('keeps to the chosen weekdays', () => {
    // 2026-12-09 is a Wednesday; Monday only -> 2026-12-14.
    const d = nextDue({
      ...base,
      settings: catalog({ days: [1] }),
      after: new Date('2026-12-09T12:00:00Z'),
    });
    expect(iso(d)).toBe('2026-12-14T01:30:00.000Z');
    const sat = nextDue({
      ...base,
      settings: catalog({ days: [6, 7] }),
      after: new Date('2026-12-09T12:00:00Z'),
    });
    expect(iso(sat)).toBe('2026-12-12T01:30:00.000Z');
  });
});

describe('jitter', () => {
  it('is inside [0, jitter], equal for equal inputs', () => {
    for (let i = 0; i < 200; i++) {
      const m = jitterMinutes(`c-${i}`, 'CATALOG', '2026-12-10', 45);
      expect(m).toBeGreaterThanOrEqual(0);
      expect(m).toBeLessThanOrEqual(45);
      expect(jitterMinutes(`c-${i}`, 'CATALOG', '2026-12-10', 45)).toBe(m);
    }
  });

  it('differs between connections and between days', () => {
    const byConn = new Set(
      Array.from({ length: 30 }, (_, i) => jitterMinutes(`c-${i}`, 'CATALOG', '2026-12-10', 45)),
    );
    expect(byConn.size).toBeGreaterThan(5);
    const byDay = new Set(
      Array.from({ length: 30 }, (_, i) =>
        jitterMinutes('c-1', 'CATALOG', `2026-12-${String(i + 1).padStart(2, '0')}`, 45),
      ),
    );
    expect(byDay.size).toBeGreaterThan(5);
  });

  it('is zero when the setting is zero, and never makes a slot early', () => {
    expect(jitterMinutes('c', 'STOCK', '2026-12-10', 0)).toBe(0);
    const s = catalog({ jitter_min: 45 });
    const after = new Date('2026-12-09T12:00:00Z');
    const d = nextDue({ kind: 'CATALOG', connectionId: 'x', settings: s, after });
    const base = nextBaseSlot({ kind: 'CATALOG', connectionId: 'x', settings: s, after });
    expect(d.getTime() - base.getTime()).toBeGreaterThanOrEqual(0);
    expect(d.getTime() - base.getTime()).toBeLessThanOrEqual(45 * 60_000);
  });
});

describe('nextDue: stock', () => {
  const base = { kind: 'STOCK' as const, connectionId: 'conn-s' };
  const after = new Date('2026-12-09T12:00:00Z');

  it('first slot of a 48 h schedule: the next 04:30 local', () => {
    const d = nextDue({ ...base, settings: stock(), after });
    expect(iso(d)).toBe('2026-12-10T03:30:00.000Z');
  });

  it('48 h: the anchor at least 46 h after the slot before', () => {
    const last = new Date('2026-12-10T03:30:00Z');
    const d = nextDue({ ...base, settings: stock(), after: last, lastSlot: last });
    expect(iso(d)).toBe('2026-12-12T03:30:00.000Z');
  });

  it('24 h: the next day; 168 h: a week later', () => {
    const last = new Date('2026-12-10T03:30:00Z');
    expect(
      iso(nextDue({ ...base, settings: stock({ interval_h: 24 }), after: last, lastSlot: last })),
    ).toBe('2026-12-11T03:30:00.000Z');
    expect(
      iso(nextDue({ ...base, settings: stock({ interval_h: 168 }), after: last, lastSlot: last })),
    ).toBe('2026-12-17T03:30:00.000Z');
  });

  it('a jittered slot before still finds the next anchor', () => {
    const last = new Date('2026-12-10T03:55:00Z');
    const d = nextDue({ ...base, settings: stock(), after: last, lastSlot: last });
    expect(iso(d)).toBe('2026-12-12T03:30:00.000Z');
  });

  it('6 h: the slot before plus six hours', () => {
    const last = new Date('2026-12-10T03:30:00Z');
    const d = nextDue({
      ...base,
      settings: stock({ interval_h: 6 }),
      after: new Date('2026-12-10T03:31:00Z'),
      lastSlot: last,
    });
    expect(iso(d)).toBe('2026-12-10T09:30:00.000Z');
  });

  it('6 h: a slot before far in the past counts from now', () => {
    const d = nextDue({
      ...base,
      settings: stock({ interval_h: 6 }),
      after,
      lastSlot: new Date('2026-12-01T00:00:00Z'),
    });
    expect(iso(d)).toBe('2026-12-09T18:00:00.000Z');
  });

  it('stretches to 24 h while down or throttled', () => {
    expect(stockMinIntervalH({ down_since: null, throttle_level: 0 })).toBe(0);
    expect(stockMinIntervalH({ down_since: new Date(), throttle_level: 0 })).toBe(24);
    expect(stockMinIntervalH({ down_since: null, throttle_level: 2 })).toBe(24);
    const last = new Date('2026-12-10T03:30:00Z');
    const d = nextDue({
      ...base,
      settings: stock({ interval_h: 6 }),
      after: last,
      lastSlot: last,
      minIntervalH: 24,
    });
    expect(iso(d)).toBe('2026-12-11T03:30:00.000Z');
  });
});

describe('late slots and the try window', () => {
  it('a catalogue slot more than 4 h late is skipped; a stock slot is not judged', () => {
    const due = new Date('2026-12-10T01:30:00Z');
    expect(isLateCatalogSlot(due, new Date('2026-12-10T05:30:00Z'))).toBe(false);
    expect(isLateCatalogSlot(due, new Date('2026-12-10T05:31:00Z'))).toBe(true);
  });

  it('no catalogue try starts at or after 06:00 local', () => {
    expect(catalogTryAllowed(new Date('2026-12-10T04:59:00Z'), TZ)).toBe(true);
    expect(catalogTryAllowed(new Date('2026-12-10T05:00:00Z'), TZ)).toBe(false);
    expect(catalogTryAllowed(new Date('2026-07-10T03:59:00Z'), TZ)).toBe(true);
    expect(catalogTryAllowed(new Date('2026-07-10T04:00:00Z'), TZ)).toBe(false);
  });
});
