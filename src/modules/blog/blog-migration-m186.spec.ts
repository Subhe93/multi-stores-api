import { readFileSync } from 'fs';
import { join } from 'path';

// M186 (§2.2): the migration is DDL only, additive and idempotent; the typed
// author names are converted by BlogAuthorsService, never by SQL.

const SQL = readFileSync(
  join(
    __dirname,
    '../../../prisma/migrations/20261224120000_m186_blog_authors/migration.sql',
  ),
  'utf8',
);

/** Statements without comments, whitespace collapsed. */
const statements = SQL.split('\n')
  .filter((l) => !l.trim().startsWith('--'))
  .join('\n')
  .replace(/\s+/g, ' ');

describe('migration 20261224120000_m186_blog_authors', () => {
  it('adds the page type idempotently', () => {
    expect(statements).toContain(
      `ALTER TYPE "PageType" ADD VALUE IF NOT EXISTS 'BLOG_AUTHOR_TEMPLATE';`,
    );
  });

  it('guards every create with IF NOT EXISTS', () => {
    const creates = statements.match(/CREATE (UNIQUE )?(TABLE|INDEX) [^(]*/g);
    expect(creates?.length).toBe(8);
    for (const c of creates ?? []) expect(c).toMatch(/IF NOT EXISTS/);
    expect(statements).toContain(
      'ALTER TABLE "BlogPost" ADD COLUMN IF NOT EXISTS "author_id" TEXT;',
    );
  });

  it('adds each foreign key only when missing', () => {
    for (const name of [
      'BlogAuthor_store_id_fkey',
      'BlogAuthorTranslation_author_id_store_id_fkey',
      'BlogPost_author_id_fkey',
    ]) {
      expect(statements).toContain(`WHERE conname = '${name}'`);
      expect(statements).toContain(`ADD CONSTRAINT "${name}"`);
    }
    expect(statements).toMatch(
      /"BlogPost_author_id_fkey" FOREIGN KEY \("author_id"\) REFERENCES "BlogAuthor"\("id"\) ON DELETE SET NULL/,
    );
    expect((statements.match(/ADD CONSTRAINT/g) ?? []).length).toBe(3);
  });

  it('has no data statements', () => {
    expect(statements).not.toMatch(/\bINSERT\b/i);
    expect(statements).not.toMatch(/\bUPDATE "/i);
    expect(statements).not.toMatch(/\bDELETE FROM\b/i);
    expect(statements).not.toMatch(/\bDROP\b/i);
  });
});
