/*
 * T-U6: the guards of an apply (PHASE2-DESIGN 9.3; section 21, R1 and R2).
 */
import { APPLY_GUARD_CODES } from '../apply/apply.constants';
import type { GuardInput } from '../apply/apply.types';
import {
  archiveAllowed,
  blockingGuards,
  evaluateGuards,
  guardError,
  guardIssue,
  isShortList,
  readQualifies,
  type ReadFacts,
} from './apply-guards';
import { emptyPlanCounts } from './apply-report';

const read = (over: Partial<ReadFacts> = {}): ReadFacts => ({
  succeeded: true,
  whole: true,
  sweep: 'done',
  listed: 1000,
  environment: 'production',
  ...over,
});

const input = (over: Partial<GuardInput> = {}): GuardInput => ({
  counts: emptyPlanCounts(),
  imported_models: 0,
  imported_active_variants: 0,
  ledger_models: 1000,
  environment: 'production',
  write_environments: ['production'],
  listed: 1000,
  listed_before: 1000,
  store_readable: true,
  app_on: true,
  ledger_qualified: true,
  ...over,
});

const blocked = (
  over: Partial<GuardInput>,
  counts?: (c: GuardInput['counts']) => void,
) => {
  const i = input(over);
  counts?.(i.counts);
  if (!over.counts && !counts) i.counts.models.CREATE = 10;
  return blockingGuards(evaluateGuards(i, 'after_plan')).map((g) => g.code);
};

describe('apply guards', () => {
  it('lets a healthy run through and names every guard', () => {
    const all = evaluateGuards(input(), 'after_plan');
    expect(all.map((g) => g.code).sort()).toEqual(
      [...APPLY_GUARD_CODES].sort(),
    );
    expect(blocked({})).toEqual([]);
  });

  it('judges only what needs no plan before the plan', () => {
    const before = evaluateGuards(input({ ledger_models: 0 }), 'before_plan');
    expect(before.map((g) => g.code)).toEqual([
      'GUARD_STORE_UNREADABLE',
      'GUARD_APP_OFF',
      'GUARD_ENV_DEVELOPMENT',
      'GUARD_LEDGER_UNQUALIFIED',
      'GUARD_SHORT_LIST',
    ]);
    expect(blockingGuards(before)).toEqual([]);
  });

  describe('share of what is imported (more than 10 %, from 100 imported models)', () => {
    const archive = (imported: number, n: number) =>
      blocked({ imported_models: imported }, (c) => {
        c.models.ARCHIVE = n;
      });
    const deactivate = (imported: number, active: number, n: number) =>
      blocked(
        { imported_models: imported, imported_active_variants: active },
        (c) => {
          c.variants.deactivate = n;
        },
      );

    it('archived models', () => {
      expect(archive(1000, 100)).toEqual([]);
      expect(archive(1000, 101)).toEqual(['GUARD_DEACTIVATION_SHARE']);
    });

    it('deactivated variants', () => {
      expect(deactivate(1000, 25_000, 2500)).toEqual([]);
      expect(deactivate(1000, 25_000, 2501)).toEqual([
        'GUARD_DEACTIVATION_SHARE',
      ]);
    });

    it('is not judged under 100 imported models', () => {
      expect(archive(99, 99)).toEqual([]);
      expect(deactivate(99, 2000, 2000)).toEqual([]);
      expect(archive(100, 11)).toEqual(['GUARD_DEACTIVATION_SHARE']);
    });

    it('reports counts and shares, nothing else', () => {
      const i = input({ imported_models: 200, imported_active_variants: 4000 });
      i.counts.models.ARCHIVE = 30;
      i.counts.variants.deactivate = 100;
      const guard = evaluateGuards(i, 'after_plan').find(
        (g) => g.code === 'GUARD_DEACTIVATION_SHARE',
      );
      expect(guard).toEqual({
        code: 'GUARD_DEACTIVATION_SHARE',
        blocking: true,
        detail: {
          judged: true,
          imported_models: 200,
          archive: 30,
          model_share: 0.15,
          imported_active_variants: 4000,
          deactivate: 100,
          variant_share: 0.025,
          max_share: 0.1,
        },
      });
    });
  });

  it('stops a run that creates nothing from an empty ledger', () => {
    expect(blocked({ ledger_models: 0, counts: emptyPlanCounts() })).toEqual([
      'GUARD_EMPTY_LEDGER',
    ]);
    // An unchanged run over a filled ledger is not empty.
    expect(blocked({ ledger_models: 30, counts: emptyPlanCounts() })).toEqual(
      [],
    );
  });

  it('stops when the store cannot be read or the app is off', () => {
    expect(blocked({ store_readable: false })).toEqual([
      'GUARD_STORE_UNREADABLE',
    ]);
    expect(blocked({ app_on: false })).toEqual(['GUARD_APP_OFF']);
  });

  it('never writes from the test system (R1)', () => {
    expect(blocked({ environment: 'development' })).toEqual([
      'GUARD_ENV_DEVELOPMENT',
    ]);
    expect(blocked({ environment: '' })).toEqual(['GUARD_ENV_DEVELOPMENT']);
  });

  it('stops on a model list under half of the one before (R1)', () => {
    expect(blocked({ listed: 499, listed_before: 1000 })).toEqual([
      'GUARD_SHORT_LIST',
    ]);
    expect(blocked({ listed: 500, listed_before: 1000 })).toEqual([]);
    // Nothing to compare with: the first whole read.
    expect(blocked({ listed: 3, listed_before: null })).toEqual([]);
    expect(isShortList(null, 1000)).toBe(false);
    expect(isShortList(0, 0)).toBe(false);
  });

  it('stops on a ledger that is not one whole finished read (R2)', () => {
    expect(blocked({ ledger_qualified: false })).toEqual([
      'GUARD_LEDGER_UNQUALIFIED',
    ]);
  });

  describe('which read qualifies (R2)', () => {
    it.each([
      [{}, true],
      // The first whole read after a settings change marks nothing missing
      // but is whole and valid.
      [{ sweep: 'settings_changed' }, true],
      [{ sweep: 'model_limit', whole: false }, false],
      [{ whole: false }, false],
      [{ sweep: 'short_list' }, false],
      [{ sweep: 'empty_list' }, false],
      [{ sweep: 'not_returned' }, false],
      [{ sweep: 'pending' }, false],
      [{ listed: 0 }, false],
      [{ succeeded: false }, false],
    ])('%j -> %s', (over, expected) => {
      expect(readQualifies(read(over))).toBe(expected);
    });

    it('no read at all does not', () => {
      expect(readQualifies(null)).toBe(false);
    });
  });

  describe('archive permission (R1)', () => {
    const allowed = (
      r: Partial<ReadFacts> | null,
      p: Partial<ReadFacts> | null,
    ) =>
      archiveAllowed({
        read: r === null ? null : read(r),
        previous: p === null ? null : read(p),
        writeEnvironments: ['production'],
      });

    it('needs two swept whole production reads in a row', () => {
      expect(allowed({}, {})).toBe(true);
      expect(allowed(null, {})).toBe(false);
      expect(allowed({}, null)).toBe(false);
      expect(allowed({ sweep: 'settings_changed' }, {})).toBe(false);
      expect(allowed({}, { sweep: 'settings_changed' })).toBe(false);
      expect(allowed({}, { sweep: 'not_returned' })).toBe(false);
      expect(allowed({}, { whole: false })).toBe(false);
      expect(allowed({ whole: false, sweep: 'model_limit' }, {})).toBe(false);
    });

    it('never on test-system data, in this read or the one before', () => {
      expect(allowed({ environment: 'development' }, {})).toBe(false);
      expect(allowed({}, { environment: 'development' })).toBe(false);
      expect(allowed({ environment: null }, {})).toBe(false);
    });

    it('never on a list under half of the one before', () => {
      expect(allowed({ listed: 499 }, { listed: 1000 })).toBe(false);
      expect(allowed({ listed: 500 }, { listed: 1000 })).toBe(true);
    });
  });

  it('writes the issue and the error of a guard as fixed text without any amount', () => {
    for (const code of APPLY_GUARD_CODES) {
      const guard = { code, blocking: true, detail: {} };
      const issue = guardIssue(guard);
      expect(issue).toMatchObject({ level: 'ERROR', code, ref: null });
      expect(guardError(guard).startsWith(`${code}: `)).toBe(true);
      expect(issue.message).not.toMatch(/\d+[.,]\d{2}|EUR|SEK|cost|price/i);
      expect(issue.message.length).toBeLessThanOrEqual(500);
    }
  });
});
