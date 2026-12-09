/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access -- report and row JSON is untyped in tests */
import { ForbiddenException } from '@nestjs/common';
import { CryptoService } from '../../../common/crypto/crypto.service';
import type { RequestUser } from '../../../common/decorators';
import type { ReauthService } from '../../security/reauth.service';
import type { SecurityAuditService } from '../../security/security-audit.service';
import { ConnectorRegistry } from '../connectors/connector-registry';
import type { SaveConnectionDto } from '../dto/connection.dto';
import {
  FAKE_PASSWORD,
  FAKE_USER,
  FakeRoly,
  installNetworkGuard,
} from '../testing/fake-roly-server.mockspec';
import { MemoryPrisma } from '../testing/memory-prisma.mockspec';
import {
  allStrings,
  expectNoSecrets,
  testCrypto,
} from '../testing/supplier-harness.mockspec';
import { unpackCredentials } from './credentials.util';
import { SupplierConnectionService } from './supplier-connection.service';

const STORE = 'store-independent';
const OTHER = 'store-other';
const USER = {
  id: 'user-1',
  email: 'owner@example.test',
  role: 'CREATOR',
  status: 'ACTIVE',
  storeId: null,
} as unknown as RequestUser;
const STEP_UP = 'the-account-password';

async function failure(
  p: Promise<unknown>,
): Promise<{ status: number; code: string }> {
  try {
    await p;
  } catch (e) {
    const err = e as { getStatus(): number; getResponse(): { code: string } };
    return { status: err.getStatus(), code: err.getResponse().code };
  }
  throw new Error('expected a rejection');
}

describe('SupplierConnectionService', () => {
  const fake = new FakeRoly();
  let db: MemoryPrisma;
  let crypto: CryptoService;
  let reauth: { verify: jest.Mock };
  let audit: { record: jest.Mock };
  let service: SupplierConnectionService;
  let logs: jest.SpyInstance[];

  const dto = (extra: Partial<SaveConnectionDto> = {}): SaveConnectionDto =>
    ({
      connector_key: 'roly',
      username: FAKE_USER,
      password: FAKE_PASSWORD,
      current_password: STEP_UP,
      ...extra,
    }) as SaveConnectionDto;

  const secretOf = () =>
    db.supplierConnection.rows[0]?.credentials_enc as string | null | undefined;

  beforeAll(async () => {
    installNetworkGuard();
    await fake.start();
  });
  afterAll(async () => {
    await fake.stop();
    jest.restoreAllMocks();
  });

  beforeEach(() => {
    fake.reset();
    db = new MemoryPrisma();
    db.stores.set(STORE, { store_type: 'INDEPENDENT' });
    db.stores.set(OTHER, { store_type: 'INDEPENDENT' });
    db.stores.set('store-creator', { store_type: 'CREATOR' });
    crypto = testCrypto();
    reauth = { verify: jest.fn().mockResolvedValue(undefined) };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    service = new SupplierConnectionService(
      db.asService(),
      crypto,
      reauth as unknown as ReauthService,
      audit as unknown as SecurityAuditService,
      new ConnectorRegistry(),
      fake.httpFactory(),
    );
    logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      jest.spyOn(console, m).mockImplementation(() => undefined),
    );
  });

  afterEach(() => {
    // Nothing the service printed may hold a secret.
    for (const spy of logs) {
      expectNoSecrets(spy.mock.calls, [FAKE_USER, FAKE_PASSWORD, STEP_UP]);
      spy.mockRestore();
    }
  });

  describe('store type lock', () => {
    it('refuses every route for a store that is not independent', async () => {
      const calls = [
        service.overview('store-creator'),
        service.save(USER, 'store-creator', dto()),
        service.verify('store-creator'),
        service.removeCredentials(USER, 'store-creator', {}),
        service.overview('store-missing'),
      ];
      for (const call of calls) {
        await expect(call).rejects.toBeInstanceOf(ForbiddenException);
        expect(await failure(call)).toEqual({
          status: 403,
          code: 'SUPPLIER_SYNC_INDEPENDENT_ONLY',
        });
      }
      expect(db.supplierConnection.rows).toHaveLength(0);
      expect(reauth.verify).not.toHaveBeenCalled();
      expect(fake.count()).toBe(0);
    });

    it('reads only store_type of the store row', async () => {
      await service.overview(STORE);
      expect(db.storeSelects).toEqual([{ store_type: true }]);
    });
  });

  describe('overview', () => {
    it('answers the connector list and no connection before the first save', async () => {
      const out = await service.overview(STORE);
      expect(out.connection).toBeNull();
      expect(out.active_run).toBeNull();
      expect(out.runner).toEqual({ last_seen_at: null, seen_recently: false });
      expect(out.connectors).toHaveLength(1);
      expect(out.connectors[0]).toMatchObject({
        key: 'roly',
        shapes_source: 'synthetic',
      });
      expect(out.connectors[0].credential_fields.map((f) => f.name)).toEqual([
        'username',
        'password',
      ]);
      expect(fake.count()).toBe(0);
    });

    it('shows runs, runner liveness and never the login', async () => {
      await service.save(USER, STORE, dto());
      const id = db.supplierConnection.rows[0].id;
      const beat = new Date(Date.now() - 5000);
      await db.supplierSyncRun.create({
        data: {
          connection_id: id,
          store_id: STORE,
          kind: 'IMPORT',
          mode: 'DRY_RUN',
          status: 'SUCCEEDED',
          report_bytes: 10,
          heartbeat_at: new Date(Date.now() - 900000),
        },
      });
      await db.supplierSyncRun.create({
        data: {
          connection_id: id,
          store_id: STORE,
          kind: 'IMPORT',
          mode: 'DRY_RUN',
          status: 'RUNNING',
          heartbeat_at: beat,
        },
      });
      const out = await service.overview(STORE);
      expect(out.active_run?.status).toBe('RUNNING');
      expect(out.last_finished_run).toMatchObject({
        status: 'SUCCEEDED',
        has_report: true,
      });
      expect(out.runner).toEqual({ last_seen_at: beat, seen_recently: true });
      expectNoSecrets(out);
      // Another store sees nothing of it.
      expect((await service.overview(OTHER)).connection).toBeNull();
    });
  });

  describe('save', () => {
    it('stores the login encrypted and answers only "saved", a masked name and times', async () => {
      const view = await service.save(
        USER,
        STORE,
        dto({ username: `  ${FAKE_USER} ` }),
      );
      expect(view).toEqual({
        connector_key: 'roly',
        status: 'UNVERIFIED',
        credentials_saved: true,
        username_hint: 'sy***r@example.test',
        credentials_set_at: expect.any(Date),
        last_verified_at: null,
        last_check_at: null,
        last_error_code: null,
        config: {
          catalog: 'roly_stamina',
          include_outlet: false,
          source_langs: ['en-GB'],
          pause_ms: expect.any(Number),
          detail_batch: expect.any(Number),
        },
      });
      expectNoSecrets(view);
      expect(Object.keys(view)).not.toContain('id');

      const stored = secretOf()!;
      expect(stored).toMatch(/^v\d+:/);
      expect(stored.includes(FAKE_USER)).toBe(false);
      expect(stored.includes(FAKE_PASSWORD)).toBe(false);
      // The user name is trimmed, the password is kept as typed.
      expect(unpackCredentials(crypto, stored)).toEqual({
        username: FAKE_USER,
        password: FAKE_PASSWORD,
      });
      // No supplier call on save.
      expect(fake.count()).toBe(0);
    });

    it('asks for the step-up before writing and writes nothing when it fails', async () => {
      const denied = new ForbiddenException({ code: 'REAUTH_REQUIRED' });
      reauth.verify.mockRejectedValueOnce(denied);
      await expect(service.save(USER, STORE, dto())).rejects.toBe(denied);
      expect(db.supplierConnection.rows).toHaveLength(0);
      expect(audit.record).not.toHaveBeenCalled();

      await service.save(USER, STORE, dto({ totp_code: '123456' }), {
        ip: '203.0.113.7',
      } as never);
      expect(reauth.verify).toHaveBeenLastCalledWith(
        USER.id,
        { current_password: STEP_UP, totp_code: '123456' },
        {
          purpose: 'supplier_sync.credentials.updated',
          require2fa: false,
          meta: { ip: '203.0.113.7' },
        },
      );
    });

    it('audits field names only', async () => {
      await service.save(USER, STORE, dto());
      expect(audit.record).toHaveBeenCalledTimes(1);
      const entry = audit.record.mock.calls[0][0];
      expect(entry).toMatchObject({
        action: 'supplier_sync.credentials.updated',
        targetType: 'store',
        targetId: STORE,
        targetLabel: 'roly',
        fields: ['username', 'password'],
      });
      expectNoSecrets(entry, [FAKE_USER, FAKE_PASSWORD, STEP_UP]);
    });

    it('rejects a wrong form before the step-up (no 2FA code is consumed)', async () => {
      const cases: [Partial<SaveConnectionDto>, string][] = [
        [{ password: undefined }, 'SUPPLIER_CREDENTIALS_INCOMPLETE'],
        [{ username: undefined }, 'SUPPLIER_CREDENTIALS_INCOMPLETE'],
        [
          { username: undefined, password: undefined },
          'SUPPLIER_CREDENTIALS_INCOMPLETE',
        ],
        [{ username: 'a\r\nb' }, 'SUPPLIER_CREDENTIALS_INVALID'],
        [{ username: '   ' }, 'SUPPLIER_CREDENTIALS_INVALID'],
        [{ connector_key: 'acme' }, 'SUPPLIER_CONNECTOR_UNKNOWN'],
        [{ connector_key: 'constructor' }, 'SUPPLIER_CONNECTOR_UNKNOWN'],
        [{ config: { catalog: 'nope' } }, 'SUPPLIER_CONFIG_INVALID'],
        [{ config: { source_langs: ['xx-XX'] } }, 'SUPPLIER_CONFIG_INVALID'],
        [
          { config: { source_langs: ['en-GB', 'en-GB'] } },
          'SUPPLIER_CONFIG_INVALID',
        ],
      ];
      for (const [extra, code] of cases) {
        expect(await failure(service.save(USER, STORE, dto(extra)))).toEqual({
          status: 400,
          code,
        });
      }
      expect(reauth.verify).not.toHaveBeenCalled();
      expect(db.supplierConnection.rows).toHaveLength(0);
    });

    it('never echoes a sent value in an error', async () => {
      try {
        await service.save(
          USER,
          STORE,
          dto({ config: { catalog: 'SECRET-LOOKING-VALUE' } }),
        );
        throw new Error('expected a rejection');
      } catch (e) {
        const text = allStrings(
          (e as { getResponse(): unknown }).getResponse(),
        ).join(' ');
        expect(text).not.toContain('SECRET-LOOKING-VALUE');
        expect(text).not.toContain(FAKE_PASSWORD);
      }
    });

    it('saves settings alone without a step-up and keeps the login and the status', async () => {
      await service.save(USER, STORE, dto());
      await service.verify(STORE);
      const before = secretOf();
      reauth.verify.mockClear();
      audit.record.mockClear();

      const view = await service.save(USER, STORE, {
        connector_key: 'roly',
        config: {
          include_outlet: true,
          source_langs: ['nb-NO', 'en-GB'],
          pause_ms: 1500,
        },
      } as SaveConnectionDto);
      expect(reauth.verify).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
      expect(view.status).toBe('ACTIVE');
      expect(view.config).toMatchObject({
        include_outlet: true,
        source_langs: ['nb-NO', 'en-GB'],
        pause_ms: 1500,
        catalog: 'roly_stamina',
      });
      expect(secretOf()).toBe(before);
    });

    it('replacing the login resets the status to UNVERIFIED', async () => {
      await service.save(USER, STORE, dto());
      expect((await service.verify(STORE)).status).toBe('ACTIVE');
      const first = secretOf();
      const view = await service.save(
        USER,
        STORE,
        dto({ password: 'another synthetic one' }),
      );
      expect(view).toMatchObject({
        status: 'UNVERIFIED',
        last_verified_at: null,
      });
      expect(secretOf()).not.toBe(first);
      expect(db.supplierConnection.rows).toHaveLength(1);
      expect(db.supplierConnection.rows[0].verify_info).toBeNull();
    });

    it('refuses a new login while a run is queued or running, before the step-up', async () => {
      await service.save(USER, STORE, dto());
      const id = db.supplierConnection.rows[0].id;
      await db.supplierSyncRun.create({
        data: {
          connection_id: id,
          store_id: STORE,
          kind: 'IMPORT',
          mode: 'DRY_RUN',
          status: 'QUEUED',
        },
      });
      reauth.verify.mockClear();
      expect(await failure(service.save(USER, STORE, dto()))).toEqual({
        status: 409,
        code: 'SUPPLIER_BUSY',
      });
      expect(reauth.verify).not.toHaveBeenCalled();
    });

    it('answers 409 while another change holds the lease, and frees its own lease', async () => {
      await service.save(USER, STORE, dto());
      const row = db.supplierConnection.rows[0];
      row.lock_until = new Date(Date.now() + 30000);
      expect(await failure(service.save(USER, STORE, dto()))).toEqual({
        status: 409,
        code: 'SUPPLIER_BUSY',
      });
      // An expired lease does not block.
      row.lock_until = new Date(Date.now() - 1000);
      await service.save(USER, STORE, dto());
      expect(row.lock_until).toBeNull();
    });

    it('keeps one row per store and connector, each store its own', async () => {
      await service.save(USER, STORE, dto());
      await service.save(
        USER,
        OTHER,
        dto({ username: 'second-user@example.test' }),
      );
      await service.save(USER, STORE, dto());
      expect(db.supplierConnection.rows.map((r) => r.store_id)).toEqual([
        STORE,
        OTHER,
      ]);
      expect((await service.overview(OTHER)).connection?.username_hint).toBe(
        'se***r@example.test',
      );
    });
  });

  describe('verify', () => {
    it('answers 404 without a saved login and makes no call', async () => {
      expect(await failure(service.verify(STORE))).toEqual({
        status: 404,
        code: 'SUPPLIER_NO_CREDENTIALS',
      });
      await service.save(USER, STORE, {
        connector_key: 'roly',
        config: { pause_ms: 900 },
      } as SaveConnectionDto);
      expect(await failure(service.verify(STORE))).toEqual({
        status: 404,
        code: 'SUPPLIER_NO_CREDENTIALS',
      });
      expect(fake.count()).toBe(0);
    });

    it('makes exactly one login call and marks the connection ACTIVE', async () => {
      await service.save(USER, STORE, dto());
      const view = await service.verify(STORE);
      expect(fake.count()).toBe(1);
      expect(fake.count('POST token')).toBe(1);
      expect(view).toMatchObject({
        status: 'ACTIVE',
        credentials_saved: true,
        last_error_code: null,
      });
      expect(view.last_verified_at).toBeInstanceOf(Date);
      expect(view.last_check_at).toEqual(view.last_verified_at);
      expectNoSecrets(view);
      const row = db.supplierConnection.rows[0];
      // Only non-secret token facts are kept; the token itself is not.
      expect(Object.keys(row.verify_info as object).sort()).toEqual([
        'token_ttl_s',
        'token_type',
      ]);
      expectNoSecrets(row.verify_info);
      expect(row.lock_until).toBeNull();
    });

    it('marks NEEDS_RECONNECT on a rejected login, without a retry', async () => {
      await service.save(
        USER,
        STORE,
        dto({ password: 'wrong synthetic password' }),
      );
      const view = await service.verify(STORE);
      expect(fake.count()).toBe(1);
      expect(view).toMatchObject({
        status: 'NEEDS_RECONNECT',
        last_error_code: 'SUPPLIER_AUTH_REJECTED',
        last_verified_at: null,
      });
      expectNoSecrets(view, [FAKE_USER, 'wrong synthetic password']);
    });

    it('keeps the status on a supplier outage and records the code only', async () => {
      await service.save(USER, STORE, dto());
      await service.verify(STORE);
      const verifiedAt = db.supplierConnection.rows[0].last_verified_at;
      // Past the 30 s between two checks of the same login.
      db.supplierConnection.rows[0].last_check_at = new Date(
        Date.now() - 31_000,
      );
      fake.reset();
      fake.script('POST token', { status: 503, body: '<html>down</html>' });
      const view = await service.verify(STORE);
      expect(fake.count()).toBe(1);
      expect(view.status).toBe('ACTIVE');
      expect(view.last_error_code).toMatch(/^SUPPLIER_/);
      expect(view.last_error_code).not.toBe('SUPPLIER_AUTH_REJECTED');
      expect(view.last_verified_at).toEqual(verifiedAt);
      expect(db.supplierConnection.rows[0].lock_until).toBeNull();
    });

    it('never verifies while a run is running or another change holds the lease', async () => {
      await service.save(USER, STORE, dto());
      const row = db.supplierConnection.rows[0];
      const run = await db.supplierSyncRun.create({
        data: {
          connection_id: row.id,
          store_id: STORE,
          kind: 'IMPORT',
          mode: 'DRY_RUN',
          status: 'RUNNING',
        },
      });
      expect(await failure(service.verify(STORE))).toEqual({
        status: 409,
        code: 'SUPPLIER_BUSY',
      });
      // A queued run can be claimed at any moment: busy as well.
      db.supplierSyncRun.rows.find((r) => r.id === run.id)!.status = 'QUEUED';
      expect(await failure(service.verify(STORE))).toEqual({
        status: 409,
        code: 'SUPPLIER_BUSY',
      });
      db.supplierSyncRun.rows.find((r) => r.id === run.id)!.status =
        'SUCCEEDED';
      row.lock_until = new Date(Date.now() + 30000);
      expect(await failure(service.verify(STORE))).toEqual({
        status: 409,
        code: 'SUPPLIER_BUSY',
      });
      expect(fake.count()).toBe(0);
    });
  });

  describe('verify: lock-out protection', () => {
    it('never sends a login the supplier rejected a second time', async () => {
      await service.save(
        USER,
        STORE,
        dto({ password: 'wrong synthetic password' }),
      );
      await service.verify(STORE);
      expect(fake.count('POST token')).toBe(1);
      for (let i = 0; i < 3; i++) {
        expect(await failure(service.verify(STORE))).toEqual({
          status: 409,
          code: 'SUPPLIER_NEEDS_RECONNECT',
        });
      }
      expect(fake.count('POST token')).toBe(1);
      // Saving the login again opens Verify at once (no cooldown: the login
      // is newer than the last check).
      await service.save(USER, STORE, dto());
      const view = await service.verify(STORE);
      expect(view.status).toBe('ACTIVE');
      expect(fake.count('POST token')).toBe(2);
    });

    it('checks the same saved login at most every 30 s', async () => {
      await service.save(USER, STORE, dto());
      // The login was saved a moment before the check (not the same ms).
      db.supplierConnection.rows[0].credentials_set_at = new Date(
        Date.now() - 1_000,
      );
      await service.verify(STORE);
      expect(await failure(service.verify(STORE))).toEqual({
        status: 429,
        code: 'SUPPLIER_VERIFY_COOLDOWN',
      });
      expect(fake.count('POST token')).toBe(1);
      db.supplierConnection.rows[0].last_check_at = new Date(
        Date.now() - 31_000,
      );
      await service.verify(STORE);
      expect(fake.count('POST token')).toBe(2);
    });
  });

  describe('lease and settings bounds', () => {
    it('does not clear a lease another holder took after an overrun', async () => {
      await service.save(USER, STORE, dto());
      const row = db.supplierConnection.rows[0];
      const theirs = new Date(Date.now() + 45_000);
      const original = fake.httpFactory();
      // While our verify is in flight, our lease "expires" and another
      // holder takes the row.
      const slow = new SupplierConnectionService(
        db.asService(),
        crypto,
        reauth as unknown as ReauthService,
        audit as unknown as SecurityAuditService,
        new ConnectorRegistry(),
        (connector) => {
          row.lock_until = theirs;
          return original(connector);
        },
      );
      await slow.verify(STORE);
      expect(row.lock_until).toBe(theirs);
    });

    it('refuses a details batch above what the connector takes', async () => {
      expect(
        await failure(
          service.save(USER, STORE, dto({ config: { detail_batch: 26 } })),
        ),
      ).toEqual({ status: 400, code: 'SUPPLIER_CONFIG_INVALID' });
      const view = await service.save(
        USER,
        STORE,
        dto({ config: { detail_batch: 25 } }),
      );
      expect(view.config.detail_batch).toBe(25);
    });
  });

  describe('removeCredentials', () => {
    it('answers 404 when the store has no connection', async () => {
      expect(await failure(service.removeCredentials(USER, STORE, {}))).toEqual(
        {
          status: 404,
          code: 'SUPPLIER_NO_CREDENTIALS',
        },
      );
      expect(reauth.verify).not.toHaveBeenCalled();
    });

    it('needs the step-up, clears the login, cancels a queued run and keeps the history', async () => {
      await service.save(USER, STORE, dto());
      await service.verify(STORE);
      const id = db.supplierConnection.rows[0].id;
      await db.supplierSyncRun.create({
        data: {
          connection_id: id,
          store_id: STORE,
          kind: 'IMPORT',
          mode: 'DRY_RUN',
          status: 'SUCCEEDED',
        },
      });
      await db.supplierSyncRun.create({
        data: {
          connection_id: id,
          store_id: STORE,
          kind: 'IMPORT',
          mode: 'DRY_RUN',
          status: 'QUEUED',
        },
      });

      const denied = new ForbiddenException({ code: 'REAUTH_REQUIRED' });
      reauth.verify.mockRejectedValueOnce(denied);
      await expect(service.removeCredentials(USER, STORE, {})).rejects.toBe(
        denied,
      );
      expect(secretOf()).not.toBeNull();

      audit.record.mockClear();
      const view = await service.removeCredentials(USER, STORE, {
        current_password: STEP_UP,
      });
      expect(reauth.verify).toHaveBeenLastCalledWith(
        USER.id,
        { current_password: STEP_UP, totp_code: undefined },
        {
          purpose: 'supplier_sync.credentials.removed',
          require2fa: false,
          meta: undefined,
        },
      );
      expect(view).toMatchObject({
        status: 'DISABLED',
        credentials_saved: false,
        username_hint: null,
        credentials_set_at: null,
        last_verified_at: null,
      });
      expect(secretOf()).toBeNull();
      expect(db.supplierSyncRun.rows.map((r) => r.status)).toEqual([
        'SUCCEEDED',
        'CANCELLED',
      ]);
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'supplier_sync.credentials.removed',
          fields: ['username', 'password'],
        }),
      );
    });

    it('asks a running run to stop instead of cancelling it', async () => {
      await service.save(USER, STORE, dto());
      const id = db.supplierConnection.rows[0].id;
      await db.supplierSyncRun.create({
        data: {
          connection_id: id,
          store_id: STORE,
          kind: 'IMPORT',
          mode: 'DRY_RUN',
          status: 'RUNNING',
        },
      });
      await service.removeCredentials(USER, STORE, {
        current_password: STEP_UP,
      });
      const run = db.supplierSyncRun.rows[0];
      expect(run.status).toBe('RUNNING');
      expect(run.cancel_requested_at).toBeInstanceOf(Date);
    });
  });

  it('writes to the supplier tables only (the double throws on any other model)', async () => {
    await service.save(USER, STORE, dto());
    await service.verify(STORE);
    await service.overview(STORE);
    await service.removeCredentials(USER, STORE, { current_password: STEP_UP });
    // Reaching this line means no other delegate was touched.
    expect(db.supplierConnection.writes.length).toBeGreaterThan(0);
  });
});
