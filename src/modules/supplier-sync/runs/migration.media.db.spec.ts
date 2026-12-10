/*
 * T-D11 of PHASE5-DESIGN: the migration 20261219120000_supplier_sync_media on a real database. The
 * columns, the tables and the indexes exist after `prisma migrate deploy`;
 * the rollback SQL of the header runs clean (inside a transaction that is
 * rolled back, so the database is left as it was).
 *
 * The DB part is opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the
 * throwaway load-test database (listing-index/testing/loadtest-db.mockspec.ts),
 * with the migrations applied. Run with --runInBand. The static part (the
 * migration is additive, the header names the exact rollback) runs always.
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
  '../../../../prisma/migrations/20261219120000_supplier_sync_media/migration.sql',
);

/** Existing tables of the app that got new nullable columns. */
const NEW_COLUMNS: Record<string, string[]> = {
  SupplierModel: [
    'last_media_action',
    'last_media_run_id',
    'media_applied',
    'media_at',
    'media_hash',
    'media_lock',
  ],
};
/** New tables of the app. */
const NEW_TABLES = ['SupplierMediaBlob', 'SupplierMediaSource'];
/** Indexes of the new tables. */
const NEW_INDEXES = [
  'SupplierMediaBlob_pkey',
  'SupplierMediaBlob_store_id_sha256_policy_key',
  'SupplierMediaBlob_store_id_state_idx',
  'SupplierMediaSource_blob_id_idx',
  'SupplierMediaSource_connection_id_source_url_key',
  'SupplierMediaSource_connection_id_status_idx',
  'SupplierMediaSource_pkey',
];
/** Foreign keys of the new tables: each points at "SupplierConnection". */
const NEW_FKS = ['SupplierMediaSource_connection_id_fkey'];

class RolledBack extends Error {}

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
  return (
    body
      .join('\n')
      .split(';')
      // The prose before the first statement ends at its first keyword.
      .map((s) => {
        const at = s.search(/\b(DROP|ALTER) (TABLE|INDEX)\b/);
        return at < 0 ? '' : s.slice(at).trim();
      })
      .filter(Boolean)
  );
}

function statementsOf(sql: string): string[] {
  return sql
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((l) => !l.startsWith('--'))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
}

describe('migration 20261219120000_supplier_sync_media (static)', () => {
  const sql = readFileSync(MIGRATION, 'utf8');

  it('is additive, only on the app tables, behind a lock timeout', () => {
    const statements = statementsOf(sql);
    expect(statements[0]).toBe("SET lock_timeout = '5s'");
    for (const s of statements.slice(1)) {
      expect(s).toMatch(
        /^(ALTER TABLE "Supplier\w+" ADD (COLUMN|CONSTRAINT)|CREATE TABLE "Supplier\w+"|CREATE (UNIQUE )?INDEX "Supplier\w+" ON "Supplier\w+")/,
      );
      // The referential actions of a foreign key are not data changes.
      expect(
        s.replace(/ON (DELETE|UPDATE) (CASCADE|RESTRICT|SET NULL)/g, ''),
      ).not.toMatch(/\b(DROP|DELETE|UPDATE|TRUNCATE|RENAME)\b/i);
      // A foreign key points only at this app's own connection table.
      for (const ref of s.matchAll(/REFERENCES "(\w+)"/g)) {
        expect(ref[1]).toBe('SupplierConnection');
      }
    }
    // New columns on existing tables: nullable, no default.
    for (const s of statements.filter((x) =>
      /^ALTER TABLE .* ADD COLUMN/.test(x),
    )) {
      expect(s).not.toMatch(/NOT NULL|DEFAULT/);
    }
  });

  it('the header names the exact rollback', () => {
    const rollback = rollbackStatements(sql).join('\n');
    for (const table of NEW_TABLES) {
      expect(rollback).toContain(`DROP TABLE IF EXISTS "${table}"`);
    }
    for (const [table, cols] of Object.entries(NEW_COLUMNS)) {
      expect(rollback).toContain(`ALTER TABLE "${table}"`);
      for (const col of cols) {
        expect(rollback).toContain(`DROP COLUMN IF EXISTS "${col}"`);
      }
    }
    expect(rollback.match(/DROP COLUMN IF EXISTS/g)?.length ?? 0).toBe(
      Object.values(NEW_COLUMNS).flat().length,
    );
  });
});

describeDb('migration 20261219120000_supplier_sync_media (database)', () => {
  let prisma: PrismaClient;
  const sql = readFileSync(MIGRATION, 'utf8');
  type Reader = Pick<PrismaClient, '$queryRawUnsafe'>;

  const columnsOf = (db: Reader, tables: string[]) =>
    db.$queryRawUnsafe<
      { table_name: string; column_name: string; is_nullable: string }[]
    >(
      `SELECT table_name, column_name, is_nullable
         FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = ANY($1::text[])
        ORDER BY table_name, column_name`,
      tables,
    );
  const tablesOf = (db: Reader) =>
    db.$queryRawUnsafe<{ table_name: string }[]>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = current_schema() AND table_name = ANY($1::text[])
        ORDER BY table_name`,
      NEW_TABLES,
    );
  const indexesOf = (db: Reader) =>
    db.$queryRawUnsafe<{ indexname: string }[]>(
      `SELECT indexname FROM pg_indexes
        WHERE schemaname = current_schema() AND indexname = ANY($1::text[])
        ORDER BY indexname`,
      NEW_INDEXES,
    );

  beforeAll(async () => {
    ({ prisma } = await openGuardedPrisma());
  });
  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it('the new columns exist and are nullable', async () => {
    const found = await columnsOf(prisma, Object.keys(NEW_COLUMNS));
    for (const [table, cols] of Object.entries(NEW_COLUMNS)) {
      for (const col of cols) {
        const hit = found.find(
          (c) => c.table_name === table && c.column_name === col,
        );
        expect([table, col, hit?.is_nullable]).toEqual([table, col, 'YES']);
      }
    }
  });

  it('the new tables, indexes and foreign keys exist', async () => {
    expect((await tablesOf(prisma)).map((t) => t.table_name)).toEqual(
      [...NEW_TABLES].sort(),
    );
    expect((await indexesOf(prisma)).map((i) => i.indexname)).toEqual(
      [...NEW_INDEXES].sort(),
    );
    const fks = await prisma.$queryRawUnsafe<
      { conname: string; target: string }[]
    >(
      `SELECT conname, confrelid::regclass::text AS target FROM pg_constraint
        WHERE contype = 'f' AND conname = ANY($1::text[]) ORDER BY conname`,
      NEW_FKS,
    );
    expect(fks.map((f) => f.conname)).toEqual([...NEW_FKS].sort());
    for (const fk of fks) expect(fk.target).toBe('"SupplierConnection"');
  });

  it('the rollback of the header runs clean and removes exactly this', async () => {
    const rollback = rollbackStatements(sql);
    let tablesAfter: { table_name: string }[] = [];
    let columnsAfter: { table_name: string; column_name: string }[] = [];
    const before = await columnsOf(prisma, Object.keys(NEW_COLUMNS));
    await expect(
      prisma.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '5s'`);
          for (const statement of rollback) {
            await tx.$executeRawUnsafe(statement);
          }
          tablesAfter = await tablesOf(tx);
          columnsAfter = await columnsOf(tx, Object.keys(NEW_COLUMNS));
          throw new RolledBack();
        },
        { timeout: 60_000, maxWait: 15_000 },
      ),
    ).rejects.toBeInstanceOf(RolledBack);
    expect(tablesAfter).toEqual([]);
    const key = (c: { table_name: string; column_name: string }) =>
      `${c.table_name}.${c.column_name}`;
    const removed = before
      .map(key)
      .filter((k) => !columnsAfter.map(key).includes(k))
      .sort();
    expect(removed).toEqual(
      Object.entries(NEW_COLUMNS)
        .flatMap(([t, cols]) => cols.map((c) => `${t}.${c}`))
        .sort(),
    );
    // The transaction was rolled back: everything is still there.
    expect((await tablesOf(prisma)).length).toBe(NEW_TABLES.length);
  });
});
