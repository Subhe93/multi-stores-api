/*
 * Isolation proof of the supplier_sync listing index (plans/namez-business/
 * LISTING-FIX-DESIGN.md, tests I1 and I2): a store WITHOUT the app answers
 * the product list with the same bytes and the same SQL statements as the
 * code before the index existed, with the listing port bound.
 *
 * The baseline (`__fixtures__/listing-isolation-baseline.json`) was recorded
 * from the unchanged code (API commit 4e47cde) with LISTING_ISO_RECORD=1:
 * per request the SQL text of every statement (sorted: the list reads run in
 * parallel; the pool's own `SELECT 1` connection check left out) and the
 * SHA-256 / byte length of the JSON answer, once on empty caches and once on
 * warm ones. To reproduce it, check out that commit in a
 * worktree, copy this spec and the three `testing/*.mockspec.ts` files in,
 * and run it with LISTING_ISO_RECORD=1.
 *
 * Row order: the list reads the translations and variants of a product (and
 * the translations of its category) without ORDER BY, so the existing code
 * returns them in whatever order the database produces, which changes with
 * the query plan (seen on the unchanged commit: the same request, the same
 * bytes, a different order after other rows were written to the tables).
 * The baseline therefore holds two digests per answer: `sha256` of the
 * exact bytes and `canon` of the answer with exactly those child arrays
 * sorted. An answer passes when its exact digest matches; when only the
 * order of those child rows differs it passes on `canon` and the test says
 * how many did. Everything else (the items and their order, every field,
 * facets, totals, the byte length) is always compared exactly.
 *
 * Opt-in: LISTING_DB_IT=1 and a DATABASE_URL on the throwaway load-test
 * database (see testing/loadtest-db.mockspec.ts). It seeds two small stores
 * there once (fixed ids and timestamps) and never writes anything else.
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { PrismaClient } from '@prisma/client';
import {
  listingDbSpecsEnabled,
  openGuardedPrisma,
  type QueryLog,
} from '../supplier-sync/listing-index/testing/loadtest-db.mockspec';
import {
  edgeId,
  seedEdgeStore,
  type EdgeStore,
} from '../supplier-sync/listing-index/testing/edge-store.mockspec';
import {
  buildListingServices,
  listingMatrix,
  runListing,
  type ListingRequest,
  type PortFactory,
} from '../supplier-sync/listing-index/testing/listing-harness.mockspec';

const RECORD = process.env.LISTING_ISO_RECORD === '1';
const BASELINE = path.join(
  __dirname,
  '__fixtures__',
  'listing-isolation-baseline.json',
);

interface Shot {
  sql: string[];
  sha256: string;
  /** Digest with the unordered child rows of each item sorted. */
  canon: string;
  bytes: number;
}

const UNORDERED_CHILD_ROWS = new Set(['translations', 'variants']);

/** `value` with every `translations` / `variants` array sorted. */
function sortChildRows(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortChildRows);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([k, v]) => {
      const inner = sortChildRows(v);
      if (!UNORDERED_CHILD_ROWS.has(k) || !Array.isArray(inner)) {
        return [k, inner];
      }
      const keyed = inner.map((x) => JSON.stringify(x));
      return [k, keyed.sort().map((x) => JSON.parse(x) as unknown)];
    }),
  );
}

type Baseline = Record<string, { cold: Shot; warm: Shot }>;
/** On disk: each distinct statement once, shots refer to it by index. */
interface BaselineFile {
  statements: string[];
  shots: Record<
    string,
    Record<
      'cold' | 'warm',
      { sql: number[]; sha256: string; canon: string; bytes: number }
    >
  >;
}

function readBaseline(): Baseline {
  const file = JSON.parse(fs.readFileSync(BASELINE, 'utf8')) as BaselineFile;
  const out: Baseline = {};
  for (const [key, shot] of Object.entries(file.shots)) {
    const open = (s: BaselineFile['shots'][string]['cold']): Shot => ({
      ...s,
      sql: s.sql.map((i) => file.statements[i]),
    });
    out[key] = { cold: open(shot.cold), warm: open(shot.warm) };
  }
  return out;
}

function writeBaseline(recorded: Baseline): void {
  const statements: string[] = [];
  const indexOf = (q: string) => {
    let i = statements.indexOf(q);
    if (i < 0) i = statements.push(q) - 1;
    return i;
  };
  const file: BaselineFile = { statements, shots: {} };
  for (const [key, shot] of Object.entries(recorded)) {
    const pack = (s: Shot) => ({ ...s, sql: s.sql.map(indexOf) });
    file.shots[key] = { cold: pack(shot.cold), warm: pack(shot.warm) };
  }
  fs.writeFileSync(BASELINE, `${JSON.stringify(file, null, 1)}\n`);
}

const describeDb = listingDbSpecsEnabled() ? describe : describe.skip;
jest.setTimeout(300_000);

/**
 * The port as the API binds it, or undefined on a checkout without the
 * module (only acceptable while recording the baseline).
 */
function loadPortFactory(): PortFactory | undefined {
  let mod: { listingPortFactory?: PortFactory };
  try {
    /* eslint-disable @typescript-eslint/no-require-imports */
    mod =
      require('../supplier-sync/listing-index/testing/listing-port.mockspec') as typeof mod;
    /* eslint-enable @typescript-eslint/no-require-imports */
  } catch {
    return undefined;
  }
  return mod.listingPortFactory;
}

describeDb('product list of a store without supplier_sync (isolation)', () => {
  let prisma: PrismaClient;
  let log: QueryLog;
  const stores: { store: EdgeStore; markets: boolean }[] = [];
  const portFactory = loadPortFactory();
  const recorded: Baseline = {};
  const baseline: Baseline =
    !RECORD && fs.existsSync(BASELINE) ? readBaseline() : {};

  beforeAll(async () => {
    ({ prisma, log } = await openGuardedPrisma());
    stores.push({
      store: await seedEdgeStore(prisma, { slug: 'nb-iso', markets: false }),
      markets: false,
    });
    stores.push({
      store: await seedEdgeStore(prisma, { slug: 'nb-iso-m', markets: true }),
      markets: true,
    });
  });

  afterAll(async () => {
    if (RECORD) writeBaseline(recorded);
    await prisma?.$disconnect();
  });

  const shoot = async (
    services: ReturnType<typeof buildListingServices>,
    slug: string,
    req: ListingRequest,
  ): Promise<Shot> => {
    log.take();
    let body: string;
    let canon: string;
    try {
      body = JSON.stringify(await runListing(services, slug, req));
      canon = JSON.stringify(sortChildRows(JSON.parse(body)));
    } catch (e) {
      body = `ERROR ${(e as Error).message}`;
      canon = body;
    }
    // Query events are emitted asynchronously: let the last ones arrive.
    await new Promise((r) => setTimeout(r, 25));
    return {
      // `SELECT 1` is the connection pool's own check of a new connection,
      // not a statement of the service: its count depends on pool timing.
      sql: log
        .take()
        .filter((q) => q.trim() !== 'SELECT 1')
        .sort(),
      sha256: createHash('sha256').update(body).digest('hex'),
      canon: createHash('sha256').update(canon).digest('hex'),
      bytes: Buffer.byteLength(body),
    };
  };

  it('has the port bound (unless the baseline is being recorded)', () => {
    if (!RECORD) expect(portFactory).toBeDefined();
  });

  it('neither store has a supplier_sync row', async () => {
    const rows = await prisma.storeApp.findMany({
      where: {
        store_id: { in: stores.map((s) => s.store.storeId) },
        app_key: 'supplier_sync',
      },
    });
    expect(rows).toEqual([]);
  });

  it('answers every request of the matrix with the baseline bytes and statements', async () => {
    const problems: string[] = [];
    let requests = 0;
    let exact = 0;
    let childOrderOnly = 0;
    for (const { store, markets } of stores) {
      const matrix = listingMatrix({
        markets,
        collectionId: store.collections.new,
        categoryId: edgeId('nb-edge-shared', 'category:tops'),
      });
      for (const req of matrix) {
        const key = `${store.slug} | ${req.name}`;
        // Fresh services: empty app and market caches (cold), then the same
        // request again on the warm caches.
        const services = buildListingServices(prisma, portFactory);
        const cold = await shoot(services, store.slug, req);
        const warm = await shoot(services, store.slug, req);
        requests += 1;
        recorded[key] = { cold, warm };
        for (const shot of [cold, warm]) {
          // Every table of the supplier_sync app: the listing index and the
          // phase-1 ledger (SupplierConnection, SupplierModel, ...).
          const touched = shot.sql.filter((q) => q.includes('"Supplier'));
          if (touched.length) problems.push(`${key}: reads the index tables`);
        }
        if (RECORD) continue;
        const want = baseline[key];
        if (!want) {
          problems.push(`${key}: not in the baseline`);
          continue;
        }
        for (const phase of ['cold', 'warm'] as const) {
          const got = recorded[key][phase];
          if (got.bytes !== want[phase].bytes)
            problems.push(`${key} (${phase}): answer differs in length`);
          else if (got.sha256 === want[phase].sha256) exact += 1;
          else if (got.canon === want[phase].canon) childOrderOnly += 1;
          else problems.push(`${key} (${phase}): answer differs`);
          if (got.sql.length !== want[phase].sql.length)
            problems.push(
              `${key} (${phase}): ${got.sql.length} statements, baseline ${want[phase].sql.length}`,
            );
          else if (JSON.stringify(got.sql) !== JSON.stringify(want[phase].sql))
            problems.push(`${key} (${phase}): statements differ`);
        }
      }
    }
    expect(problems).toEqual([]);
    expect(requests).toBeGreaterThan(100);
    if (!RECORD) {
      // Most answers must match to the byte; the rest only in the order of
      // child rows the existing code reads without ORDER BY.
      expect(exact + childOrderOnly).toBe(requests * 2);
      expect(exact).toBeGreaterThan(requests);
      if (childOrderOnly) {
        console.warn(
          `listing isolation: ${exact} answers byte-identical, ${childOrderOnly} identical except for the database order of translations / variants rows`,
        );
      }
    }
    if (!RECORD) {
      expect(Object.keys(baseline).sort()).toEqual(
        Object.keys(recorded).sort(),
      );
    }
  });
});
