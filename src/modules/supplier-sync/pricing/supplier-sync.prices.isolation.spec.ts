import 'reflect-metadata';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { Prisma } from '@prisma/client';
import { PriceResolver } from '../apply/apply.types';
import { RepriceExecutor } from '../runs/reprice.executor';
import { RepriceRunStore } from '../runs/reprice-run.store';
import { SupplierSyncModule } from '../supplier-sync.module';
import { isPhase3 } from '../testing/phase3-files.mockspec';
import {
  LedgerPriceResolver,
  LedgerPriceWriter,
} from './ledger-price.resolver';
import { ModelPriceWriter } from './price-writer';
import {
  MarketPriceWriter,
  PriceLedgerWriter,
  PriceWriter,
  RepriceListingIndex,
} from './pricing.types';

/*
 * Isolation of the sale prices and the REPRICE run
 * (plans/namez-business/PHASE3-DESIGN.md, section 15, test T-I1), checked on
 * the source itself: which tables the phase 3 files may name and how, which
 * shop columns they may change, where the private columns may be named, what
 * the live API loads and what a log line or an issue may carry.
 * Static on purpose: these checks fail in review, before anything runs.
 *
 * "Phase 3 files" are listed by `isPhase3` (testing/phase3-files.mockspec.ts);
 * the same predicate takes them out of the phase 1 and phase 2 checks, so a
 * file of this module is judged by exactly one of the three specs.
 */

const HERE = resolve(__dirname, '..');
const SRC = resolve(HERE, '..', '..');
const rel = (file: string) => relative(HERE, file).replace(/\\/g, '/');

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

const ALL = walk(HERE);
const PHASE3 = ALL.filter((f) => isPhase3(rel(f)));
const SOURCES = PHASE3.filter((f) => !isTestFile(f));
const at = (path: string) => join(HERE, ...path.split('/'));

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
const READ_METHODS = DELEGATE_METHODS.slice(0, 8);
const isRead = (call: string) => READ_METHODS.includes(call.split('.')[1]);
const isOwn = (call: string) => call.startsWith('supplier');

/** `delegate.method` of every database call of one file. */
function callsOf(file: string): string[] {
  const out = new Set<string>();
  for (const m of code(file).matchAll(CALL_RE)) out.add(`${m[1]}.${m[2]}`);
  return [...out].sort();
}

/** The text of a call from its opening parenthesis to the matching one. */
function callText(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '(') depth += 1;
    else if (text[i] === ')') {
      depth -= 1;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  return text.slice(open);
}

/** The object literal that follows `data:` in a call, braces included. */
function dataLiteral(call: string): string | null {
  const m = /\bdata\s*:\s*\{/.exec(call);
  if (!m) return null;
  let depth = 0;
  const start = m.index + m[0].length - 1;
  for (let i = start; i < call.length; i += 1) {
    if (call[i] === '{') depth += 1;
    else if (call[i] === '}') {
      depth -= 1;
      if (depth === 0) return call.slice(start, i + 1);
    }
  }
  return null;
}

const PRIVATE_COLUMNS = [
  'price_base_amount',
  'sale_base_amount',
  'cost_amount',
  'price_detail',
  'base_amount',
];
const PRIVATE_RE = new RegExp(`\\b(${PRIVATE_COLUMNS.join('|')})\\b`);

describe('supplier_sync sale prices isolation (T-I1)', () => {
  it('has the files this spec reasons about', () => {
    const files = SOURCES.map(rel);
    for (const expected of [
      'pricing/price-planner.ts',
      'pricing/price-writer.ts',
      'pricing/ledger-price.resolver.ts',
      'pricing/shop-price.reader.ts',
      'pricing/rule-set.store.ts',
      'pricing/pending.store.ts',
      'pricing/store-currency.reader.ts',
      'pricing/supplier-prices.service.ts',
      'pricing/supplier-prices.controller.ts',
      'runs/reprice.executor.ts',
      'runs/reprice-run.store.ts',
      'runs/reprice-report.ts',
      'dto/prices.dto.ts',
    ]) {
      expect(files).toContain(expected);
    }
    expect(SOURCES.length).toBeGreaterThanOrEqual(20);
  });

  describe('which tables the files may touch (design 15)', () => {
    it('name only the allowed delegates', () => {
      // `platformConfig` is read for the platform's default currency only
      // (the store's own currency falls back to it), next to `store`.
      const allowed = [
        'product',
        'productVariant',
        'store',
        'storeApp',
        'platformConfig',
      ];
      const used = new Set(
        SOURCES.flatMap(callsOf).map((call) => call.split('.')[0]),
      );
      const foreign = [...used].filter(
        (d) => !allowed.includes(d) && !d.startsWith('supplier'),
      );
      expect(foreign).toEqual([]);
    });

    it('make exactly these database calls, file by file', () => {
      // The whole list on purpose: a new call shows up here, in review.
      const byFile: Record<string, string[]> = {};
      for (const file of SOURCES) {
        const calls = callsOf(file);
        if (calls.length) byFile[rel(file)] = calls;
      }
      expect(byFile).toEqual({
        'pricing/ledger-price.resolver.ts': [
          'platformConfig.findFirst',
          'product.findMany',
          // Read only: variants the sync switched off that may come back.
          'productVariant.findMany',
          'store.findUnique',
          'supplierConnection.findFirst',
          'supplierModel.count',
          'supplierModel.findMany',
          'supplierPendingPrice.findMany',
          'supplierPriceRuleSet.findFirst',
          'supplierSyncRun.findMany',
          'supplierVariant.findMany',
        ],
        'pricing/pending.store.ts': [
          'supplierPendingPrice.count',
          'supplierPendingPrice.findMany',
          'supplierPendingPrice.groupBy',
          'supplierPendingPrice.updateMany',
        ],
        'pricing/price-writer.ts': [
          'product.findFirst',
          'product.updateMany',
          'productVariant.updateMany',
          'supplierModel.findMany',
          'supplierModel.findUnique',
          'supplierModel.updateMany',
        ],
        'pricing/rule-set.store.ts': [
          'supplierPriceRuleSet.create',
          'supplierPriceRuleSet.findFirst',
          'supplierPriceRuleSet.findMany',
          'supplierPriceRuleSet.findUnique',
          'supplierPriceRuleSet.findUniqueOrThrow',
          'supplierPriceRuleSet.updateMany',
          'supplierSyncRun.updateMany',
          'supplierVariant.groupBy',
        ],
        'pricing/shop-price.reader.ts': [
          'product.findMany',
          'productVariant.findMany',
        ],
        'pricing/store-currency.reader.ts': [
          'platformConfig.findFirst',
          'store.findUnique',
        ],
        'pricing/supplier-prices.service.ts': [
          'product.findFirst',
          'productVariant.findMany',
          'supplierModel.findFirst',
          'supplierModel.updateMany',
          'supplierSyncRun.count',
        ],
        'runs/reprice-run.store.ts': [
          'platformConfig.findFirst',
          'store.findUnique',
          'storeApp.findUnique',
          'supplierModel.findMany',
          'supplierPendingPrice.count',
          'supplierSyncRun.findMany',
          'supplierSyncRun.findUnique',
          'supplierSyncRun.updateMany',
          'supplierVariant.groupBy',
        ],
      });
    });

    it('write to a table of the shop in one file only, with two calls', () => {
      const writes: string[] = [];
      for (const file of SOURCES) {
        for (const call of callsOf(file)) {
          if (!isOwn(call) && !isRead(call))
            writes.push(`${rel(file)} ${call}`);
        }
      }
      expect(writes).toEqual([
        'pricing/price-writer.ts product.updateMany',
        'pricing/price-writer.ts productVariant.updateMany',
      ]);
    });

    it('never create or delete a row of the shop, nor of a rule set', () => {
      const calls = SOURCES.flatMap(callsOf);
      const forbidden = calls.filter(
        (call) =>
          /\.(delete|deleteMany|upsert|createMany|createManyAndReturn)$/.test(
            call,
          ) ||
          (/\.create$/.test(call) && call !== 'supplierPriceRuleSet.create'),
      );
      expect(forbidden).toEqual([]);
    });
  });

  describe('which shop columns the price writer changes (design 7.3)', () => {
    const writer = code(at('pricing/price-writer.ts'));

    it('Product: only `base_price`, and `status` to DRAFT (the zero guard)', () => {
      // The update data is built field by field on one typed object.
      const calls = [...writer.matchAll(/\.product\s*\.\s*updateMany\s*\(/g)];
      expect(calls).toHaveLength(1);
      const call = callText(writer, calls[0].index + calls[0][0].length - 1);
      expect(/\bdata\s*,/.test(call) || /\bdata\s*\}/.test(call)).toBe(true);
      expect(dataLiteral(call)).toBeNull();
      // The object is declared once, typed, and filled between its
      // declaration and the one statement that stores it.
      const DECL = 'const data: Prisma.ProductUpdateManyMutationInput = {};';
      expect(writer.split(DECL)).toHaveLength(2);
      const from = writer.indexOf(DECL);
      const built = writer.slice(from + DECL.length, calls[0].index);
      expect(built.length).toBeLessThan(400);
      const assigned = [...built.matchAll(/\bdata\.(\w+)\s*=\s*([^;]+);/g)].map(
        (m) => `${m[1]} = ${m[2].trim()}`,
      );
      expect(assigned.sort()).toEqual([
        'base_price = set.base_price',
        "status = 'DRAFT'",
      ]);
      // Nothing else may reach the object: no bracket write, no assign.
      expect(/\bdata\s*\[/.test(built)).toBe(false);
      expect(/Object\.assign\s*\(\s*data\b/.test(built)).toBe(false);
      // The import alone publishes: the price writer never names PUBLISHED as a
      // value to store.
      expect(/status\s*[:=]\s*'PUBLISHED'\s*[;,]?\s*$/m.test(writer)).toBe(
        false,
      );
    });

    it('ProductVariant: only `price_adjustment` and `is_active`', () => {
      const calls = [
        ...writer.matchAll(/\.productVariant\s*\.\s*updateMany\s*\(/g),
      ];
      expect(calls.length).toBeGreaterThanOrEqual(3);
      const keys = new Set<string>();
      for (const c of calls) {
        const call = callText(writer, c.index + c[0].length - 1);
        const data = dataLiteral(call);
        // Every update names its data inline.
        expect(data).not.toBeNull();
        for (const m of data!.matchAll(/([A-Za-z_]\w*)\s*:/g)) keys.add(m[1]);
        expect(data).not.toContain('...');
        // And every one is bounded by the product the first statement proved.
        expect(call).toContain('product_id: productId');
      }
      expect([...keys].sort()).toEqual(['is_active', 'price_adjustment']);
    });

    it('no phase 3 source names a shop column the prices do not own', () => {
      // Columns a price run must leave alone (T-D1 proves it on rows).
      const untouched =
        /\b(cost_price|compare_at_price)\s*:\s*(?!true\b|false\b)/;
      const hits = SOURCES.filter((f) => untouched.test(code(f))).map(rel);
      expect(hits).toEqual([]);
    });
  });

  describe('raw SQL', () => {
    it('is used by two files only, never the unsafe form', () => {
      const users = SOURCES.filter((f) =>
        /\$(queryRaw|executeRaw)/.test(code(f)),
      ).map(rel);
      expect(users).toEqual([
        'pricing/ledger-price.resolver.ts',
        'pricing/price-writer.ts',
      ]);
      const unsafe = PHASE3.filter((f) =>
        /\$(queryRaw|executeRaw)Unsafe/.test(code(f)),
      )
        .filter((f) => !isTestFile(f))
        .map(rel);
      expect(unsafe).toEqual([]);
    });

    it("names only the app's own tables", () => {
      const models = new Set<string>(Object.values(Prisma.ModelName));
      const named: Record<string, string[]> = {};
      for (const file of SOURCES) {
        const text = code(file);
        if (!/\$(queryRaw|executeRaw)/.test(text)) continue;
        const tables = new Set<string>();
        for (const m of text.matchAll(/"([A-Z][A-Za-z0-9]*)"/g)) {
          if (models.has(m[1])) tables.add(m[1]);
        }
        named[rel(file)] = [...tables].sort();
      }
      expect(named).toEqual({
        'pricing/ledger-price.resolver.ts': [
          'SupplierPendingPrice',
          'SupplierVariant',
        ],
        'pricing/price-writer.ts': ['SupplierModel', 'SupplierSyncRun'],
      });
      // No statement of these files is DDL or a delete.
      for (const file of Object.keys(named)) {
        expect(
          /\b(DELETE\s+FROM|TRUNCATE|DROP\s+|ALTER\s+TABLE)\b/.test(
            code(at(file)),
          ),
        ).toBe(false);
      }
    });
  });

  describe('the private columns (design 3.4)', () => {
    it('are named by one source file: the ledger price resolver', () => {
      const naming = SOURCES.filter((f) => PRIVATE_RE.test(code(f))).map(rel);
      expect(naming).toEqual(['pricing/ledger-price.resolver.ts']);
    });

    it('are named by these test files only (fixtures and privacy assertions)', () => {
      const naming = PHASE3.filter(isTestFile)
        .filter((f) => PRIVATE_RE.test(code(f)))
        .map(rel)
        .sort();
      expect(naming).toEqual([
        // Feeds the resolver its ledger rows.
        'pricing/ledger-price.resolver.spec.ts',
        'pricing/publish-ready.spec.ts',
        // Asserts no payload, report or issue carries the name.
        'pricing/reprice.pilot.db.spec.ts',
        // This file.
        'pricing/supplier-sync.prices.isolation.spec.ts',
        // Asserts the columns exist and that a default read omits them.
        'runs/migration.prices.db.spec.ts',
        // Asserts a report never carries the name.
        'runs/reprice.executor.spec.ts',
        // The global omit list.
        'supplier-sync.prices.contracts.spec.ts',
        // The price fixture: the only writer of supplier amounts in tests.
        'testing/price-hand-table/price-fixture.spec.ts',
        'testing/price-seed.db.spec.ts',
        'testing/price-seed.mockspec.ts',
      ]);
    });

    it('the views and the DTOs of the price screen do not name a cost or a rule field of the ledger', () => {
      for (const file of [
        'pricing/supplier-prices.views.ts',
        'pricing/supplier-prices.controller.ts',
        'dto/prices.dto.ts',
      ]) {
        expect(PRIVATE_RE.test(code(at(file)))).toBe(false);
      }
    });
  });

  describe('what the live API loads', () => {
    const storefront = ALL.filter(
      (f) => rel(f).startsWith('storefront/') && !isTestFile(f),
    );

    it('no storefront file reaches a file of pricing/ or the REPRICE run', () => {
      expect(storefront.length).toBeGreaterThan(0);
      for (const file of storefront) {
        const reached = [...graph(file)]
          .filter((f) => f.startsWith(HERE))
          .map(rel)
          .filter(
            (f) => f.startsWith('pricing/') || f.startsWith('runs/reprice'),
          );
        expect({ file: rel(file), reached }).toEqual({
          file: rel(file),
          reached: [],
        });
      }
    });

    it('SupplierSyncModule provides no price writer, no price seam and no REPRICE executor', () => {
      const providers = (
        Reflect.getMetadata('providers', SupplierSyncModule) as unknown[]
      ).flatMap((p) => {
        if (typeof p === 'function') return [p];
        const custom = p as { provide?: unknown; useClass?: unknown };
        return [custom.provide, custom.useClass].filter(Boolean);
      });
      for (const forbidden of [
        PriceWriter,
        ModelPriceWriter,
        PriceLedgerWriter,
        LedgerPriceWriter,
        PriceResolver,
        LedgerPriceResolver,
        MarketPriceWriter,
        RepriceListingIndex,
        RepriceExecutor,
        RepriceRunStore,
      ]) {
        expect(providers).not.toContain(forbidden);
      }
    });

    it('the API module does not reach the price writer or the REPRICE executor', () => {
      const live = [...graph(at('supplier-sync.module.ts'))]
        .filter((f) => f.startsWith(HERE))
        .map(rel);
      expect(live).toContain('pricing/supplier-prices.service.ts');
      expect(live).not.toContain('pricing/price-writer.ts');
      expect(live).not.toContain('runs/reprice.executor.ts');
      expect(live).not.toContain('pricing/reprice-index.adapter.ts');
    });

    it('nothing outside the module imports a phase 3 file', () => {
      const outside = walk(SRC).filter(
        (f) => !f.startsWith(HERE) && !isTestFile(f),
      );
      const importers: string[] = [];
      for (const file of outside) {
        if (importsOf(file).some((f) => PHASE3.includes(f))) {
          importers.push(relative(SRC, file).replace(/\\/g, '/'));
        }
      }
      expect(importers).toEqual([]);
    });
  });

  describe('logs, issues and errors carry no amount (design 15)', () => {
    const WORD = /amount|price|cost|base/i;

    /** Every `${...}` of a text, and what it holds. */
    const holes = (text: string): string[] =>
      [...text.matchAll(/\$\{([^}]*)\}/g)].map((m) => m[1]);

    /** Calls of `name(` in a file, each as its whole text. */
    function calls(text: string, re: RegExp): string[] {
      return [...text.matchAll(re)].map((m) =>
        callText(text, m.index + m[0].length - 1),
      );
    }

    it('no log line interpolates a price, a cost or a base', () => {
      const bad: string[] = [];
      let seen = 0;
      for (const file of SOURCES) {
        const text = code(file);
        for (const call of calls(
          text,
          /\b(?:logger|console)\s*\.\s*(?:log|warn|error|debug|verbose|info)\s*\(/g,
        )) {
          seen += 1;
          if (holes(call).some((h) => WORD.test(h))) bad.push(rel(file));
          // A log line is a template or a literal, never a value passed on.
          if (/JSON\.stringify/.test(call)) bad.push(rel(file));
        }
      }
      expect(seen).toBeGreaterThan(0);
      expect(bad).toEqual([]);
    });

    it('no thrown error interpolates a price, a cost or a base', () => {
      const bad: string[] = [];
      for (const file of SOURCES) {
        const text = code(file);
        for (const call of calls(
          text,
          /\bnew\s+[A-Z]\w*(?:Error|Exception)\s*\(/g,
        )) {
          if (holes(call).some((h) => WORD.test(h))) bad.push(rel(file));
        }
      }
      expect(bad).toEqual([]);
    });

    it('a planner issue carries a code, a subject and a fixed word: no template at all', () => {
      const text = code(at('pricing/price-planner.ts'));
      const issues = calls(text, /(?<![\w.])issue\s*\(/g).filter(
        // The declaration of the helper itself is not a call.
        (c) => !/^\(\s*code\s*:/.test(c),
      );
      expect(issues.length).toBeGreaterThanOrEqual(6);
      for (const call of issues) {
        expect(call).not.toContain('`');
        // First argument: a code written out.
        expect(/^\(\s*'PRICE_[A-Z_]+'/.test(call)).toBe(true);
      }
    });

    it('the texts of the run report are fixed sentences', () => {
      // The executor maps an issue code to a sentence; none is a template.
      const text = code(at('runs/reprice.executor.ts'));
      const table = /PRICE_ZERO_UNPUBLISHED\s*:\s*\n?\s*'[^']+'/.exec(text);
      expect(table).not.toBeNull();
      const start = text.lastIndexOf('{', table!.index);
      const end = text.indexOf('};', table!.index);
      expect(start).toBeGreaterThan(-1);
      expect(text.slice(start, end)).not.toContain('${');
    });
  });
});
