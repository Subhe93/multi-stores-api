import 'reflect-metadata';
import { ForbiddenException, type ExecutionContext } from '@nestjs/common';
import {
  GUARDS_METADATA,
  HTTP_CODE_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
  ROUTE_ARGS_METADATA,
} from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  REQUIRE_APP_KEY,
  ROLES_KEY,
  VERIFIED_ACCOUNT_KEY,
} from '../../common/decorators';
import { RequireAppGuard } from '../../common/guards/require-app.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { UserThrottlerGuard } from '../../common/guards/user-throttler.guard';
import { VerifiedAccountGuard } from '../../common/guards/verified-account.guard';
import { STORE_APPS } from '../../common/store-apps/store-apps.registry';
import type { StoreAppsService } from '../store-apps/store-apps.service';
import type { SupplierConnectionService } from './connection/supplier-connection.service';
import { SaveConnectionDto } from './dto/connection.dto';
import { StartRunDto } from './dto/run.dto';
import type { SupplierRunsService } from './runs/supplier-runs.service';
import { SupplierSyncController } from './supplier-sync.controller';
import { FAKE_PASSWORD, FAKE_USER } from './testing/fake-roly-server.mockspec';
import { allStrings } from './testing/supplier-harness.mockspec';

type Handler = keyof SupplierSyncController;
const proto = SupplierSyncController.prototype as unknown as Record<
  string,
  object
>;

const ROUTES: [Handler, RequestMethod, string, number | undefined][] = [
  ['overview', RequestMethod.GET, '/', undefined],
  ['save', RequestMethod.PUT, 'connection', undefined],
  ['verify', RequestMethod.POST, 'connection/verify', 200],
  [
    'removeCredentials',
    RequestMethod.DELETE,
    'connection/credentials',
    undefined,
  ],
  ['startRun', RequestMethod.POST, 'runs', 202],
  ['listRuns', RequestMethod.GET, 'runs', undefined],
  ['getRun', RequestMethod.GET, 'runs/:id', undefined],
  ['report', RequestMethod.GET, 'runs/:id/report', undefined],
  ['issues', RequestMethod.GET, 'runs/:id/issues', undefined],
  ['cancel', RequestMethod.POST, 'runs/:id/cancel', 200],
];

describe('SupplierSyncController', () => {
  describe('route table and gates', () => {
    it('lives under stores/my/supplier-sync: the store never comes from the URL', () => {
      expect(Reflect.getMetadata(PATH_METADATA, SupplierSyncController)).toBe(
        'stores/my/supplier-sync',
      );
      for (const [, , path] of ROUTES) {
        expect(path).not.toMatch(/storeId|slug/);
      }
    });

    it('is gated on the class: JWT, creator role and the supplier_sync app, in that order', () => {
      const guards = Reflect.getMetadata(
        GUARDS_METADATA,
        SupplierSyncController,
      ) as unknown[];
      expect(guards).toHaveLength(3);
      // AuthGuard('jwt') is a generated class; it must come first.
      expect(guards[1]).toBe(RolesGuard);
      expect(guards[2]).toBe(RequireAppGuard);
      expect(Reflect.getMetadata(ROLES_KEY, SupplierSyncController)).toEqual([
        'CREATOR',
      ]);
      expect(Reflect.getMetadata(REQUIRE_APP_KEY, SupplierSyncController)).toBe(
        'supplier_sync',
      );
    });

    it('declares exactly the ten routes of the design, none without the class gates', () => {
      const handlers = Object.getOwnPropertyNames(proto).filter(
        (n) =>
          n !== 'constructor' && Reflect.hasMetadata(PATH_METADATA, proto[n]),
      );
      expect(handlers.sort()).toEqual(ROUTES.map((r) => r[0]).sort());
      for (const [name, method, path, code] of ROUTES) {
        expect(Reflect.getMetadata(METHOD_METADATA, proto[name])).toBe(method);
        expect(Reflect.getMetadata(PATH_METADATA, proto[name])).toBe(path);
        expect(Reflect.getMetadata(HTTP_CODE_METADATA, proto[name])).toBe(code);
        // No handler overrides the role or the app key.
        expect(Reflect.getMetadata(ROLES_KEY, proto[name])).toBeUndefined();
        expect(
          Reflect.getMetadata(REQUIRE_APP_KEY, proto[name]),
        ).toBeUndefined();
      }
    });

    it('throttles the calls that reach the supplier or change the login', () => {
      for (const name of [
        'save',
        'verify',
        'removeCredentials',
        'startRun',
      ] as Handler[]) {
        const guards = Reflect.getMetadata(
          GUARDS_METADATA,
          proto[name],
        ) as unknown[];
        expect(guards).toContain(UserThrottlerGuard);
        expect(Reflect.getMetadata('THROTTLER:LIMITdefault', proto[name])).toBe(
          10,
        );
        expect(Reflect.getMetadata('THROTTLER:TTLdefault', proto[name])).toBe(
          60000,
        );
      }
    });

    it('needs a verified account to save a login', () => {
      expect(Reflect.getMetadata(GUARDS_METADATA, proto.save)).toContain(
        VerifiedAccountGuard,
      );
      expect(
        Reflect.getMetadata(VERIFIED_ACCOUNT_KEY, proto.save),
      ).toBeDefined();
    });

    it('answers 403 through the app guard while the app is not in effect', async () => {
      const storeApps = {
        storeIdByUser: jest.fn().mockResolvedValue('store-1'),
        storeIdBySlug: jest.fn(),
        isEnabled: jest.fn().mockResolvedValue(false),
      };
      const guard = new RequireAppGuard(
        new Reflector(),
        storeApps as unknown as StoreAppsService,
      );
      const request: Record<string, unknown> = {
        params: {},
        user: { id: 'user-1' },
      };
      const context = {
        getHandler: () => proto.overview,
        getClass: () => SupplierSyncController,
        switchToHttp: () => ({ getRequest: () => request }),
      } as unknown as ExecutionContext;
      await expect(guard.canActivate(context)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(storeApps.isEnabled).toHaveBeenCalledWith(
        'store-1',
        'supplier_sync',
      );
      expect(request.appStoreId).toBeUndefined();

      storeApps.isEnabled.mockResolvedValue(true);
      await expect(guard.canActivate(context)).resolves.toBe(true);
      expect(request.appStoreId).toBe('store-1');
    });

    it('is an app only an independent store may have', () => {
      expect(STORE_APPS.supplier_sync).toMatchObject({
        requires_independent: true,
        expose_settings_to_storefront: false,
      });
    });

    it('refuses a request that carries no resolved store', () => {
      // The factory of the @AppStoreId() parameter decorator.
      const args = Reflect.getMetadata(
        ROUTE_ARGS_METADATA,
        SupplierSyncController,
        'overview',
      ) as Record<
        string,
        { factory: (data: unknown, ctx: ExecutionContext) => string }
      >;
      const factory = Object.values(args)[0].factory;
      const ctx = (req: object) =>
        ({
          switchToHttp: () => ({ getRequest: () => req }),
        }) as unknown as ExecutionContext;
      expect(factory(undefined, ctx({ appStoreId: 'store-9' }))).toBe(
        'store-9',
      );
      expect(() => factory(undefined, ctx({}))).toThrow(ForbiddenException);
    });
  });

  describe('delegation', () => {
    const connection = {
      overview: jest.fn().mockResolvedValue('overview'),
      save: jest.fn().mockResolvedValue('saved'),
      verify: jest.fn().mockResolvedValue('verified'),
      removeCredentials: jest.fn().mockResolvedValue('removed'),
    };
    const runs = {
      start: jest.fn().mockResolvedValue('started'),
      list: jest.fn().mockResolvedValue('list'),
      get: jest.fn().mockResolvedValue('run'),
      report: jest.fn().mockResolvedValue('report'),
      issues: jest.fn().mockResolvedValue('issues'),
      cancel: jest.fn().mockResolvedValue('cancelled'),
    };
    const controller = new SupplierSyncController(
      connection as unknown as SupplierConnectionService,
      runs as unknown as SupplierRunsService,
    );
    const user = { id: 'user-1' } as never;
    const meta = { ip: '203.0.113.9' } as never;

    it('passes the guard-resolved store to every service call', async () => {
      const dto = { connector_key: 'roly' } as SaveConnectionDto;
      await expect(controller.overview('s1')).resolves.toBe('overview');
      await controller.save(user, 's1', dto, meta);
      await controller.verify('s1');
      await controller.removeCredentials(
        user,
        's1',
        { current_password: 'p', totp_code: '1', extra: 'dropped' } as never,
        meta,
      );
      await controller.startRun('user-1', 's1', {
        kind: 'IMPORT',
        mode: 'DRY_RUN',
      } as StartRunDto);
      await controller.listRuns('s1', { page: 2 });
      await controller.getRun('s1', 'r1');
      await controller.report('s1', 'r1');
      await controller.issues('s1', 'r1', { level: 'WARN' });
      await controller.cancel('s1', 'r1');

      expect(connection.overview).toHaveBeenCalledWith('s1');
      expect(connection.save).toHaveBeenCalledWith(user, 's1', dto, meta);
      expect(connection.verify).toHaveBeenCalledWith('s1');
      expect(connection.removeCredentials).toHaveBeenCalledWith(
        user,
        's1',
        { current_password: 'p', totp_code: '1' },
        meta,
      );
      expect(runs.start).toHaveBeenCalledWith('user-1', 's1', {
        kind: 'IMPORT',
        mode: 'DRY_RUN',
      });
      expect(runs.list).toHaveBeenCalledWith('s1', { page: 2 });
      expect(runs.get).toHaveBeenCalledWith('s1', 'r1');
      expect(runs.report).toHaveBeenCalledWith('s1', 'r1');
      expect(runs.issues).toHaveBeenCalledWith('s1', 'r1', { level: 'WARN' });
      expect(runs.cancel).toHaveBeenCalledWith('s1', 'r1');
    });
  });

  describe('request validation', () => {
    const errorsOf = async (cls: new () => object, body: object) =>
      validate(plainToInstance(cls, body), {
        whitelist: true,
        forbidNonWhitelisted: true,
        // What the application's pipe does: no value in the answer.
        validationError: { target: false, value: false },
      });

    it('accepts a full save and a settings-only save', async () => {
      expect(
        await errorsOf(SaveConnectionDto, {
          connector_key: 'roly',
          username: FAKE_USER,
          password: FAKE_PASSWORD,
          current_password: 'x'.repeat(10),
          config: {
            include_outlet: true,
            source_langs: ['en-GB'],
            pause_ms: 1500,
            detail_batch: 50,
          },
        }),
      ).toEqual([]);
      expect(
        await errorsOf(SaveConnectionDto, {
          connector_key: 'roly',
          config: { pause_ms: 1500 },
        }),
      ).toEqual([]);
    });

    it('rejects wrong types, sizes and unknown properties', async () => {
      const bad: object[] = [
        {},
        { connector_key: 'roly', username: 'u'.repeat(129), password: 'p' },
        { connector_key: 'roly', username: 'u', password: 'p'.repeat(257) },
        { connector_key: 'roly', username: 5, password: 'p' },
        { connector_key: 'roly', username: 'u', password: '' },
        { connector_key: 'roly', store_id: 'another-store' },
        { connector_key: 'roly', config: { pause_ms: 10 } },
        { connector_key: 'roly', config: { detail_batch: 100000 } },
        { connector_key: 'roly', config: { source_langs: ['a', 'b', 'c'] } },
        { connector_key: 'roly', config: { base_url: 'https://evil.example' } },
        { connector_key: 'roly', config: { host: 'evil.example:2096' } },
        // The setting's former name.
        { connector_key: 'roly', config: { catalog: 'roly' } },
        { connector_key: 'roly', config: { environment: 'e'.repeat(17) } },
        { connector_key: 'roly', config: { environment: 1 } },
        { connector_key: 'roly', config: { brand: ['roly'] } },
        { connector_key: 'roly', config: { warehouses: [] } },
        { connector_key: 'roly', config: { warehouses: '2010' } },
        { connector_key: 'roly', config: { warehouses: [2010] } },
        {
          connector_key: 'roly',
          config: { warehouses: ['2010', '2020', '2030', '2040', '2050'] },
        },
        { connector_key: 'roly', config: { price_base: 'c'.repeat(17) } },
        { connector_key: 'roly', config: { price_tier: 'p'.repeat(9) } },
        { connector_key: 'roly', config: { fetch_mode: true } },
        { connector_key: 'roly', config: { detail_batch: 51 } },
      ];
      expect(
        await errorsOf(SaveConnectionDto, {
          connector_key: 'roly',
          config: {
            environment: 'production',
            brand: 'roly_stamina',
            include_outlet: true,
            source_langs: ['en-GB', 'nb-NO'],
            warehouses: ['2010', '2020', '2030', '2040'],
            price_base: 'customer',
            price_tier: 'pack',
            fetch_mode: 'brand_stream',
            pause_ms: 1000,
            detail_batch: 25,
          },
        }),
      ).toEqual([]);
      for (const body of bad) {
        expect(
          (await errorsOf(SaveConnectionDto, body)).length,
        ).toBeGreaterThan(0);
      }
    });

    it('never repeats a sent value in a validation message', async () => {
      const errors = await errorsOf(SaveConnectionDto, {
        connector_key: 'roly',
        username: `${FAKE_USER}${'u'.repeat(200)}`,
        password: `${FAKE_PASSWORD}${'p'.repeat(300)}`,
      });
      expect(errors.map((e) => e.property).sort()).toEqual([
        'password',
        'username',
      ]);
      const text = allStrings(JSON.parse(JSON.stringify(errors))).join(' ');
      expect(text).not.toContain(FAKE_USER);
      expect(text).not.toContain(FAKE_PASSWORD);
    });

    it('accepts only a dry-run import and bounded run options', async () => {
      expect(
        await errorsOf(StartRunDto, { kind: 'IMPORT', mode: 'DRY_RUN' }),
      ).toEqual([]);
      expect(
        await errorsOf(StartRunDto, {
          kind: 'IMPORT',
          mode: 'DRY_RUN',
          options: {
            outlet: 'exclude',
            langs: ['en-GB'],
            model_limit: 10,
            stock_check: false,
          },
        }),
      ).toEqual([]);
      expect(
        await errorsOf(StartRunDto, {
          kind: 'IMPORT',
          mode: 'DRY_RUN',
          options: { outlet: 'include' },
        }),
      ).toEqual([]);
      const bad: object[] = [
        { kind: 'IMPORT', mode: 'APPLY' },
        { kind: 'STOCK', mode: 'DRY_RUN' },
        { mode: 'DRY_RUN' },
        { kind: 'IMPORT', mode: 'DRY_RUN', options: { outlet: 'all' } },
        // Options of the supplier's former API are gone.
        { kind: 'IMPORT', mode: 'DRY_RUN', options: { outlet: 'compare' } },
        { kind: 'IMPORT', mode: 'DRY_RUN', options: { stock_sample: true } },
        { kind: 'IMPORT', mode: 'DRY_RUN', options: { stock_check: 'yes' } },
        { kind: 'IMPORT', mode: 'DRY_RUN', options: { model_limit: 0 } },
        { kind: 'IMPORT', mode: 'DRY_RUN', options: { model_limit: 1e9 } },
        { kind: 'IMPORT', mode: 'DRY_RUN', options: { connection_id: 'x' } },
        { kind: 'IMPORT', mode: 'DRY_RUN', store_id: 'x' },
      ];
      for (const body of bad) {
        expect((await errorsOf(StartRunDto, body)).length).toBeGreaterThan(0);
      }
    });
  });
});
