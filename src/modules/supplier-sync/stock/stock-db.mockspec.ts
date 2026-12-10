/*
 * Fixture of the database-backed specs of the STOCK run (stock.*.db.spec.ts,
 * plans/namez-business/PHASE4-DESIGN.md section 17, T-D1 to T-D5, T-I3).
 *
 * Only ever used on a client opened by `openGuardedPrisma` (the throwaway
 * load-test database), through the apply fixture: a creator with a store, a
 * connection, the invented pilot ledger, and one import from that ledger so
 * the ledger rows carry their shop variant (products are DRAFT; a spec
 * publishes what it needs).
 *
 * The stock executor is the real one on the real ledger store, run store,
 * shop writer, run store of the import and transaction runner. Replaced:
 * the connector (an in-memory stock answer per warehouse: no supplier call
 * is ever made), the storefront revalidation (a counter) and the listing
 * index (the runner's real graph behind a recorder).
 *
 * Only one run of the connection is active at a time (partial unique index):
 * every helper finishes the run it created.
 *
 * No row here carries a cost or a price.
 */
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import { ApplyTx } from '../apply/tx';
import { ConnectorRegistry } from '../connectors/connector-registry';
import type {
  NormalizedStock,
  SupplierConnector,
} from '../connectors/supplier-connector';
import { ApplyListingIndex } from '../runs/apply-effects';
import { openApplyDb, type ApplyDb, type ApplyDbOptions } from '../runs/apply-db.mockspec';
import { ApplyRunStore } from '../runs/apply-run.store';
import type { ExecuteResult } from '../runs/dry-run.executor';
import type { ClaimedRun } from '../runs/run-claim.service';
import { PrismaStockLedgerStore, StockRunStore } from './stock-ledger';
import { PrismaStockShopWriter } from './stock-shop-writer';
import { StockExecutor, type StockTuning } from './stock.executor';

const REAL_CAPS = new ConnectorRegistry().find('roly')!.capabilities();

/** Records the listing calls of a stock run and passes them on. */
export class RecordingListing extends ApplyListingIndex {
  calls: string[] = [];

  constructor(private readonly inner: ApplyListingIndex) {
    super();
  }

  rebuildProducts(storeId: string, productIds: string[]): Promise<void> {
    this.calls.push(`rebuildProducts:${productIds.length}`);
    return this.inner.rebuildProducts(storeId, productIds);
  }

  refreshRanks(storeId: string): Promise<void> {
    this.calls.push('refreshRanks');
    return this.inner.refreshRanks(storeId);
  }

  rebuildStore(storeId: string): Promise<void> {
    this.calls.push('rebuildStore');
    return this.inner.rebuildStore(storeId);
  }
}

export interface LedgerStockRow {
  supplier_sku: string;
  model_code: string;
  variant_id: string | null;
  stock_qty: number | null;
  stock_detail: Prisma.JsonValue;
  stock_incoming_on: string | null;
  stock_incoming_qty: number | null;
  stock_absent_since: Date | null;
}

export interface StockDb {
  db: ApplyDb;
  /** The stock answer of each warehouse; a spec changes it between runs. */
  answers: Record<string, NormalizedStock[]>;
  /** fetchStock calls, by warehouse. */
  fetches: string[];
  listing: RecordingListing;
  /** Ledger variants with a shop variant, in sku order. */
  imported(): Promise<LedgerStockRow[]>;
  /** Every ledger variant's stock columns, in sku order. */
  ledgerStock(): Promise<LedgerStockRow[]>;
  /** ProductVariant.stock_quantity of the store's variants, by id. */
  shopStock(): Promise<Map<string, number | null>>;
  /** The STOCK schedule row of the connection. */
  schedule(): Promise<{ last_ok_at: Date | null; state: Prisma.JsonValue } | null>;
  /** A RUNNING stock run claimed by `db.owner`. */
  newRun(
    mode: 'DRY_RUN' | 'APPLY',
    options?: Record<string, unknown>,
    queued?: Record<string, unknown>,
  ): Promise<ClaimedRun>;
  /** One attempt of the real executor on the run. */
  execute(
    run: ClaimedRun,
    hooks?: Partial<StockTuning>,
    owner?: string,
  ): Promise<ExecuteResult>;
  /** New run, one attempt, finished as the runner does. */
  run(
    mode: 'DRY_RUN' | 'APPLY',
    options?: Record<string, unknown>,
    queued?: Record<string, unknown>,
  ): Promise<ExecuteResult>;
  /** The default answer: one MU row per imported variant, numbers 1..n. */
  defaultAnswer(): Promise<NormalizedStock[]>;
}

export const stockRow = (
  sku: string,
  onhand: number | null,
  over: Partial<NormalizedStock> = {},
): NormalizedStock => ({
  sku,
  onhand,
  incoming: null,
  incoming_qty: null,
  state: 'A',
  brand: 'roly',
  ...over,
});

const LEDGER_STOCK_SELECT = {
  supplier_sku: true,
  model_code: true,
  variant_id: true,
  stock_qty: true,
  stock_detail: true,
  stock_incoming_on: true,
  stock_incoming_qty: true,
  stock_absent_since: true,
} as const;

export async function openStockDb(
  ns: string,
  opts: ApplyDbOptions = {},
): Promise<StockDb> {
  const db = await openApplyDb(ns, opts);
  // The import: products (DRAFT), shop variants, ledger links.
  const imported = await db.apply();
  if (imported.status !== 'SUCCEEDED') {
    throw new Error(`stock fixture: the import ended ${imported.status}`);
  }
  const service = db.prisma as unknown as PrismaService;
  const answers: Record<string, NormalizedStock[]> = {};
  const fetches: string[] = [];
  const listing = new RecordingListing(db.listing);

  const connector = {
    key: 'roly',
    capabilities: () => REAL_CAPS,
    createTokenSource: () => ({
      get: () => Promise.resolve('fake-token'),
      renew: () => Promise.resolve('fake-token'),
    }),
    fetchStock: (
      _ctx: unknown,
      warehouse: string,
      onRow: (row: NormalizedStock) => void,
    ) => {
      fetches.push(warehouse);
      const rows = answers[warehouse] ?? [];
      rows.forEach(onRow);
      return Promise.resolve({ rows: rows.length });
    },
  } as unknown as SupplierConnector;
  const registry = {
    find: (key: string) => (key === 'roly' ? connector : null),
    keys: () => ['roly'],
    all: () => [connector],
  } as unknown as ConnectorRegistry;

  const executorWith = (hooks: Partial<StockTuning> = {}) => {
    const tx = new ApplyTx(service);
    return new StockExecutor(
      new ApplyRunStore(service),
      new StockRunStore(service, tx),
      new PrismaStockLedgerStore(service, tx),
      new PrismaStockShopWriter(service, tx, () => Promise.resolve()),
      registry,
      listing,
      db.revalidation,
      () => ({}) as never,
      { sleep: () => Promise.resolve(), now: () => Date.now(), ...hooks },
    );
  };

  const ledgerStock: StockDb['ledgerStock'] = () =>
    db.prisma.supplierVariant.findMany({
      where: { connection_id: db.connectionId },
      orderBy: { supplier_sku: 'asc' },
      select: LEDGER_STOCK_SELECT,
    });

  const importedRows: StockDb['imported'] = () =>
    db.prisma.supplierVariant.findMany({
      where: { connection_id: db.connectionId, variant_id: { not: null } },
      orderBy: { supplier_sku: 'asc' },
      select: LEDGER_STOCK_SELECT,
    });

  const shopStock: StockDb['shopStock'] = async () => {
    const rows = await db.prisma.productVariant.findMany({
      where: { product: { creator_id: db.creatorId } },
      orderBy: { id: 'asc' },
      select: { id: true, stock_quantity: true },
    });
    return new Map(rows.map((r) => [r.id, r.stock_quantity]));
  };

  const schedule: StockDb['schedule'] = () =>
    db.prisma.supplierSyncSchedule.findFirst({
      where: { connection_id: db.connectionId, kind: 'STOCK' },
      select: { last_ok_at: true, state: true },
    });

  const newRun: StockDb['newRun'] = async (mode, options = {}, queued = {}) => {
    const row = await db.prisma.supplierSyncRun.create({
      data: {
        connection_id: db.connectionId,
        store_id: db.storeId,
        kind: 'STOCK',
        mode,
        status: 'RUNNING',
        claimed_by: db.owner,
        heartbeat_at: new Date(),
        started_at: new Date(),
        attempt: 1,
        options: {
          trigger: 'manual',
          ...options,
          queued: {
            environment: 'production',
            brand: 'roly',
            warehouses: ['MU'],
            stock_absent_means: 'unknown',
            stale_after_h: 120,
            write_pause_ms: 0,
            shapes_source: 'probe',
            dry_run_id: null,
            ...queued,
          },
        } as Prisma.InputJsonObject,
      },
    });
    return {
      id: row.id,
      connection_id: db.connectionId,
      store_id: db.storeId,
      kind: row.kind,
      mode: row.mode,
      options: row.options,
      cursor: row.cursor,
      stats: row.stats,
      attempt: row.attempt,
    };
  };

  const execute: StockDb['execute'] = (run, hooks = {}, owner = db.owner) =>
    executorWith(hooks).execute({
      run,
      connection: {
        id: db.connectionId,
        store_id: db.storeId,
        connector_key: 'roly',
        // The live row is not what a run executes from (R3).
        config: {},
      },
      creds: { username: 'fixture-user', password: 'fixture-pass' },
      owner,
      signal: new AbortController().signal,
      storeGate: () => Promise.resolve('ok'),
    });

  const run: StockDb['run'] = async (mode, options, queued) => {
    const claimed = await newRun(mode, options, queued);
    const result = await execute(claimed);
    await db.finish(claimed, result);
    return result;
  };

  const defaultAnswer: StockDb['defaultAnswer'] = async () =>
    (await importedRows()).map((r, i) => stockRow(r.supplier_sku, i + 1));

  return {
    db,
    answers,
    fetches,
    listing,
    imported: importedRows,
    ledgerStock,
    shopStock,
    schedule,
    newRun,
    execute,
    run,
    defaultAnswer,
  };
}
