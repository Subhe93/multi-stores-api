import { RunMemProbe } from './mem-probe';

// T-U13 part (PHASE4-DESIGN 17): the runner's memory record.

const MB = 1024 * 1024;

describe('RunMemProbe', () => {
  afterEach(() => jest.useRealTimers());

  const probe = (values: Array<[number, number, number]>) => {
    const p = new RunMemProbe();
    let i = 0;
    p.read = () => {
      const [rss, heap, ext] = values[Math.min(i++, values.length - 1)];
      return { rss: rss * MB, heapUsed: heap * MB, external: ext * MB };
    };
    return p;
  };

  it('keeps the maxima per run and per stage, in whole megabytes', () => {
    const p = probe([
      [100.4, 40.2, 2],
      [150.6, 60, 3],
      [120, 90.7, 1],
      [110, 50, 1],
      [90, 30, 1],
    ]);
    p.start(0);
    p.enter('list');
    p.enter('details');
    p.sample();
    const s = p.stop();
    expect(s).toEqual({
      rss_max_mb: 151,
      heap_max_mb: 91,
      external_max_mb: 3,
      by_stage: {
        list: { rss_max_mb: 151, heap_max_mb: 60 },
        details: { rss_max_mb: 120, heap_max_mb: 91 },
      },
    });
    expect(Object.values(s).every((v) => typeof v === 'object' || Number.isInteger(v))).toBe(true);
    expect(p.active).toBe(false);
  });

  it('samples every 5 s while a run executes, and stops sampling at stop', () => {
    jest.useFakeTimers();
    const read = jest.fn(() => ({ rss: 10 * MB, heapUsed: 5 * MB, external: 0 }));
    const p = new RunMemProbe();
    p.read = read;
    p.start();
    expect(read).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(15_000);
    expect(read).toHaveBeenCalledTimes(4);
    p.stop();
    const after = read.mock.calls.length;
    jest.advanceTimersByTime(20_000);
    expect(read.mock.calls.length).toBe(after);
  });

  it('does nothing outside a record and keeps stage names to safe characters', () => {
    const p = probe([[1, 1, 1]]);
    p.enter('details');
    p.sample();
    expect(p.active).toBe(false);
    p.start(0);
    p.enter('a stage/<x>');
    const s = p.stop();
    expect(Object.keys(s.by_stage)).toEqual(['a_stage__x_']);
  });

  it('a failing reader never throws', () => {
    const p = new RunMemProbe();
    p.read = () => {
      throw new Error('no');
    };
    p.start(0);
    expect(() => p.enter('x')).not.toThrow();
    expect(p.stop().rss_max_mb).toBe(0);
  });
});
