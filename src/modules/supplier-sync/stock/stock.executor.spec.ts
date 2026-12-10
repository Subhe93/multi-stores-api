import type { PlanIssue } from '../apply/apply.types';
import { ApplyLockTimeoutError } from '../apply/apply.types';
import { ConnectorRegistry } from '../connectors/connector-registry';
import type {
  NormalizedStock,
  SupplierConnector,
} from '../connectors/supplier-connector';
import { SupplierError } from '../connectors/supplier-errors';
import type { ApplyListingIndex, ApplyRevalidation } from '../runs/apply-effects';
import type { ApplyRunStore, StoreFacts } from '../runs/apply-run.store';
import type { ApplyExecuteInput } from '../runs/apply.executor';
import { RunLostError } from '../runs/dry-run.executor';
import { emptyRunStats, type RunStats } from '../runs/run-state';
import type {
  StockRunStore,
  StockScheduleView,
  StockShopModel,
  StockStampState,
} from './stock-ledger';
import { StockExecutor } from './stock.executor';
import { emptyStockRunStats } from './stock.types';
import type {
  StockLedgerChange,
  StockLedgerRow,
  StockLedgerStore,
  StockShopBatchResult,
  StockShopTarget,
  StockShopWriter,
  StockWriteScope,
} from './stock.types';

/*
 * The STOCK executor against in-memory ports (PHASE4-DESIGN 3.1, 3.5, 3.6,
 * 3.8): stage order, a dry run writes nothing, a guard stops before any
 * write, the stamp moves only after a good APPLY, one revalidation only
 * after a published write, a resumed run writes nothing twice.
 */

const NOW = new Date('2026-12-10T04:00:00Z');
const REAL_CAPS = new ConnectorRegistry().find('roly')!.capabilities();

interface World {
  ledger: StockLedgerRow[];
  answers: Record<string, NormalizedStock[]>;
  /** Failing warehouse fetches: warehouse -> error. */
  fetchErrors: Record<string, Error>;
  models: StockShopModel[];
  schedule: StockScheduleView | null;
  store: StoreFacts | null;
  gate: string;
  /** Shop: variant id -> quantity; product of each variant; published products. */
  shop: Map<string, number | null>;
  published: Set<string>;
  productOf: Map<string, string>;
  check: 'ok' | 'lost' | 'cancelled';
}

interface Records {
  calls: string[];
  commits: { stats: RunStats; issues: PlanIssue[]; cursor?: unknown }[];
  chunks: StockLedgerChange[][];
  batches: StockShopTarget[][];
  stamps: { at: Date; facts: StockStampState }[];
  reindexed: string[][];
  storeRebuilds: number;
  revalidations: number;
}

let n = 0;
function ledgerRow(over: Partial<StockLedgerRow> = {}): StockLedgerRow {
  n += 1;
  const id = String(n).padStart(4, '0');
  return {
    id: `l-${id}`,
    supplier_sku: `SKU-${id}`,
    model_code: 'M1',
    state: 'ACTIVE',
    variant_id: `v-${id}`,
    stock_qty: null,
    stock_detail: null,
    stock_incoming_on: null,
    stock_incoming_qty: null,
    stock_absent_since: null,
    stock_changed_at: null,
    ...over,
  };
}

const stockRow = (sku: string, onhand: number | null): NormalizedStock => ({
  sku,
  onhand,
  incoming: null,
  incoming_qty: null,
  state: null,
  brand: 'roly',
});

function world(over: Partial<World> = {}): World {
  const rows = [
    ledgerRow({ model_code: 'M1' }),
    ledgerRow({ model_code: 'M1' }),
    ledgerRow({ model_code: 'M2' }),
  ];
  return {
    ledger: rows,
    answers: {
      MU: rows.map((r, i) => stockRow(r.supplier_sku, (i + 1) * 10)),
    },
    fetchErrors: {},
    models: [
      { supplier_code: 'M1', product_id: 'p-1' },
      { supplier_code: 'M2', product_id: 'p-2' },
    ],
    schedule: null,
    store: { creator_id: 'creator-1', primary_locale: 'sv', live: true },
    gate: 'ok',
    shop: new Map(rows.map((r) => [r.variant_id!, null])),
    published: new Set(['p-1']),
    productOf: new Map(
      rows.map((r) => [r.variant_id!, r.model_code === 'M1' ? 'p-1' : 'p-2']),
    ),
    check: 'ok',
    ...over,
  };
}

function build(
  w: World,
  opts: { ledgerLockFailures?: number; afterChunk?: () => void } = {},
) {
  const rec: Records = {
    calls: [],
    commits: [],
    chunks: [],
    batches: [],
    stamps: [],
    reindexed: [],
    storeRebuilds: 0,
    revalidations: 0,
  };
  let lockFailures = opts.ledgerLockFailures ?? 0;
  const runs = {
    readStore: async () => w.store,
    checkRun: async () => w.check,
    commit: async (
      _run: unknown,
      _owner: string,
      data: { stats: RunStats; issues: PlanIssue[]; cursor?: unknown },
    ) => {
      rec.commits.push(JSON.parse(JSON.stringify(data)));
    },
  } as unknown as ApplyRunStore;
  const store = {
    shopModels: async () => w.models,
    readSchedule: async () => w.schedule,
    stamp: async (_s: StockWriteScope, at: Date, facts: StockStampState) => {
      rec.stamps.push({ at, facts });
    },
  } as unknown as StockRunStore;
  const ledger = {
    readPage: async (_c: string, after: string | null, limit: number) =>
      w.ledger
        .filter((r) => after === null || r.id > after)
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .slice(0, limit),
    writeChunk: async (_s: StockWriteScope, changes: StockLedgerChange[]) => {
      if (lockFailures > 0) {
        lockFailures -= 1;
        throw new ApplyLockTimeoutError();
      }
      rec.chunks.push(changes);
      for (const c of changes) {
        const row = w.ledger.find((r) => r.supplier_sku === c.supplier_sku)!;
        Object.assign(row, {
          stock_qty: c.stock_qty,
          stock_detail: c.stock_detail,
          stock_incoming_on: c.stock_incoming_on,
          stock_incoming_qty: c.stock_incoming_qty,
          stock_absent_since: c.stock_absent_since,
          stock_changed_at: c.stock_changed_at,
        });
      }
      return changes.length;
    },
  } as unknown as StockLedgerStore;
  const shop = {
    writeBatch: async (
      _s: StockWriteScope,
      targets: StockShopTarget[],
    ): Promise<StockShopBatchResult> => {
      rec.batches.push(targets);
      const written = new Set<string>();
      let variants = 0;
      for (const t of targets) {
        if (w.shop.get(t.variant_id) === t.target) continue;
        w.shop.set(t.variant_id, t.target);
        written.add(w.productOf.get(t.variant_id)!);
        variants += 1;
      }
      return {
        models_read: new Set(targets.map((t) => t.model_code)).size,
        models_written: written.size,
        variants_written: variants,
        skipped_tracking_off: [],
        skipped_gone: 0,
        lock_timeouts: [],
        published_product_ids: [...written].filter((p) => w.published.has(p)),
      };
    },
  } as unknown as StockShopWriter;
  const connector = {
    key: 'roly',
    capabilities: () => REAL_CAPS,
    createTokenSource: () => ({
      get: async () => {
        rec.calls.push('login');
        return 'token';
      },
      renew: async () => 'token',
    }),
    fetchStock: async (
      _ctx: unknown,
      warehouse: string,
      onRow: (r: NormalizedStock) => void,
    ) => {
      rec.calls.push(`stock:${warehouse}`);
      const err = w.fetchErrors[warehouse];
      if (err) throw err;
      const rows = w.answers[warehouse] ?? [];
      rows.forEach(onRow);
      return { rows: rows.length };
    },
  } as unknown as SupplierConnector;
  const connectors = {
    find: (key: string) => (key === 'roly' ? connector : null),
  } as unknown as ConnectorRegistry;
  const listing = {
    rebuildProducts: async (_s: string, ids: string[]) => {
      rec.reindexed.push(ids);
    },
    refreshRanks: async () => undefined,
    rebuildStore: async () => {
      rec.storeRebuilds += 1;
    },
  } as unknown as ApplyListingIndex;
  const revalidation = {
    storeChanged: async () => {
      rec.revalidations += 1;
    },
  } as unknown as ApplyRevalidation;
  const executor = new StockExecutor(
    runs,
    store,
    ledger,
    shop,
    connectors,
    listing,
    revalidation,
    () => ({}) as never,
    {
      sleep: async () => undefined,
      now: () => NOW.getTime(),
      afterChunk: opts.afterChunk,
    },
  );
  return { executor, rec };
}

function input(
  mode: 'DRY_RUN' | 'APPLY',
  over: {
    options?: Record<string, unknown>;
    stats?: unknown;
    signal?: AbortSignal;
    queued?: Record<string, unknown>;
  } = {},
): ApplyExecuteInput {
  return {
    run: {
      id: 'run-1',
      connection_id: 'conn-1',
      store_id: 'store-1',
      kind: 'STOCK',
      mode,
      options: {
        trigger: 'manual',
        ...over.options,
        queued: {
          environment: 'production',
          brand: 'roly',
          warehouses: ['MU'],
          stock_absent_means: 'unknown',
          stale_after_h: 120,
          write_pause_ms: 0,
          shapes_source: 'probe',
          dry_run_id: null,
          ...over.queued,
        },
      },
      cursor: null,
      stats: over.stats ?? null,
      attempt: 1,
    },
    connection: {
      id: 'conn-1',
      store_id: 'store-1',
      connector_key: 'roly',
      config: {},
    },
    creds: { username: 'SECRET-USER', password: 'SECRET-PASS' },
    owner: 'runner-1',
    signal: over.signal ?? new AbortController().signal,
    storeGate: async () => 'ok',
  };
}

const issuesOf = (rec: Records) => rec.commits.flatMap((c) => c.issues);

describe('StockExecutor', () => {
  it('APPLY: login, one call per warehouse, ledger, shop, stamp, one flush', async () => {
    const w = world();
    const { executor, rec } = build(w);
    const res = await executor.execute(input('APPLY'));
    expect(res.status).toBe('SUCCEEDED');
    expect(res.error).toBeNull();
    expect(rec.calls).toEqual(['login', 'stock:MU']);
    expect(rec.chunks).toHaveLength(1);
    expect(rec.chunks[0].map((c) => c.stock_qty)).toEqual([10, 20, 30]);
    expect([...w.shop.values()]).toEqual([10, 20, 30]);
    expect(rec.reindexed).toEqual([['p-1']]);
    expect(rec.revalidations).toBe(1);
    expect(rec.stamps).toHaveLength(1);
    expect(rec.stamps[0].facts).toEqual({
      rows_by_warehouse: { MU: 3 },
      matched_share: 1,
      warehouses: ['MU'],
      brand: 'roly',
    });
    expect(res.stats.stock_run).toMatchObject({
      ledger_variants: 3,
      matched_variants: 3,
      changes: { ledger_rows: 3, to_known: 3 },
      shop: { models_written: 2, variants_written: 3 },
      index_products: 1,
      revalidated: true,
      public_pending: false,
    });
    expect(res.report).toMatchObject({
      stock: { meta: { mode: 'APPLY', failed_code: null, stage: 'report' } },
    });
    // The report and the stats hold counts only: no quantity of a sku.
    expect(JSON.stringify(res.report)).not.toMatch(/SKU-|"10"|SECRET/);
  });

  it('a second run with the same answer writes nothing and does not flush', async () => {
    const w = world();
    await build(w).executor.execute(input('APPLY'));
    const { executor, rec } = build(w);
    const res = await executor.execute(input('APPLY'));
    expect(res.status).toBe('SUCCEEDED');
    expect(rec.chunks).toEqual([]);
    expect(rec.revalidations).toBe(0);
    expect(rec.reindexed).toEqual([]);
    // The stamp still moves: the read was good.
    expect(rec.stamps).toHaveLength(1);
    // No public mark was ever stored for a batch without a ledger change.
    expect(rec.commits.some((c) => c.stats.stock_run?.public_pending)).toBe(
      false,
    );
  });

  it('DRY_RUN: reads and judges, writes nothing, does not move the stamp', async () => {
    const w = world();
    const { executor, rec } = build(w);
    const res = await executor.execute(input('DRY_RUN'));
    expect(res.status).toBe('SUCCEEDED');
    expect(rec.calls).toEqual(['login', 'stock:MU']);
    expect(rec.chunks).toEqual([]);
    expect(rec.batches).toEqual([]);
    expect(rec.stamps).toEqual([]);
    expect(rec.revalidations).toBe(0);
    expect(res.stats.stock_run?.changes.ledger_rows).toBe(3);
  });

  it('a blocking guard stops before any write and does not move the stamp', async () => {
    const w = world({ answers: { MU: [] } });
    const { executor, rec } = build(w);
    const res = await executor.execute(input('APPLY'));
    expect(res.status).toBe('FAILED');
    expect(res.error).toMatch(/^STOCK_ANSWER_EMPTY: /);
    expect(rec.chunks).toEqual([]);
    expect(rec.batches).toEqual([]);
    expect(rec.stamps).toEqual([]);
    expect(issuesOf(rec).map((i) => i.code)).toContain('STOCK_ANSWER_EMPTY');
    expect(res.stats.stock_run?.guards.blocking).toEqual(['STOCK_ANSWER_EMPTY']);
  });

  it('a short answer against the last good run stops; accept_guard lets a manual run through', async () => {
    const many = Array.from({ length: 120 }, () => ledgerRow());
    const schedule: StockScheduleView = {
      settings: {},
      state: {
        rows_by_warehouse: { MU: 1000 },
        matched_share: 0.9,
        warehouses: ['MU'],
        brand: 'roly',
      },
      last_ok_at: new Date('2026-12-08T04:00:00Z'),
    };
    const answers = {
      MU: many.slice(0, 100).map((r) => stockRow(r.supplier_sku, 1)),
    };
    const blocked = build(world({ ledger: many, answers, schedule, models: [] }));
    const res = await blocked.executor.execute(input('APPLY'));
    expect(res.error).toMatch(/^STOCK_ANSWER_SHORT: /);
    expect(blocked.rec.chunks).toEqual([]);

    const ok = build(world({ ledger: many, answers, schedule, models: [] }));
    const accepted = await ok.executor.execute(
      input('APPLY', { options: { accept_guard: true } }),
    );
    expect(accepted.status).toBe('SUCCEEDED');
    expect(accepted.stats.stock_run?.guards.accepted).toEqual([
      'STOCK_ANSWER_SHORT',
    ]);
    const warn = issuesOf(ok.rec).find(
      (i) => (i.code as string) === 'STOCK_ANSWER_SHORT',
    );
    expect(warn?.level).toBe('WARN');

    // A scheduled run never carries it.
    const sched = build(world({ ledger: many, answers, schedule, models: [] }));
    const scheduled = await sched.executor.execute(
      input('APPLY', { options: { accept_guard: true, trigger: 'schedule' } }),
    );
    expect(scheduled.error).toMatch(/^STOCK_ANSWER_SHORT: /);
  });

  it('APPLY in a test environment and a withdrawn app stop before any call', async () => {
    const env = build(world());
    const dev = await env.executor.execute(
      input('APPLY', { queued: { environment: 'development' } }),
    );
    expect(dev.error).toMatch(/^GUARD_ENV_DEVELOPMENT: /);
    expect(env.rec.calls).toEqual([]);
    // A dry run is allowed there.
    const dry = build(world());
    const ok = await dry.executor.execute(
      input('DRY_RUN', { queued: { environment: 'development' } }),
    );
    expect(ok.status).toBe('SUCCEEDED');

    const off = build(world());
    const offInput = input('APPLY');
    offInput.storeGate = async () => 'app_off';
    const r = await off.executor.execute(offInput);
    expect(r.error).toMatch(/^GUARD_APP_OFF: /);
    expect(off.rec.calls).toEqual([]);

    const gone = build(world({ store: null }));
    const g = await gone.executor.execute(input('APPLY'));
    expect(g.error).toMatch(/^GUARD_STORE_UNREADABLE: /);
  });

  it('refuses a run without its queued settings', async () => {
    const { executor } = build(world());
    const bad = input('APPLY');
    bad.run.options = { trigger: 'manual' };
    const res = await executor.execute(bad);
    expect(res.error).toMatch(/^SUPPLIER_RUN_OPTIONS_INVALID: /);
  });

  it('a supplier error fails the run with its code and without the login', async () => {
    const w = world({
      fetchErrors: {
        MU: new SupplierError('SUPPLIER_UNAVAILABLE', 'the supplier answered 503'),
      },
    });
    const { executor, rec } = build(w);
    const res = await executor.execute(input('APPLY'));
    expect(res.status).toBe('FAILED');
    expect(res.error).toBe('SUPPLIER_UNAVAILABLE: the supplier answered 503');
    expect(rec.chunks).toEqual([]);
    expect(rec.stamps).toEqual([]);
  });

  it('a shutdown during the fetch hands the run back', async () => {
    const w = world({
      fetchErrors: {
        MU: new SupplierError('SUPPLIER_CANCELLED', 'stopped', {
          shutdown: true,
        }),
      },
    });
    const { executor } = build(w);
    await expect(executor.execute(input('APPLY'))).rejects.toMatchObject({
      code: 'SUPPLIER_CANCELLED',
      shutdown: true,
    });
  });

  it('a cancel request ends CANCELLED; a lost claim throws', async () => {
    const cancelled = build(world({ check: 'cancelled' }));
    const res = await cancelled.executor.execute(input('APPLY'));
    expect(res.status).toBe('CANCELLED');
    expect(cancelled.rec.chunks).toEqual([]);

    const lost = build(world({ check: 'lost' }));
    await expect(lost.executor.execute(input('APPLY'))).rejects.toBeInstanceOf(
      RunLostError,
    );
  });

  it('a ledger lock timeout is retried once, then fails the run', async () => {
    const once = build(world(), { ledgerLockFailures: 1 });
    expect((await once.executor.execute(input('APPLY'))).status).toBe(
      'SUCCEEDED',
    );
    const twice = build(world(), { ledgerLockFailures: 2 });
    const res = await twice.executor.execute(input('APPLY'));
    expect(res.error).toMatch(/^WRITE_LOCK_TIMEOUT: /);
    expect(twice.rec.stamps).toEqual([]);
  });

  it('a run resumed after a crash in the shop stage writes nothing twice and flushes once', async () => {
    const w = world();
    // Crash after the ledger: the shop is not written.
    const { executor: ex1, rec: rec1 } = build(w, {
      afterChunk: () => {
        throw new Error('process died');
      },
    });
    const died = await ex1.execute(input('APPLY'));
    expect(died.status).toBe('FAILED');
    expect(rec1.chunks).toHaveLength(1);
    // A failed attempt before any shop write owes no flush.
    expect(rec1.revalidations).toBe(0);

    const { executor: ex2, rec: rec2 } = build(w);
    const resumed = await ex2.execute(
      input('APPLY', { stats: died.stats as unknown }),
    );
    expect(resumed.status).toBe('SUCCEEDED');
    // The ledger compares as unchanged: nothing written twice.
    expect(rec2.chunks).toEqual([]);
    // The shop still gets the numbers, and one flush.
    expect([...w.shop.values()]).toEqual([10, 20, 30]);
    expect(rec2.revalidations).toBe(1);
  });

  it('a public mark left by a dead attempt is flushed by the next one', async () => {
    const w = world();
    // Every variant already shows the right number: nothing to write.
    for (const r of w.ledger) {
      r.stock_qty = 10;
      r.stock_changed_at = NOW;
    }
    w.answers = { MU: w.ledger.map((r) => stockRow(r.supplier_sku, 10)) };
    for (const id of w.shop.keys()) w.shop.set(id, 10);
    const { executor, rec } = build(w);
    const res = await executor.execute(
      input('APPLY', {
        stats: {
          ...emptyRunStats(),
          stock_run: { ...emptyStockRunStats(), public_pending: true },
        },
      }),
    );
    expect(res.status).toBe('SUCCEEDED');
    expect(rec.revalidations).toBe(1);
    expect(res.stats.stock_run?.public_pending).toBe(false);
  });

  it('a draft-only store writes the shop without a flush or an index call', async () => {
    const w = world({ published: new Set() });
    const { executor, rec } = build(w);
    const res = await executor.execute(input('APPLY'));
    expect(res.status).toBe('SUCCEEDED');
    expect([...w.shop.values()]).toEqual([10, 20, 30]);
    expect(rec.reindexed).toEqual([]);
    expect(rec.revalidations).toBe(0);
    expect(res.stats.stock_run?.public_pending).toBe(false);
  });

  it('a variant absent from the answer keeps its number until stale_after_h', async () => {
    const w = world();
    await build(w).executor.execute(input('APPLY'));
    // The supplier stops listing the first item.
    w.answers = { MU: w.answers.MU.slice(1) };
    const { executor, rec } = build(w);
    await executor.execute(input('APPLY'));
    expect(rec.chunks[0]).toHaveLength(1);
    expect(rec.chunks[0][0]).toMatchObject({
      stock_qty: 10,
      stock_absent_since: NOW,
    });
    expect([...w.shop.values()][0]).toBe(10);
  });
});
