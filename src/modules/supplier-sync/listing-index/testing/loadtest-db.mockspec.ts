/*
 * Guard of the database-backed listing specs. They run only with
 * LISTING_DB_IT=1 and a DATABASE_URL that names the throwaway load-test
 * database (127.0.0.1 / localhost, host port 5544, database `nb_loadtest`).
 * `openGuardedPrisma` additionally proves the target with two queries: the
 * connected database name and the marker row that exists only in the
 * throwaway container. Nothing here can reach the developer database (5432).
 */
import { PrismaClient } from '@prisma/client';
import { PRISMA_GLOBAL_OMIT } from '../../../../prisma/prisma.service';

export const LOADTEST_DB = 'nb_loadtest';
export const LOADTEST_PORT = '5544';

/** The URL when it names the throwaway database, else an error. */
export function assertLoadtestUrl(raw: string | undefined): string {
  if (!raw) throw new Error('REFUSED: DATABASE_URL is not set');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('REFUSED: DATABASE_URL is not a URL');
  }
  const db = url.pathname.replace(/^\//, '');
  if (url.port !== LOADTEST_PORT) {
    throw new Error(
      `REFUSED: port is ${url.port || '(default)'}, not ${LOADTEST_PORT}`,
    );
  }
  if (db !== LOADTEST_DB) {
    throw new Error(`REFUSED: database is ${db}, not ${LOADTEST_DB}`);
  }
  if (!['127.0.0.1', 'localhost'].includes(url.hostname)) {
    throw new Error(`REFUSED: host ${url.hostname} is not local`);
  }
  return raw;
}

/** Whether the opt-in flag is set and the URL passes the guard. */
export function listingDbSpecsEnabled(): boolean {
  if (process.env.LISTING_DB_IT !== '1') return false;
  try {
    assertLoadtestUrl(process.env.DATABASE_URL);
    return true;
  } catch {
    return false;
  }
}

export interface QueryLog {
  /** SQL text of every statement since the last `take()`. */
  take(): string[];
}

/**
 * A client on the guarded URL (same global omit list as PrismaService, so
 * the generated SQL is the production SQL) plus a recorder of every
 * statement it sends.
 */
export async function openGuardedPrisma(): Promise<{
  prisma: PrismaClient;
  log: QueryLog;
}> {
  const url = assertLoadtestUrl(process.env.DATABASE_URL);
  const prisma = new PrismaClient({
    datasources: { db: { url } },
    omit: PRISMA_GLOBAL_OMIT,
    log: [{ emit: 'event', level: 'query' }],
  });
  // The static type of an omit-configured client differs from the plain
  // PrismaClient the helpers take; at runtime it is the same client.
  let seen: string[] = [];
  (
    prisma as unknown as {
      $on(event: 'query', cb: (e: { query: string }) => void): void;
    }
  ).$on('query', (e) => {
    seen.push(e.query);
  });
  const [{ db }] = await prisma.$queryRawUnsafe<{ db: string }[]>(
    'select current_database() as db',
  );
  if (db !== LOADTEST_DB) {
    await prisma.$disconnect();
    throw new Error(`REFUSED: connected database is ${db}, not ${LOADTEST_DB}`);
  }
  let marker: string | undefined;
  try {
    const rows = await prisma.$queryRawUnsafe<{ token: string }[]>(
      'select token from _nb_loadtest_marker limit 1',
    );
    marker = rows[0]?.token;
  } catch {
    marker = undefined;
  }
  if (!marker) {
    await prisma.$disconnect();
    throw new Error(
      'REFUSED: marker table _nb_loadtest_marker is missing or empty',
    );
  }
  seen = [];
  return {
    prisma: prisma as unknown as PrismaClient,
    log: {
      take() {
        const out = seen;
        seen = [];
        return out;
      },
    },
  };
}
