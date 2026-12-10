import { join } from 'node:path';
import {
  code,
  dataKeysOf,
  graph,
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
 * T-I1 of PHASE4-DESIGN (stock, schedules, failure mail, maintenance), on
 * the source itself:
 *   - files under stock/ name only productVariant (stock_quantity writes),
 *     product (reads) and the supplier delegates; raw SQL names only
 *     supplier tables;
 *   - files under maintenance/ delete only through supplier delegates;
 *   - no file of this module that the API program loads creates a timer or
 *     imports a runner-only file;
 *   - the mail files import no store sender.
 */

const ALL = walk(MODULE_ROOT);
const sources = (dir: string) =>
  ALL.filter((f) => inModule(f).startsWith(`${dir}/`) && !isTestFile(f));

const isSupplier = (delegate: string) => /^supplier[A-Z]/.test(delegate);
const isSupplierTable = (table: string) => /^Supplier[A-Z]/.test(table);

/** Files of the module that only the runner process may load. */
const RUNNER_ONLY = [
  /^runner\//,
  /^runs\/(dry-run|apply|reprice|media)\.executor\.ts$/,
  /^runs\/(apply|reprice|media)-run\.store\.ts$/,
  /^runs\/media-purge\.ts$/,
  /^stock\/(stock\.executor|stock-run-executor|stock-shop-writer|stock-ledger)\.ts$/,
  /^schedule\/(schedule-planner|outcome-recorder)\.ts$/,
  /^mail\/(runner-mail|sync-mail\.service)\.ts$/,
  /^maintenance\/supplier-maintenance\.ts$/,
  /^media\/(media-run-executor|media-writer|media-http|image-pipeline|media-store)\.ts$/,
];

describe('supplier_sync phase 4 isolation (T-I1)', () => {
  describe('stock/', () => {
    it('names only productVariant, product (read) and the supplier delegates', () => {
      for (const file of sources('stock')) {
        for (const call of prismaCalls(code(file))) {
          const [delegate, method] = call.split('.');
          const ok =
            isSupplier(delegate) ||
            (delegate === 'product' && /^find/.test(method)) ||
            (delegate === 'productVariant' &&
              /^(find\w*|update|updateMany)$/.test(method));
          expect([rel(file), call, ok]).toEqual([rel(file), call, true]);
        }
      }
    });

    it('writes only stock_quantity on a shop variant', () => {
      let writes = 0;
      for (const file of sources('stock')) {
        for (const keys of dataKeysOf(code(file), 'productVariant')) {
          writes += 1;
          expect([rel(file), keys]).toEqual([rel(file), ['stock_quantity']]);
        }
      }
      // The shop writer has exactly one variant write.
      expect(writes).toBe(1);
    });

    it('names only supplier tables in raw SQL', () => {
      for (const file of sources('stock')) {
        for (const table of rawSqlTables(code(file))) {
          expect([rel(file), table, isSupplierTable(table)]).toEqual([
            rel(file),
            table,
            true,
          ]);
        }
      }
    });
  });

  describe('maintenance/', () => {
    it('deletes and writes only through supplier delegates', () => {
      const deletes: string[] = [];
      for (const file of sources('maintenance')) {
        for (const call of prismaCalls(code(file))) {
          const [delegate, method] = call.split('.');
          if (/^(find|count|aggregate|groupBy)/.test(method)) continue;
          expect([rel(file), call, isSupplier(delegate)]).toEqual([
            rel(file),
            call,
            true,
          ]);
          if (/^delete/.test(method)) deletes.push(delegate);
        }
        expect(code(file)).not.toMatch(/\$executeRawUnsafe|\$queryRawUnsafe/);
        for (const table of rawSqlTables(code(file))) {
          expect([rel(file), table, isSupplierTable(table)]).toEqual([
            rel(file),
            table,
            true,
          ]);
        }
      }
      expect(deletes.length).toBeGreaterThan(0);
    });
  });

  describe('what the API program loads', () => {
    const api = [...graph(join(MODULE_ROOT, 'supplier-sync.module.ts'))].filter(
      (f) => f.startsWith(MODULE_ROOT),
    );

    it('loads the phase 4 services of the owner screens and the admin hold', () => {
      const names = api.map(inModule);
      for (const f of [
        'schedule/supplier-schedule.service.ts',
        'stock/supplier-stock.service.ts',
        'admin/supplier-admin.service.ts',
        'admin/supplier-sync.admin.controller.ts',
      ]) {
        expect(names).toContain(f);
      }
    });

    it('imports no runner-only file of this module', () => {
      const hits = api
        .map(inModule)
        .filter((f) => RUNNER_ONLY.some((re) => re.test(f)));
      expect(hits).toEqual([]);
    });

    it('creates no timer and schedules nothing', () => {
      for (const file of api) {
        expect([
          rel(file),
          /\bset(Interval|Immediate)\s*\(|@(Cron|Interval|Timeout)\s*\(|ScheduleModule/.test(
            code(file),
          ),
        ]).toEqual([rel(file), false]);
      }
    });
  });

  describe('the failure mail', () => {
    it('imports no store sender and sends from the platform only', () => {
      for (const file of sources('mail')) {
        for (const i of importsOf(file).local) {
          expect([rel(file), rel(i)]).not.toEqual([
            rel(file),
            'modules/mail/store-mail-provider.ts',
          ]);
        }
      }
      const port = code(join(MODULE_ROOT, 'mail', 'runner-mail.ts'));
      expect(port).toMatch(/platformSenderOnly:\s*true/);
      expect(port).not.toMatch(/StoreMailProvider|sendFromStore|storeSender/);
    });
  });
});
