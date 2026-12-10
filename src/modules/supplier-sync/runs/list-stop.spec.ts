import {
  ListStopError,
  decideListStop,
  isHollowCatalog,
  listStopMessage,
  type ListStopInput,
} from './list-stop';

// T-U8 (PHASE4-DESIGN 17): the fetch-side list stop.

const current = { environment: 'production', brand: 'roly', outlet: 'exclude' };
const input = (over: Partial<ListStopInput> = {}): ListStopInput => ({
  listed: 1000,
  model_limit: null,
  allowlist: false,
  accept_short_list: false,
  current,
  previous: { ...current, listed: 1000 },
  ...over,
});

describe('decideListStop', () => {
  it('stops an empty list', () => {
    const d = decideListStop(input({ listed: 0 }));
    expect(d).toMatchObject({ stop: true, code: 'SUPPLIER_LIST_EMPTY' });
    // Even without a baseline, and even when the owner accepted a short list.
    expect(decideListStop(input({ listed: 0, previous: null })).stop).toBe(true);
    expect(decideListStop(input({ listed: 0, accept_short_list: true })).stop).toBe(true);
  });

  it('49 % of the last whole read stops, 50 % does not', () => {
    expect(decideListStop(input({ listed: 499 }))).toMatchObject({
      stop: true,
      code: 'SUPPLIER_LIST_SHORT',
      listed: 499,
      baseline: 1000,
    });
    expect(decideListStop(input({ listed: 500 })).stop).toBe(false);
  });

  it('does not judge without a baseline, after a settings change, or on a small baseline', () => {
    expect(decideListStop(input({ listed: 10, previous: null }))).toEqual({
      stop: false,
      reason: 'no_baseline',
    });
    expect(
      decideListStop(input({ listed: 10, previous: { ...current, brand: 'stamina', listed: 1000 } })),
    ).toEqual({ stop: false, reason: 'settings_changed' });
    expect(
      decideListStop(input({ listed: 10, previous: { ...current, outlet: 'include', listed: 1000 } })),
    ).toEqual({ stop: false, reason: 'settings_changed' });
    expect(decideListStop(input({ listed: 5, previous: { ...current, listed: 19 } }))).toEqual({
      stop: false,
      reason: 'small_baseline',
    });
    expect(decideListStop(input({ listed: 5, previous: { ...current, listed: 20 } })).stop).toBe(
      true,
    );
  });

  it('never stops a model limit or an allowlist', () => {
    expect(decideListStop(input({ listed: 1, model_limit: 50 })).stop).toBe(false);
    expect(decideListStop(input({ listed: 0, model_limit: 50 })).stop).toBe(false);
    expect(decideListStop(input({ listed: 1, allowlist: true })).stop).toBe(false);
  });

  it('accept_short_list lets a short list through', () => {
    expect(decideListStop(input({ listed: 100, accept_short_list: true }))).toEqual({
      stop: false,
      reason: 'accepted',
    });
  });

  it('the stop text holds the two counts and nothing else', () => {
    const d = decideListStop(input({ listed: 120 }));
    if (!d.stop) throw new Error('expected a stop');
    expect(listStopMessage(d)).toBe(
      'the model id list holds 120 models, under half of the 1000 of the last whole read; nothing was written',
    );
    const e = new ListStopError(d.code, listStopMessage(d));
    expect(e.message.startsWith('SUPPLIER_LIST_SHORT: ')).toBe(true);
    expect(e.name).toBe('ListStopError');
  });
});

describe('isHollowCatalog', () => {
  it('needs four batches and more than half of the ids without a row', () => {
    expect(isHollowCatalog({ batches_done: 3, asked: 75, not_returned: 75 })).toBe(false);
    expect(isHollowCatalog({ batches_done: 4, asked: 100, not_returned: 50 })).toBe(false);
    expect(isHollowCatalog({ batches_done: 4, asked: 100, not_returned: 51 })).toBe(true);
  });
});
