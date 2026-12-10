import { clearedPublicMarks, owesPublicFlush } from './apply-run.store';

// The runner's sweep of storefront flushes still owed by ended APPLY runs:
// imports (`stats.apply`), stock runs (`stats.stock_run`) and media runs
// (`stats.media`). Fix of the phase 4/5 review finding "a stock or media run
// that ended before its flush is never flushed".

describe('owesPublicFlush', () => {
  it('an import with a change or a pending mark owes a flush (unchanged behaviour)', () => {
    expect(owesPublicFlush({ apply: { public_changed: true } })).toBe(true);
    expect(owesPublicFlush({ apply: { public_pending: true } })).toBe(true);
    expect(
      owesPublicFlush({
        apply: { public_changed: false, public_pending: false },
      }),
    ).toBe(false);
  });

  it('a stock or media run with a pending mark owes a flush', () => {
    expect(owesPublicFlush({ stock_run: { public_pending: true } })).toBe(true);
    expect(owesPublicFlush({ media: { public_pending: true } })).toBe(true);
    expect(
      owesPublicFlush({
        stock_run: { public_pending: false, revalidated: true },
      }),
    ).toBe(false);
    expect(owesPublicFlush({ media: { public_changed: true } })).toBe(false);
  });

  it('anything else owes nothing', () => {
    for (const stats of [
      null,
      undefined,
      'x',
      [],
      {},
      { apply: 'x' },
      { stock_run: null },
    ]) {
      expect(owesPublicFlush(stats)).toBe(false);
    }
  });
});

describe('clearedPublicMarks', () => {
  it('clears the import mark and counts the flush, keeping other keys', () => {
    expect(
      clearedPublicMarks({
        apply: { public_changed: true, revalidations: 1, x: 1 },
        calls: 3,
      }),
    ).toEqual({
      apply: {
        public_changed: false,
        public_pending: false,
        revalidations: 2,
        x: 1,
      },
      calls: 3,
    });
  });

  it('clears a stock or media mark and records the flush', () => {
    expect(
      clearedPublicMarks({
        stock_run: {
          public_pending: true,
          revalidated: false,
          shop: { updated: 4 },
        },
      }),
    ).toEqual({
      stock_run: {
        public_pending: false,
        revalidated: true,
        shop: { updated: 4 },
      },
    });
    expect(
      clearedPublicMarks({
        media: { public_pending: true, revalidated: false },
      }),
    ).toEqual({
      media: { public_pending: false, revalidated: true },
    });
    // A block without a mark is left as it is.
    expect(
      clearedPublicMarks({
        media: { public_pending: false, revalidated: false },
      }),
    ).toEqual({
      media: { public_pending: false, revalidated: false },
    });
  });

  it('no block: nothing to write', () => {
    expect(clearedPublicMarks({})).toBeNull();
    expect(clearedPublicMarks(null)).toBeNull();
  });
});
