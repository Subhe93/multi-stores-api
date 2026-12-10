import {
  emptyGuardCounts,
  evaluateMediaGuards,
  mediaPreflight,
  type MediaPreflightInput,
} from './media-guards';
import {
  resolveMediaOptions,
  type MediaQueuedSettings,
} from '../media/media.types';

// T-U6: the guards of PHASE5-DESIGN 10.4 and the runner's defence in depth
// of the API refusals of 10.2.

const permission = {
  allows: 'copy' as const,
  confirmed_by: 'u1',
  confirmed_at: '2026-12-10T10:00:00.000Z',
  reference: 'email from the supplier',
};

const queued = (
  over: Partial<MediaQueuedSettings> = {},
): MediaQueuedSettings => ({
  environment: 'production',
  mode: 'copy',
  permission,
  pilot: false,
  gallery_cap: 8,
  pause_ms: 500,
  daily_mb: 3072,
  quota_mb: 6144,
  recheck_days: 30,
  write_pause_ms: 50,
  media_hosts: ['static.gorfactory.es'],
  ledger_run_id: 'read-1',
  dry_run_id: 'dry-1',
  ...over,
});

const input = (
  over: Partial<MediaPreflightInput> = {},
): MediaPreflightInput => ({
  dry: false,
  options: resolveMediaOptions({}),
  queued: queued(),
  write_environments: ['production'],
  hosts_source: 'probe',
  hosts: ['static.gorfactory.es'],
  store: { live: true },
  app_on: true,
  storage_driver: 's3',
  read: {
    succeeded: true,
    whole: true,
    sweep: 'done',
    listed: 1969,
    environment: 'production',
  },
  dry_run_status: 'SUCCEEDED',
  pilot_models_outside: 0,
  ...over,
});

const code = (i: MediaPreflightInput) =>
  mediaPreflight(i)?.split(':')[0] ?? null;
const PILOT = resolveMediaOptions({ model_codes: ['CA1', 'CA2'] });

describe('mediaPreflight (10.2 in the runner)', () => {
  it('lets a full copy run with permission, probed hosts, S3 and a dry run', () => {
    expect(mediaPreflight(input())).toBeNull();
  });

  it.each([
    [{ app_on: false }, 'SUPPLIER_APP_OFF'],
    [{ store: null }, 'GUARD_STORE_UNREADABLE'],
    [
      { queued: queued({ environment: 'development' }) },
      'SUPPLIER_ENV_DEVELOPMENT',
    ],
    [{ queued: queued({ mode: 'off' }) }, 'SUPPLIER_MEDIA_MODE_OFF'],
    [
      { queued: queued({ permission: null }) },
      'SUPPLIER_MEDIA_PERMISSION_REQUIRED',
    ],
    [
      { queued: queued({ permission: { ...permission, allows: 'link' } }) },
      'SUPPLIER_MEDIA_PERMISSION_REQUIRED',
    ],
    [{ hosts_source: 'documented' }, 'SUPPLIER_MEDIA_HOSTS_UNVERIFIED'],
    [{ hosts: [] }, 'SUPPLIER_MEDIA_HOSTS_UNVERIFIED'],
    [{ storage_driver: 'local' }, 'SUPPLIER_MEDIA_STORAGE_LOCAL'],
    [{ read: null }, 'SUPPLIER_LEDGER_STALE'],
    [
      {
        read: {
          succeeded: true,
          whole: false,
          sweep: 'done',
          listed: 3,
          environment: 'production',
        },
      },
      'SUPPLIER_LEDGER_STALE',
    ],
    [
      {
        read: {
          succeeded: true,
          whole: true,
          sweep: 'done',
          listed: 3,
          environment: 'development',
        },
      },
      'SUPPLIER_ENV_DEVELOPMENT',
    ],
    [{ dry_run_status: null }, 'SUPPLIER_MEDIA_DRY_RUN_REQUIRED'],
    [{ dry_run_status: 'FAILED' }, 'SUPPLIER_MEDIA_DRY_RUN_REQUIRED'],
    [
      { options: resolveMediaOptions({ purge: 'all' }) },
      'SUPPLIER_RUN_OPTIONS_INVALID',
    ],
  ] as Array<[Partial<MediaPreflightInput>, string]>)(
    'refuses %j with %s',
    (over, expected) => {
      expect(code(input(over))).toBe(expected);
    },
  );

  it('link needs a record that allows link or copy', () => {
    expect(
      mediaPreflight(
        input({
          queued: queued({
            mode: 'link',
            permission: { ...permission, allows: 'link' },
          }),
        }),
      ),
    ).toBeNull();
  });

  it('the 50-model pilot on a store that is not LIVE needs no permission, probe or S3', () => {
    const pilot = input({
      options: PILOT,
      store: { live: false },
      queued: queued({ permission: null }),
      hosts_source: 'documented',
      storage_driver: 'local',
      dry_run_status: null,
    });
    expect(mediaPreflight(pilot)).toBeNull();
    // ... but never on a LIVE store, and never beyond 50 models.
    expect(code({ ...pilot, store: { live: true } })).toBe(
      'SUPPLIER_MEDIA_PERMISSION_REQUIRED',
    );
    const many = resolveMediaOptions({
      model_codes: Array.from({ length: 51 }, (_x, i) => `M${i}`),
    });
    expect(code({ ...pilot, options: many })).toBe(
      'SUPPLIER_MEDIA_PERMISSION_REQUIRED',
    );
  });

  it('the pilot budget holds over the life of the connection (security review M2)', () => {
    const pilot = input({
      options: PILOT,
      store: { live: false },
      queued: queued({ permission: null }),
      hosts_source: 'documented',
      storage_driver: 'local',
      dry_run_status: null,
    });
    // 48 models already carry sync pictures: 2 more fit, 3 do not.
    expect(mediaPreflight({ ...pilot, pilot_models_outside: 48 })).toBeNull();
    expect(code({ ...pilot, pilot_models_outside: 49 })).toBe(
      'SUPPLIER_MEDIA_PERMISSION_REQUIRED',
    );
    // Not read: no pilot.
    expect(code({ ...pilot, pilot_models_outside: null })).toBe(
      'SUPPLIER_MEDIA_PERMISSION_REQUIRED',
    );
    // With the permission recorded the budget does not matter.
    expect(
      mediaPreflight({
        ...pilot,
        queued: queued(),
        hosts_source: 'probe',
        storage_driver: 's3',
        dry_run_status: 'SUCCEEDED',
        pilot_models_outside: 500,
      }),
    ).toBeNull();
  });

  it('a dry run needs no earlier dry run; a purge in mode off needs no ledger read', () => {
    expect(
      mediaPreflight(input({ dry: true, dry_run_status: null })),
    ).toBeNull();
    expect(
      mediaPreflight(
        input({
          options: resolveMediaOptions({ purge: 'all' }),
          queued: queued({ mode: 'off', permission: null }),
          read: null,
        }),
      ),
    ).toBeNull();
  });
});

describe('evaluateMediaGuards (10.4)', () => {
  const counts = (over: object) => ({ ...emptyGuardCounts(), ...over });

  it('is not judged below 100 models with media', () => {
    expect(
      evaluateMediaGuards(
        counts({
          models_with_media: 99,
          imported_models: 100,
          featured_lost: 99,
          sync_refs: 10,
          removed_refs: 10,
        }),
        'copy',
      ),
    ).toEqual([]);
  });

  it('blocks when more than 10 % of the imported models lose their main picture', () => {
    const g = evaluateMediaGuards(
      counts({
        models_with_media: 200,
        imported_models: 200,
        featured_lost: 21,
        sync_refs: 2000,
        removed_refs: 21,
      }),
      'copy',
    );
    expect(g).toHaveLength(1);
    expect(g[0]).toMatchObject({ code: 'GUARD_MEDIA_REMOVAL', blocking: true });
    expect(
      evaluateMediaGuards(
        counts({
          models_with_media: 200,
          imported_models: 200,
          featured_lost: 20,
          sync_refs: 2000,
          removed_refs: 20,
        }),
        'copy',
      ),
    ).toEqual([]);
  });

  it('blocks when more than 20 % of the sync-owned references go', () => {
    expect(
      evaluateMediaGuards(
        counts({
          models_with_media: 150,
          imported_models: 150,
          sync_refs: 1000,
          removed_refs: 201,
        }),
        'link',
      ),
    ).toHaveLength(1);
  });

  it('never blocks a switch to mode off', () => {
    expect(
      evaluateMediaGuards(
        counts({
          models_with_media: 500,
          imported_models: 500,
          featured_lost: 500,
          sync_refs: 5000,
          removed_refs: 5000,
        }),
        'off',
      ),
    ).toEqual([]);
  });
});
