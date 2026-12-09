import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Provider } from '@nestjs/common';
import { GLOBAL_MODULE_METADATA } from '@nestjs/common/constants';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { CATALOG_MODE_PORT } from '../../common/ports/catalog-mode.port';
import { PrismaService } from '../../prisma/prisma.service';
import { MailService } from '../mail/mail.service';
import { MarketPricingService } from '../markets/market-pricing.service';
import { MarketsContextService } from '../markets/markets-context.service';
import { MarketsModule } from '../markets/markets.module';
import { RetentionService } from '../retention/retention.service';
import { StoreAppsService } from '../store-apps/store-apps.service';
import { CatalogModeService } from './catalog-mode.service';
import { CatalogQuoteModule } from './catalog-quote.module';

/*
 * Loading the module costs nothing (design 8.1, plan test 3): every provider
 * is built and initialised against doubles whose every method throws, with
 * fake timers. No query, no call on another service, no timer.
 */

const LIFECYCLE = new Set([
  'then',
  'constructor',
  'onModuleInit',
  'onApplicationBootstrap',
  'onModuleDestroy',
  'beforeApplicationShutdown',
  'onApplicationShutdown',
]);

/** A double that records and refuses every use. */
function untouchable(name: string, touched: string[], allow: string[] = []) {
  const allowed: Record<string, jest.Mock> = Object.fromEntries(
    allow.map((k) => [k, jest.fn()]),
  );
  const proxy = new Proxy(
    {},
    {
      get(_target, prop) {
        if (typeof prop === 'symbol' || LIFECYCLE.has(prop)) return undefined;
        if (prop in allowed) return allowed[prop];
        touched.push(`${name}.${prop}`);
        return () => {
          throw new Error(`${name}.${prop} must not be used at load`);
        };
      },
    },
  );
  return { proxy, allowed };
}

describe('CatalogQuoteModule', () => {
  const providers = Reflect.getMetadata(
    'providers',
    CatalogQuoteModule,
  ) as Provider[];

  it('is global, imports the markets module only and exports the port only', () => {
    expect(
      Reflect.getMetadata(GLOBAL_MODULE_METADATA, CatalogQuoteModule),
    ).toBe(true);
    expect(Reflect.getMetadata('imports', CatalogQuoteModule)).toEqual([
      MarketsModule,
    ]);
    expect(Reflect.getMetadata('exports', CatalogQuoteModule)).toEqual([
      CATALOG_MODE_PORT,
    ]);
    expect(providers).toContainEqual({
      provide: CATALOG_MODE_PORT,
      useExisting: CatalogModeService,
    });
  });

  it('building and initialising every provider issues no query, no service call and no timer', async () => {
    jest.useFakeTimers();
    try {
      const touched: string[] = [];
      const retention = untouchable('retention', touched, ['registerTask']);
      const moduleRef = await Test.createTestingModule({
        providers: [
          ...providers,
          {
            provide: PrismaService,
            useValue: untouchable('prisma', touched).proxy,
          },
          {
            provide: StoreAppsService,
            useValue: untouchable('storeApps', touched).proxy,
          },
          {
            provide: MailService,
            useValue: untouchable('mail', touched).proxy,
          },
          {
            provide: MarketsContextService,
            useValue: untouchable('markets', touched).proxy,
          },
          {
            provide: MarketPricingService,
            useValue: untouchable('marketPricing', touched).proxy,
          },
          { provide: RetentionService, useValue: retention.proxy },
          // TurnstileService reads its configuration at init; nothing else may.
          { provide: ConfigService, useValue: { get: () => undefined } },
        ],
      }).compile();
      await moduleRef.init();

      expect(touched).toEqual([]);
      expect(jest.getTimerCount()).toBe(0);
      // The one thing done at load: the retention task is put on the map.
      expect(retention.allowed.registerTask).toHaveBeenCalledTimes(1);
      expect(retention.allowed.registerTask).toHaveBeenCalledWith(
        expect.objectContaining({ key: 'catalog_quote.requests' }),
      );
      // The port resolves to the one implementation.
      expect(moduleRef.get(CATALOG_MODE_PORT)).toBe(
        moduleRef.get(CatalogModeService),
      );
      await moduleRef.close();
      expect(touched).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('is registered exactly once, in app.module.ts', () => {
    const text = readFileSync(
      join(__dirname, '..', '..', 'app.module.ts'),
      'utf8',
    );
    expect(text.match(/^\s+CatalogQuoteModule,$/gm)).toHaveLength(1);
  });
});
