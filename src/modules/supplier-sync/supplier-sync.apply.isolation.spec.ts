import 'reflect-metadata';
import { SupplierAdminService } from './admin/supplier-admin.service';
import { SupplierMediaService } from './media/supplier-media.service';
import { SupplierScheduleService } from './schedule/supplier-schedule.service';
import { SupplierStockService } from './stock/supplier-stock.service';
import { SupplierTextSettingsService } from './translate/supplier-text-settings.service';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { Prisma } from '@prisma/client';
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
import { SupplierPricesService } from './pricing/supplier-prices.service';
import { SupplierRunsService } from './runs/supplier-runs.service';
import { SupplierSyncAvailableGuard } from './storefront/supplier-available.guard';
import { SupplierFactsService } from './storefront/supplier-facts.service';
import { SupplierGoService } from './storefront/supplier-go.service';
import { SupplierSyncModule } from './supplier-sync.module';
import { isPhase2 } from './testing/phase2-files.mockspec';

/*
 * Isolation of the import writer (plans/namez-business/PHASE2-DESIGN.md,
 * section 15 and test T-I1), checked on the source itself: which tables the
 * phase 2 files may name and how, what the live API loads, who may import
 * the executor and the writers, and what was edited outside the module.
 * Static on purpose: these checks fail in review, before anything runs.
 *
 * "Phase 2 files" are listed by `isPhase2` (testing/phase2-files.mockspec.ts);
 * the same predicate takes
 * them out of the phase 1 checks (supplier-sync.isolation.spec.ts), so a
 * file of this module is judged by exactly one of the two specs.
 */

const SRC = resolve(__dirname, '..', '..');
const HERE = __dirname;
const API_ROOT = resolve(SRC, '..');
const rel = (file: string) => relative(SRC, file).replace(/\\/g, '/');
const MODULE = 'modules/supplier-sync/';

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
function importsOf(file: string): string[] {
  const text = readFileSync(file, 'utf8');
  const local: string[] = [];
  const re =
    /(?:from\s+|import\s*\(\s*|require\s*\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm;
  for (const m of text.matchAll(re)) {
    if (!m[1].startsWith('.')) continue;
    const base = resolve(dirname(file), m[1]);
    const hit = [`${base}.ts`, join(base, 'index.ts')].find((p) =>
      existsSync(p),
    );
    if (hit) local.push(hit);
  }
  return local;
}

/** Every source file reachable from `entry` through relative imports. */
function graph(entry: string): Set<string> {
  const seen = new Set<string>();
  const todo = [entry];
  while (todo.length) {
    const file = todo.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    todo.push(...importsOf(file));
  }
  return seen;
}

const inModule = (f: string) => rel(f).startsWith(MODULE);
const PHASE2 = walk(HERE).filter((f) => isPhase2(rel(f).slice(MODULE.length)));
const PHASE2_SOURCES = PHASE2.filter((f) => !isTestFile(f));
const inPhase2 = (f: string) => PHASE2.includes(f);
const APPLY_SOURCES = PHASE2_SOURCES.filter((f) =>
  rel(f).startsWith(`${MODULE}apply/`),
);
/** Phase 2 files the live API loads: the two owner services and their DTOs. */
const OWNER_SOURCES = PHASE2_SOURCES.filter((f) =>
  /\/(models|categories|dto)\//.test(rel(f)),
);

/** Prisma delegate names (`product`, `supplierModel`, ...). */
const DELEGATES = Object.values(Prisma.ModelName).map(
  (name) => name.charAt(0).toLowerCase() + name.slice(1),
);
/** Methods of a Prisma delegate (a field named `store` has other methods). */
const DELEGATE_METHODS = [
  'findUnique',
  'findUniqueOrThrow',
  'findFirst',
  'findFirstOrThrow',
  'findMany',
  'count',
  'aggregate',
  'groupBy',
  'create',
  'createMany',
  'createManyAndReturn',
  'update',
  'updateMany',
  'upsert',
  'delete',
  'deleteMany',
];
const CALL_RE = new RegExp(
  `\\.\\s*(${DELEGATES.join('|')})\\s*\\.\\s*(${DELEGATE_METHODS.join('|')})\\s*\\(`,
  'g',
);

/** `delegate.method` of every database call in the files. */
function callsOf(files: string[]): string[] {
  const out = new Set<string>();
  for (const file of files) {
    for (const m of code(file).matchAll(CALL_RE)) out.add(`${m[1]}.${m[2]}`);
  }
  return [...out].sort();
}

const READ_METHODS = DELEGATE_METHODS.slice(0, 8);
const isRead = (call: string) => READ_METHODS.includes(call.split('.')[1]);

describe('supplier_sync import writer isolation (T-I1)', () => {
  it('has the files this spec reasons about', () => {
    const files = PHASE2_SOURCES.map(rel);
    for (const expected of [
      'apply/product-writer.ts',
      'apply/collection-writer.ts',
      'apply/shop-reader.ts',
      'apply/tx.ts',
      'apply/model-planner.ts',
      'runs/apply.executor.ts',
      'runs/apply-run.store.ts',
      'models/supplier-models.service.ts',
      'categories/supplier-categories.service.ts',
      'runner/job-tick.sink.ts',
    ]) {
      expect(files).toContain(`${MODULE}${expected}`);
    }
    expect(APPLY_SOURCES.length).toBeGreaterThanOrEqual(14);
  });

  describe('what the files under apply/ may touch (design 15.3)', () => {
    it('name only the allowed delegates', () => {
      const allowed = [
        'product',
        'productTranslation',
        'productVariant',
        'productImage',
        'creatorCategory',
        'creatorCategoryTranslation',
        'productCreatorCategory',
        'store',
        'storeLanguageConfig',
        'category',
      ];
      const used = new Set(
        callsOf(APPLY_SOURCES).map((call) => call.split('.')[0]),
      );
      const foreign = [...used].filter(
        (d) => !allowed.includes(d) && !d.startsWith('supplier'),
      );
      expect(foreign).toEqual([]);
    });

    it('make exactly these database calls', () => {
      // The whole list on purpose: a new call shows up here, in review.
      expect(callsOf(APPLY_SOURCES)).toEqual([
        'creatorCategory.create',
        'creatorCategory.findFirst',
        'creatorCategory.findMany',
        'creatorCategory.updateMany',
        'creatorCategoryTranslation.create',
        'creatorCategoryTranslation.upsert',
        'product.create',
        'product.findFirst',
        'product.findMany',
        'product.updateMany',
        'productCreatorCategory.createMany',
        'productCreatorCategory.deleteMany',
        'productCreatorCategory.findMany',
        'productImage.createMany',
        'productImage.deleteMany',
        'productImage.findMany',
        'productTranslation.create',
        'productTranslation.findMany',
        'productTranslation.updateMany',
        'productVariant.createMany',
        'productVariant.findMany',
        'productVariant.updateMany',
        'supplierAutoCollection.findMany',
        'supplierAutoCollection.upsert',
        'supplierCategoryMap.findMany',
        'supplierCategoryMap.updateMany',
        'supplierModel.findUnique',
        'supplierModel.updateMany',
        'supplierSyncRun.updateMany',
      ]);
    });

    it('never delete a product, a variant, a text or a collection', () => {
      const deletes = callsOf(PHASE2_SOURCES).filter((call) =>
        /\.(delete|deleteMany)$/.test(call),
      );
      // Links and images of ONE product (bounded by its id in the writer),
      // and the run's own issue rows.
      expect(deletes).toEqual([
        'productCreatorCategory.deleteMany',
        'productImage.deleteMany',
        'supplierSyncIssue.delete',
      ]);
      for (const file of PHASE2_SOURCES) {
        expect([
          rel(file),
          /\bTRUNCATE\b|\bLOCK\s+TABLE\b/i.test(code(file)),
        ]).toEqual([rel(file), false]);
      }
    });

    it('write a product row only by a single-row create or a bounded updateMany', () => {
      const writes = callsOf(PHASE2_SOURCES).filter(
        (call) =>
          !isRead(call) &&
          !call.startsWith('supplier') &&
          !/\.(delete|deleteMany)$/.test(call),
      );
      expect(writes).toEqual([
        'creatorCategory.create',
        'creatorCategory.updateMany',
        'creatorCategoryTranslation.create',
        'creatorCategoryTranslation.upsert',
        'opsJobTick.upsert',
        'product.create',
        'product.updateMany',
        'productCreatorCategory.createMany',
        'productImage.createMany',
        'productTranslation.create',
        'productTranslation.updateMany',
        'productVariant.createMany',
        'productVariant.updateMany',
      ]);
      // Shop rows are written under apply/ and nowhere else in phase 2. The
      // one other existing table written: the worker status row of the sync
      // process (design 15.3, last line), by the runner's tick sink.
      const outsideApply = PHASE2_SOURCES.filter(
        (f) => !APPLY_SOURCES.includes(f),
      ).flatMap((f) =>
        callsOf([f])
          .filter((call) => !isRead(call) && !call.startsWith('supplier'))
          .map((call) => `${rel(f)} ${call}`),
      );
      expect(outsideApply).toEqual([
        `${MODULE}runner/job-tick.sink.ts opsJobTick.upsert`,
      ]);
      const sink = code(join(HERE, 'runner', 'job-tick.sink.ts'));
      expect(sink).toMatch(/if \(record\.job !== SYNC_JOB_NAME\) return;/);
    });

    it('every updateMany and deleteMany on a shop table is bounded by its owner', () => {
      // Products and collections by `creator_id`; rows of a product by its
      // `product_id`; names of a collection by `creator_category_id`.
      const BOUND: Record<string, RegExp> = {
        product: /\bcreator_id\b/,
        creatorCategory: /\bcreator_id\b/,
        productVariant: /\bproduct_id\b/,
        productTranslation: /\bproduct_id\b/,
        productImage: /\bproduct_id\b/,
        productCreatorCategory: /\bproduct_id\b/,
        creatorCategoryTranslation: /\bcreator_category_id\b/,
      };
      let checked = 0;
      for (const file of APPLY_SOURCES) {
        const text = code(file);
        for (const m of text.matchAll(
          /\.\s*([a-zA-Z]+)\s*\.\s*(updateMany|deleteMany)\s*\(\s*\{?\s*(where(?:\s*:\s*([a-zA-Z]+))?\s*[,:}])?/g,
        )) {
          const bound = BOUND[m[1]];
          if (!bound) continue;
          checked += 1;
          const at = m.index ?? 0;
          // An inline `where: { ... }`, or the object a named filter starts as.
          const name = m[4] ?? (m[3] && !m[3].includes(':') ? 'where' : null);
          let where = text.slice(at, at + 260);
          if (name) {
            const def = text.lastIndexOf(`const ${name}`, at);
            expect([rel(file), m[1], name, def >= 0]).toEqual([
              rel(file),
              m[1],
              name,
              true,
            ]);
            where = text.slice(def, def + 260);
          }
          expect([rel(file), m[1], m[2], bound.test(where)]).toEqual([
            rel(file),
            m[1],
            m[2],
            true,
          ]);
        }
      }
      expect(checked).toBeGreaterThanOrEqual(8);
      expect(code(join(HERE, 'apply', 'tx.ts'))).toMatch(/assertOwned/);
    });
  });

  describe('raw SQL (design section 6)', () => {
    const withRaw = PHASE2_SOURCES.filter((f) =>
      /\$(executeRaw|queryRaw)|Prisma\.(sql|raw)\b/.test(code(f)),
    );

    it('is used in these files only, never in its unchecked form', () => {
      expect(withRaw.map(rel).sort()).toEqual([
        `${MODULE}apply/product-writer.ts`,
        `${MODULE}apply/tx.ts`,
        `${MODULE}categories/supplier-categories.service.ts`,
        `${MODULE}models/supplier-models.service.ts`,
      ]);
      for (const file of PHASE2_SOURCES) {
        expect([
          rel(file),
          /\$(executeRaw|queryRaw)Unsafe/.test(code(file)),
        ]).toEqual([rel(file), false]);
      }
    });

    it('names only the supplier tables', () => {
      const tables = new Set<string>();
      for (const file of withRaw) {
        // Every SQL template of the file: tagged raw calls and fragments.
        for (const m of code(file).matchAll(
          /(?:\$(?:executeRaw|queryRaw)(?:<[^`]*?>)?|Prisma\.sql|Prisma\.raw\()\s*`([^`]*)`/g,
        )) {
          for (const t of m[1].matchAll(/"([A-Z][A-Za-z]+)"/g)) {
            tables.add(t[1]);
          }
          expect([
            rel(file),
            /\b(DROP|ALTER|TRUNCATE|CREATE)\b/.test(m[1]),
          ]).toEqual([rel(file), false]);
        }
      }
      expect([...tables].sort()).toEqual([
        'SupplierModel',
        'SupplierSyncRun',
        'SupplierVariant',
      ]);
    });
  });

  describe('columns the import never writes and money it never reads', () => {
    it('no data object has the key sku, cost_price, compare_at_price, gtin or weight', () => {
      for (const file of PHASE2_SOURCES) {
        for (const line of code(file).split('\n')) {
          const hit = line.match(
            /(?<![_a-zA-Z.'"])(sku|cost_price|compare_at_price|gtin|weight)\s*:\s/,
          );
          if (!hit) continue;
          // The one allowed use: the writer's own list of LEDGER rows to
          // update (item code -> shop variant), a type and its three fills.
          const ledgerRow =
            rel(file) === `${MODULE}apply/product-writer.ts` &&
            /^\s*sku: (string;|v\.supplier_sku,)$/.test(line);
          expect([rel(file), line.trim(), ledgerRow]).toEqual([
            rel(file),
            line.trim(),
            true,
          ]);
        }
      }
    });

    it('names no cost or supplier price column at all', () => {
      for (const file of PHASE2_SOURCES) {
        const hit = code(file).match(
          /\bcost_price\b|\bcost_amount\b|\bprice_detail\b|\bprice_base_amount\b|\bean\b/,
        );
        expect([rel(file), hit?.[0] ?? null]).toEqual([rel(file), null]);
      }
    });

    it('never logs a row, a text, an amount or a login', () => {
      for (const file of PHASE2_SOURCES) {
        const text = code(file);
        for (const m of text.matchAll(
          /(?:logger|console)\.(?:log|warn|error|debug|verbose)\(([^;]*)\);/g,
        )) {
          expect([
            rel(file),
            /price|cost|amount|creds|password|username|token|raw\b|title|description/i.test(
              m[1],
            ),
          ]).toEqual([rel(file), false]);
        }
        expect([
          rel(file),
          /console\.(log|warn|error|debug|info)\(/.test(text),
        ]).toEqual([rel(file), false]);
      }
    });
  });

  describe('what the live API loads (design 15.3, section 6)', () => {
    const apiGraph = [...graph(join(HERE, 'supplier-sync.module.ts'))];

    it('SupplierSyncModule provides no executor, planner or writer', () => {
      expect(Reflect.getMetadata('providers', SupplierSyncModule)).toEqual([
        ConnectorRegistry,
        SupplierConnectionService,
        SupplierRunsService,
        SupplierModelsService,
        SupplierCategoriesService,
        SupplierSyncAvailableGuard,
        SupplierGoService,
        SupplierFactsService,
        // Phase 3 (sale prices): the owner service of the price screen, the
        // stores of the app's own price tables and two readers. No price
        // writer, no resolver, no executor
        // (pricing/supplier-sync.prices.isolation.spec.ts).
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
    });

    it('loads of phase 2 only the owner services, the DTOs and the contract files', () => {
      expect(apiGraph.filter(inPhase2).map(rel).sort()).toEqual([
        `${MODULE}apply/apply.constants.ts`,
        `${MODULE}apply/apply.types.ts`,
        `${MODULE}categories/supplier-categories.service.ts`,
        `${MODULE}dto/categories.dto.ts`,
        `${MODULE}dto/models.dto.ts`,
        `${MODULE}models/supplier-models.service.ts`,
      ]);
      const files = apiGraph.map(rel);
      for (const forbidden of [
        'runs/apply.executor.ts',
        'runs/apply-run.store.ts',
        'runs/dry-run.executor.ts',
        'apply/product-writer.ts',
        'apply/collection-writer.ts',
        'apply/shop-reader.ts',
        'apply/tx.ts',
        'apply/model-planner.ts',
        'runner/supplier-runner.ts',
        'runner/supplier-runner.module.ts',
        'runner/supplier-runner.main.ts',
        'runner/job-tick.sink.ts',
      ]) {
        expect(files).not.toContain(`${MODULE}${forbidden}`);
      }
    });

    it('the two contract files it loads hold no database call and no Nest provider', () => {
      for (const name of ['apply.types.ts', 'apply.constants.ts']) {
        const file = join(HERE, 'apply', name);
        expect(callsOf([file])).toEqual([]);
        expect(code(file)).not.toMatch(/@Injectable|\$executeRaw|\$queryRaw/);
      }
    });

    it('the owner services only read shop tables', () => {
      const calls = callsOf(OWNER_SOURCES);
      expect(calls.filter((c) => !c.startsWith('supplier'))).toEqual([
        'creatorCategory.findFirst',
        'creatorCategory.findMany',
        'product.findMany',
        'store.findUnique',
        'storeLanguageConfig.findUnique',
      ]);
      // Their writes: single rows of the app's own ledger tables.
      expect(calls.filter((c) => !isRead(c))).toEqual([
        'supplierCategoryMap.update',
        'supplierModel.update',
      ]);
    });

    it('no phase 2 file creates a timer, a schedule or work at load, except the loop wait of the runner', () => {
      for (const file of PHASE2_SOURCES) {
        const text = code(file);
        expect([rel(file), /setInterval\s*\(/.test(text)]).toEqual([
          rel(file),
          false,
        ]);
        expect([
          rel(file),
          /onModuleInit|onApplicationBootstrap|@Cron\(|@Interval\(|@Timeout\(|@nestjs\/schedule|child_process|worker_threads/.test(
            text,
          ),
        ]).toEqual([rel(file), false]);
      }
      const timers = PHASE2_SOURCES.filter((f) =>
        /setTimeout\s*\(/.test(code(f)),
      ).map(rel);
      // The pause between two model transactions and the retry wait.
      expect(timers).toEqual([`${MODULE}runs/apply.executor.ts`]);
      for (const file of [...apiGraph].filter(inPhase2)) {
        expect([rel(file), /setTimeout\s*\(/.test(code(file))]).toEqual([
          rel(file),
          false,
        ]);
      }
    });
  });

  describe('who may import the executor and the writers', () => {
    const importersOf = (target: string) =>
      walk(SRC)
        .filter((f) => !isTestFile(f))
        .filter((f) =>
          importsOf(f).some((i) => rel(i) === `${MODULE}${target}`),
        )
        .map(rel)
        .sort();

    it('only the runner imports the apply executor', () => {
      // Phases 4 and 5: the stock and media executors and their runner-only
      // ports read the apply executor's types (`import type`); all four are
      // loaded by the runner module only.
      expect(importersOf('runs/apply.executor.ts')).toEqual([
        `${MODULE}media/media-run-executor.ts`,
        `${MODULE}runner/supplier-runner.module.ts`,
        `${MODULE}runner/supplier-runner.ts`,
        `${MODULE}runs/media.executor.ts`,
        `${MODULE}stock/stock-run-executor.ts`,
        `${MODULE}stock/stock.executor.ts`,
      ]);
    });

    it('only the runner module binds the writers, the reader and the transaction', () => {
      for (const target of [
        'apply/product-writer.ts',
        'apply/collection-writer.ts',
        'apply/shop-reader.ts',
        'apply/tx.ts',
        'apply/no-price.resolver.ts',
        'runs/apply-run.store.ts',
      ]) {
        const importers = importersOf(target).filter(
          (f) => !f.startsWith(`${MODULE}apply/`),
        );
        // Phase 3: the price writer runs its one model transaction through
        // the import's own transaction runner, and the price run stores its
        // issues through the import's run store. Both are bound in the
        // runner module only; the stand-in resolver is bound nowhere now
        // (the runner binds the ledger resolver) and stays for specs.
        const EXPECTED: Record<string, string[]> = {
          // Phases 4 and 5: the stock and media shop writers run in the
          // import's transaction runner too (runner module only).
          'apply/tx.ts': [
            `${MODULE}media/media-writer.ts`,
            `${MODULE}pricing/price-writer.ts`,
            `${MODULE}runner/supplier-runner.module.ts`,
            `${MODULE}stock/stock-shop-writer.ts`,
          ],
          'apply/no-price.resolver.ts': [],
          'runs/apply-run.store.ts': [
            `${MODULE}runner/supplier-runner.module.ts`,
            `${MODULE}runs/apply.executor.ts`,
            // Phases 4 and 5: the media run store and the stock executor
            // read its fact helpers and public-flush marks.
            `${MODULE}runs/media-run.store.ts`,
            `${MODULE}runs/reprice-run.store.ts`,
            `${MODULE}stock/stock.executor.ts`,
          ],
        };
        expect([target, importers]).toEqual([
          target,
          EXPECTED[target] ?? [`${MODULE}runner/supplier-runner.module.ts`],
        ]);
      }
    });

    it('nothing outside the module imports a phase 2 file', () => {
      const importers = walk(SRC)
        .filter((f) => !inModule(f))
        .filter((f) => importsOf(f).some(inPhase2))
        .map(rel);
      expect(importers).toEqual([]);
    });

    it('phase 2 imports only this list from the rest of the platform (design 15.1)', () => {
      const outside = new Set<string>();
      for (const file of PHASE2_SOURCES) {
        for (const i of importsOf(file)) {
          if (!inModule(i)) outside.add(rel(i));
        }
      }
      expect([...outside].sort()).toEqual([
        'common/ops/job-log.ts',
        'common/ports/product-search.port.ts',
        'common/revalidation/revalidation.service.ts',
        'common/slug/wp-slug.ts',
        'modules/markets/fx.service.ts',
        'modules/markets/market-pricing.service.ts',
        'modules/markets/markets-context.service.ts',
        'modules/personalization/personalization-config.validator.ts',
        'modules/store-apps/store-apps.service.ts',
        'modules/storefront/product-list-facets.ts',
        'prisma/prisma.service.ts',
      ]);
    });

    it('never imports a service that writes products, collections, orders or mail', () => {
      for (const file of PHASE2_SOURCES) {
        for (const i of importsOf(file)) {
          expect([
            rel(file),
            /products\.service|creator-categories\.service|variants\.service|modules\/importer\/|storefront\.service|modules\/(orders|payments|cart|mail|uploads)\//.test(
              rel(i),
            ),
          ]).toEqual([rel(file), false]);
        }
      }
    });
  });

  describe('the sync process (design section 13)', () => {
    it('reads one environment switch: the worker flag, in the entry helpers', () => {
      const readers: string[] = [];
      for (const file of PHASE2_SOURCES) {
        if (/process\.env/.test(code(file))) readers.push(rel(file));
      }
      expect(readers).toEqual([]);
      const main = code(join(HERE, 'runner', 'supplier-runner.main.ts'));
      expect(main.match(/process\.env/g)).toHaveLength(1);
      expect(main).toMatch(/syncWorkerOn\(process\.env\)/);
      // The flag is asked before the Nest context exists.
      expect(main.indexOf('syncWorkerOn(process.env)')).toBeLessThan(
        main.indexOf('createApplicationContext'),
      );
      expect(main).not.toMatch(/NestFactory\.create\(|\.listen\(/);
    });

    it('is started by one npm script and by no other', () => {
      const pkg = JSON.parse(
        readFileSync(join(API_ROOT, 'package.json'), 'utf8'),
      ) as { scripts: Record<string, string> };
      expect(pkg.scripts['supplier:sync']).toBe(
        'node --max-old-space-size=768 dist/src/modules/supplier-sync/runner/supplier-runner.main.js --loop',
      );
      const others = Object.entries(pkg.scripts).filter(
        ([name, cmd]) =>
          // supplier:maintain (phase 4) is the same runner with --maintain,
          // pinned in supplier-sync.isolation.spec.ts.
          !['supplier:runner', 'supplier:sync', 'supplier:maintain'].includes(
            name,
          ) && /supplier-runner|supplier:(runner|sync)/.test(cmd),
      );
      expect(others).toEqual([]);
    });

    it('the API program has no worker flag for it: workers-env and app.module do not name it', () => {
      for (const name of ['common/ops/workers-env.ts', 'app.module.ts']) {
        const file = join(SRC, name);
        if (!existsSync(file)) continue;
        expect([
          name,
          /SUPPLIER_SYNC_WORKER|supplier_sync_worker|SupplierRunner|ApplyExecutor/.test(
            code(file),
          ),
        ]).toEqual([name, false]);
      }
    });
  });

  describe('the migration (design section 4)', () => {
    const SUPPLIER_TABLES = [
      'SupplierConnection',
      'SupplierSyncRun',
      'SupplierSyncIssue',
      'SupplierModel',
      'SupplierVariant',
      'SupplierCategoryMap',
      'SupplierAutoCollection',
    ];
    const sql = readFileSync(
      join(
        API_ROOT,
        'prisma',
        'migrations',
        '20261216120000_supplier_sync_apply',
        'migration.sql',
      ),
      'utf8',
    ).replace(/^\s*--.*$/gm, '');

    it('creates one table and alters, indexes and references only supplier tables', () => {
      expect(
        [...sql.matchAll(/CREATE TABLE "([^"]+)"/g)].map((m) => m[1]),
      ).toEqual(['SupplierAutoCollection']);
      const touched = [
        ...sql.matchAll(/ALTER TABLE "([^"]+)"/g),
        ...sql.matchAll(/\bON "([^"]+)"\s*\(/g),
        ...sql.matchAll(/REFERENCES "([^"]+)"/g),
      ].map((m) => m[1]);
      expect(touched.length).toBeGreaterThanOrEqual(7);
      expect(touched.filter((t) => !SUPPLIER_TABLES.includes(t))).toEqual([]);
      expect(sql).not.toMatch(
        /^\s*(DROP|TRUNCATE|UPDATE|DELETE|INSERT|CREATE TYPE|ALTER TYPE)\b/m,
      );
      expect(sql).toMatch(/SET lock_timeout = '5s'/);
    });

    it('is the newest supplier migration and comes after the connector move', () => {
      const names = readdirSync(join(API_ROOT, 'prisma', 'migrations'))
        .filter((n) => /supplier_sync/.test(n))
        .sort();
      expect(
        names.indexOf('20261216120000_supplier_sync_apply'),
      ).toBeGreaterThan(
        names.indexOf('20261215120000_supplier_sync_wsclients'),
      );
    });

    it('matches the schema: seven supplier models, no relation into the platform, no supplier column elsewhere', () => {
      const schema = readFileSync(
        join(API_ROOT, 'prisma', 'schema.prisma'),
        'utf8',
      );
      const models = [...schema.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)];
      const supplier = models.filter((m) => SUPPLIER_TABLES.includes(m[1]));
      expect(supplier).toHaveLength(7);
      // The two tables of phase 3 (their own migration, judged in
      // pricing/supplier-sync.prices.isolation.spec.ts): the connection
      // lists them, and they name the connection.
      const PRICE_TABLES = ['SupplierPriceRuleSet', 'SupplierPendingPrice'];
      // Phase 4: the run schedules; phase 5: the media sources and blobs.
      // Related to the connection only (their own migrations).
      const APP_TABLES = [
        ...SUPPLIER_TABLES,
        ...PRICE_TABLES,
        'SupplierSyncSchedule',
        'SupplierMediaSource',
        'SupplierMediaBlob',
      ];
      const known = new Set(models.map((m) => m[1]));
      for (const [, name, body] of supplier) {
        for (const line of body.split('\n')) {
          const type = /^\s+\w+\s+(\w+)/.exec(line)?.[1];
          if (type && known.has(type)) {
            expect([name, type, APP_TABLES.includes(type)]).toEqual([
              name,
              type,
              true,
            ]);
          }
        }
      }
      for (const [, name, body] of models) {
        if (APP_TABLES.includes(name) || name.startsWith('SupplierListing'))
          continue;
        const hit = SUPPLIER_TABLES.find((t) =>
          new RegExp(`\\b${t}\\b`).test(body),
        );
        expect([name, hit ?? null]).toEqual([name, null]);
      }
      // The ids of shop rows are plain columns: no @relation on them.
      const model = (n: string) => models.find((m) => m[1] === n)![2];
      expect(model('SupplierModel')).toMatch(/^\s+product_id\s+String\?\s*$/m);
      expect(model('SupplierVariant')).toMatch(
        /^\s+variant_id\s+String\?\s*$/m,
      );
      expect(model('SupplierCategoryMap')).toMatch(
        /^\s+creator_category_id\s+String\?\s*$/m,
      );
      expect(model('SupplierAutoCollection')).toMatch(
        /^\s+creator_category_id\s+String\?\s*$/m,
      );
    });
  });
});
