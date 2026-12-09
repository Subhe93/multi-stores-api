/*
 * The migration of the import writer on a real database (plans/
 * namez-business/PHASE2-DESIGN.md, section 4 and test T-D10): exactly
 * twelve nullable columns without a default on the app's own ledger tables,
 * one index, and one new table whose only foreign key points at the app's
 * own connection table; no change to any shop table; and a rollback (the
 * SQL of the migration's header) that removes exactly that.
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database (see listing-index/testing/loadtest-db.mockspec.ts), with the
 * migrations applied (`prisma migrate deploy`). Run with --runInBand. The
 * rollback is executed inside a transaction that is rolled back, so the
 * database is left as it was.
 *
 * Without a database the form of the migration and of its rollback is still
 * checked (the two tests outside the guarded block).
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

const NAME = '20261216120000_supplier_sync_apply';
const MIGRATION = join(
  __dirname,
  `../../../../prisma/migrations/${NAME}/migration.sql`,
);

/** table -> column -> data type with length. */
const NEW_COLUMNS: Record<string, Record<string, string>> = {
  SupplierModel: {
    product_id: 'text',
    applied_hash: 'character varying(64)',
    applied: 'jsonb',
    locks: 'jsonb',
    applied_at: 'timestamp(3) without time zone',
    last_apply_run_id: 'text',
    last_apply_action: 'character varying(12)',
  },
  SupplierVariant: {
    variant_id: 'text',
    sync_deactivated: 'boolean',
  },
  SupplierCategoryMap: {
    creator_category_id: 'text',
    mode: 'character varying(8)',
    applied_hash: 'character varying(64)',
  },
};
const NEW_COLUMN_COUNT = 12;
const NEW_TABLE = 'SupplierAutoCollection';
const NEW_TABLE_COLUMNS: Record<string, [type: string, nullable: boolean]> = {
  id: ['text', false],
  connection_id: ['text', false],
  store_id: ['text', false],
  rule_key: ['character varying(64)', false],
  creator_category_id: ['text', true],
  applied_hash: ['character varying(64)', true],
  created_at: ['timestamp(3) without time zone', false],
  updated_at: ['timestamp(3) without time zone', false],
};
const NEW_INDEXES = [
  'SupplierAutoCollection_connection_id_rule_key_key',
  'SupplierAutoCollection_pkey',
  'SupplierModel_product_id_idx',
];
const LEDGER_TABLES = Object.keys(NEW_COLUMNS);
const SHOP_TABLES = [
  'Product',
  'ProductVariant',
  'ProductTranslation',
  'ProductImage',
  'ProductCreatorCategory',
  'CreatorCategory',
  'CreatorCategoryTranslation',
  'Store',
  'Order',
  'OrderItem',
];

const normalized = (sql: string) => sql.replace(/\r\n/g, '\n');

/** The statements of the migration, without its comments. */
function migrationStatements(sql: string): string[] {
  return normalized(sql)
    .split('\n')
    .filter((l) => !l.startsWith('--'))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** The statements of the "Rollback" block in the migration's header. */
function rollbackStatements(sql: string): string[] {
  const lines = normalized(sql).split('\n');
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
    .map((s) => s.trim().replace(/\s+/g, ' '))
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

describe(`migration ${NAME}: its form`, () => {
  const sql = readFileSync(MIGRATION, 'utf8');
  const statements = migrationStatements(sql);

  it('is additive and names only supplier tables, with a lock timeout first', () => {
    expect(statements[0]).toBe(`SET lock_timeout = '5s'`);
    const rest = statements.slice(1);
    // 3 ALTER TABLE ADD COLUMN, 1 CREATE TABLE, 2 indexes, 1 foreign key.
    expect(rest).toHaveLength(7);
    for (const statement of rest) {
      expect(statement).toMatch(
        /^(ALTER TABLE "Supplier(Model|Variant|CategoryMap)" ADD COLUMN|CREATE TABLE "SupplierAutoCollection"|CREATE (UNIQUE )?INDEX "Supplier(AutoCollection|Model)_|ALTER TABLE "SupplierAutoCollection" ADD CONSTRAINT)/,
      );
      // `ON DELETE CASCADE` of the new table's own foreign key is no statement.
      expect(statement.replace(/ON (DELETE|UPDATE) CASCADE/g, '')).not.toMatch(
        /\b(DROP|DELETE|UPDATE|TRUNCATE|RENAME|ALTER COLUMN|LOCK TABLE)\b/i,
      );
    }
    const body = rest.join(';\n');
    expect(body.match(/ADD COLUMN/g)).toHaveLength(NEW_COLUMN_COUNT);
    // A new column on an existing table: nullable, no default, no check
    // (a catalogue-only change: no row is rewritten).
    for (const statement of rest.filter((s) => / ADD COLUMN /.test(s))) {
      expect(statement).not.toMatch(/NOT NULL|DEFAULT|REFERENCES|CHECK/i);
    }
    // Every table named anywhere is one of the app's own.
    const tables = [...body.matchAll(/"([A-Z][A-Za-z]+)"/g)]
      .map((m) => m[1])
      .filter((t) => !t.includes('_'));
    expect(tables.every((t) => t.startsWith('Supplier'))).toBe(true);
    // The one foreign key: new table to the app's own connection table.
    expect(body.match(/REFERENCES "([^"]+)"/g)).toEqual([
      'REFERENCES "SupplierConnection"',
    ]);
  });

  it('the header names a rollback of the table, the index and the twelve columns', () => {
    const rollback = rollbackStatements(sql);
    expect(rollback).toHaveLength(5);
    expect(rollback[0]).toBe(`DROP TABLE IF EXISTS "${NEW_TABLE}"`);
    expect(rollback[1]).toBe(
      'DROP INDEX IF EXISTS "SupplierModel_product_id_idx"',
    );
    const text = rollback.join('\n');
    expect(text.match(/DROP COLUMN IF EXISTS/g)).toHaveLength(NEW_COLUMN_COUNT);
    for (const statement of rollback.slice(2)) {
      expect(statement).toMatch(
        /^ALTER TABLE "Supplier(Model|Variant|CategoryMap)" DROP COLUMN IF EXISTS/,
      );
    }
    for (const [table, columns] of Object.entries(NEW_COLUMNS)) {
      const statement = rollback.find((s) =>
        s.startsWith(`ALTER TABLE "${table}"`),
      )!;
      for (const column of Object.keys(columns)) {
        expect([column, statement.includes(`"${column}"`)]).toEqual([
          column,
          true,
        ]);
      }
    }
  });
});

describeDb(`migration ${NAME} on the database (T-D10)`, () => {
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
          AND c.relkind = 'r'
          AND c.relname = ANY($1::text[])
          AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY c.relname, a.attnum`,
      names,
    );

  const indexes = (db: Reader) =>
    db.$queryRawUnsafe<{ indexname: string; indexdef: string }[]>(
      `SELECT indexname, indexdef FROM pg_indexes
        WHERE schemaname = current_schema() AND indexname = ANY($1::text[])
        ORDER BY indexname`,
      NEW_INDEXES,
    );

  /** Foreign keys from or to a table: [from, to, on delete]. */
  const foreignKeys = (db: Reader, tables: string[]) =>
    db.$queryRawUnsafe<{ from_table: string; to_table: string; del: string }[]>(
      `SELECT f.relname AS from_table, t.relname AS to_table,
              c.confdeltype::text AS del
         FROM pg_constraint c
         JOIN pg_class f ON f.oid = c.conrelid
         JOIN pg_class t ON t.oid = c.confrelid
        WHERE c.contype = 'f'
          AND (f.relname = ANY($1::text[]) OR t.relname = ANY($1::text[]))
        ORDER BY 1, 2`,
      tables,
    );

  const key = (c: ColumnRow) => `${c.table_name}.${c.column_name}`;

  beforeAll(async () => {
    ({ prisma } = await openGuardedPrisma());
  });
  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it('is recorded as applied', async () => {
    const rows = await prisma.$queryRawUnsafe<
      { finished_at: Date | null; rolled_back_at: Date | null }[]
    >(
      `SELECT finished_at, rolled_back_at FROM "_prisma_migrations" WHERE migration_name = $1`,
      NAME,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].finished_at).not.toBeNull();
    expect(rows[0].rolled_back_at).toBeNull();
  });

  it('added exactly twelve nullable columns without a default', async () => {
    const found = (await columns(prisma, LEDGER_TABLES)).filter(
      (c) => c.column_name in (NEW_COLUMNS[c.table_name] ?? {}),
    );
    expect(found).toHaveLength(NEW_COLUMN_COUNT);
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

  it('created the rule collection table with its columns', async () => {
    const found = await columns(prisma, [NEW_TABLE]);
    expect(found.map((c) => c.column_name).sort()).toEqual(
      Object.keys(NEW_TABLE_COLUMNS).sort(),
    );
    for (const column of found) {
      const [type, nullable] = NEW_TABLE_COLUMNS[column.column_name];
      expect([column.column_name, column.type, column.is_nullable]).toEqual([
        column.column_name,
        type,
        nullable ? 'YES' : 'NO',
      ]);
    }
  });

  it('created the index on product_id and the unique rule key', async () => {
    const found = await indexes(prisma);
    expect(found.map((i) => i.indexname)).toEqual(NEW_INDEXES);
    const def = (name: string) =>
      found.find((i) => i.indexname === name)!.indexdef;
    expect(def('SupplierModel_product_id_idx')).toMatch(
      /^CREATE INDEX .* ON .*"SupplierModel" USING btree \(product_id\)$/,
    );
    expect(def('SupplierAutoCollection_connection_id_rule_key_key')).toMatch(
      /^CREATE UNIQUE INDEX .* ON .*"SupplierAutoCollection" USING btree \(connection_id, rule_key\)$/,
    );
  });

  it('added one foreign key, new table to the connection table, and none to or from a shop table', async () => {
    const own = await foreignKeys(prisma, [NEW_TABLE]);
    expect(own).toEqual([
      // 'c' = ON DELETE CASCADE.
      { from_table: NEW_TABLE, to_table: 'SupplierConnection', del: 'c' },
    ]);
    // No ledger table references a shop table, and none is referenced by one.
    const ledger = await foreignKeys(prisma, [...LEDGER_TABLES, NEW_TABLE]);
    for (const fk of ledger) {
      expect([fk.from_table, fk.from_table.startsWith('Supplier')]).toEqual([
        fk.from_table,
        true,
      ]);
      expect([fk.to_table, fk.to_table.startsWith('Supplier')]).toEqual([
        fk.to_table,
        true,
      ]);
    }
    // The new id columns exist on no shop table.
    const shop = await columns(prisma, SHOP_TABLES);
    const names = new Set([
      'applied',
      'applied_hash',
      'applied_at',
      'locks',
      'last_apply_run_id',
      'last_apply_action',
      'variant_id',
      'sync_deactivated',
      'rule_key',
    ]);
    // `variant_id` is a column of ProductImage and OrderItem since long ago.
    expect(
      shop
        .filter((c) => names.has(c.column_name))
        .map(key)
        .filter((k) => !/\.variant_id$/.test(k)),
    ).toEqual([]);
  });

  it('the rollback in the header removes exactly the table, the index and the twelve columns', async () => {
    const rollback = rollbackStatements(sql);
    expect(rollback).toHaveLength(5);
    const tables = [...LEDGER_TABLES, NEW_TABLE, ...SHOP_TABLES];
    const before = await columns(prisma, tables);
    let after: ColumnRow[] = [];
    let left: { indexname: string }[] = [];
    await expect(
      prisma.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '5s'`);
          for (const statement of rollback) {
            await tx.$executeRawUnsafe(statement);
          }
          after = await columns(tx, tables);
          left = await indexes(tx);
          // Undo the rollback: the database is left as it was.
          throw new RolledBack();
        },
        { timeout: 60_000, maxWait: 15_000 },
      ),
    ).rejects.toBeInstanceOf(RolledBack);
    expect(left).toEqual([]);
    const removed = before
      .map(key)
      .filter((k) => !after.map(key).includes(k))
      .sort();
    expect(removed).toEqual(
      [
        ...Object.entries(NEW_COLUMNS).flatMap(([table, cols]) =>
          Object.keys(cols).map((c) => `${table}.${c}`),
        ),
        ...Object.keys(NEW_TABLE_COLUMNS).map((c) => `${NEW_TABLE}.${c}`),
      ].sort(),
    );
    // Nothing else changed, and everything is back after the transaction.
    expect(after.map(key).filter((k) => !before.map(key).includes(k))).toEqual(
      [],
    );
    expect((await columns(prisma, tables)).map(key)).toEqual(before.map(key));
    expect(await indexes(prisma)).toHaveLength(NEW_INDEXES.length);
  });
});
