import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ForbiddenException,
  RequestMethod,
  type ExecutionContext,
} from '@nestjs/common';
import {
  GUARDS_METADATA,
  HTTP_CODE_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
  ROUTE_ARGS_METADATA,
} from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  REQUIRE_APP_KEY,
  ROLES_KEY,
  VERIFIED_ACCOUNT_KEY,
} from '../../../common/decorators';
import { RequireAppGuard } from '../../../common/guards/require-app.guard';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { UserThrottlerGuard } from '../../../common/guards/user-throttler.guard';
import type { StoreAppsService } from '../../store-apps/store-apps.service';
import {
  DecidePendingDto,
  ModelPriceQueryDto,
  PendingQueryDto,
  SaveRuleSetDto,
} from '../dto/prices.dto';
import { SupplierSyncController } from '../supplier-sync.controller';
import { SupplierSyncModule } from '../supplier-sync.module';
import { LedgerModelPreviewer } from './ledger-price.resolver';
import { PrismaPendingPriceStore } from './pending.store';
import {
  ModelPricePreviewer,
  PendingPriceStore,
  PriceLedgerReader,
  PriceLedgerWriter,
  PriceWriter,
  RepriceListingIndex,
  RuleSetStore,
  ShopPriceReader,
} from './pricing.types';
import { PrismaRuleSetStore } from './rule-set.store';
import { PrismaShopPriceReader } from './shop-price.reader';
import { SupplierPricesController } from './supplier-prices.controller';
import {
  defaultRules,
  expectNoPrivateKeys,
  planOf,
  PRICE_CREATOR,
  PRICE_OTHER_STORE,
  PRICE_STORE,
  priceFailure,
  priceHarness,
  type PriceHarness,
} from './supplier-prices.fakes.mockspec';
import { SupplierPricesService } from './supplier-prices.service';
import { PriceResolver } from '../apply/apply.types';

// PHASE3-DESIGN section 14.1, T-U8: the routes of the price screen sit
// behind the app's guards, no answer holds a supplier amount, and a pending
// decision never leaves the store of the JWT.

type Handler = keyof SupplierPricesController;
const proto = SupplierPricesController.prototype as unknown as Record<
  string,
  object
>;

const ROUTES: [Handler, RequestMethod, string, number | undefined][] = [
  ['rules', RequestMethod.GET, 'rules', undefined],
  ['saveDraft', RequestMethod.PUT, 'rules/draft', undefined],
  ['discardDraft', RequestMethod.DELETE, 'rules/draft', undefined],
  ['copy', RequestMethod.POST, 'rules/:version/copy', 200],
  ['modelPrice', RequestMethod.GET, 'models/:code', undefined],
  ['release', RequestMethod.POST, 'models/:code/release', 200],
  ['pending', RequestMethod.GET, 'pending', undefined],
  ['decide', RequestMethod.POST, 'pending/decide', 200],
];
const WRITES: Handler[] = [
  'saveDraft',
  'discardDraft',
  'copy',
  'release',
  'decide',
];

describe('SupplierPricesController', () => {
  describe('route table and gates', () => {
    it('lives under stores/my/supplier-sync/prices: the store never comes from the URL', () => {
      expect(Reflect.getMetadata(PATH_METADATA, SupplierPricesController)).toBe(
        'stores/my/supplier-sync/prices',
      );
      for (const [, , path] of ROUTES) {
        expect(path).not.toMatch(/store|slug/i);
      }
    });

    it("carries the same class gates as the app's other owner routes, in the same order", () => {
      const own = Reflect.getMetadata(
        GUARDS_METADATA,
        SupplierPricesController,
      ) as unknown[];
      const existing = Reflect.getMetadata(
        GUARDS_METADATA,
        SupplierSyncController,
      ) as unknown[];
      expect(own).toHaveLength(3);
      // AuthGuard('jwt') is a memoized generated class: the very same one.
      expect(own[0]).toBe(existing[0]);
      expect(own[1]).toBe(RolesGuard);
      expect(own[2]).toBe(RequireAppGuard);
      expect(Reflect.getMetadata(ROLES_KEY, SupplierPricesController)).toEqual(
        Reflect.getMetadata(ROLES_KEY, SupplierSyncController),
      );
      expect(Reflect.getMetadata(ROLES_KEY, SupplierPricesController)).toEqual([
        'CREATOR',
      ]);
      expect(
        Reflect.getMetadata(REQUIRE_APP_KEY, SupplierPricesController),
      ).toBe('supplier_sync');
    });

    it('declares exactly the eight routes of the design, none outside the class gates', () => {
      const handlers = Object.getOwnPropertyNames(proto).filter(
        (n) =>
          n !== 'constructor' && Reflect.hasMetadata(PATH_METADATA, proto[n]),
      );
      expect(handlers.sort()).toEqual(ROUTES.map((r) => r[0]).sort());
      expect(handlers).toHaveLength(8);
      for (const [name, method, path, code] of ROUTES) {
        expect(Reflect.getMetadata(METHOD_METADATA, proto[name])).toBe(method);
        expect(Reflect.getMetadata(PATH_METADATA, proto[name])).toBe(path);
        expect(Reflect.getMetadata(HTTP_CODE_METADATA, proto[name])).toBe(code);
        // No handler overrides the role or the app key, and a handler adds
        // the throttler at most: class guards always run first.
        expect(Reflect.getMetadata(ROLES_KEY, proto[name])).toBeUndefined();
        expect(
          Reflect.getMetadata(REQUIRE_APP_KEY, proto[name]),
        ).toBeUndefined();
        expect(
          Reflect.getMetadata(VERIFIED_ACCOUNT_KEY, proto[name]),
        ).toBeUndefined();
        const added = (Reflect.getMetadata(GUARDS_METADATA, proto[name]) ??
          []) as unknown[];
        expect(added.filter((g) => g !== UserThrottlerGuard)).toEqual([]);
      }
    });

    it('throttles every write and the on-demand look-up per user', () => {
      const limitOf = (name: Handler): unknown[] => [
        (
          (Reflect.getMetadata(GUARDS_METADATA, proto[name]) ?? []) as unknown[]
        ).includes(UserThrottlerGuard),
        Reflect.getMetadata('THROTTLER:LIMITdefault', proto[name]) as unknown,
        Reflect.getMetadata('THROTTLER:TTLdefault', proto[name]) as unknown,
      ];
      for (const name of WRITES) {
        expect([name, ...limitOf(name)]).toEqual([name, true, 30, 60000]);
      }
      expect(limitOf('modelPrice')).toEqual([true, 60, 60000]);
    });

    it('takes the store of every handler from the guard, and refuses a request without one', () => {
      for (const [name] of ROUTES) {
        const args = Reflect.getMetadata(
          ROUTE_ARGS_METADATA,
          SupplierPricesController,
          name,
        ) as Record<
          string,
          { factory?: (data: unknown, ctx: ExecutionContext) => unknown }
        >;
        const ctx = (req: object) =>
          ({
            switchToHttp: () => ({ getRequest: () => req }),
          }) as unknown as ExecutionContext;
        // The custom parameter decorators of the handler: the resolved
        // store (and the signed-in user where the handler takes one).
        const custom = Object.values(args).filter((a) => a.factory);
        const stores = custom.filter(
          (a) =>
            a.factory!(undefined, ctx({ appStoreId: 'store-9' })) === 'store-9',
        );
        expect([name, stores.length]).toEqual([name, 1]);
        expect(() => stores[0].factory!(undefined, ctx({}))).toThrow(
          ForbiddenException,
        );
      }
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
      for (const [name] of ROUTES) {
        const request: Record<string, unknown> = {
          params: {},
          user: { id: 'user-1' },
        };
        const context = {
          getHandler: () => proto[name],
          getClass: () => SupplierPricesController,
          switchToHttp: () => ({ getRequest: () => request }),
        } as unknown as ExecutionContext;
        storeApps.isEnabled.mockResolvedValue(false);
        await expect(guard.canActivate(context)).rejects.toBeInstanceOf(
          ForbiddenException,
        );
        expect(storeApps.isEnabled).toHaveBeenLastCalledWith(
          'store-1',
          'supplier_sync',
        );
        expect(request.appStoreId).toBeUndefined();
        storeApps.isEnabled.mockResolvedValue(true);
        await expect(guard.canActivate(context)).resolves.toBe(true);
        expect(request.appStoreId).toBe('store-1');
      }
    });
  });

  describe('the module of the live API', () => {
    const providers = Reflect.getMetadata(
      'providers',
      SupplierSyncModule,
    ) as unknown[];
    const tokenOf = (p: unknown) =>
      typeof p === 'function' ? p : (p as { provide: unknown }).provide;

    it('registers the controller and the read side of the price screen', () => {
      expect(Reflect.getMetadata('controllers', SupplierSyncModule)).toContain(
        SupplierPricesController,
      );
      expect(providers).toEqual(
        expect.arrayContaining([
          SupplierPricesService,
          { provide: RuleSetStore, useClass: PrismaRuleSetStore },
          { provide: PendingPriceStore, useClass: PrismaPendingPriceStore },
          { provide: ShopPriceReader, useClass: PrismaShopPriceReader },
          { provide: ModelPricePreviewer, useClass: LedgerModelPreviewer },
        ]),
      );
    });

    it('provides no price writer, no ledger price writer, no resolver and no executor', () => {
      const tokens = providers.map(tokenOf);
      for (const runnerOnly of [
        PriceWriter,
        PriceLedgerWriter,
        PriceLedgerReader,
        RepriceListingIndex,
        PriceResolver,
      ]) {
        expect(tokens).not.toContain(runnerOnly);
      }
      const names = providers.map((p) => {
        const useClass =
          typeof p === 'function' ? p : (p as { useClass?: unknown }).useClass;
        return typeof useClass === 'function' ? useClass.name : '';
      });
      for (const name of names) {
        expect([name, /Writer|Executor|Runner|Resolver/.test(name)]).toEqual([
          name,
          false,
        ]);
      }
    });

    it('imports no file of the runner, the executor or the price writer from the API side', () => {
      const here = join(__dirname);
      for (const file of [
        'supplier-prices.controller.ts',
        'supplier-prices.service.ts',
        'supplier-prices.views.ts',
        '../supplier-sync.module.ts',
        '../runs/supplier-runs.service.ts',
      ]) {
        const imports = [
          ...readFileSync(join(here, file), 'utf8').matchAll(
            /from\s+'([^']+)'/g,
          ),
        ].map((m) => m[1]);
        for (const path of imports) {
          expect([
            file,
            path,
            /price-writer|reprice\.executor|reprice-report|reprice-index|\/runner\/|apply\/tx|product-writer/.test(
              path,
            ),
          ]).toEqual([file, path, false]);
        }
      }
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
    const body = () => {
      const set = defaultRules();
      return { rules: set.rules, policy: set.policy };
    };

    it('accepts the rules form, with and without the optional fields', async () => {
      expect(await errorsOf(SaveRuleSetDto, body())).toEqual([]);
      expect(
        await errorsOf(SaveRuleSetDto, {
          ...body(),
          base_currency: 'EUR',
          note: 'Winter rate',
          confirm: ['BELOW_ONE'],
        }),
      ).toEqual([]);
    });

    it('refuses a body of another shape without repeating what was sent', async () => {
      for (const bad of [
        {},
        { ...body(), rules: [] },
        { ...body(), rules: 'all' },
        { ...body(), policy: undefined },
        { ...body(), store_id: 'store-b' },
        { ...body(), connection_id: 'conn-other' },
        { ...body(), version: 4 },
        { ...body(), note: 'x'.repeat(201) },
        {
          ...body(),
          rules: [{ ...body().rules[0], multiplier: 2 }],
        },
        {
          ...body(),
          rules: [{ ...body().rules[0], sneaky: 'secret-value-123' }],
        },
        { ...body(), rules: Array.from({ length: 13 }, () => body().rules[0]) },
      ]) {
        const errors = await errorsOf(SaveRuleSetDto, bad);
        expect(errors.length).toBeGreaterThan(0);
        expect(JSON.stringify(errors)).not.toContain('secret-value-123');
      }
    });

    it('takes a decision for the word all or a bounded list of item codes', async () => {
      for (const ok of [
        { skus: 'all', decision: 'approve' },
        { skus: ['A-1'], decision: 'reject' },
        {
          skus: Array.from({ length: 500 }, (_, i) => `A-${i}`),
          decision: 'approve',
        },
      ]) {
        expect(await errorsOf(DecidePendingDto, ok)).toEqual([]);
      }
      for (const bad of [
        { decision: 'approve' },
        { skus: 'everything', decision: 'approve' },
        { skus: [], decision: 'approve' },
        { skus: [''], decision: 'approve' },
        { skus: ['X'.repeat(65)], decision: 'approve' },
        {
          skus: Array.from({ length: 501 }, (_, i) => `A-${i}`),
          decision: 'approve',
        },
        { skus: 'all' },
        { skus: 'all', decision: 'approve', store_id: 'store-b' },
        { skus: 'all', decision: 'approve', connection_id: 'conn-other' },
      ]) {
        expect((await errorsOf(DecidePendingDto, bad)).length).toBeGreaterThan(
          0,
        );
      }
    });

    it('bounds the queries', async () => {
      expect(await errorsOf(PendingQueryDto, {})).toEqual([]);
      expect(
        await errorsOf(PendingQueryDto, {
          status: 'PENDING',
          page: '2',
          limit: '100',
        }),
      ).toEqual([]);
      for (const bad of [
        { limit: '101' },
        { page: '0' },
        { page: '100001' },
        { status: 'X'.repeat(13) },
        { store_id: 'store-b' },
      ]) {
        expect((await errorsOf(PendingQueryDto, bad)).length).toBeGreaterThan(
          0,
        );
      }
      expect(await errorsOf(ModelPriceQueryDto, { version: '3' })).toEqual([]);
      for (const bad of [
        { version: '0' },
        { version: '1.5' },
        { version: 'x' },
      ]) {
        expect(
          (await errorsOf(ModelPriceQueryDto, bad)).length,
        ).toBeGreaterThan(0);
      }
    });
  });

  describe('delegation', () => {
    const service = {
      rules: jest.fn().mockResolvedValue('rules'),
      saveDraft: jest.fn().mockResolvedValue('saved'),
      discardDraft: jest.fn().mockResolvedValue('discarded'),
      copy: jest.fn().mockResolvedValue('copied'),
      modelPrice: jest.fn().mockResolvedValue('model'),
      release: jest.fn().mockResolvedValue('released'),
      pending: jest.fn().mockResolvedValue('pending'),
      decide: jest.fn().mockResolvedValue('decided'),
    };
    const controller = new SupplierPricesController(
      service as unknown as SupplierPricesService,
    );

    it('passes the guard-resolved store and the signed-in user to every service call', async () => {
      const save = { rules: [], policy: {} } as unknown as SaveRuleSetDto;
      const decision = { skus: 'all', decision: 'approve' } as DecidePendingDto;
      await expect(controller.rules('s1')).resolves.toBe('rules');
      await expect(controller.saveDraft('u1', 's1', save)).resolves.toBe(
        'saved',
      );
      await expect(controller.discardDraft('s1')).resolves.toBe('discarded');
      await expect(controller.copy('u1', 's1', '4')).resolves.toBe('copied');
      await expect(
        controller.modelPrice('s1', 'CA6554', { version: 2 }),
      ).resolves.toBe('model');
      await expect(controller.release('s1', 'CA6554')).resolves.toBe(
        'released',
      );
      await expect(controller.pending('s1', { page: 2 })).resolves.toBe(
        'pending',
      );
      await expect(controller.decide('u1', 's1', decision)).resolves.toBe(
        'decided',
      );
      expect(service.rules).toHaveBeenCalledWith('s1');
      expect(service.saveDraft).toHaveBeenCalledWith('u1', 's1', save);
      expect(service.discardDraft).toHaveBeenCalledWith('s1');
      expect(service.copy).toHaveBeenCalledWith('u1', 's1', '4');
      expect(service.modelPrice).toHaveBeenCalledWith('s1', 'CA6554', {
        version: 2,
      });
      expect(service.release).toHaveBeenCalledWith('s1', 'CA6554');
      expect(service.pending).toHaveBeenCalledWith('s1', { page: 2 });
      expect(service.decide).toHaveBeenCalledWith('u1', 's1', decision);
    });
  });

  describe('what the answers hold', () => {
    let h: PriceHarness;
    let controller: SupplierPricesController;
    let conn: string;

    beforeEach(async () => {
      h = priceHarness();
      controller = new SupplierPricesController(h.service);
      conn = await h.connect(PRICE_STORE);
      await h.addRun(conn);
    });

    it('no answer of any route holds a base, a cost or a price detail', async () => {
      h.ruleSets.seed(conn, { status: 'SUPERSEDED' });
      h.ruleSets.seed(conn, {
        status: 'APPLIED',
        applied_at: new Date(),
        applied_run_id: 'run-1',
      });
      h.pending.seed(conn, 'CA6554-01-M');
      h.pending.seed(conn, 'CA6554-01-L', { status: 'APPLIED' });
      h.previewer.plan = planOf();
      h.shop.products.set('prod-1', {
        creator_id: PRICE_CREATOR,
        base_price: '66.00',
      });
      h.shop.variants.set('var-1', { product_id: 'prod-1', is_active: true });
      await h.db.supplierModel.create({
        data: {
          connection_id: conn,
          store_id: PRICE_STORE,
          supplier_code: 'CA6554',
          product_id: 'prod-1',
          price_action: 'MANUAL',
          price_state: null,
        },
      });
      const set = defaultRules();
      const answers: Record<Handler, unknown> = {
        rules: await controller.rules(PRICE_STORE),
        saveDraft: await controller.saveDraft('u1', PRICE_STORE, {
          rules: set.rules,
          policy: set.policy,
        } as SaveRuleSetDto),
        modelPrice: await controller.modelPrice(PRICE_STORE, 'CA6554', {}),
        pending: await controller.pending(PRICE_STORE, {}),
        decide: await controller.decide('u1', PRICE_STORE, {
          skus: 'all',
          decision: 'approve',
        } as DecidePendingDto),
        release: await controller.release(PRICE_STORE, 'CA6554'),
        discardDraft: await controller.discardDraft(PRICE_STORE),
        copy: await controller.copy('u1', PRICE_STORE, '1'),
      };
      expect(Object.keys(answers).sort()).toEqual(
        ROUTES.map((r) => r[0]).sort(),
      );
      for (const [name, answer] of Object.entries(answers)) {
        expect([name, answer === undefined]).toEqual([name, false]);
        expectNoPrivateKeys(answer);
      }
      // The rows the model view was built from did carry such values.
      expect(JSON.stringify(h.previewer.plan)).toContain('3.1337');
    });

    it('no answer TYPE of the contract declares a base, a cost or a detail', () => {
      const source = readFileSync(
        join(__dirname, '..', 'dto', 'prices.dto.ts'),
        'utf8',
      );
      const answers = source.slice(source.indexOf('// -- Answers'));
      const fields = [...answers.matchAll(/^\s+(\w+)\??:/gm)].map((m) => m[1]);
      expect(fields.length).toBeGreaterThan(50);
      const allowed = new Set(['base_price_before', 'base_price_after']);
      for (const field of fields) {
        expect([
          field,
          /base|cost|detail|margin/i.test(field) && !allowed.has(field),
        ]).toEqual([field, false]);
      }
    });

    it('a refusal names a code and a field, never an amount or a value that was sent', async () => {
      const set = defaultRules();
      set.rules[0].fx_rate = '11,0599-typed';
      const refused = await priceFailure(
        controller.saveDraft('u1', PRICE_STORE, {
          rules: set.rules,
          policy: set.policy,
        } as SaveRuleSetDto),
      );
      expect(refused.body).toMatchObject({ code: 'PRICE_RULES_INVALID' });
      expect(JSON.stringify(refused.body)).not.toContain('11,0599');
      expectNoPrivateKeys(refused.body);
    });
  });

  describe('a pending decision is scoped to the store', () => {
    it('touches only the rows of the connection of the store in the JWT', async () => {
      const h = priceHarness();
      const controller = new SupplierPricesController(h.service);
      const mine = await h.connect(PRICE_STORE);
      const theirs = await h.connect(PRICE_OTHER_STORE);
      // The same item codes wait in both stores.
      for (const c of [mine, theirs]) {
        h.pending.seed(c, 'CA6554-01-M');
        h.pending.seed(c, 'CA6554-01-L');
      }
      const of = (c: string) =>
        h.pending.rows
          .filter((r) => r.connection_id === c)
          .map((r) => [r.supplier_sku, r.status, r.decided_by]);

      await expect(
        controller.decide('user-a', PRICE_STORE, {
          skus: ['CA6554-01-M'],
          decision: 'approve',
        } as DecidePendingDto),
      ).resolves.toEqual({ changed: 1 });
      await expect(
        controller.decide('user-a', PRICE_STORE, {
          skus: 'all',
          decision: 'reject',
        } as DecidePendingDto),
      ).resolves.toEqual({ changed: 1 });
      expect(of(mine)).toEqual([
        ['CA6554-01-M', 'APPROVED', 'user-a'],
        ['CA6554-01-L', 'REJECTED', 'user-a'],
      ]);
      // Not one row of the other store moved, and no call named it.
      expect(of(theirs)).toEqual([
        ['CA6554-01-M', 'PENDING', null],
        ['CA6554-01-L', 'PENDING', null],
      ]);
      expect(h.pending.decisions.map((d) => d.connection_id)).toEqual([
        mine,
        mine,
      ]);
      // The list of the store shows its own rows only.
      const listed = await controller.pending(PRICE_OTHER_STORE, {});
      expect(listed.total).toBe(2);
      expect(h.pending.lists.at(-1)!.connection_id).toBe(theirs);
    });
  });
});
