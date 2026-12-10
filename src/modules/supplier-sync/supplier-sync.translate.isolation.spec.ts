import 'reflect-metadata';
import {
  code,
  importsOf,
  inModule,
  isTestFile,
  MODULE_ROOT,
  prismaCalls,
  rawSqlTables,
  rel,
  walk,
} from './testing/static-scan.mockspec';
import { SupplierSyncModule } from './supplier-sync.module';

/*
 * T-I1 of PHASE8-DESIGN, branch (a): translated texts from the supplier's
 * own languages, no machine translation. On the source itself:
 *   - files under translate/ name only the supplier delegates, read-only
 *     `store` and `storeLanguageConfig`, and never `product`,
 *     `productVariant`, `productTranslation` or `creatorCategory`;
 *   - no raw SQL names an existing table;
 *   - branch (a) has no provider folder and SupplierSyncModule provides no
 *     provider and no translate executor;
 *   - no file imports src/modules/translations;
 *   - no `fetch(` and no `process.env` under translate/.
 */

const FILES = walk(MODULE_ROOT).filter(
  (f) =>
    !isTestFile(f) &&
    (/^translate\//.test(inModule(f)) || /^runs\/translate/.test(inModule(f))),
);

describe('supplier_sync translate isolation (T-I1, branch a)', () => {
  it('scans the translate files', () => {
    expect(FILES.length).toBeGreaterThan(0);
  });

  it('names only the supplier delegates and two read-only platform reads', () => {
    for (const file of FILES) {
      for (const call of prismaCalls(code(file))) {
        const [delegate, method] = call.split('.');
        const read = /^(find\w*|count|aggregate|groupBy)$/.test(method);
        const ok =
          /^supplier[A-Z]/.test(delegate) ||
          ((delegate === 'store' || delegate === 'storeLanguageConfig') &&
            read);
        expect([rel(file), call, ok]).toEqual([rel(file), call, true]);
      }
      expect([
        rel(file),
        /\b(prisma|tx|db|client)\s*\.\s*(product|productVariant|productTranslation|creatorCategory)\b/.test(
          code(file),
        ),
      ]).toEqual([rel(file), false]);
    }
  });

  it('names no table of the platform in raw SQL', () => {
    for (const file of FILES) {
      for (const table of rawSqlTables(code(file))) {
        expect([rel(file), table, /^Supplier[A-Z]/.test(table)]).toEqual([
          rel(file),
          table,
          true,
        ]);
      }
    }
  });

  it('has no provider folder and the API module provides no translator', () => {
    expect(
      walk(MODULE_ROOT).filter((f) =>
        /^translate\/providers\//.test(inModule(f)),
      ),
    ).toEqual([]);
    const providers = Reflect.getMetadata(
      'providers',
      SupplierSyncModule,
    ) as unknown[];
    for (const p of providers) {
      const name =
        typeof p === 'function'
          ? p.name
          : String((p as { provide?: { name?: string } }).provide?.name);
      expect(name).not.toMatch(/Translat(or|eExecutor|ionProvider)/);
    }
  });

  it('imports nothing of the platform translations module, calls no host, reads no environment', () => {
    for (const file of FILES) {
      for (const i of importsOf(file).local) {
        expect(rel(i)).not.toMatch(/^modules\/translations\//);
      }
      const text = code(file);
      expect([rel(file), /\bfetch\s*\(|process\.env/.test(text)]).toEqual([
        rel(file),
        false,
      ]);
      expect(importsOf(file).packages).not.toContain('@anthropic-ai/sdk');
    }
  });
});
