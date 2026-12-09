import {
  decideMissingSweep,
  storedRunSettings,
  type SweepInput,
} from './missing-sweep';

const current = { environment: 'production', brand: 'roly', outlet: 'exclude' };
const input = (over: Partial<SweepInput> = {}): SweepInput => ({
  modelLimit: null,
  listed: 1000,
  notReturned: 0,
  current,
  previous: { ...current, listed: 1000 },
  ...over,
});

describe('MISSING sweep decision', () => {
  it('sweeps after a whole read that matches the one before it', () => {
    expect(decideMissingSweep(input())).toEqual({ sweep: true, reason: null });
    // The first whole read of a connection has nothing to compare with.
    expect(decideMissingSweep(input({ previous: null })).sweep).toBe(true);
    // A few listed models without a row are the supplier's normal state.
    expect(decideMissingSweep(input({ notReturned: 20 })).sweep).toBe(true);
    expect(
      decideMissingSweep(input({ listed: 40, notReturned: 3, previous: null }))
        .sweep,
    ).toBe(true);
    // A list that shrank a little is a real change.
    expect(decideMissingSweep(input({ listed: 800 })).sweep).toBe(true);
  });

  it('never sweeps on a partial read or an empty list', () => {
    expect(decideMissingSweep(input({ modelLimit: 5 }))).toEqual({
      sweep: false,
      reason: 'model_limit',
    });
    expect(decideMissingSweep(input({ listed: 0 })).reason).toBe('empty_list');
  });

  it('does not sweep when many listed models came back without a row', () => {
    expect(decideMissingSweep(input({ notReturned: 21 })).reason).toBe(
      'not_returned',
    );
    expect(
      decideMissingSweep(input({ listed: 40, notReturned: 4 })).reason,
    ).toBe('not_returned');
  });

  it('does not sweep on the first whole read after a change of settings', () => {
    for (const previous of [
      { ...current, environment: 'development', listed: 1000 },
      { ...current, brand: 'roly_stamina', listed: 1000 },
      { ...current, outlet: 'include', listed: 1000 },
      // A run stored before the settings were recorded.
      { environment: null, brand: null, outlet: 'exclude', listed: 1000 },
    ]) {
      expect(decideMissingSweep(input({ previous })).reason).toBe(
        'settings_changed',
      );
    }
  });

  it('does not sweep on a list much shorter than the last one; a second such run confirms it', () => {
    expect(decideMissingSweep(input({ listed: 799 })).reason).toBe(
      'short_list',
    );
    expect(
      decideMissingSweep(
        input({ listed: 799, previous: { ...current, listed: 799 } }),
      ).sweep,
    ).toBe(true);
  });

  it('reads the settings a run was queued with, and nothing else', () => {
    expect(
      storedRunSettings({
        outlet: 'exclude',
        queued: {
          environment: 'production',
          brand: 'roly',
          price_base: 'confidential',
          price_tier: 'box',
        },
      }),
    ).toEqual({
      environment: 'production',
      brand: 'roly',
      price_base: 'confidential',
      price_tier: 'box',
    });
    for (const raw of [
      null,
      'x',
      {},
      { queued: null },
      { queued: [] },
      { queued: { environment: 'production' } },
      { queued: { environment: 1, brand: 'roly' } },
    ]) {
      expect(storedRunSettings(raw)).toBeNull();
    }
  });
});
