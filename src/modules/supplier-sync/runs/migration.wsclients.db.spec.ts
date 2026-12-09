/*
 * The migration of the WSCLIENTS connector on a real database
 * (plans/namez-business/WSCLIENTS-CONNECTOR-DESIGN.md): exactly six
 * nullable columns on the app's own ledger tables and two indexes, no
 * change to any shop table, and a rollback that removes exactly that.
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database (see listing-index/testing/loadtest-db.mockspec.ts), with the
 * migrations applied. Run with --runInBand. The rollback is executed inside
 * a transaction that is rolled back, so the database is left as it was.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import type { PrismaClient } from '@prisma/client';
import {
  listingDbSpecsEnabled,
  openGuardedPrisma,
} from '../listing-index/testing/loadtest-db.mockspec';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(120_000);

const MIGRATION = join(
  __dirname,
  '../../../../prisma/migrations/20261215120000_supplier_sync_wsclients/migration.sql',
);

/** table -> column -> [data type, length or precision]. */
const NEW_COLUMNS: Record<string, Record<string, string>> = {
  SupplierModel: {
    model_id: 'character varying(32)',
    sibling_key: 'character varying(64)',
  },
  SupplierVariant: {
    price_base_amount: 'numeric(12,4)',
    price_detail: 'jsonb',
  },
  SupplierCategoryMap: {
    brand: 'character varying(16)',
    sort_order: 'integer',
  },
};
const NEW_INDEXES = [
  'SupplierModel_connection_id_model_id_idx',
  'SupplierModel_connection_id_sibling_key_idx',
];
const LEDGER_TABLES = Object.keys(NEW_COLUMNS);

/** The statements of the "Rollback" block in the migration's header. */
function rollbackStatements(sql: string): string[] {
  const lines = sql.replace(/\r\n/g, '\n').split('\n');
  const start = lines.findIndex((l) => /^-- Rollback\b/.test(l));
  if (start < 0) return [];
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.startsWith('--')) break;
    body.push(line.replace(/^--\s?/, ''));
  }
  return body
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => /^(DROP|ALTER)\b/.test(s));
}

interface ColumnRow {
  table_name: string;
  column_name: string;
  type: string;
  is_nullable: string;
  column_default: string | null;
}

class RolledBack extends Error {}

describeDb('migration 20261215120000_supplier_sync_wsclients', () => {
  let prisma: PrismaClient;
  const sql = readFileSync(MIGRATION, 'utf8');

  type Reader = Pick<PrismaClient, '$queryRawUnsafe'>;

  const columns = (db: Reader, names: string[]) =>
    db.$queryRawUnsafe<ColumnRow[]>(
      `SELECT c.relname AS table_name, a.attname AS column_name,
              format_type(a.atttypid, a.atttypmod) AS type,
              CASE WHEN a.attnotnull THEN 'NO' ELSE 'YES' END AS is_nullable,
              pg_get_expr(d.adbin, d.adrelid) AS column_default
         FROM pg_attribute a
         JOIN pg_class c ON c.oid = a.attrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE n.nspname = current_schema()
          AND c.relname = ANY($1::text[])
          AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY c.relname, a.attnum`,
      names,
    );

  const indexes = (db: Reader) =>
    db.$queryRawUnsafe<{ indexname: string; indexdef: string }[]>(
      `SELECT indexname, indexdef FROM pg_indexes
        WHERE schemaname = current_schema() AND indexname = ANY($1::text[])`,
      NEW_INDEXES,
    );

  beforeAll(async () => {
    ({ prisma } = await openGuardedPrisma());
  });
  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it('is additive: only ADD COLUMN and CREATE INDEX on the ledger tables, with a lock timeout', () => {
    const body = sql
      .replace(/\r\n/g, '\n')
      .split('\n')
      .filter((l) => !l.startsWith('--'))
      .join('\n');
    expect(body).toMatch(/^SET lock_timeout = '5s';/m);
    const statements = body
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
    expect(statements).toHaveLength(6);
    for (const statement of statements.slice(1)) {
      expect(statement).toMatch(
        /^(ALTER TABLE "Supplier(Model|Variant|CategoryMap)" ADD COLUMN|CREATE INDEX "SupplierModel_)/,
      );
      expect(statement).not.toMatch(
        /\b(DROP|DELETE|UPDATE|TRUNCATE|NOT NULL|DEFAULT|REFERENCES|RENAME)\b/i,
      );
    }
    expect(body.match(/ADD COLUMN/g)).toHaveLength(6);
    expect(body.match(/CREATE INDEX/g)).toHaveLength(2);
  });

  it('added exactly six nullable columns without a default', async () => {
    const found = (await columns(prisma, LEDGER_TABLES)).filter(
      (c) => c.column_name in (NEW_COLUMNS[c.table_name] ?? {}),
    );
    expect(found).toHaveLength(6);
    for (const column of found) {
      expect([column.table_name, column.column_name, column.type]).toEqual([
        column.table_name,
        column.column_name,
        NEW_COLUMNS[column.table_name][column.column_name],
      ]);
      expect(column.is_nullable).toBe('YES');
      expect(column.column_default).toBeNull();
    }
  });

  it('added the two indexes, both plain and on the connection first', async () => {
    const found = await indexes(prisma);
    expect(found.map((i) => i.indexname).sort()).toEqual(NEW_INDEXES);
    for (const index of found) {
      expect(index.indexdef).not.toMatch(/UNIQUE/);
      expect(index.indexdef).toMatch(
        /ON .*"SupplierModel" USING btree \(connection_id, (model_id|sibling_key)\)/,
      );
    }
  });

  it('touched no shop table and added no foreign key', async () => {
    const shop = await columns(prisma, [
      'Product',
      'ProductVariant',
      'Store',
      'CreatorCategory',
      'Order',
      'OrderItem',
    ]);
    const names = new Set(Object.values(NEW_COLUMNS).flatMap(Object.keys));
    // `brand` and `sort_order` are common names: only the supplier-only
    // ones are looked for in the shop tables.
    names.delete('brand');
    names.delete('sort_order');
    expect(shop.filter((c) => names.has(c.column_name))).toEqual([]);
    const fks = await prisma.$queryRawUnsafe<{ n: bigint }[]>(
      `SELECT count(*) AS n FROM pg_constraint c
        WHERE c.contype = 'f'
          AND c.conrelid::regclass::text = ANY($1::text[])
          AND EXISTS (
            SELECT 1 FROM pg_attribute a
             WHERE a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
               AND a.attname = ANY($2::text[]))`,
      LEDGER_TABLES.map((t) => `"${t}"`),
      [...Object.values(NEW_COLUMNS).flatMap(Object.keys)],
    );
    expect(Number(fks[0].n)).toBe(0);
  });

  it('the rollback in the header removes exactly the six columns and the two indexes', async () => {
    const rollback = rollbackStatements(sql);
    expect(rollback).toHaveLength(5);
    expect(rollback.filter((s) => s.startsWith('DROP INDEX'))).toHaveLength(2);
    const before = await columns(prisma, LEDGER_TABLES);
    let after: ColumnRow[] = [];
    let left: { indexname: string }[] = [];
    await expect(
      prisma.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '5s'`);
          for (const statement of rollback) {
            await tx.$executeRawUnsafe(statement);
          }
          after = await columns(tx, LEDGER_TABLES);
          left = await indexes(tx);
          // Undo the rollback: the database is left as it was.
          throw new RolledBack();
        },
        { timeout: 60_000, maxWait: 15_000 },
      ),
    ).rejects.toBeInstanceOf(RolledBack);
    expect(left).toEqual([]);
    const key = (c: ColumnRow) => `${c.table_name}.${c.column_name}`;
    const removed = before
      .map(key)
      .filter((k) => !after.map(key).includes(k))
      .sort();
    expect(removed).toEqual(
      Object.entries(NEW_COLUMNS)
        .flatMap(([table, cols]) =>
          Object.keys(cols).map((c) => `${table}.${c}`),
        )
        .sort(),
    );
    // Nothing else changed, and the columns are back after the transaction.
    expect(after.map(key).filter((k) => !before.map(key).includes(k))).toEqual(
      [],
    );
    expect((await columns(prisma, LEDGER_TABLES)).map(key)).toEqual(
      before.map(key),
    );
    expect(await indexes(prisma)).toHaveLength(2);
  });
});

if (!listingDbSpecsEnabled()) {
  // The header's rollback is checked for its form without a database too.
  it('the migration header names a rollback of two indexes and six columns', () => {
    const rollback = rollbackStatements(readFileSync(MIGRATION, 'utf8'));
    expect(rollback).toHaveLength(5);
    expect(rollback.join('\n').match(/DROP INDEX IF EXISTS/g)).toHaveLength(2);
    expect(rollback.join('\n').match(/DROP COLUMN IF EXISTS/g)).toHaveLength(6);
    for (const statement of rollback) {
      expect(statement).toMatch(
        /^(DROP INDEX IF EXISTS "SupplierModel_|ALTER TABLE "Supplier(Model|Variant|CategoryMap)" DROP COLUMN IF EXISTS)/,
      );
    }
  });
}
