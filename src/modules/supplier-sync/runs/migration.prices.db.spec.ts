/*
 * The migration of the sale prices on a real database (plans/
 * namez-business/PHASE3-DESIGN.md, section 11 and test T-D11): exactly nine
 * nullable columns without a default on the app's own ledger tables, two new
 * tables whose only foreign key points at the app's own connection table,
 * and the two partial unique indexes Prisma cannot model; no change to any
 * shop table; a rollback (the SQL of the migration's header) that removes
 * exactly that; and the private columns stay out of a default read.
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database (see listing-index/testing/loadtest-db.mockspec.ts), with the
 * migrations applied (`prisma migrate deploy`). Run with --runInBand. The
 * rollback is executed inside a transaction that is rolled back, so the
 * database is left as it was. No row is written.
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
  type QueryLog,
} from '../listing-index/testing/loadtest-db.mockspec';

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(120_000);

const NAME = '20261217120000_supplier_sync_prices';
const MIGRATION = join(
  __dirname,
  `../../../../prisma/migrations/${NAME}/migration.sql`,
);

/** table -> column -> data type with length. */
const NEW_COLUMNS: Record<string, Record<string, string>> = {
  SupplierModel: {
    price_run_id: 'text',
    price_action: 'character varying(12)',
    price_state: 'jsonb',
  },
  SupplierVariant: {
    sale_amount: 'numeric(12,2)',
    sale_base_amount: 'numeric(12,4)',
    sale_rule_version: 'integer',
    sale_state: 'character varying(12)',
    sale_alt: 'jsonb',
    sale_at: 'timestamp(3) without time zone',
  },
};
const NEW_COLUMN_COUNT = 9;
const TS = 'timestamp(3) without time zone';
/** table -> column -> [type, nullable]. */
const NEW_TABLES: Record<
  string,
  Record<string, [type: string, nullable: boolean]>
> = {
  SupplierPriceRuleSet: {
    id: ['text', false],
    connection_id: ['text', false],
    store_id: ['text', false],
    version: ['integer', false],
    status: ['character varying(12)', false],
    rules: ['jsonb', false],
    fingerprint: ['character varying(64)', false],
    note: ['character varying(200)', true],
    created_by: ['text', true],
    created_at: [TS, false],
    updated_at: [TS, false],
    frozen_at: [TS, true],
    applied_at: [TS, true],
    applied_run_id: ['text', true],
  },
  SupplierPendingPrice: {
    id: ['text', false],
    connection_id: ['text', false],
    store_id: ['text', false],
    supplier_sku: ['character varying(64)', false],
    model_code: ['character varying(64)', false],
    currency: ['character varying(3)', false],
    old_amount: ['numeric(12,2)', false],
    new_amount: ['numeric(12,2)', false],
    change_pct: ['numeric(7,2)', false],
    base_amount: ['numeric(12,4)', false],
    status: ['character varying(12)', false],
    run_id: ['text', true],
    decided_by: ['text', true],
    decided_at: [TS, true],
    created_at: [TS, false],
    updated_at: [TS, false],
  },
};
const NEW_TABLE_NAMES = Object.keys(NEW_TABLES);
const PARTIAL_INDEXES = [
  'SupplierPriceRuleSet_one_applied_per_connection',
  'SupplierPriceRuleSet_one_draft_per_connection',
];
const NEW_INDEXES = [
  'SupplierPendingPrice_connection_id_status_idx',
  'SupplierPendingPrice_connection_id_supplier_sku_currency_key',
  'SupplierPendingPrice_pkey',
  'SupplierPriceRuleSet_connection_id_version_key',
  ...PARTIAL_INDEXES,
  'SupplierPriceRuleSet_pkey',
].sort();
const LEDGER_TABLES = Object.keys(NEW_COLUMNS);
const SHOP_TABLES = [
  'Product',
  'ProductVariant',
  'ProductTranslation',
  'ProductImage',
  'ProductCreatorCategory',
  'ProductMarketPrice',
  'CreatorCategory',
  'CreatorCategoryTranslation',
  'Store',
  'Market',
  'Order',
  'OrderItem',
];
/** Columns the client leaves out of every read that does not ask for them. */
const OMITTED: Record<string, string[]> = {
  SupplierVariant: [
    'cost_amount',
    'price_base_amount',
    'price_detail',
    'sale_base_amount',
  ],
  SupplierPendingPrice: ['base_amount'],
};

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

/**
 * The statements of the "Rollback" block in the migration's header, in the
 * order they are written. The block opens with a sentence; a statement
 * starts at a line that begins with DROP or ALTER and ends at its `;`.
 */
function rollbackStatements(sql: string): string[] {
  const lines = normalized(sql).split('\n');
  const start = lines.findIndex((l) => /^-- Rollback\b/.test(l));
  if (start < 0) return [];
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.startsWith('--')) break;
    body.push(line.replace(/^--\s*/, ''));
  }
  return [...body.join('\n').matchAll(/^((?:DROP|ALTER)\b[^;]*);/gm)].map((m) =>
    m[1].trim().replace(/\s+/g, ' '),
  );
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
    // 2 ALTER TABLE ADD COLUMN, 2 CREATE TABLE, 3 indexes, 2 foreign keys,
    // 2 partial unique indexes.
    expect(rest).toHaveLength(11);
    for (const statement of rest) {
      expect(statement).toMatch(
        /^(ALTER TABLE "Supplier(Model|Variant)" ADD COLUMN|CREATE TABLE "Supplier(PriceRuleSet|PendingPrice)"|CREATE (UNIQUE )?INDEX "Supplier(PriceRuleSet|PendingPrice)_|ALTER TABLE "Supplier(PriceRuleSet|PendingPrice)" ADD CONSTRAINT)/,
      );
      // `ON DELETE CASCADE` of the new tables' own foreign key is no statement.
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
    expect(tables.length).toBeGreaterThan(0);
    expect(tables.filter((t) => !t.startsWith('Supplier'))).toEqual([]);
    // The two foreign keys: new tables to the app's own connection table.
    expect(body.match(/REFERENCES "([^"]+)"/g)).toEqual([
      'REFERENCES "SupplierConnection"',
      'REFERENCES "SupplierConnection"',
    ]);
    // One draft and one applied rule set per connection.
    for (const [name, status] of [
      ['SupplierPriceRuleSet_one_draft_per_connection', 'DRAFT'],
      ['SupplierPriceRuleSet_one_applied_per_connection', 'APPLIED'],
    ]) {
      expect(rest).toContain(
        `CREATE UNIQUE INDEX "${name}" ON "SupplierPriceRuleSet"("connection_id") WHERE "status" = '${status}'`,
      );
    }
  });

  it('the columns and tables of the migration are the ones this spec expects', () => {
    const body = statements.join(';\n');
    for (const [table, columns] of Object.entries(NEW_COLUMNS)) {
      const statement = statements.find((s) =>
        s.startsWith(`ALTER TABLE "${table}" ADD COLUMN`),
      )!;
      const named = [...statement.matchAll(/ADD COLUMN "([a-z_]+)"/g)].map(
        (m) => m[1],
      );
      expect([table, named.sort()]).toEqual([
        table,
        Object.keys(columns).sort(),
      ]);
    }
    for (const [table, columns] of Object.entries(NEW_TABLES)) {
      const statement = statements.find((s) =>
        s.startsWith(`CREATE TABLE "${table}"`),
      )!;
      const named = [...statement.matchAll(/^\s+"([a-z_]+)" /gm)].map(
        (m) => m[1],
      );
      expect([table, named.sort()]).toEqual([
        table,
        Object.keys(columns).sort(),
      ]);
    }
    expect(body).not.toMatch(/"Product|"Store"|"Order|"Market|"Creator/);
  });

  it('the header names a rollback of the two indexes, the two tables and the nine columns', () => {
    const rollback = rollbackStatements(sql);
    expect(rollback).toHaveLength(6);
    expect(rollback.slice(0, 4)).toEqual([
      'DROP INDEX IF EXISTS "SupplierPriceRuleSet_one_applied_per_connection"',
      'DROP INDEX IF EXISTS "SupplierPriceRuleSet_one_draft_per_connection"',
      'DROP TABLE IF EXISTS "SupplierPendingPrice"',
      'DROP TABLE IF EXISTS "SupplierPriceRuleSet"',
    ]);
    const text = rollback.join('\n');
    expect(text.match(/DROP COLUMN IF EXISTS/g)).toHaveLength(NEW_COLUMN_COUNT);
    for (const statement of rollback.slice(4)) {
      expect(statement).toMatch(
        /^ALTER TABLE "Supplier(Model|Variant)" DROP COLUMN IF EXISTS/,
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
    // The rollback names no shop table: the prices in the shop stay.
    expect(
      text.match(/"([A-Z][A-Za-z]+)"/g)?.every((t) => /"Supplier/.test(t)),
    ).toBe(true);
  });
});

describeDb(`migration ${NAME} on the database (T-D11)`, () => {
  let prisma: PrismaClient;
  let log: QueryLog;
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

  const indexes = async (db: Reader) => {
    const rows = await db.$queryRawUnsafe<
      { indexname: string; indexdef: string }[]
    >(
      `SELECT indexname, indexdef FROM pg_indexes
        WHERE schemaname = current_schema() AND indexname = ANY($1::text[])
        ORDER BY indexname`,
      NEW_INDEXES,
    );
    // The order of the database's collation is not the one of this file.
    return rows.sort((a, b) =>
      a.indexname < b.indexname ? -1 : a.indexname > b.indexname ? 1 : 0,
    );
  };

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
    ({ prisma, log } = await openGuardedPrisma());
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

  it('added exactly nine nullable columns without a default', async () => {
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

  it('created the rule set table and the pending price table with their columns', async () => {
    for (const [table, wanted] of Object.entries(NEW_TABLES)) {
      const found = await columns(prisma, [table]);
      expect([table, found.map((c) => c.column_name).sort()]).toEqual([
        table,
        Object.keys(wanted).sort(),
      ]);
      for (const column of found) {
        const [type, nullable] = wanted[column.column_name];
        expect([
          table,
          column.column_name,
          column.type,
          column.is_nullable,
        ]).toEqual([table, column.column_name, type, nullable ? 'YES' : 'NO']);
      }
      // A new row starts in the first state of its list.
      const status = found.find((c) => c.column_name === 'status')!;
      expect([table, status.column_default]).toEqual([
        table,
        table === 'SupplierPriceRuleSet'
          ? `'DRAFT'::character varying`
          : `'PENDING'::character varying`,
      ]);
    }
  });

  it('created the indexes, the two partial unique ones included', async () => {
    const found = await indexes(prisma);
    expect(found.map((i) => i.indexname)).toEqual(NEW_INDEXES);
    const def = (name: string) =>
      found.find((i) => i.indexname === name)!.indexdef;
    expect(def('SupplierPriceRuleSet_connection_id_version_key')).toMatch(
      /^CREATE UNIQUE INDEX .* ON .*"SupplierPriceRuleSet" USING btree \(connection_id, version\)$/,
    );
    expect(def('SupplierPendingPrice_connection_id_status_idx')).toMatch(
      /^CREATE INDEX .* ON .*"SupplierPendingPrice" USING btree \(connection_id, status\)$/,
    );
    expect(
      def('SupplierPendingPrice_connection_id_supplier_sku_currency_key'),
    ).toMatch(
      /^CREATE UNIQUE INDEX .* ON .*"SupplierPendingPrice" USING btree \(connection_id, supplier_sku, currency\)$/,
    );
    // At most one DRAFT and one APPLIED rule set per connection.
    expect(def('SupplierPriceRuleSet_one_draft_per_connection')).toMatch(
      /^CREATE UNIQUE INDEX .* ON .*"SupplierPriceRuleSet" USING btree \(connection_id\) WHERE .*status.*'DRAFT'/,
    );
    expect(def('SupplierPriceRuleSet_one_applied_per_connection')).toMatch(
      /^CREATE UNIQUE INDEX .* ON .*"SupplierPriceRuleSet" USING btree \(connection_id\) WHERE .*status.*'APPLIED'/,
    );
  });

  it('added two foreign keys, new tables to the connection table, and none to or from a shop table', async () => {
    const own = await foreignKeys(prisma, NEW_TABLE_NAMES);
    expect(
      own.sort((a, b) =>
        a.from_table < b.from_table ? -1 : a.from_table > b.from_table ? 1 : 0,
      ),
    ).toEqual([
      // 'c' = ON DELETE CASCADE.
      {
        from_table: 'SupplierPendingPrice',
        to_table: 'SupplierConnection',
        del: 'c',
      },
      {
        from_table: 'SupplierPriceRuleSet',
        to_table: 'SupplierConnection',
        del: 'c',
      },
    ]);
    // No ledger table references a shop table, and none is referenced by one.
    const ledger = await foreignKeys(prisma, [
      ...LEDGER_TABLES,
      ...NEW_TABLE_NAMES,
    ]);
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
    // The new column names exist on no shop table.
    const shop = await columns(prisma, SHOP_TABLES);
    const names = new Set([
      ...Object.values(NEW_COLUMNS).flatMap((c) => Object.keys(c)),
      'base_amount',
    ]);
    expect(shop.filter((c) => names.has(c.column_name)).map(key)).toEqual([]);
  });

  it('the rollback in the header removes exactly the indexes, the tables and the nine columns', async () => {
    const rollback = rollbackStatements(sql);
    expect(rollback).toHaveLength(6);
    const tables = [...LEDGER_TABLES, ...NEW_TABLE_NAMES, ...SHOP_TABLES];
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
        ...Object.entries(NEW_TABLES).flatMap(([table, cols]) =>
          Object.keys(cols).map((c) => `${table}.${c}`),
        ),
      ].sort(),
    );
    // Nothing else changed, and everything is back after the transaction.
    expect(after.map(key).filter((k) => !before.map(key).includes(k))).toEqual(
      [],
    );
    expect((await columns(prisma, tables)).map(key)).toEqual(before.map(key));
    expect(await indexes(prisma)).toHaveLength(NEW_INDEXES.length);
  });

  it('a default read never selects a private column', async () => {
    // The statement text is the proof: it holds with an empty table too.
    log.take();
    await prisma.supplierVariant.findMany({
      take: 1,
      orderBy: { id: 'asc' },
    });
    await prisma.supplierPendingPrice.findMany({
      take: 1,
      orderBy: { id: 'asc' },
    });
    const sent = log.take().filter((q) => /^\s*SELECT\b/i.test(q));
    const select = (table: string) =>
      sent.find((q) => new RegExp(`FROM "[^"]+"\\."${table}"`).test(q)) ?? '';

    const variant = select('SupplierVariant');
    // The public sale columns are read ...
    for (const column of ['sale_amount', 'sale_state', 'sale_rule_version']) {
      expect([column, variant.includes(`"${column}"`)]).toEqual([column, true]);
    }
    // ... the private ones are not.
    for (const column of OMITTED.SupplierVariant) {
      expect([column, variant.includes(`"${column}"`)]).toEqual([
        column,
        false,
      ]);
    }
    const pending = select('SupplierPendingPrice');
    for (const column of ['old_amount', 'new_amount', 'change_pct']) {
      expect([column, pending.includes(`"${column}"`)]).toEqual([column, true]);
    }
    for (const column of OMITTED.SupplierPendingPrice) {
      expect([column, pending.includes(`"${column}"`)]).toEqual([
        column,
        false,
      ]);
    }
  });
});
