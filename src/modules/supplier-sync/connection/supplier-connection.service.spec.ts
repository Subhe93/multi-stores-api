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
  emptyShop,
  ownerPrisma,
  type OwnerShop,
} from '../testing/owner-memory.mockspec';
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

// The settings of a connection nobody changed: the test system, both
// brands, outlet items left out, the central warehouse only.
const DEFAULT_CONFIG = {
  environment: 'development',
  brand: 'roly_stamina',
  include_outlet: false,
  source_langs: ['en-GB'],
  warehouses: ['2010'],
  price_base: 'confidential',
  price_tier: 'box',
  fetch_mode: 'batched',
  pause_ms: 1000,
  detail_batch: 25,
  // The two settings of the import writer: no platform category chosen yet.
  platform_category_id: null,
  write_pause_ms: 50,
};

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
  let shop: OwnerShop;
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
    shop = emptyShop();
    db.stores.set(STORE, { store_type: 'INDEPENDENT' });
    db.stores.set(OTHER, { store_type: 'INDEPENDENT' });
    db.stores.set('store-creator', { store_type: 'CREATOR' });
    crypto = testCrypto();
    reauth = { verify: jest.fn().mockResolvedValue(undefined) };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    service = new SupplierConnectionService(
      ownerPrisma(db, shop),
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
      expect(out.sync_process).toEqual({
        last_seen_at: null,
        seen_recently: false,
      });
      expect(out.connectors).toHaveLength(1);
      expect(out.connectors[0]).toEqual({
        key: 'roly',
        name_key: 'supplierSync.connectors.roly',
        credential_fields: expect.any(Array),
        brands: ['roly', 'stamina', 'roly_stamina'],
        languages: expect.arrayContaining(['en-GB', 'nb-NO']),
        environments: ['production', 'development'],
        write_environments: ['production'],
        warehouses: ['2010', '2020', '2030', '2040'],
        price_bases: ['confidential', 'customer'],
        price_tiers: ['box', 'pack', 'unit'],
        fetch_modes: ['batched', 'brand_stream'],
        max_detail_batch: 25,
        defaults: DEFAULT_CONFIG,
        // No answer of the supplier was ever compared with these shapes.
        shapes_source: 'documented',
        catalog_version: 'v2.4',
      });
      // The view names no host and no path of the supplier.
      expect(JSON.stringify(out.connectors)).not.toMatch(
        /gorfactory|2096|\/api\//,
      );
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
        config: DEFAULT_CONFIG,
        verify_info: null,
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
        // A line break in the password would only fail at the first login.
        [{ password: 'pass\nword' }, 'SUPPLIER_CREDENTIALS_INVALID'],
        [{ password: 'pass\u0000word' }, 'SUPPLIER_CREDENTIALS_INVALID'],
        [{ connector_key: 'acme' }, 'SUPPLIER_CONNECTOR_UNKNOWN'],
        [{ connector_key: 'constructor' }, 'SUPPLIER_CONNECTOR_UNKNOWN'],
        [{ config: { brand: 'nope' } }, 'SUPPLIER_CONFIG_INVALID'],
        [{ config: { environment: 'staging' } }, 'SUPPLIER_CONFIG_INVALID'],
        [
          { config: { environment: 'clientsws.gorfactory.es:2096' } },
          'SUPPLIER_CONFIG_INVALID',
        ],
        [{ config: { warehouses: ['2050'] } }, 'SUPPLIER_CONFIG_INVALID'],
        [
          { config: { warehouses: ['2010', '2010'] } },
          'SUPPLIER_CONFIG_INVALID',
        ],
        [{ config: { price_base: 'pvp' } }, 'SUPPLIER_CONFIG_INVALID'],
        [{ config: { price_tier: 'pallet' } }, 'SUPPLIER_CONFIG_INVALID'],
        [{ config: { fetch_mode: 'all' } }, 'SUPPLIER_CONFIG_INVALID'],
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
          dto({ config: { brand: 'SECRET-LOOKING-VALUE' } }),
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
          brand: 'roly',
          warehouses: ['2020', '2010'],
          price_base: 'customer',
          price_tier: 'unit',
          fetch_mode: 'brand_stream',
        },
      } as SaveConnectionDto);
      expect(reauth.verify).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
      expect(view.status).toBe('ACTIVE');
      expect(view.config).toMatchObject({
        include_outlet: true,
        source_langs: ['nb-NO', 'en-GB'],
        pause_ms: 1500,
        brand: 'roly',
        warehouses: ['2020', '2010'],
        price_base: 'customer',
        price_tier: 'unit',
        fetch_mode: 'brand_stream',
        // What the request did not send keeps its value.
        environment: 'development',
        detail_batch: 25,
      });
      expect(view.verify_info).toMatchObject({ environment: 'development' });
      expect(secretOf()).toBe(before);
    });

    it('reads a setting stored under the old name "catalog" as the brand', async () => {
      await service.save(USER, STORE, dto());
      db.supplierConnection.rows[0].config = {
        catalog: 'stamina',
        include_outlet: true,
        source_langs: ['en-GB'],
        pause_ms: 1000,
        detail_batch: 25,
      };
      const view = (await service.overview(STORE)).connection!;
      expect(view.config).toEqual({
        ...DEFAULT_CONFIG,
        brand: 'stamina',
        include_outlet: true,
      });
      // The next save stores the new name and the full set of settings.
      const saved = await service.save(USER, STORE, {
        connector_key: 'roly',
        config: { pause_ms: 900 },
      } as SaveConnectionDto);
      expect(saved.config.brand).toBe('stamina');
      expect(db.supplierConnection.rows[0].config).toEqual({
        ...DEFAULT_CONFIG,
        brand: 'stamina',
        include_outlet: true,
        pause_ms: 900,
      });
    });

    it('falls back to the defaults for stored values outside the lists', async () => {
      await service.save(USER, STORE, dto());
      db.supplierConnection.rows[0].config = {
        environment: 'https://evil.example',
        brand: 7,
        warehouses: ['9999', '2030', '2030'],
        price_base: 'pvp',
        price_tier: null,
        fetch_mode: {},
        source_langs: ['xx-XX'],
        detail_batch: 4000,
      };
      const view = (await service.overview(STORE)).connection!;
      expect(view.config).toEqual({ ...DEFAULT_CONFIG, warehouses: ['2030'] });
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
      expect(fake.count('POST login')).toBe(1);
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
        'environment',
        'token_ttl_s',
      ]);
      expect(view.verify_info).toEqual({
        environment: 'development',
        token_ttl_s: expect.any(Number),
      });
      // The supplier's token lives 24 hours.
      expect(view.verify_info!.token_ttl_s).toBeGreaterThan(86_000);
      expect(view.verify_info!.token_ttl_s).toBeLessThanOrEqual(86_400);
      expectNoSecrets(row.verify_info);
      expect(row.lock_until).toBeNull();
      // The one call went to the test system.
      expect(fake.wire).toEqual(['devclientsws.gorfactory.es:2096']);
      const login = fake.callsOf('POST login')[0];
      expect(login.path).toBe('/api/v1/login');
      expect(Object.keys(login.form ?? {}).sort()).toEqual([
        'password',
        'username',
      ]);
    });

    it('keeps a token without an expiry claim as "lifetime unknown"', async () => {
      fake.noExpClaim = true;
      await service.save(USER, STORE, dto());
      const view = await service.verify(STORE);
      expect(view.status).toBe('ACTIVE');
      expect(view.verify_info).toEqual({
        environment: 'development',
        token_ttl_s: null,
      });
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
      fake.script('POST login', { status: 503, body: '<html>down</html>' });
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
      expect(fake.count('POST login')).toBe(1);
      for (let i = 0; i < 3; i++) {
        expect(await failure(service.verify(STORE))).toEqual({
          status: 409,
          code: 'SUPPLIER_NEEDS_RECONNECT',
        });
      }
      expect(fake.count('POST login')).toBe(1);
      // Saving the login again opens Verify at once (no cooldown: the login
      // is newer than the last check).
      await service.save(USER, STORE, dto());
      const view = await service.verify(STORE);
      expect(view.status).toBe('ACTIVE');
      expect(fake.count('POST login')).toBe(2);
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
      expect(fake.count('POST login')).toBe(1);
      db.supplierConnection.rows[0].last_check_at = new Date(
        Date.now() - 31_000,
      );
      await service.verify(STORE);
      expect(fake.count('POST login')).toBe(2);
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
        ownerPrisma(db, shop),
        crypto,
        reauth as unknown as ReauthService,
        audit as unknown as SecurityAuditService,
        new ConnectorRegistry(),
        (connector, environment) => {
          row.lock_until = theirs;
          return original(connector, environment);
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

  describe('environment (test system or the real one)', () => {
    const switchTo = (environment: string) =>
      service.save(USER, STORE, {
        connector_key: 'roly',
        config: { environment },
      } as SaveConnectionDto);

    it('a change of environment needs no step-up but asks for a new verify', async () => {
      await service.save(USER, STORE, dto());
      await service.verify(STORE);
      const before = secretOf();
      reauth.verify.mockClear();
      audit.record.mockClear();

      const view = await switchTo('production');
      expect(view).toMatchObject({
        status: 'UNVERIFIED',
        last_verified_at: null,
        last_error_code: null,
        verify_info: null,
        credentials_saved: true,
      });
      expect(view.config.environment).toBe('production');
      expect(db.supplierConnection.rows[0].verify_info).toBeNull();
      // The login itself is untouched.
      expect(secretOf()).toBe(before);
      expect(reauth.verify).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
      // No supplier call on save.
      expect(fake.count()).toBe(1);
    });

    it('verifies against the host of the chosen environment only', async () => {
      await service.save(USER, STORE, dto());
      await switchTo('production');
      const view = await service.verify(STORE);
      expect(view.status).toBe('ACTIVE');
      expect(view.verify_info).toMatchObject({ environment: 'production' });
      expect(fake.wire).toEqual(['clientsws.gorfactory.es:2096']);
    });

    it('keeps the status when the environment stays the same', async () => {
      await service.save(USER, STORE, dto());
      await service.verify(STORE);
      const view = await service.save(USER, STORE, {
        connector_key: 'roly',
        config: { environment: 'development', pause_ms: 2000 },
      } as SaveConnectionDto);
      expect(view.status).toBe('ACTIVE');
      expect(view.verify_info).toMatchObject({ environment: 'development' });
    });

    it('keeps a connection without a login as it is', async () => {
      await service.save(USER, STORE, {
        connector_key: 'roly',
        config: { pause_ms: 900 },
      } as SaveConnectionDto);
      const status = db.supplierConnection.rows[0].status;
      const view = await switchTo('production');
      expect(view.status).toBe(status);
      expect(view.credentials_saved).toBe(false);
    });

    it('marks the whole ledger MISSING on a switch: rows of the other system are not current', async () => {
      await service.save(USER, STORE, dto());
      const id = db.supplierConnection.rows[0].id;
      const mine = { connection_id: id, store_id: STORE };
      await db.supplierModel.create({ data: { ...mine, missing_count: 0 } });
      await db.supplierVariant.create({ data: mine });
      await db.supplierCategoryMap.create({ data: mine });
      await db.supplierModel.create({
        data: { connection_id: 'another-connection', store_id: OTHER },
      });
      // A settings save that keeps the environment touches nothing.
      await service.save(USER, STORE, {
        connector_key: 'roly',
        config: { brand: 'roly' },
      } as SaveConnectionDto);
      expect(db.supplierModel.rows.map((r) => r.state)).toEqual([
        'ACTIVE',
        'ACTIVE',
      ]);
      await switchTo('production');
      expect(db.supplierModel.rows.map((r) => r.state)).toEqual([
        'MISSING',
        'ACTIVE',
      ]);
      // The supplier dropped nothing: the counter phase 2 archives on stays.
      expect(db.supplierModel.rows[0].missing_count).toBe(0);
      expect(db.supplierVariant.rows[0].state).toBe('MISSING');
      expect(db.supplierCategoryMap.rows[0].state).toBe('MISSING');
    });

    it('is refused while a run is queued or running, like every other setting', async () => {
      await service.save(USER, STORE, dto());
      await service.verify(STORE);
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
      expect(await failure(switchTo('production'))).toEqual({
        status: 409,
        code: 'SUPPLIER_BUSY',
      });
      expect(db.supplierConnection.rows[0].status).toBe('ACTIVE');
      // A resumed run reads the stored settings again: one ledger pass must
      // not mix two brands, price bases or outlet choices.
      for (const config of [
        { brand: 'roly' },
        { price_base: 'customer' },
        { price_tier: 'unit' },
        { include_outlet: true },
        { warehouses: ['2020'] },
        { fetch_mode: 'brand_stream' },
        { pause_ms: 2000 },
      ]) {
        expect(
          await failure(
            service.save(USER, STORE, {
              connector_key: 'roly',
              config,
            } as SaveConnectionDto),
          ),
        ).toEqual({ status: 409, code: 'SUPPLIER_BUSY' });
      }
      expect(db.supplierConnection.rows[0].config).toMatchObject({
        brand: 'roly_stamina',
        pause_ms: 1000,
      });
      // A save that changes nothing is not a change.
      await service.save(USER, STORE, {
        connector_key: 'roly',
        config: { brand: 'roly_stamina' },
      } as SaveConnectionDto);
      // Once the run has ended the settings can be saved again.
      db.supplierSyncRun.rows[0].status = 'SUCCEEDED';
      const view = await service.save(USER, STORE, {
        connector_key: 'roly',
        config: { pause_ms: 2000 },
      } as SaveConnectionDto);
      expect(view.config).toMatchObject({
        environment: 'development',
        pause_ms: 2000,
      });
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

  // PHASE2-DESIGN 9.2, 11, 21 R3: the two settings of the import writer and
  // the beacon of the sync process.
  describe('import settings and the sync process', () => {
    const settings = (config: object): SaveConnectionDto =>
      ({ connector_key: 'roly', config }) as SaveConnectionDto;

    beforeEach(async () => {
      shop.categories.set('cat-1', true);
      shop.categories.set('cat-off', false);
      await service.save(USER, STORE, dto());
      shop.reads.length = 0;
    });

    it('saves the platform category and the write pause, without a step-up', async () => {
      const view = await service.save(
        USER,
        STORE,
        settings({ platform_category_id: 'cat-1', write_pause_ms: 250 }),
      );
      expect(view.config).toEqual({
        ...DEFAULT_CONFIG,
        platform_category_id: 'cat-1',
        write_pause_ms: 250,
      });
      expect(db.supplierConnection.rows[0].config).toEqual(view.config);
      expect(reauth.verify).toHaveBeenCalledTimes(1);
      // The login is untouched: the connection needs no new verify.
      expect(db.supplierConnection.rows[0].credentials_set_at).not.toBeNull();
      // One read of the platform category, by its id, and no write to it.
      expect(shop.reads).toEqual([
        {
          call: 'category.findUnique',
          args: { where: { id: 'cat-1' }, select: { is_active: true } },
        },
      ]);
      // An unrelated save does not check the stored category again.
      shop.reads.length = 0;
      await service.save(USER, STORE, settings({ pause_ms: 900 }));
      expect(shop.reads).toEqual([]);
      // Null clears the choice.
      const cleared = await service.save(
        USER,
        STORE,
        settings({ platform_category_id: null }),
      );
      expect(cleared.config).toMatchObject({
        platform_category_id: null,
        write_pause_ms: 250,
        pause_ms: 900,
      });
    });

    it('refuses a platform category that does not exist or is switched off', async () => {
      for (const id of ['cat-off', 'no-such-category']) {
        expect(
          await failure(
            service.save(USER, STORE, settings({ platform_category_id: id })),
          ),
        ).toEqual({ status: 400, code: 'SUPPLIER_CONFIG_INVALID' });
      }
      expect(db.supplierConnection.rows[0].config).toEqual(DEFAULT_CONFIG);
    });

    it('reads stored values outside the bounds as the defaults', async () => {
      db.supplierConnection.rows[0].config = {
        platform_category_id: 'x'.repeat(65),
        write_pause_ms: 'fast',
      };
      expect((await service.overview(STORE)).connection!.config).toEqual(
        DEFAULT_CONFIG,
      );
      db.supplierConnection.rows[0].config = {
        platform_category_id: 7,
        write_pause_ms: 99999,
      };
      expect((await service.overview(STORE)).connection!.config).toMatchObject({
        platform_category_id: null,
        write_pause_ms: 2000,
      });
    });

    it('refuses both settings while a run is queued or running (R3)', async () => {
      const id = db.supplierConnection.rows[0].id;
      await db.supplierSyncRun.create({
        data: {
          connection_id: id,
          store_id: STORE,
          kind: 'IMPORT',
          mode: 'APPLY',
          status: 'QUEUED',
        },
      });
      for (const status of ['QUEUED', 'RUNNING']) {
        db.supplierSyncRun.rows[0].status = status;
        for (const config of [
          { platform_category_id: 'cat-1' },
          { write_pause_ms: 0 },
        ]) {
          expect(
            await failure(service.save(USER, STORE, settings(config))),
          ).toEqual({ status: 409, code: 'SUPPLIER_BUSY' });
        }
      }
      expect(db.supplierConnection.rows[0].config).toEqual(DEFAULT_CONFIG);
      // A save that changes nothing is not a change under the run.
      await expect(
        service.save(USER, STORE, settings({ write_pause_ms: 50 })),
      ).resolves.toMatchObject({ config: DEFAULT_CONFIG });
      db.supplierSyncRun.rows[0].status = 'SUCCEEDED';
      await expect(
        service.save(USER, STORE, settings({ write_pause_ms: 0 })),
      ).resolves.toMatchObject({ config: { write_pause_ms: 0 } });
    });

    it('shows when the sync process last ticked, apart from the run heartbeats', async () => {
      const read = async () => (await service.overview(STORE)).sync_process;
      expect(await read()).toEqual({
        last_seen_at: null,
        seen_recently: false,
      });
      // Another job's beacon is not ours.
      shop.ticks.push({ job: 'retention', ticked_at: new Date() });
      expect((await read()).seen_recently).toBe(false);
      const old = new Date(Date.now() - 121_000);
      shop.ticks.push({ job: 'supplier_sync', ticked_at: old });
      expect(await read()).toEqual({ last_seen_at: old, seen_recently: false });
      // Any instance counts: the newest tick wins.
      const fresh = new Date(Date.now() - 5_000);
      shop.ticks.push({ job: 'supplier_sync', ticked_at: fresh });
      expect(await read()).toEqual({
        last_seen_at: fresh,
        seen_recently: true,
      });
      // It is the same answer for a store without a connection.
      expect((await service.overview(OTHER)).sync_process).toEqual({
        last_seen_at: fresh,
        seen_recently: true,
      });
      const beacon = shop.reads.filter(
        (r) => r.call === 'opsJobTick.aggregate',
      );
      expect(beacon[0].args).toEqual({
        where: { job: 'supplier_sync' },
        _max: { ticked_at: true },
      });
    });
  });
});
