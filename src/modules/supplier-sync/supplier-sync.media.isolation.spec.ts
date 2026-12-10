import 'reflect-metadata';
import { join } from 'node:path';
import { SupplierSyncModule } from './supplier-sync.module';
import {
  code,
  dataKeysOf,
  importsOf,
  inModule,
  isTestFile,
  MODULE_ROOT,
  prismaCalls,
  rawSqlTables,
  rel,
  walk,
} from './testing/static-scan.mockspec';

/*
 * T-I1 of PHASE5-DESIGN (supplier media), on the source itself:
 *   - files under media/ and runs/media* name only the allowed Prisma
 *     delegates: productImage, product (reads, and writes whose data object
 *     holds only `variant_option_config`), read-only store and
 *     quoteRequestLine, and the supplier delegates;
 *   - no raw SQL names an existing table of the platform;
 *   - no import of UploadsService, SafeFetcher, MediaImporter or the
 *     StorageModule class;
 *   - SupplierSyncModule provides no media executor, fetcher or writer;
 *   - the only storage folder literal is `presized`.
 */

const MEDIA_FILES = walk(MODULE_ROOT).filter(
  (f) =>
    !isTestFile(f) &&
    (/^media\//.test(inModule(f)) || /^runs\/media[-.]/.test(inModule(f))),
);

const isSupplier = (delegate: string) => /^supplier[A-Z]/.test(delegate);

describe('supplier_sync media isolation (T-I1)', () => {
  it('scans the media files', () => {
    expect(MEDIA_FILES.length).toBeGreaterThan(10);
  });

  it('names only the allowed Prisma delegates', () => {
    for (const file of MEDIA_FILES) {
      for (const call of prismaCalls(code(file))) {
        const [delegate, method] = call.split('.');
        const read = /^(find\w*|count|aggregate|groupBy)$/.test(method);
        const ok =
          isSupplier(delegate) ||
          delegate === 'productImage' ||
          delegate === 'product' ||
          (delegate === 'store' && read) ||
          (delegate === 'quoteRequestLine' && read);
        expect([rel(file), call, ok]).toEqual([rel(file), call, true]);
      }
    }
  });

  it('writes only variant_option_config on a product', () => {
    let writes = 0;
    for (const file of MEDIA_FILES) {
      for (const keys of dataKeysOf(code(file), 'product')) {
        writes += 1;
        expect([rel(file), keys]).toEqual([
          rel(file),
          ['variant_option_config'],
        ]);
      }
    }
    expect(writes).toBeGreaterThan(0);
  });

  it('names no table of the platform in raw SQL', () => {
    for (const file of MEDIA_FILES) {
      const text = code(file);
      expect(text).not.toMatch(/\$(executeRaw|queryRaw)Unsafe/);
      for (const table of rawSqlTables(text)) {
        expect([rel(file), table, /^Supplier[A-Z]/.test(table)]).toEqual([
          rel(file),
          table,
          true,
        ]);
      }
    }
  });

  it('imports none of the platform media services', () => {
    for (const file of MEDIA_FILES) {
      const text = code(file);
      expect([
        rel(file),
        /\b(UploadsService|SafeFetcher|MediaImporter|StorageModule)\b/.test(
          text,
        ),
      ]).toEqual([rel(file), false]);
      for (const i of importsOf(file).local) {
        expect([rel(file), rel(i)]).not.toEqual([
          rel(file),
          expect.stringMatching(
            /^modules\/(uploads|importer\/media\/(safe-fetcher|media-importer))|common\/uploads\/uploads\.service/,
          ),
        ]);
      }
    }
  });

  it('SupplierSyncModule provides no media executor, fetcher or writer', () => {
    const providers = Reflect.getMetadata(
      'providers',
      SupplierSyncModule,
    ) as unknown[];
    const names = providers.map((p) => {
      if (typeof p === 'function') return p.name;
      const o = p as { provide?: unknown; useClass?: { name?: string } };
      const token =
        typeof o.provide === 'function'
          ? (o.provide as { name: string }).name
          : String(o.provide);
      return `${token} <- ${o.useClass?.name ?? 'factory'}`;
    });
    for (const name of names) {
      expect(name).not.toMatch(
        /MediaRunExecutor|MediaExecutor|MediaFetcher|MediaHttp|MediaShopWriter|MediaWriter|ImagePipeline|MediaStore|MediaPurge/,
      );
    }
    expect(names).toContain('SupplierMediaService');
  });

  it('uses only the presized storage folder', () => {
    for (const file of MEDIA_FILES) {
      for (const m of code(file).matchAll(/['"`]\/?uploads\/([a-z0-9_-]+)/g)) {
        expect([rel(file), m[1]]).toEqual([rel(file), 'presized']);
      }
    }
    const keys = code(join(MODULE_ROOT, 'media', 'media.constants.ts'));
    expect(keys).toMatch(/MEDIA_KEY_ROOT\s*=\s*'uploads\/presized'/);
  });
});
