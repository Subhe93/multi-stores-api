import 'reflect-metadata';
import { SupplierAdminService } from './admin/supplier-admin.service';
import { SupplierMediaService } from './media/supplier-media.service';
import { SupplierScheduleService } from './schedule/supplier-schedule.service';
import { SupplierStockService } from './stock/supplier-stock.service';
import { SupplierTextSettingsService } from './translate/supplier-text-settings.service';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { Global, Module } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { CryptoService } from '../../common/crypto/crypto.service';
import { PrismaService } from '../../prisma/prisma.service';
import { ReauthService } from '../security/reauth.service';
import { SecurityAuditService } from '../security/security-audit.service';
import { StoreAppsService } from '../store-apps/store-apps.service';
import { SupplierCategoriesService } from './categories/supplier-categories.service';
import { SupplierConnectionService } from './connection/supplier-connection.service';
import { ConnectorRegistry } from './connectors/connector-registry';
import { SupplierModelsService } from './models/supplier-models.service';
import { LedgerModelPreviewer } from './pricing/ledger-price.resolver';
import { PrismaPendingPriceStore } from './pricing/pending.store';
import {
  ModelPricePreviewer,
  PendingPriceStore,
  RuleSetStore,
  ShopPriceReader,
} from './pricing/pricing.types';
import { PrismaRuleSetStore } from './pricing/rule-set.store';
import { PrismaShopPriceReader } from './pricing/shop-price.reader';
import { StoreCurrencyReader } from './pricing/store-currency.reader';
import { SupplierPricesController } from './pricing/supplier-prices.controller';
import { SupplierPricesService } from './pricing/supplier-prices.service';
import { SupplierRunnerModule } from './runner/supplier-runner.module';
import { DryRunExecutor } from './runs/dry-run.executor';
import { LedgerWriter } from './runs/ledger-writer';
import { RunClaimService } from './runs/run-claim.service';
import { SupplierRunsService } from './runs/supplier-runs.service';
import { SupplierSyncAvailableGuard } from './storefront/supplier-available.guard';
import { SupplierFactsService } from './storefront/supplier-facts.service';
import { SupplierGoService } from './storefront/supplier-go.service';
import { SupplierStorefrontController } from './storefront/supplier-storefront.controller';
import { SupplierSyncController } from './supplier-sync.controller';
import { SupplierSyncModule } from './supplier-sync.module';
import { SupplierRunner } from './runner/supplier-runner';
import { isPhase2 } from './testing/phase2-files.mockspec';
import { isPhase3 } from './testing/phase3-files.mockspec';
import { isPhase458 } from './testing/phase458-files.mockspec';
import { SupplierSyncAdminController } from './admin/supplier-sync.admin.controller';
import { SupplierTextController } from './translate/supplier-text.controller';

/*
 * Isolation of phase 1 (design section 6), checked on the source itself:
 * what the live API loads, what the runner loads, which tables are written,
 * and who may import whom. These checks are static on purpose: they fail in
 * review, before anything runs.
 *
 * The import writer (PHASE2-DESIGN) added files that write shop tables on
 * purpose. They are judged by their own spec
 * (supplier-sync.apply.isolation.spec.ts) and are left out of the phase 1
 * file list below; the phase 1 files that phase 2 edited (the two modules,
 * the runner, the services) are still judged here, against what they hold
 * now.
 *
 * The sale prices and the REPRICE run (PHASE3-DESIGN) did the same: their
 * own files are judged by pricing/supplier-sync.prices.isolation.spec.ts
 * and are left out of the phase 1 file list; what they added to the two
 * modules and to the runner is pinned here, line by line.
 */

const SRC = resolve(__dirname, '..', '..');
const HERE = __dirname;
const API_ROOT = resolve(SRC, '..');
const rel = (file: string) => relative(SRC, file).replace(/\\/g, '/');

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (full.endsWith('.ts')) out.push(full);
  }
  return out;
}

/** Source text without comments (they may name what the code must not do). */
function code(file: string): string {
  return readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
}

const isTestFile = (f: string) => /\.(spec|mockspec)\.ts$/.test(f);

/** Relative imports of a file (static, dynamic and require), resolved. */
function importsOf(file: string): { local: string[]; packages: string[] } {
  const text = readFileSync(file, 'utf8');
  const local: string[] = [];
  const packages: string[] = [];
  const re =
    /(?:from\s+|import\s*\(\s*|require\s*\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm;
  for (const m of text.matchAll(re)) {
    const spec = m[1];
    if (!spec.startsWith('.')) {
      packages.push(spec);
      continue;
    }
    const base = resolve(dirname(file), spec);
    const hit = [`${base}.ts`, join(base, 'index.ts')].find((p) =>
      existsSync(p),
    );
    // Not a TypeScript source of this tree (a script, a JSON file): ignored.
    if (hit) local.push(hit);
  }
  return { local, packages };
}

/** Every source file reachable from `entry` through relative imports. */
function graph(
  entry: string,
  stopAt: (f: string) => boolean = () => false,
): Set<string> {
  const seen = new Set<string>();
  const todo = [entry];
  while (todo.length) {
    const file = todo.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    if (stopAt(file)) continue;
    todo.push(...importsOf(file).local);
  }
  return seen;
}

// The phase-7 files: the public storefront reads (article-number lookup and
// product facts). They are part of the module but not of phase 1: they read
// shop tables, which no phase-1 file may do.
const STOREFRONT_DIR = 'modules/supplier-sync/storefront/';
const STOREFRONT = walk(HERE).filter((f) => rel(f).startsWith(STOREFRONT_DIR));
const STOREFRONT_SOURCES = STOREFRONT.filter((f) => !isTestFile(f));
const inStorefront = (f: string) => STOREFRONT.includes(f);

// The phase-2 files (the import writer): see testing/phase2-files.mockspec.ts.
const MODULE_DIR = 'modules/supplier-sync/';
const PHASE2 = walk(HERE).filter((f) =>
  isPhase2(rel(f).slice(MODULE_DIR.length)),
);
const inPhase2 = (f: string) => PHASE2.includes(f);

// The phase-3 files (sale prices, REPRICE): see testing/phase3-files.mockspec.ts.
const PHASE3 = walk(HERE).filter((f) =>
  isPhase3(rel(f).slice(MODULE_DIR.length)),
);
const inPhase3 = (f: string) => PHASE3.includes(f);

// The phase-4, phase-5 and phase-8 files (stock, schedules, failure mail,
// maintenance, media, texts): see testing/phase458-files.mockspec.ts. They
// have their own isolation specs.
const PHASE458 = walk(HERE).filter((f) =>
  isPhase458(rel(f).slice(MODULE_DIR.length)),
);
const inPhase458 = (f: string) => PHASE458.includes(f);

// The phase-1 files: everything of the module except the phase-0 listing
// index, the phase-0 settings file, the phase-7 storefront reads, the
// phase-2 import writer and the phase-3 price files.
const PHASE1 = walk(HERE).filter(
  (f) =>
    !rel(f).startsWith('modules/supplier-sync/listing-index/') &&
    !rel(f).startsWith(STOREFRONT_DIR) &&
    !/supplier-sync-settings(\.spec)?\.ts$/.test(f) &&
    !inPhase2(f) &&
    !inPhase3(f) &&
    !inPhase458(f),
);
const PHASE1_SOURCES = PHASE1.filter((f) => !isTestFile(f));
const inPhase1 = (f: string) => PHASE1.includes(f);

const SUPPLIER_DELEGATES = [
  'supplierConnection',
  'supplierSyncRun',
  'supplierSyncIssue',
  'supplierModel',
  'supplierVariant',
  'supplierCategoryMap',
];
const SUPPLIER_TABLES = [
  'SupplierConnection',
  'SupplierSyncRun',
  'SupplierSyncIssue',
  'SupplierModel',
  'SupplierVariant',
  'SupplierCategoryMap',
];

describe('supplier_sync phase 1 isolation', () => {
  it('has the files this spec reasons about', () => {
    expect(PHASE1_SOURCES.length).toBeGreaterThan(20);
    expect(PHASE1_SOURCES.map(rel)).toContain(
      'modules/supplier-sync/runs/dry-run.executor.ts',
    );
  });

  describe('M1: what the live API loads', () => {
    const apiGraph = graph(join(HERE, 'supplier-sync.module.ts'));

    it('provides the registry and the two services, and nothing that executes a run', () => {
      expect(Reflect.getMetadata('controllers', SupplierSyncModule)).toEqual([
        SupplierSyncController,
        SupplierStorefrontController,
        SupplierPricesController,
        // Phase 8 (a): the owner's text settings; phase 4: the platform
        // admin's hold and release (JWT + ADMIN role). Both read and write
        // rows only.
        SupplierTextController,
        SupplierSyncAdminController,
      ]);
      // Phase 7 added the guard and the two read services of the public
      // storefront routes; phase 2 the two owner services of the ledger
      // (models, category mapping). Phase 3 the owner service of the price
      // screen, the store currency read, the two stores of the app's own
      // price tables and two READERS (shop prices of one product, one
      // model's before / after). Still nothing that executes a run and
      // nothing that writes a price: the price writer, the ledger price
      // writer, the resolver and the REPRICE executor are bound in the
      // runner module only (pricing/supplier-sync.prices.isolation.spec.ts).
      expect(Reflect.getMetadata('providers', SupplierSyncModule)).toEqual([
        ConnectorRegistry,
        SupplierConnectionService,
        SupplierRunsService,
        SupplierModelsService,
        SupplierCategoriesService,
        SupplierSyncAvailableGuard,
        SupplierGoService,
        SupplierFactsService,
        SupplierPricesService,
        StoreCurrencyReader,
        { provide: RuleSetStore, useClass: PrismaRuleSetStore },
        { provide: PendingPriceStore, useClass: PrismaPendingPriceStore },
        { provide: ShopPriceReader, useClass: PrismaShopPriceReader },
        { provide: ModelPricePreviewer, useClass: LedgerModelPreviewer },
        // Phases 4, 5 and 8 (a): the owner's schedule, stock and media screens,
        // the text settings and the platform admin's hold. Row reads and
        // writes only; the executors stay in the runner module.
        SupplierScheduleService,
        SupplierStockService,
        SupplierMediaService,
        SupplierTextSettingsService,
        SupplierAdminService,
      ]);
      expect(Reflect.getMetadata('imports', SupplierSyncModule) ?? []).toEqual(
        [],
      );
      expect(Reflect.getMetadata('exports', SupplierSyncModule) ?? []).toEqual(
        [],
      );
    });

    it('does not even import the executor, the claim service, the ledger writer or the runner', () => {
      const files = [...apiGraph].map(rel);
      for (const forbidden of [
        'modules/supplier-sync/runs/dry-run.executor.ts',
        'modules/supplier-sync/runs/run-claim.service.ts',
        'modules/supplier-sync/runs/ledger-writer.ts',
        'modules/supplier-sync/runs/run-report.ts',
        'modules/supplier-sync/runner/supplier-runner.ts',
        'modules/supplier-sync/runner/supplier-runner.module.ts',
        'modules/supplier-sync/runner/supplier-runner.main.ts',
      ]) {
        expect(files).not.toContain(forbidden);
      }
    });

    it('only the runner folder and the executor specs import the executor', () => {
      const importers = walk(SRC)
        .filter((f) => !isTestFile(f))
        .filter((f) =>
          importsOf(f).local.some(
            (i) => rel(i) === 'modules/supplier-sync/runs/dry-run.executor.ts',
          ),
        )
        .map(rel);
      // Phase 2: the apply executor runs the dry run's stages first, and
      // its run store reads the run-lost error class. Both are loaded by
      // the runner only (supplier-sync.apply.isolation.spec.ts). Phase 3:
      // the reprice executor reads the run-lost error class and the result
      // type; it is loaded by the runner only as well.
      // Phases 4 and 5: the stock and media executors, their run stores and
      // ports, and the media ledger read the run-lost error class or the
      // stage types. All are loaded by the runner only
      // (supplier-sync.phase4.isolation.spec.ts, supplier-sync.media.isolation.spec.ts).
      expect(importers.sort()).toEqual([
        'modules/supplier-sync/media/media-ledger.ts',
        'modules/supplier-sync/media/media-run-executor.ts',
        'modules/supplier-sync/runner/supplier-runner.module.ts',
        'modules/supplier-sync/runner/supplier-runner.ts',
        'modules/supplier-sync/runs/apply-run.store.ts',
        'modules/supplier-sync/runs/apply.executor.ts',
        'modules/supplier-sync/runs/media-run.store.ts',
        'modules/supplier-sync/runs/media.executor.ts',
        'modules/supplier-sync/runs/reprice.executor.ts',
        'modules/supplier-sync/stock/stock-run-executor.ts',
        'modules/supplier-sync/stock/stock.executor.ts',
      ]);
    });

    it('has no timer, no schedule and no work at load in the API-side files', () => {
      const own = [...apiGraph].filter((f) => inPhase1(f) || inStorefront(f));
      expect(own.length).toBeGreaterThan(8);
      expect(own.filter(inStorefront)).toHaveLength(STOREFRONT_SOURCES.length);
      for (const file of own) {
        const text = code(file);
        expect([rel(file), /setInterval\s*\(/.test(text)]).toEqual([
          rel(file),
          false,
        ]);
        expect([
          rel(file),
          /onModuleInit|onApplicationBootstrap|OnModuleInit|OnApplicationBootstrap/.test(
            text,
          ),
        ]).toEqual([rel(file), false]);
        expect([
          rel(file),
          /@Cron\(|@Interval\(|@Timeout\(|@nestjs\/schedule/.test(text),
        ]).toEqual([rel(file), false]);
        expect([rel(file), /child_process|worker_threads/.test(text)]).toEqual([
          rel(file),
          false,
        ]);
      }
    });

    it('starts without touching the database, the supplier or the clock', async () => {
      const touched: string[] = [];
      const throwing = (name: string) =>
        new Proxy(
          {},
          {
            get(_t, prop) {
              if (typeof prop === 'symbol' || prop === 'then') return undefined;
              // Nest probes lifecycle hooks on every provider.
              if (/^on[A-Z]|^before[A-Z]/.test(prop)) return undefined;
              touched.push(`${name}.${prop}`);
              throw new Error(`${name}.${prop} was used at load`);
            },
          },
        );

      @Global()
      @Module({
        providers: [
          { provide: PrismaService, useValue: throwing('prisma') },
          { provide: CryptoService, useValue: throwing('crypto') },
          { provide: ReauthService, useValue: throwing('reauth') },
          { provide: SecurityAuditService, useValue: throwing('audit') },
          { provide: StoreAppsService, useValue: throwing('storeApps') },
          Reflector,
        ],
        exports: [
          PrismaService,
          CryptoService,
          ReauthService,
          SecurityAuditService,
          StoreAppsService,
        ],
      })
      class GlobalsModule {}

      jest.useFakeTimers();
      try {
        const moduleRef = await Test.createTestingModule({
          imports: [
            ThrottlerModule.forRoot([{ ttl: 60000, limit: 100 }]),
            GlobalsModule,
            SupplierSyncModule,
          ],
        }).compile();
        await moduleRef.init();
        expect(moduleRef.get(SupplierRunsService)).toBeInstanceOf(
          SupplierRunsService,
        );
        for (const runnerOnly of [
          DryRunExecutor,
          RunClaimService,
          LedgerWriter,
          SupplierRunner,
        ]) {
          expect(() => moduleRef.get(runnerOnly, { strict: false })).toThrow();
        }
        expect(jest.getTimerCount()).toBe(0);
        await moduleRef.close();
      } finally {
        jest.useRealTimers();
      }
      expect(touched).toEqual([]);
    });

    it('is registered in the application module once', () => {
      const app = code(join(SRC, 'app.module.ts'));
      expect(app.match(/^\s+SupplierSyncModule,$/gm)).toHaveLength(1);
      expect(app).not.toMatch(/SupplierRunnerModule|supplier-runner/);
    });
  });

  describe('S6: what the runner process loads', () => {
    const runnerGraph = graph(join(HERE, 'runner', 'supplier-runner.main.ts'));
    const files = [...runnerGraph].map(rel);

    it('never loads the application module', () => {
      expect(files).not.toContain('app.module.ts');
      expect(
        files.some(
          (f) =>
            f.endsWith('.module.ts') && !f.startsWith('modules/supplier-sync/'),
        ),
      ).toBe(
        files.some(
          (f) =>
            f === 'prisma/prisma.module.ts' ||
            f === 'common/crypto/crypto.module.ts',
        ),
      );
      const modules = files.filter((f) => f.endsWith('.module.ts')).sort();
      // Phase 5: runner/runner-storage.ts reads the `buildObjectStorages`
      // function of the storage module file to build the public media
      // storage by hand. StorageModule itself is never imported into the
      // runner module (its health check does not start there).
      expect(modules).toEqual([
        'common/crypto/crypto.module.ts',
        'modules/storage/storage.module.ts',
        'modules/supplier-sync/runner/supplier-runner.module.ts',
        'prisma/prisma.module.ts',
      ]);
    });

    it('reaches no other feature module of the platform', () => {
      const foreign = files.filter(
        (f) =>
          f.startsWith('modules/') && !f.startsWith('modules/supplier-sync/'),
      );
      // Phase 1 reached one file: the shared address policy of the SSRF
      // guard (pure functions, no Nest). The import writer keeps the
      // listing index of its store current (PHASE2-DESIGN section 10), so
      // the runner now also loads the app's own index builder and what that
      // builder reads: the market services, the app registry and the pure
      // settings, query and validator files below. The whole list on
      // purpose: a new file shows up here, in review.
      expect([...foreign].sort()).toEqual([
        'modules/ab-testing/ab-testing-settings.ts',
        'modules/b2b/b2b-settings.ts',
        'modules/b2b/b2b.types.ts',
        'modules/b2b/vat-number.util.ts',
        'modules/b2b/vies/vies.parse.ts',
        'modules/b2b/vies/vies.types.ts',
        'modules/blog/blog-settings.ts',
        'modules/blog/blog.types.ts',
        'modules/catalog-quote/catalog-quote-settings.ts',
        'modules/creator-categories/product-order.ts',
        'modules/designer/designer-settings.ts',
        'modules/feeds/feeds-settings.ts',
        'modules/importer/media/ip-policy.ts',
        'modules/importer/media/sniff.ts',
        'modules/invoices/invoice-settings.ts',
        'modules/invoices/invoices.types.ts',
        'modules/invoices/storage/invoice-storage.ts',
        'modules/mail/mail.service.ts',
        'modules/mail/onboarding-templates.ts',
        'modules/mail/order-mail.helpers.ts',
        'modules/mail/store-mail-provider.ts',
        'modules/mail/templates.ts',
        'modules/markets/fx.service.ts',
        'modules/markets/locale-paths.ts',
        'modules/markets/market-context.ts',
        'modules/markets/market-pricing.service.ts',
        'modules/markets/market.types.ts',
        'modules/markets/markets-context.service.ts',
        'modules/markets/payment-methods.ts',
        'modules/markets/pricing.util.ts',
        'modules/notification-templates/dto/notification-template.dto.ts',
        'modules/notification-templates/notification-templates.service.ts',
        'modules/personalization/personalization-config.validator.ts',
        'modules/personalization/personalization-settings.ts',
        'modules/personalization/personalization.errors.ts',
        'modules/production/production-settings.ts',
        'modules/reviews/reviews-settings.ts',
        'modules/smart-search/search-dirty.service.ts',
        'modules/smart-search/smart-search-settings.ts',
        'modules/storage/dual-read-object-storage.ts',
        'modules/storage/local-object-storage.ts',
        'modules/storage/object-storage.ts',
        'modules/storage/public-storage.ts',
        'modules/storage/s3-object-storage.ts',
        'modules/storage/storage-health.service.ts',
        'modules/storage/storage.config.ts',
        'modules/storage/storage.module.ts',
        'modules/storage/storage.tokens.ts',
        'modules/store-apps/dto/store-app.dto.ts',
        'modules/store-apps/store-apps.service.ts',
        'modules/store-apps/storefront-apps.ts',
        'modules/storefront/product-list-facets.ts',
        'modules/storefront/product-list-query.ts',
        'modules/stores/checkout-settings.ts',
        'modules/stores/external-site-hosts.ts',
        'modules/stores/storefront-hosts.ts',
        'modules/taxes/tax-seed.ts',
        'modules/taxes/tax-territory.ts',
        'modules/taxes/tax.service.ts',
      ]);
      // No module, no controller, and of services only the four classes the
      // runner builds by hand for the index (runner/listing-index.runner.ts:
      // they are not Nest providers there, so their start-up hooks never
      // run; runner/supplier-runner.module.spec.ts proves it).
      // Phase 5: only the storage module FILE, for its `buildObjectStorages`
      // function (see "never loads the application module" above).
      expect(
        foreign.filter((f) => /\.(module|controller)\.ts$/.test(f)),
      ).toEqual(['modules/storage/storage.module.ts']);
      // Phase 4 added the failure mail: runner/runner-mail.ts builds the
      // platform MailService and its template service by hand (not Nest
      // providers, so no start-up hook runs), which brings the tax helper
      // and the storage health file into the graph. Phase 5's media storage
      // is built by hand from the storage module file as well.
      expect(foreign.filter((f) => f.endsWith('.service.ts')).sort()).toEqual([
        'modules/mail/mail.service.ts',
        'modules/markets/fx.service.ts',
        'modules/markets/market-pricing.service.ts',
        'modules/markets/markets-context.service.ts',
        'modules/notification-templates/notification-templates.service.ts',
        'modules/smart-search/search-dirty.service.ts',
        'modules/storage/storage-health.service.ts',
        'modules/store-apps/store-apps.service.ts',
        'modules/taxes/tax.service.ts',
      ]);
      // Of the listing index: its builder, never its Nest module.
      const index = files.filter((f) => f.includes('listing-index/'));
      expect(index.length).toBeGreaterThan(0);
      expect(index.filter((f) => f.endsWith('.module.ts'))).toEqual([]);
      const RUNNER_MAIL_FILES = new Set([
        'modules/mail/mail.service.ts',
        'modules/mail/onboarding-templates.ts',
        'modules/mail/order-mail.helpers.ts',
        'modules/mail/store-mail-provider.ts',
        'modules/mail/templates.ts',
      ]);
      const runnerMail = (f: string) =>
        RUNNER_MAIL_FILES.has(f) || f.startsWith('modules/supplier-sync/mail/');
      for (const f of files.filter((x) => !runnerMail(x))) {
        expect(f).not.toMatch(
          // Phase 4: the app's own retention rules and failure mail, and
          // the platform mail files the runner's mail port is built from.
          // Phase 5: the media type sniffer of the importer.
          /(?<!supplier-sync\/maintenance\/)retention|backup|designer\/(?!designer-settings\.ts$)|importer\/(?!media\/(ip-policy|sniff))|modules\/storefront\/(?!product-list-(facets|query)\.ts$)|supplier-sync\/storefront\/|orders|payments|cart|products\.service|creator-categories\.service|mail/,
        );
      }
    });

    it('declares only its own providers', () => {
      type Entry =
        | { name: string }
        | {
            provide: { name: string };
            useClass?: { name: string };
            useFactory?: { name: string };
          };
      const providers = Reflect.getMetadata(
        'providers',
        SupplierRunnerModule,
      ) as Entry[];
      const named = providers.map((p) =>
        'provide' in p
          ? `${p.provide.name} <- ${(p.useClass ?? p.useFactory)?.name}`
          : p.name,
      );
      // Phase 1: the first four and the runner. The import writer added the
      // apply executor, its run store, the seven ports bound to their
      // classes, and the two things an apply touches outside its writers
      // (listing index, storefront revalidation). Phase 3 bound the price
      // seam of the import to the ledger resolver (with no applied rule set
      // it answers what the stand-in answered) and added the price run: its
      // seven ports, its run store and its executor.
      expect(named).toEqual([
        'ConnectorRegistry',
        'LedgerWriter',
        'RunClaimService',
        'DryRunExecutor',
        'ApplyCollectionRules <- CollectionRules',
        'ApplyPlanner <- ModelPlanner',
        'ApplyTxRunner <- ApplyTx',
        'ApplyShopReader <- ShopReader',
        'ApplyProductWriter <- ProductWriter',
        'ApplyCollectionWriter <- CollectionWriter',
        'PriceResolver <- LedgerPriceResolver',
        'RevalidationService',
        'ListingIndexRebuildService <- buildListingIndexRebuild',
        'ApplyListingIndex <- RunnerListingIndex',
        'ApplyRevalidation <- RunnerRevalidation',
        // Smart search: the end of a run marks the store's search index dirty
        // (a symbol token, so it prints without a name).
        'undefined <- SearchDirtyService',
        'ApplyRunStore',
        'ApplyExecutor',
        'PriceLedgerReader <- LedgerPriceReader',
        'PriceLedgerWriter <- LedgerPriceWriter',
        'ShopPriceReader <- PrismaShopPriceReader',
        'PriceWriter <- ModelPriceWriter',
        'RuleSetStore <- PrismaRuleSetStore',
        'MarketPriceWriter <- NoMarketPriceWriter',
        'RepriceListingIndex <- RunnerRepriceIndex',
        'RepriceRunStore',
        'RepriceExecutor',
        // Phase 4: the memory probe, the stock run (store, two ports,
        // executor), the schedule planner and outcome recorder, the failure
        // mail (port built by hand, policy service) and the maintenance.
        'RunMemProbe',
        'StockRunStore',
        'StockLedgerStore <- PrismaStockLedgerStore',
        'StockShopWriter <- PrismaStockShopWriter',
        'StockRunExecutor <- StockExecutor',
        'SupplierScheduleStore',
        'SupplierSchedulePlanner <- SchedulePlanner',
        'SupplierOutcomeRecorder <- OutcomeRecorder',
        'SyncMailPort <- buildRunnerMailPort',
        'SyncFailureMailer <- SyncMailService',
        'SupplierMaintenancePort <- SupplierMaintenance',
        // Phase 5: the public media storage (a string token, built by
        // runner/runner-storage.ts), the image fetcher, the pipeline, the
        // store, the ledger, the shop writer and reader, the run store,
        // the purge and the executor.
        'undefined <- useFactory',
        'MediaFetcher <- useFactory',
        'ImagePipeline <- SharpImagePipeline',
        'MediaStore <- PublicMediaStore',
        'MediaLedger <- PrismaMediaLedger',
        'MediaShopWriter <- MediaWriter',
        'MediaShopReader',
        'MediaRunStore',
        'MediaPurge',
        'MediaRunExecutor <- MediaExecutor',
        // Phase 8 (a): the term list read of the text overlay.
        'SupplierTermSource <- PrismaSupplierTermSource',
        'SupplierRunner',
      ]);
      expect(providers.slice(0, 4)).toEqual([
        ConnectorRegistry,
        LedgerWriter,
        RunClaimService,
        DryRunExecutor,
      ]);
      expect(providers[providers.length - 1]).toBe(SupplierRunner);
      expect(
        Reflect.getMetadata('controllers', SupplierRunnerModule) ?? [],
      ).toEqual([]);
    });

    it('resolves on its own and does nothing until runOnce is called', async () => {
      const touched: string[] = [];
      const prisma = new Proxy(
        {},
        {
          get(_t, prop) {
            if (typeof prop === 'symbol' || prop === 'then') return undefined;
            // Nest probes (and calls) the lifecycle hooks of PrismaService.
            if (/^on[A-Z]|^before[A-Z]/.test(prop)) return undefined;
            touched.push(prop);
            throw new Error(`prisma.${prop} was used at load`);
          },
        },
      );
      jest.useFakeTimers();
      try {
        const moduleRef = await Test.createTestingModule({
          imports: [SupplierRunnerModule],
        })
          .overrideProvider(PrismaService)
          .useValue(prisma)
          .overrideProvider(CryptoService)
          .useValue({})
          .compile();
        await moduleRef.init();
        expect(moduleRef.get(SupplierRunner)).toBeInstanceOf(SupplierRunner);
        expect(moduleRef.get(DryRunExecutor)).toBeInstanceOf(DryRunExecutor);
        expect(jest.getTimerCount()).toBe(0);
        await moduleRef.close();
      } finally {
        jest.useRealTimers();
      }
      expect(touched).toEqual([]);
    });

    it('opens no HTTP port and runs one pass', () => {
      const main = readFileSync(
        join(HERE, 'runner', 'supplier-runner.main.ts'),
        'utf8',
      );
      expect(main).toMatch(/createApplicationContext\(SupplierRunnerModule/);
      expect(main).not.toMatch(/NestFactory\.create\(|\.listen\(/);
      expect(main).not.toMatch(/setInterval|while\s*\(true\)/);
      const pkg = JSON.parse(
        readFileSync(join(API_ROOT, 'package.json'), 'utf8'),
      ) as {
        scripts: Record<string, string>;
      };
      expect(pkg.scripts['supplier:runner']).toBe(
        'node --max-old-space-size=768 dist/src/modules/supplier-sync/runner/supplier-runner.main.js',
      );
      // The sync process of phase 2: the same entry file with `--loop`,
      // which starts only when its worker flag is on.
      expect(pkg.scripts['supplier:sync']).toBe(
        'node --max-old-space-size=768 dist/src/modules/supplier-sync/runner/supplier-runner.main.js --loop',
      );
      // The hand-run retention pass of phase 4: the same entry with
      // `--maintain` (PHASE4-DESIGN 8.1).
      expect(pkg.scripts['supplier:maintain']).toBe(
        'node --max-old-space-size=768 dist/src/modules/supplier-sync/runner/supplier-runner.main.js --maintain',
      );
      // No other script starts it (not part of start, build or deploy).
      const others = Object.entries(pkg.scripts).filter(
        ([name, cmd]) =>
          name !== 'supplier:runner' &&
          name !== 'supplier:sync' &&
          name !== 'supplier:maintain' &&
          /supplier-runner|supplier:(runner|sync)/.test(cmd),
      );
      expect(others).toEqual([]);
    });
  });

  describe('imports across the boundary', () => {
    it('nothing outside the module imports a phase-1 file, except app.module', () => {
      const importers = walk(SRC)
        .filter(
          (f) =>
            !inPhase1(f) &&
            !inStorefront(f) &&
            !inPhase2(f) &&
            !inPhase3(f) &&
            !inPhase458(f),
        )
        .filter((f) => importsOf(f).local.some(inPhase1))
        .map(rel);
      expect(importers).toEqual(['app.module.ts']);
    });

    it('phase 1 imports only this short list from the rest of the platform', () => {
      const outside = new Set<string>();
      for (const file of PHASE1_SOURCES) {
        for (const i of importsOf(file).local)
          if (
            !inPhase1(i) &&
            !inStorefront(i) &&
            !inPhase2(i) &&
            !inPhase3(i) &&
            !inPhase458(i)
          )
            outside.add(rel(i));
      }
      // `revalidation.service` since phase 2: the runner module provides it
      // for the one storefront flush at the end of an apply.
      expect([...outside].sort()).toEqual([
        'common/crypto/crypto.module.ts',
        'common/crypto/crypto.service.ts',
        'common/decorators/index.ts',
        'common/guards/require-app.guard.ts',
        'common/guards/roles.guard.ts',
        'common/guards/user-throttler.guard.ts',
        'common/guards/verified-account.guard.ts',
        'common/ops/job-log.ts',
        'common/ports/product-search.port.ts',
        'common/revalidation/revalidation.service.ts',
        'modules/importer/media/ip-policy.ts',
        'modules/security/dto/security.dto.ts',
        'modules/security/reauth.service.ts',
        'modules/security/request-meta.ts',
        'modules/security/security-audit.service.ts',
        'modules/smart-search/search-dirty.service.ts',
        // Phase 5: the runs service refuses a media run while the platform
        // stores files on the local disk (storageDriver, a pure read of the
        // environment-derived storage settings).
        'modules/storage/storage.config.ts',
        'prisma/prisma.module.ts',
        'prisma/prisma.service.ts',
      ]);
    });

    it('uses no HTTP client package: supplier calls go through SupplierHttp only', () => {
      const users: string[] = [];
      for (const file of PHASE1_SOURCES) {
        const { packages } = importsOf(file);
        const text = readFileSync(file, 'utf8');
        if (
          packages.some((p) =>
            /^(axios|node-fetch|undici|got|superagent|http|node:http|https|node:https)$/.test(
              p,
            ),
          ) ||
          /\bfetch\s*\(/.test(text)
        ) {
          users.push(rel(file));
        }
      }
      expect(users).toEqual([
        'modules/supplier-sync/connectors/supplier-http.ts',
      ]);
    });

    it('reads no environment switch for hosts, TLS or private addresses', () => {
      for (const file of PHASE1_SOURCES) {
        const text = code(file);
        const env = [...text.matchAll(/process\.env\.([A-Z0-9_]+)/g)].map(
          (m) => m[1],
        );
        // The only read: refusing to run when TLS checks were switched off.
        expect([
          rel(file),
          env.filter((e) => e !== 'NODE_TLS_REJECT_UNAUTHORIZED'),
        ]).toEqual([rel(file), []]);
        expect([rel(file), /rejectUnauthorized:\s*false/.test(text)]).toEqual([
          rel(file),
          false,
        ]);
      }
    });
  });

  describe('S5: what phase 1 writes', () => {
    const texts = PHASE1_SOURCES.map((f) => [rel(f), code(f)] as const);

    it('uses only the six supplier delegates, plus reads of the store row and the app row', () => {
      const used = new Map<string, Set<string>>();
      for (const [, text] of texts) {
        for (const m of text.matchAll(
          /\b(?:prisma|tx|db|client)\s*\.\s*([a-zA-Z]+)\s*\.\s*([a-zA-Z]+)\s*\(/g,
        )) {
          if (!used.has(m[1])) used.set(m[1], new Set());
          used.get(m[1])!.add(m[2]);
        }
      }
      // Phase 2 added two reads of existing tables to the API-side services:
      // the platform category an import files products under (does it exist
      // and is it active), and the worker status row of the sync process.
      // Phase 4: the runs service reads the app's own STOCK schedule row
      // (its stale_after_h for the run snapshot).
      expect([...used.keys()].sort()).toEqual(
        [
          ...SUPPLIER_DELEGATES,
          'category',
          'opsJobTick',
          'store',
          'storeApp',
          'supplierSyncSchedule',
        ].sort(),
      );
      expect([...used.get('supplierSyncSchedule')!]).toEqual(['findFirst']);
      expect([...used.get('category')!]).toEqual(['findUnique']);
      expect([...used.get('opsJobTick')!]).toEqual(['aggregate']);
      expect([...used.get('store')!]).toEqual(['findUnique']);
      // The runner's own "is the app still on" check: one read, no write.
      expect([...used.get('storeApp')!]).toEqual(['findUnique']);
    });

    it('names only supplier tables in raw SQL', () => {
      const tables = new Set<string>();
      let statements = 0;
      for (const [, text] of texts) {
        for (const m of text.matchAll(
          /\$(?:executeRaw|queryRaw)(?:Unsafe)?\s*(?:<[^>]*>)?\s*`([^`]*)`/g,
        )) {
          statements += 1;
          for (const t of m[1].matchAll(/"([A-Z][A-Za-z]+)"/g))
            tables.add(t[1]);
        }
        expect(text).not.toMatch(/\$(?:executeRaw|queryRaw)Unsafe/);
      }
      expect(statements).toBeGreaterThanOrEqual(3);
      expect([...tables].sort()).toEqual([
        'SupplierCategoryMap',
        'SupplierModel',
        'SupplierVariant',
      ]);
    });

    it('never names a product, order or price column of the shop', () => {
      for (const [file, text] of texts) {
        const hit = text.match(
          /\bcost_price\b|\bproductVariant\b|\bProductVariant\b|\bcreatorCategory\b|\bproductImage\b|\borderItem\b/,
        );
        expect([file, hit?.[0] ?? null]).toEqual([file, null]);
        // A bare `sku:` key next to a database client would be a shop column
        // (the ledger column is `supplier_sku`). Connector files hold no client.
        if (/\b(prisma|tx)\./.test(text)) {
          expect([file, /(?<![_a-zA-Z.])sku\s*:\s/.test(text)]).toEqual([
            file,
            false,
          ]);
        }
      }
    });

    it('reads the encrypted login in two places only', () => {
      const readers = texts
        .filter(([, text]) => /credentials_enc:\s*true/.test(text))
        .map(([file]) => file);
      expect(readers.sort()).toEqual([
        'modules/supplier-sync/connection/supplier-connection.service.ts',
        'modules/supplier-sync/runner/supplier-runner.ts',
      ]);
      expect(
        readFileSync(join(SRC, 'prisma', 'prisma.service.ts'), 'utf8'),
      ).toMatch(/supplierConnection:\s*\{\s*credentials_enc:\s*true\s*\}/);
    });

    it('never logs a request body, a credential or a header', () => {
      for (const [file, text] of texts) {
        for (const m of text.matchAll(
          /(?:logger|console)\.(?:log|warn|error|debug|verbose)\(([^;]*)\);/g,
        )) {
          expect([
            file,
            /creds|password|username|token|headers|body|dto\b/i.test(m[1]),
          ]).toEqual([file, false]);
        }
        expect([file, /console\.(log|warn|error|debug)\(/.test(text)]).toEqual([
          file,
          false,
        ]);
      }
    });
  });

  describe('the migration', () => {
    const dir = join(
      API_ROOT,
      'prisma',
      'migrations',
      '20261213120000_supplier_sync_ledger',
    );
    const sql = readFileSync(join(dir, 'migration.sql'), 'utf8').replace(
      /^\s*--.*$/gm,
      '',
    );

    it('creates the six supplier tables and nothing else', () => {
      const created = [...sql.matchAll(/CREATE TABLE "([^"]+)"/g)].map(
        (m) => m[1],
      );
      expect(created.sort()).toEqual([...SUPPLIER_TABLES].sort());
      // Statement starts only: `ON DELETE CASCADE` of a new foreign key is fine.
      expect(sql).not.toMatch(
        /^\s*(DROP|TRUNCATE|UPDATE|DELETE|INSERT|CREATE TYPE|ALTER TYPE)\b/m,
      );
    });

    it('alters and indexes only its own tables and references none of the platform', () => {
      const touched = [
        ...sql.matchAll(/ALTER TABLE "([^"]+)"/g),
        ...sql.matchAll(/\bON "([^"]+)"\s*\(/g),
        ...sql.matchAll(/REFERENCES "([^"]+)"/g),
      ].map((m) => m[1]);
      expect(touched.length).toBeGreaterThan(10);
      expect(touched.filter((t) => !SUPPLIER_TABLES.includes(t))).toEqual([]);
    });

    it('allows one active run per connection and does not wait long for a lock', () => {
      expect(sql).toMatch(
        /CREATE UNIQUE INDEX "SupplierSyncRun_one_active_per_connection"[\s\S]*?WHERE "status" IN \('QUEUED',\s*'RUNNING'\)/,
      );
      expect(sql).toMatch(/SET lock_timeout = '5s'/);
    });

    it('matches the schema: no supplier column on an existing model, no relation into the platform', () => {
      const schema = readFileSync(
        join(API_ROOT, 'prisma', 'schema.prisma'),
        'utf8',
      );
      const models = [...schema.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)];
      const supplier = models.filter((m) => SUPPLIER_TABLES.includes(m[1]));
      expect(supplier).toHaveLength(6);
      // The seventh table of the app (phase 2, its own migration): the rule
      // collections, related to the connection only. It is judged with the
      // others in supplier-sync.apply.isolation.spec.ts.
      // The eighth and ninth (phase 3, their own migration): the price rule
      // sets and the pending prices, related to the connection only. They
      // are judged in pricing/supplier-sync.prices.isolation.spec.ts.
      const APP_TABLES = [
        ...SUPPLIER_TABLES,
        'SupplierAutoCollection',
        'SupplierPriceRuleSet',
        'SupplierPendingPrice',
        // Phase 4 (own migration): the run schedules. Phase 5 (own
        // migration): the media sources and the shared blobs. Related to
        // the connection only; judged in their own isolation specs.
        'SupplierSyncSchedule',
        'SupplierMediaSource',
        'SupplierMediaBlob',
      ];
      const known = new Set(models.map((m) => m[1]));
      for (const [, name, body] of supplier) {
        for (const line of body.split('\n')) {
          const type = /^\s+\w+\s+(\w+)/.exec(line)?.[1];
          if (type && known.has(type)) {
            expect([name, APP_TABLES.includes(type)]).toEqual([name, true]);
          }
        }
      }
      for (const [, name, body] of models) {
        if (APP_TABLES.includes(name) || name === 'SupplierListing') continue;
        const hit = SUPPLIER_TABLES.find((t) =>
          new RegExp(`\\b${t}\\b`).test(body),
        );
        expect([name, hit ?? null]).toEqual([name, null]);
      }
    });
  });

  describe('phase 7: the public storefront reads', () => {
    const texts = STOREFRONT_SOURCES.map((f) => [rel(f), code(f)] as const);

    it('are these five files', () => {
      expect(STOREFRONT_SOURCES.map(rel).sort()).toEqual([
        'modules/supplier-sync/storefront/supplier-available.guard.ts',
        'modules/supplier-sync/storefront/supplier-facts.service.ts',
        'modules/supplier-sync/storefront/supplier-go.service.ts',
        'modules/supplier-sync/storefront/supplier-storefront.controller.ts',
        'modules/supplier-sync/storefront/supplier-storefront.views.ts',
      ]);
    });

    it('only the module file imports them, and only the module registers them', () => {
      const importers = walk(SRC)
        .filter((f) => !inStorefront(f) && !isTestFile(f))
        .filter((f) => importsOf(f).local.some(inStorefront))
        .map(rel);
      expect(importers).toEqual([
        'modules/supplier-sync/supplier-sync.module.ts',
      ]);
      // No order, payment, cart or storefront file names them either.
      for (const name of ['orders', 'payments', 'storefront', 'cart']) {
        const dir = join(SRC, 'modules', name);
        if (!existsSync(dir)) continue;
        for (const file of walk(dir).filter((f) => !isTestFile(f))) {
          expect([
            rel(file),
            /supplier-(go|facts|storefront|available)|Supplier(Go|Facts|Storefront)/.test(
              code(file),
            ),
          ]).toEqual([rel(file), false]);
        }
      }
    });

    it('import only the database service, the app state service and the app key', () => {
      const outside = new Set<string>();
      const packages = new Set<string>();
      for (const file of STOREFRONT_SOURCES) {
        const found = importsOf(file);
        for (const i of found.local) if (!inStorefront(i)) outside.add(rel(i));
        for (const p of found.packages) packages.add(p);
      }
      // Phase 4 (PHASE4-DESIGN 3.7): the stock block of the facts answer is
      // built by stock/stock-facts.ts (known / incoming flags only, never a
      // quantity on hand); its row types come from stock/stock.types.ts.
      expect([...outside].sort()).toEqual([
        'modules/store-apps/store-apps.service.ts',
        'modules/supplier-sync/stock/stock-facts.ts',
        'modules/supplier-sync/stock/stock.types.ts',
        'modules/supplier-sync/supplier-sync.constants.ts',
        'prisma/prisma.service.ts',
      ]);
      expect([...packages].sort()).toEqual([
        '@nestjs/common',
        '@nestjs/throttler',
        '@prisma/client',
      ]);
    });

    it('read only: every database call is a find, no raw SQL, no transaction', () => {
      const calls = new Set<string>();
      for (const [file, text] of texts) {
        for (const m of text.matchAll(
          /\bprisma\s*\.\s*([a-zA-Z$]+)\s*\.\s*([a-zA-Z]+)\s*\(/g,
        )) {
          calls.add(`${m[1]}.${m[2]}`);
        }
        expect([
          file,
          /\$(executeRaw|queryRaw|transaction)|\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\s*\(/.test(
            text,
          ),
        ]).toEqual([file, false]);
      }
      expect([...calls].sort()).toEqual([
        'product.findFirst',
        'product.findMany',
        'productVariant.findFirst',
        'store.findUnique',
        'supplierConnection.findFirst',
        'supplierConnection.findMany',
        'supplierModel.findFirst',
        'supplierModel.findMany',
        // Phase 4: the STOCK schedule row (last success, publish switch).
        'supplierSyncSchedule.findFirst',
        'supplierVariant.findFirst',
        'supplierVariant.findMany',
      ]);
    });

    it('never selects a cost, a price, a stock number or the login', () => {
      for (const [file, text] of texts) {
        // Phase 4: the word "stock" is allowed for the stock block, but no
        // stock column is named here: the ledger columns come only from
        // FACTS_STOCK_LEDGER_SELECT and are reduced to flags in
        // stock/stock-facts.ts (checked below).
        const hit = text.match(
          /credentials|\bcost\w*|\bprice\w*|\bstock_\w+|stock_?qty|password|username/i,
        );
        expect([file, hit?.[0] ?? null]).toEqual([file, null]);
      }
      // The stock block holds per variant only `known` and, when the owner
      // allows it, the next incoming delivery; never the quantity on hand.
      const facts = code(join(HERE, 'stock', 'stock-facts.ts'));
      const variant = /interface SupplierFactsStockVariant \{([\s\S]*?)\}/.exec(
        code(join(HERE, 'stock', 'stock.types.ts')),
      )?.[1];
      expect(variant).toBeDefined();
      expect(variant).not.toMatch(/stock_qty|on_hand|quantity|warehouse/);
      expect(variant).toMatch(
        /^\s*known: boolean;\s*incoming\?: \{ date: string; qty: number $/,
      );
      expect(facts).not.toMatch(/\bentry\.\w*\s*=\s*row\.stock_qty/);
    });

    it('answer GET only, without a login, behind the neutral guard and a limit', () => {
      const controller = code(
        join(HERE, 'storefront', 'supplier-storefront.controller.ts'),
      );
      expect(controller).not.toMatch(/@(Post|Put|Patch|Delete|All)\(/);
      expect(controller).not.toMatch(/JwtAuthGuard|RolesGuard|RequireApp/);
      expect(controller.match(/@Get\(/g)).toHaveLength(2);
      expect(controller.match(/@Throttle\(/g)).toHaveLength(2);
      expect(controller).toMatch(/@UseGuards\(SupplierSyncAvailableGuard\)/);
    });

    it('make no outgoing call, read no environment value and set no timer', () => {
      for (const [file, text] of texts) {
        expect([
          file,
          /\bfetch\s*\(|axios|node:https?|process\.env|setInterval|setTimeout/.test(
            text,
          ),
        ]).toEqual([file, false]);
      }
    });

    it('the runner process does not load them', () => {
      const runner = graph(join(HERE, 'runner', 'supplier-runner.main.ts'));
      expect([...runner].filter(inStorefront)).toEqual([]);
    });
  });
});
