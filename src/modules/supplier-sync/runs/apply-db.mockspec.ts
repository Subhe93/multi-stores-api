/*
 * Fixture of the database-backed specs of the apply executor
 * (apply.resume.db.spec.ts, apply.removed.db.spec.ts, apply.index.db.spec.ts).
 *
 * Only ever used on a client opened by `openGuardedPrisma` (the throwaway
 * load-test database). Each spec passes its own namespace, so the files can
 * run side by side. Per namespace it creates: a creator with a store (primary
 * locale `sv`, one default market), a platform category, a supplier
 * connection, and two finished whole reads of the supplier (run rows only:
 * no supplier call is ever made). The ledger rows are the invented pilot
 * rows (testing/pilot-30), "seen" by the newer read.
 *
 * The executor is the real one on the real planner, rules, readers and
 * writers. Only two things are replaced: the dry run executor (never called,
 * every run here writes from the ledger) and the storefront revalidation (a
 * counter). The listing index is the runner's own graph
 * (runner/listing-index.runner.ts) unless a spec passes a recorder.
 *
 * No row here carries a cost or a price.
 */
import type { Prisma, PrismaClient } from '@prisma/client';
import type { RevalidationService } from '../../../common/revalidation/revalidation.service';
import type { PrismaService } from '../../../prisma/prisma.service';
import { fixtureId } from '../apply/writer-db.mockspec';
import { CollectionRules } from '../apply/collection-rules';
import { CollectionWriter } from '../apply/collection-writer';
import { ModelPlanner } from '../apply/model-planner';
import { NoPriceResolver } from '../apply/no-price.resolver';
import { ProductWriter } from '../apply/product-writer';
import { ShopReader } from '../apply/shop-reader';
import { ApplyTx } from '../apply/tx';
import type { LedgerSeedFile } from '../apply/apply.types';
import { ConnectorRegistry } from '../connectors/connector-registry';
import {
  openGuardedPrisma,
  type QueryLog,
} from '../listing-index/testing/loadtest-db.mockspec';
import {
  buildListingIndexRebuild,
  RunnerListingIndex,
} from '../runner/listing-index.runner';
import {
  loadPilotLedger,
  seedPilotLedger,
} from '../testing/pilot-seed.mockspec';
import {
  ApplyListingIndex,
  ApplyRevalidation,
  type ApplyTuning,
} from './apply-effects';
import { ApplyRunStore } from './apply-run.store';
import { ApplyExecutor } from './apply.executor';
import type { DryRunExecutor, ExecuteResult } from './dry-run.executor';
import type { ClaimedRun } from './run-claim.service';

export const APPLY_DB_LANGS = ['en-GB', 'nb-NO'];

const SUPPLIER_TABLES = [
  'SupplierSyncIssue',
  'SupplierSyncRun',
  'SupplierAutoCollection',
  'SupplierVariant',
  'SupplierModel',
  'SupplierCategoryMap',
  'SupplierConnection',
];
const LISTING_TABLES = [
  'SupplierListingPrice',
  'SupplierListingTitle',
  'SupplierListingItem',
  'SupplierListingFacetValue',
  'SupplierListingState',
];

/** Counts the storefront flushes a run asked for. */
export class CountingRevalidation extends ApplyRevalidation {
  calls: string[] = [];

  storeChanged(storeId: string): Promise<void> {
    this.calls.push(storeId);
    return Promise.resolve();
  }
}

/** Hooks a spec uses to stop a run at a chosen point. */
export type RunHooks = Pick<ApplyTuning, 'afterModel' | 'afterBatch'>;

export interface ApplyDbOptions {
  /** Ledger rows; default: the 30 pilot models. */
  ledger?: LedgerSeedFile;
  /** Store status; default DRAFT (not public). */
  storeStatus?: 'DRAFT' | 'LIVE';
  /** Replace the listing index (default: the runner's real graph). */
  listing?: ApplyListingIndex;
  /**
   * The executor of stage A, for a run that reads the (fake) supplier first
   * (the end-to-end spec). Default: none, every run writes from the ledger.
   */
  dryRun?: (service: PrismaService) => DryRunExecutor;
  /** Settings the runs are queued with, over the defaults of this fixture. */
  queued?: Record<string, unknown>;
}

export interface ApplyDb {
  prisma: PrismaClient;
  log: QueryLog;
  storeId: string;
  creatorId: string;
  connectionId: string;
  categoryId: string;
  /** The whole read the ledger rows were seen by. */
  readRunId: string;
  /** The whole read before it. */
  previousRunId: string;
  owner: string;
  revalidation: CountingRevalidation;
  listing: ApplyListingIndex;
  /** A RUNNING apply run from the ledger, claimed by `owner`. */
  newRun(options?: Record<string, unknown>): Promise<ClaimedRun>;
  /** The run row as the next attempt claims it (cursor and stats re-read). */
  reclaim(runId: string): Promise<ClaimedRun>;
  /** The real executor on the real planner, rules, readers and writers. */
  executor(hooks?: RunHooks): ApplyExecutor;
  /** One attempt of the executor on the run. */
  execute(
    run: ClaimedRun,
    hooks?: RunHooks,
    owner?: string,
  ): Promise<ExecuteResult>;
  /** Stores the end of a run as the runner does (status, report, no claim). */
  finish(run: ClaimedRun, result: ExecuteResult): Promise<void>;
  /** New run, one attempt, finished. */
  apply(options?: Record<string, unknown>): Promise<ExecuteResult>;
  /** Products of the store the import created, with their variants. */
  products(): Promise<
    {
      id: string;
      external_ref: string | null;
      status: string;
      variants: {
        id: string;
        external_ref: string | null;
        is_active: boolean;
      }[];
    }[]
  >;
  /** Every listing index row of the store, without build stamps. */
  indexDigest(): Promise<string>;
  cleanup(): Promise<void>;
  close(): Promise<void>;
}

const STAMP_KEYS = new Set(['build_id', 'indexed_at']);

function withoutStamps(rows: Record<string, unknown>[]): unknown[] {
  return rows.map((row) =>
    Object.fromEntries(
      Object.entries(row)
        .filter(([key]) => !STAMP_KEYS.has(key))
        .map(([key, value]) => [
          key,
          // Decimal and Date print the same way on every read.
          value !== null && typeof value === 'object' && !Array.isArray(value)
            ? String(value as { toString(): string })
            : value,
        ]),
    ),
  );
}

export async function openApplyDb(
  ns: string,
  opts: ApplyDbOptions = {},
): Promise<ApplyDb> {
  const { prisma, log } = await openGuardedPrisma();
  const ids = {
    user: fixtureId(ns, 'user'),
    creator: fixtureId(ns, 'creator'),
    store: fixtureId(ns, 'store'),
    market: fixtureId(ns, 'market'),
    category: fixtureId(ns, 'category'),
    connection: fixtureId(ns, 'connection'),
    previous: fixtureId(ns, 'read-previous'),
    read: fixtureId(ns, 'read'),
  };
  const owner = `${ns}-runner#1`;
  const file = opts.ledger ?? loadPilotLedger();
  const listed = file.models.length;

  const cleanup = async () => {
    for (const table of LISTING_TABLES) {
      await prisma.$executeRawUnsafe(
        `DELETE FROM "${table}" WHERE "store_id" = $1`,
        ids.store,
      );
    }
    // Children go with their product / collection (cascade).
    await prisma.product.deleteMany({ where: { creator_id: ids.creator } });
    await prisma.creatorCategory.deleteMany({
      where: { creator_id: ids.creator },
    });
    for (const table of SUPPLIER_TABLES) {
      await prisma.$executeRawUnsafe(
        `DELETE FROM "${table}" WHERE "store_id" = $1`,
        ids.store,
      );
    }
    // Markets and the language row go with the store (cascade).
    await prisma.store.deleteMany({ where: { id: ids.store } });
    await prisma.creator.deleteMany({ where: { id: ids.creator } });
    await prisma.user.deleteMany({ where: { id: ids.user } });
    await prisma.category.deleteMany({ where: { id: ids.category } });
  };

  await cleanup();
  await prisma.user.create({
    data: {
      id: ids.user,
      email: `${ns}@example.invalid`,
      // Not a usable hash: nobody signs in to this account.
      password_hash: 'apply-spec-no-login',
      role: 'CREATOR',
      status: 'ACTIVE',
    },
  });
  await prisma.creator.create({
    data: { id: ids.creator, user_id: ids.user, display_name: ns },
  });
  await prisma.store.create({
    data: {
      id: ids.store,
      creator_id: ids.creator,
      slug: `${ns}-store`,
      name: `Apply spec store ${ns}`,
      store_type: 'INDEPENDENT',
      currency: 'SEK',
      status: opts.storeStatus ?? 'DRAFT',
      cache_enabled: false,
      tax_country: 'SE',
      language_config: {
        create: {
          primary_locale: 'sv',
          secondary_locales: ['en'],
          fallback_locale: 'sv',
        },
      },
    },
  });
  await prisma.market.create({
    data: {
      id: ids.market,
      store_id: ids.store,
      key: 'default',
      name: 'Sverige',
      countries: ['SE'],
      default_locale: 'sv',
      locales: ['en'],
      currency: 'SEK',
      is_default: true,
      status: 'LIVE',
    },
  });
  await prisma.category.create({
    data: { id: ids.category, slug: `${ns}-category` },
  });
  await prisma.supplierConnection.create({
    data: {
      id: ids.connection,
      store_id: ids.store,
      connector_key: 'roly',
      status: 'ACTIVE',
      config: { source_langs: APPLY_DB_LANGS },
    },
  });

  const queued = (over: Record<string, unknown> = {}) => ({
    environment: 'production',
    brand: 'roly',
    price_base: 'confidential',
    price_tier: 'box',
    include_outlet: false,
    source_langs: APPLY_DB_LANGS,
    platform_category_id: ids.category,
    write_pause_ms: 0,
    shapes_source: 'probe',
    ledger_run_id: null,
    dry_run_id: null,
    ...(opts.queued ?? {}),
    ...over,
  });
  const runOptions = (over: Record<string, unknown> = {}) => ({
    outlet: 'exclude',
    langs: APPLY_DB_LANGS,
    model_limit: null,
    stock_check: false,
    ...over,
  });

  // Two finished whole reads of the production system, an hour apart: the
  // ledger qualifies and a removal may archive (R1, R2).
  const hour = 3_600_000;
  for (const [id, age] of [
    [ids.previous, 2 * hour],
    [ids.read, hour],
  ] as const) {
    const at = new Date(Date.now() - age);
    await prisma.supplierSyncRun.create({
      data: {
        id,
        connection_id: ids.connection,
        store_id: ids.store,
        kind: 'IMPORT',
        mode: 'DRY_RUN',
        status: 'SUCCEEDED',
        attempt: 1,
        options: { ...runOptions(), queued: queued() },
        stats: {
          listed,
          missing_sweep: 'done',
          read: { environment: 'production' },
        },
        created_at: at,
        started_at: at,
        finished_at: at,
      },
    });
  }
  await seedPilotLedger(
    prisma,
    { connectionId: ids.connection, storeId: ids.store, runId: ids.read },
    file,
  );

  const service = prisma as unknown as PrismaService;
  const revalidation = new CountingRevalidation();
  // The platform's service is only a dependency of the index graph here:
  // the hand-built services never call it during a rebuild.
  const platformRevalidation = {
    revalidateStoreById: () => Promise.resolve(),
    revalidateStore: () => Promise.resolve(),
    flush: () => Promise.resolve(),
  } as unknown as RevalidationService;
  const listing =
    opts.listing ??
    new RunnerListingIndex(
      buildListingIndexRebuild(service, platformRevalidation),
    );

  const executorWith = (hooks: RunHooks = {}) => {
    const tx = new ApplyTx(service);
    const rules = new CollectionRules();
    return new ApplyExecutor(
      new ApplyRunStore(service),
      // Without `opts.dryRun` it is never called: every run of those specs
      // writes from the ledger.
      opts.dryRun ? opts.dryRun(service) : ({} as DryRunExecutor),
      new ConnectorRegistry(),
      new ModelPlanner(rules),
      rules,
      new ShopReader(service),
      new ProductWriter(service, tx),
      new CollectionWriter(service, tx),
      new NoPriceResolver(),
      listing,
      revalidation,
      { sleep: () => Promise.resolve(), now: () => Date.now(), ...hooks },
    );
  };

  const toClaimed = (row: {
    id: string;
    kind: string;
    mode: string;
    options: unknown;
    cursor: unknown;
    stats: unknown;
    attempt: number;
  }): ClaimedRun => ({
    id: row.id,
    connection_id: ids.connection,
    store_id: ids.store,
    kind: row.kind,
    mode: row.mode,
    options: row.options,
    cursor: row.cursor,
    stats: row.stats,
    attempt: row.attempt,
  });

  const newRun: ApplyDb['newRun'] = async (options = {}) => {
    const row = await prisma.supplierSyncRun.create({
      data: {
        connection_id: ids.connection,
        store_id: ids.store,
        kind: 'IMPORT',
        mode: 'APPLY',
        status: 'RUNNING',
        claimed_by: owner,
        heartbeat_at: new Date(),
        started_at: new Date(),
        attempt: 1,
        options: {
          ...runOptions({ source: 'ledger', ...options }),
          queued: queued({ ledger_run_id: ids.read }),
        } as Prisma.InputJsonObject,
      },
    });
    return toClaimed(row);
  };

  const reclaim: ApplyDb['reclaim'] = async (runId) => {
    const row = await prisma.supplierSyncRun.update({
      where: { id: runId },
      data: {
        status: 'RUNNING',
        claimed_by: owner,
        heartbeat_at: new Date(),
        attempt: { increment: 1 },
      },
    });
    return toClaimed(row);
  };

  const execute: ApplyDb['execute'] = (run, hooks = {}, as = owner) =>
    executorWith(hooks).execute({
      run,
      connection: {
        id: ids.connection,
        store_id: ids.store,
        connector_key: 'roly',
        // The live row is not what an apply executes from (R3).
        config: {},
      },
      creds: null,
      owner: as,
      signal: new AbortController().signal,
      storeGate: () => Promise.resolve('ok'),
    });

  const finish: ApplyDb['finish'] = async (run, result) => {
    await prisma.supplierSyncRun.update({
      where: { id: run.id },
      data: {
        status: result.status,
        error: result.error ?? null,
        report: (result.report ?? undefined) as
          | Prisma.InputJsonObject
          | undefined,
        report_bytes: result.reportBytes ?? null,
        claimed_by: null,
        finished_at: new Date(),
      },
    });
  };

  const apply: ApplyDb['apply'] = async (options) => {
    const run = await newRun(options);
    const result = await execute(run);
    await finish(run, result);
    return result;
  };

  const products: ApplyDb['products'] = () =>
    prisma.product.findMany({
      where: { creator_id: ids.creator, external_ref: { not: null } },
      orderBy: { external_ref: 'asc' },
      select: {
        id: true,
        external_ref: true,
        status: true,
        variants: {
          orderBy: { external_ref: 'asc' },
          select: { id: true, external_ref: true, is_active: true },
        },
      },
    });

  const indexDigest: ApplyDb['indexDigest'] = async () => {
    const where = { store_id: ids.store };
    const items = await prisma.supplierListingItem.findMany({
      where,
      orderBy: { product_id: 'asc' },
    });
    const prices = await prisma.supplierListingPrice.findMany({
      where,
      orderBy: [{ product_id: 'asc' }, { market_key: 'asc' }],
    });
    const titles = await prisma.supplierListingTitle.findMany({
      where,
      orderBy: [{ product_id: 'asc' }, { locale: 'asc' }],
    });
    const facets = await prisma.supplierListingFacetValue.findMany({
      where,
      orderBy: [{ dim: 'asc' }, { key: 'asc' }, { locale: 'asc' }],
    });
    return JSON.stringify({
      items: withoutStamps(items),
      prices: withoutStamps(prices),
      titles: withoutStamps(titles),
      facets: withoutStamps(facets),
    });
  };

  return {
    prisma,
    log,
    storeId: ids.store,
    creatorId: ids.creator,
    connectionId: ids.connection,
    categoryId: ids.category,
    readRunId: ids.read,
    previousRunId: ids.previous,
    owner,
    revalidation,
    listing,
    newRun,
    reclaim,
    executor: executorWith,
    execute,
    finish,
    apply,
    products,
    indexDigest,
    cleanup,
    close: () => prisma.$disconnect(),
  };
}

/** The apply block of a report, without the parts that differ run to run. */
export function comparableApply(
  result: ExecuteResult,
): Record<string, unknown> {
  const report = result.report ?? {};
  const block = (report.apply ?? {}) as Record<string, unknown>;
  const { tx_ms: _tx, stage_ms: _stage, ledger_run_id: _read, ...rest } = block;
  return rest;
}
