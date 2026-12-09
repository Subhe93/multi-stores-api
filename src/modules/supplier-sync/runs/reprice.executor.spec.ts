/*
 * T-U6: the REPRICE executor (plans/namez-business/PHASE3-DESIGN.md,
 * sections 7 and 8) on fakes of its ports.
 *
 * The pure price functions are the REAL ones (planner, digest, guards, rule
 * set parser): the numbers below are the design's own example (bases 3.40 /
 * 3.90 / 4.40 EUR give 76 / 87 / 98 kr with the default SEK rule). The
 * ledger, the shop rows, the writer, the rule set store, the listing index,
 * the storefront flush and the run row are in memory. The writer applies a
 * plan to the in-memory rows, so a second plan of a written model comes out
 * unchanged, as on a database.
 *
 * No database, no supplier, no network.
 */
import { DEFAULT_QUOTE_TIERS } from '@multi-stores/core/quote-bands';
import { ApplyRunLostError, type WriteScope } from '../apply/apply.types';
import { SupplierError } from '../connectors/supplier-errors';
import {
  DEFAULT_RULE_SET,
  REPORT_KEY_REPRICE,
  REPORT_KEY_REPRICE_PREVIEW,
  type PriceAction,
} from '../pricing/pricing.constants';
import {
  PriceLedgerReader,
  PriceWriter,
  RepriceListingIndex,
  RuleSetStore,
  ShopPriceReader,
  type LedgerPricedModel,
  type ModelPricePlan,
  type PriceGuardInput,
  type PriceGuardResult,
  type PriceWriteContext,
  type PriceWriteResult,
  type PricedVariantInput,
  type RepriceFilter,
  type RepricePreviewBlock,
  type RepriceReportBlock,
  type RuleSet,
  type RuleSetRow,
  type ShopPriceBatch,
  type ShopPriceState,
} from '../pricing/pricing.types';
import { evaluatePriceGuards } from '../pricing/price-guards';
import { ApplyRevalidation } from './apply-effects';
import type { RunCheck } from './apply-run.store';
import { RunLostError, type ExecuteResult } from './dry-run.executor';
import { RepriceExecutor, type RepriceTuning } from './reprice.executor';
import {
  emptyActionCounts,
  emptySaleStateCounts,
  type RepriceRunStats,
} from './reprice-report';
import type {
  RepriceIssue,
  RepriceRunStore,
  RepriceStoreFacts,
} from './reprice-run.store';
import type { ClaimedRun } from './run-claim.service';

const FINGERPRINT = 'f'.repeat(64);
const RUN_ID = 'run-1';
const OWNER = 'runner#1';

// Invented supplier amounts with four places, so that none of them can be
// mistaken for a sale price in the privacy checks below.
const BASES = ['3.4011', '3.9011', '4.4011'];
const COST = '1.7033';
const DETAIL_AMOUNT = '1.9761';
/** What the default SEK rule (x 2 x 11.05, up to 1 kr) gives for BASES. */
const SALE = ['76.00', '87.00', '98.00'];
const ADJUSTMENT = ['0.00', '11.00', '22.00'];

const codeOf = (i: number): string => `M${String(i).padStart(3, '0')}`;

interface WorldModel {
  ledger: LedgerPricedModel;
  shop: ShopPriceState | null;
}

/** Everything a REPRICE run reads and writes, in memory. */
class World {
  models = new Map<string, WorldModel>();
  /** SupplierModel.price_run_id / price_action. */
  actions = new Map<string, { run: string; action: PriceAction }>();
  ruleSet: RuleSet = structuredClone(DEFAULT_RULE_SET) as RuleSet;
  ruleRow: RuleSetRow | null;
  appliedVersions: number[] = [];
  storeFacts: RepriceStoreFacts | null = {
    creator_id: 'creator-1',
    primary_locale: 'sv',
    currency: 'SEK',
  };
  tiers: typeof DEFAULT_QUOTE_TIERS | null = null;
  listingStatus: string | null = 'READY';
  gate: () => string = () => 'ok';
  check: () => RunCheck = () => 'ok';
  /** The run row: what the last commit stored. */
  row: { cursor: unknown; stats: unknown } = { cursor: null, stats: null };
  commits: {
    cursor?: unknown;
    progress?: unknown;
    issues: RepriceIssue[];
  }[] = [];
  issues: RepriceIssue[] = [];
  ended: { id: string; store_id: string }[] = [];
  cleared: string[] = [];

  constructor(count: number, opts: { published?: string[] } = {}) {
    const published = new Set(opts.published ?? []);
    for (let i = 1; i <= count; i++) {
      const code = codeOf(i);
      const variants: PricedVariantInput[] = BASES.map((base, n) => ({
        supplier_sku: `${code}-${n + 1}`,
        variant_id: `v-${code}-${n + 1}`,
        base,
        cost: COST,
        price_state: 'ok',
        wants_active: true,
        sync_deactivated: false,
        last: {
          sale_amount: null,
          sale_base: null,
          sale_state: null,
          sale_rule_version: null,
          pending: null,
        },
      }));
      this.models.set(code, {
        ledger: {
          supplier_code: code,
          origin: 'roly',
          product_id: `p-${code}`,
          state: null,
          applied_status: published.has(code) ? 'PUBLISHED' : 'DRAFT',
          variants,
          margin: variants.map((v) => ({
            supplier_sku: v.supplier_sku,
            cost: COST,
            detail: { customer: { unit: DETAIL_AMOUNT } },
            pack_units: null,
            box_units: null,
          })),
        },
        shop: {
          product_id: `p-${code}`,
          base_price: '0.00',
          status: published.has(code) ? 'PUBLISHED' : 'DRAFT',
          variants: variants.map((v) => ({
            id: v.variant_id as string,
            price_adjustment: '0.00',
            is_active: true,
          })),
        },
      });
    }
    this.ruleRow = this.rowOf('DRAFT');
  }

  rowOf(status: RuleSetRow['status'], over: Partial<RuleSetRow> = {}) {
    const at = new Date(0);
    return {
      id: 'rs-1',
      connection_id: 'conn-1',
      store_id: 'store-1',
      version: 1,
      status,
      rules: this.ruleSet as unknown,
      fingerprint: FINGERPRINT,
      note: null,
      created_by: null,
      created_at: at,
      updated_at: at,
      frozen_at: at,
      applied_at: null,
      applied_run_id: null,
      ...over,
    } satisfies RuleSetRow;
  }

  variant(code: string, n: number): PricedVariantInput {
    return this.models.get(code)!.ledger.variants[n];
  }

  shopOf(code: string): ShopPriceState {
    return this.models.get(code)!.shop!;
  }

  /** The absolute sale prices of a model as the shop rows hold them. */
  prices(code: string): string[] {
    const shop = this.shopOf(code);
    const cents = (text: string) => Math.round(Number(text) * 100);
    return shop.variants.map((v) =>
      ((cents(shop.base_price) + cents(v.price_adjustment)) / 100).toFixed(2),
    );
  }

  /** What a PriceWriter transaction does, on the in-memory rows. */
  applyPlan(plan: ModelPricePlan, runId: string): void {
    const model = this.models.get(plan.supplier_code)!;
    const shop = model.shop;
    if (shop) {
      if (plan.base_price_changed && plan.base_price !== null) {
        shop.base_price = plan.base_price;
      }
      if (plan.zero_guard) shop.status = 'DRAFT';
    }
    for (const v of plan.variants) {
      const row = shop?.variants.find((s) => s.id === v.variant_id);
      if (row) {
        if (v.price_adjustment !== null) {
          row.price_adjustment = v.price_adjustment;
        }
        if (v.set_active !== null) row.is_active = v.set_active;
      }
      const ledger = model.ledger.variants.find(
        (l) => l.supplier_sku === v.supplier_sku,
      );
      if (ledger && v.ledger) {
        ledger.last = {
          ...ledger.last,
          sale_amount: v.ledger.sale_amount,
          sale_base: v.ledger.sale_base,
          sale_state: v.ledger.sale_state,
          sale_rule_version: v.ledger.sale_rule_version,
        };
        if (v.ledger.sync_deactivated !== null) {
          ledger.sync_deactivated = v.ledger.sync_deactivated;
        }
      }
    }
    model.ledger.state = plan.next_state;
    this.actions.set(plan.supplier_code, { run: runId, action: plan.action });
  }
}

class FakeLedger extends PriceLedgerReader {
  batches: (string | null)[] = [];
  counts = 0;
  reads: string[][] = [];
  /** Returns the batch in the wrong order (a broken reader). */
  scramble = false;

  constructor(private readonly world: World) {
    super();
  }

  private selection(filter: RepriceFilter): LedgerPricedModel[] {
    return [...this.world.models.values()]
      .map((m) => m.ledger)
      .filter((m) => m.product_id !== null)
      .filter(
        (m) =>
          !filter.model_codes || filter.model_codes.includes(m.supplier_code),
      )
      .sort((a, b) => (a.supplier_code < b.supplier_code ? -1 : 1));
  }

  nextBatch(filter: RepriceFilter, after: string | null, limit: number) {
    this.batches.push(after);
    const rows = this.selection(filter)
      .filter((m) => after === null || m.supplier_code > after)
      .slice(0, limit);
    return Promise.resolve(
      structuredClone(this.scramble ? rows.reverse() : rows),
    );
  }

  countModels(filter: RepriceFilter) {
    this.counts += 1;
    return Promise.resolve(this.selection(filter).length);
  }

  readModels(_filter: RepriceFilter, codes: string[]) {
    this.reads.push(codes);
    return Promise.resolve(
      structuredClone(
        codes
          .map((c) => this.world.models.get(c)?.ledger)
          .filter((m): m is LedgerPricedModel => !!m),
      ),
    );
  }
}

class FakeShop extends ShopPriceReader {
  reads = 0;

  constructor(private readonly world: World) {
    super();
  }

  read(
    _scope: WriteScope,
    keys: { supplier_code: string; product_id: string | null }[],
  ): Promise<ShopPriceBatch> {
    this.reads += 1;
    const by_code = new Map<string, ShopPriceState>();
    for (const key of keys) {
      const shop = this.world.models.get(key.supplier_code)?.shop;
      if (shop) by_code.set(key.supplier_code, structuredClone(shop));
    }
    return Promise.resolve({ by_code, statements: 2 });
  }
}

class FakeWriter extends PriceWriter {
  /** Model codes in the order they were executed. */
  calls: string[] = [];
  contexts: PriceWriteContext[] = [];
  outcomes: { supplier_code: string; action: PriceAction }[] = [];
  /** Outcomes to answer instead of writing, per model code, in order. */
  script = new Map<string, PriceWriteResult[]>();
  /** Every execute answers this instead of writing. */
  always: PriceWriteResult | null = null;
  lost = false;

  constructor(private readonly world: World) {
    super();
  }

  execute(
    scope: WriteScope,
    plan: ModelPricePlan,
    ctx: PriceWriteContext,
  ): Promise<PriceWriteResult> {
    this.calls.push(plan.supplier_code);
    this.contexts.push(ctx);
    if (this.lost) return Promise.reject(new ApplyRunLostError());
    const scripted = this.script.get(plan.supplier_code)?.shift();
    if (scripted) return Promise.resolve(scripted);
    if (this.always) return Promise.resolve(this.always);
    this.world.applyPlan(plan, scope.run_id);
    return Promise.resolve({
      outcome: 'written',
      statements: 5,
      ms: 7,
      public_change: plan.public_change,
      index_change: plan.index_change,
      zero_guard: plan.zero_guard,
    });
  }

  markOutcomes(
    scope: WriteScope,
    outcomes: { supplier_code: string; action: PriceAction }[],
  ): Promise<void> {
    for (const o of outcomes) {
      this.outcomes.push(o);
      this.world.actions.set(o.supplier_code, {
        run: scope.run_id,
        action: o.action,
      });
    }
    return Promise.resolve();
  }
}

class FakeRuleSets extends RuleSetStore {
  constructor(private readonly world: World) {
    super();
  }
  applied() {
    return Promise.resolve(null);
  }
  draft() {
    return Promise.resolve(null);
  }
  byVersion(_connectionId: string, version: number) {
    const row = this.world.ruleRow;
    return Promise.resolve(row && row.version === version ? row : null);
  }
  history() {
    return Promise.resolve([]);
  }
  saveDraft(): Promise<RuleSetRow> {
    return Promise.reject(new Error('not used'));
  }
  discardDraft() {
    return Promise.resolve(false);
  }
  freeze() {
    return Promise.resolve();
  }
  markApplied(_scope: WriteScope, version: number) {
    this.world.appliedVersions.push(version);
    return Promise.resolve();
  }
  unfinishedVersion() {
    return Promise.resolve(null);
  }
}

class FakeIndex extends RepriceListingIndex {
  calls: unknown[][] = [];
  fail: string | null = null;

  private record(name: string, ...args: unknown[]): Promise<void> {
    this.calls.push([name, ...args]);
    return this.fail === name
      ? Promise.reject(new Error('index down'))
      : Promise.resolve();
  }
  rebuildProducts(storeId: string, ids: string[]) {
    return this.record('rebuildProducts', storeId, ids);
  }
  rebuildPrices(storeId: string) {
    return this.record('rebuildPrices', storeId);
  }
  refreshRanks(storeId: string) {
    return this.record('refreshRanks', storeId);
  }
  rebuildStore(storeId: string) {
    return this.record('rebuildStore', storeId);
  }
  named(name: string): unknown[][] {
    return this.calls.filter((c) => c[0] === name);
  }
}

class FakeRevalidation extends ApplyRevalidation {
  calls: string[] = [];
  storeChanged(storeId: string): Promise<void> {
    this.calls.push(storeId);
    return Promise.resolve();
  }
}

function fakeStore(world: World): RepriceRunStore {
  return {
    readStore: () => Promise.resolve(world.storeFacts),
    quoteTiers: () =>
      Promise.resolve(world.tiers ? world.tiers.map((t) => ({ ...t })) : null),
    listingStatus: () => Promise.resolve(world.listingStatus),
    hasPublishedSynced: () =>
      Promise.resolve(
        [...world.models.values()].some((m) => m.shop?.status === 'PUBLISHED'),
      ),
    checkRun: () => Promise.resolve(world.check()),
    commit: (
      _run: unknown,
      _owner: string,
      data: {
        stats: RepriceRunStats;
        issues: RepriceIssue[];
        cursor?: unknown;
        progress?: unknown;
      },
    ) => {
      world.row.stats = structuredClone(data.stats);
      if (data.cursor) world.row.cursor = structuredClone(data.cursor);
      world.issues.push(...data.issues);
      world.commits.push({
        cursor: data.cursor,
        progress: data.progress,
        issues: data.issues,
      });
      return Promise.resolve();
    },
    outcomeCounts: (_connectionId: string, runId: string) => {
      const models = emptyActionCounts();
      const variants = emptySaleStateCounts();
      for (const [code, mark] of world.actions) {
        if (mark.run !== runId) continue;
        models[mark.action] += 1;
        for (const v of world.models.get(code)!.ledger.variants) {
          if (v.last.sale_state) variants[v.last.sale_state] += 1;
        }
      }
      return Promise.resolve({ models, variants });
    },
    pendingCount: () => Promise.resolve(0),
    endedWithPublicMark: () => Promise.resolve(world.ended),
    clearPublicMark: (runId: string) => {
      world.cleared.push(runId);
      return Promise.resolve();
    },
  } as unknown as RepriceRunStore;
}

function harness(world: World, tuning: RepriceTuning = {}) {
  const ledger = new FakeLedger(world);
  const shop = new FakeShop(world);
  const writer = new FakeWriter(world);
  const ruleSets = new FakeRuleSets(world);
  const index = new FakeIndex();
  const revalidation = new FakeRevalidation();
  const sleeps: number[] = [];
  const hooks: RepriceTuning = {
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    now: () => 1_700_000_000_000,
    ...tuning,
  };
  const executor = new RepriceExecutor(
    fakeStore(world),
    ledger,
    shop,
    writer,
    ruleSets,
    index,
    revalidation,
    hooks,
  );

  const queued = (over: Record<string, unknown> = {}) => ({
    rule_set_version: 1,
    rule_set_fingerprint: FINGERPRINT,
    store_currency: 'SEK',
    ledger_run_id: 'read-1',
    include_outlet: false,
    write_pause_ms: 0,
    shapes_source: 'probe',
    dry_run_id: null,
    ...over,
  });

  /** One attempt on the run row as the world holds it. */
  const attempt = (
    mode: 'DRY_RUN' | 'APPLY',
    options: Record<string, unknown> = {},
    extra: { signal?: AbortSignal; queued?: Record<string, unknown> } = {},
  ): Promise<ExecuteResult> => {
    const run: ClaimedRun = {
      id: RUN_ID,
      connection_id: 'conn-1',
      store_id: 'store-1',
      kind: 'REPRICE',
      mode,
      options: {
        rule_set_version: 1,
        ...options,
        queued: queued(extra.queued),
      },
      cursor: structuredClone(world.row.cursor),
      stats: structuredClone(world.row.stats),
      attempt: 1,
    };
    return executor.execute({
      run,
      connection: { id: 'conn-1', store_id: 'store-1', connector_key: 'roly' },
      owner: OWNER,
      signal: extra.signal ?? new AbortController().signal,
      storeGate: () => Promise.resolve(world.gate()),
    });
  };

  /** A new run row (a dry run and the apply it allows are two runs). */
  const newRun = () => {
    world.row = { cursor: null, stats: null };
    world.commits = [];
  };

  return {
    executor,
    ledger,
    shop,
    writer,
    ruleSets,
    index,
    revalidation,
    sleeps,
    attempt,
    newRun,
  };
}

const previewOf = (result: ExecuteResult): RepricePreviewBlock =>
  (result.report as Record<string, RepricePreviewBlock>)[
    REPORT_KEY_REPRICE_PREVIEW
  ];
const blockOf = (result: ExecuteResult): RepriceReportBlock =>
  (result.report as Record<string, RepriceReportBlock>)[REPORT_KEY_REPRICE];

/** A dry run, then the apply it allows, as two runs of the same world. */
async function previewThenApply(
  world: World,
  h: ReturnType<typeof harness>,
  options: Record<string, unknown> = {},
): Promise<{ preview: RepricePreviewBlock; result: ExecuteResult }> {
  h.newRun();
  const dry = await h.attempt('DRY_RUN', options);
  expect(dry.error).toBeNull();
  const preview = previewOf(dry);
  h.newRun();
  const result = await h.attempt('APPLY', {
    ...options,
    confirm_digest: preview.digest,
  });
  return { preview, result };
}

describe('RepriceExecutor: stages and the dry run', () => {
  it('a dry run plans the whole selection, writes nothing and answers a preview', async () => {
    const world = new World(60);
    const h = harness(world);
    const result = await h.attempt('DRY_RUN');

    expect(result.error).toBeNull();
    expect(result.status).toBe('SUCCEEDED');
    // Three batches of 25, 25 and 10 models, read in key order.
    expect(h.ledger.batches).toEqual([null, 'M025', 'M050']);
    expect(h.writer.calls).toEqual([]);
    expect(h.writer.outcomes).toEqual([]);
    expect(h.index.calls).toEqual([]);
    expect(h.revalidation.calls).toEqual([]);
    expect(world.appliedVersions).toEqual([]);
    expect(world.actions.size).toBe(0);
    expect(world.prices('M001')).toEqual(['0.00', '0.00', '0.00']);

    const preview = previewOf(result);
    expect(preview.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(preview.currency).toBe('SEK');
    expect(preview.ledger_run_id).toBe('read-1');
    expect(preview.rule_set.version).toBe(1);
    expect(preview.counts.models.PRICE).toBe(60);
    expect(preview.counts.variants.first_price).toBe(180);
    expect(preview.counts.priced_before).toBe(0);
    expect(preview.counts.priced_after).toBe(180);
    expect(preview.blocking).toBe(false);
    expect(preview.needs_accept).toEqual([]);
    expect(preview.margin.ran).toBe(false);
    // The other currency of the set is computed, and written nowhere.
    expect(preview.alt.map((a) => [a.currency, a.priced])).toEqual([
      ['EUR', 180],
    ]);
    expect(preview.samples.even).toHaveLength(10);
    expect(preview.samples.even[0]).toEqual({
      model_code: 'M001',
      supplier_sku: 'M001-1',
      old_amount: null,
      new_amount: SALE[0],
      change_pct: null,
    });
    // A dry run has no executed block.
    expect(blockOf(result)).toBeUndefined();
    expect(world.row.cursor).toMatchObject({ stage: 'report' });
  });

  it('an apply goes plan, prices, finalize, report and writes the design example', async () => {
    const world = new World(60);
    const h = harness(world);
    const { preview, result } = await previewThenApply(world, h);

    expect(result.error).toBeNull();
    expect(result.status).toBe('SUCCEEDED');
    const stages = world.commits
      .map((c) => (c.cursor as { stage?: string } | undefined)?.stage)
      .filter((s): s is string => !!s);
    expect([...new Set(stages)]).toEqual([
      'plan',
      'prices',
      'finalize',
      'report',
    ]);
    // Every model once, in key order.
    expect(h.writer.calls).toHaveLength(60);
    expect(h.writer.calls[0]).toBe('M001');
    expect(h.writer.calls[59]).toBe('M060');
    expect(h.writer.contexts[0]).toEqual({ currency: 'SEK', rule_version: 1 });
    for (const code of ['M001', 'M026', 'M060']) {
      expect(world.shopOf(code).base_price).toBe(SALE[0]);
      expect(
        world.shopOf(code).variants.map((v) => v.price_adjustment),
      ).toEqual(ADJUSTMENT);
      expect(world.prices(code)).toEqual(SALE);
    }
    // The rule set becomes the applied one only in finalize.
    expect(world.appliedVersions).toEqual([1]);

    const block = blockOf(result);
    expect(block.finished).toBe(true);
    expect(block.rule_set_version).toBe(1);
    expect(block.models.PRICE).toBe(60);
    expect(block.variants.PRICED).toBe(180);
    expect(block.changes.first_price).toBe(180);
    expect(block.tx_ms.n).toBe(60);
    expect(block.lock_timeouts).toBe(0);
    // Nothing public was written: no index work, no flush.
    expect(block.index).toEqual({
      rebuild_calls: 0,
      price_rebuilds: 0,
      rank_refreshes: 0,
      store_rebuilds: 0,
    });
    expect(block.revalidations).toBe(0);
    expect(h.index.calls).toEqual([]);
    expect(h.revalidation.calls).toEqual([]);
    // The apply recomputed the digest the owner confirmed.
    expect(previewOf(result).digest).toBe(preview.digest);
  });

  it('the same apply again changes nothing: every model unchanged, no write', async () => {
    const world = new World(60);
    const h = harness(world);
    await previewThenApply(world, h);
    const before = JSON.stringify(
      [...world.models.values()].map((m) => m.shop),
    );
    h.writer.calls = [];
    h.writer.outcomes = [];

    const { preview, result } = await previewThenApply(world, h);
    expect(result.status).toBe('SUCCEEDED');
    expect(preview.counts.models.UNCHANGED).toBe(60);
    expect(preview.counts.variants.same).toBe(180);
    expect(preview.counts.priced_before).toBe(180);
    expect(h.writer.calls).toEqual([]);
    expect(h.writer.outcomes).toHaveLength(60);
    expect(new Set(h.writer.outcomes.map((o) => o.action))).toEqual(
      new Set(['UNCHANGED']),
    );
    expect(JSON.stringify([...world.models.values()].map((m) => m.shop))).toBe(
      before,
    );
    expect(blockOf(result).models.UNCHANGED).toBe(60);
    expect(blockOf(result).changes.first_price).toBe(0);
    // What the preview counted is what the apply reports, also when no
    // model is written (design T-D2, T-D3).
    expect(blockOf(result).changes).toEqual(preview.counts.variants);
    expect(blockOf(result).changes.same).toBe(180);
    expect(h.revalidation.calls).toEqual([]);
  });

  it('an apply counts the models it does not write as its preview did', async () => {
    const world = new World(30);
    // One model without any supplier price: hidden by the first apply, then
    // nothing to write for it.
    for (const v of world.models.get('M030')!.ledger.variants) {
      v.base = null;
      v.price_state = 'empty';
    }
    const h = harness(world);
    const first = await previewThenApply(world, h);
    expect(first.result.error).toBeNull();
    expect(blockOf(first.result).changes).toEqual(
      first.preview.counts.variants,
    );

    // One base moves: one model is written, 28 are unchanged, the unpriced
    // one stays as it is.
    world.variant('M017', 1).base = '3.9511';
    const { preview, result } = await previewThenApply(world, h);
    expect(result.error).toBeNull();
    expect(result.status).toBe('SUCCEEDED');
    expect(preview.counts.models.PRICE).toBe(1);
    expect(preview.counts.models.UNPRICED).toBe(1);
    expect(preview.counts.variants.none).toBe(3);
    const block = blockOf(result);
    expect(block.models.PRICE).toBe(1);
    expect(block.models.UNPRICED).toBe(1);
    expect(block.changes).toEqual(preview.counts.variants);
  });

  it('waits the queued pause between two model transactions', async () => {
    const world = new World(3);
    const h = harness(world);
    h.newRun();
    const dry = await h.attempt('DRY_RUN');
    h.newRun();
    await h.attempt(
      'APPLY',
      { confirm_digest: previewOf(dry).digest },
      { queued: { write_pause_ms: 250 } },
    );
    expect(h.sleeps).toEqual([250, 250, 250]);
  });
});

describe('RepriceExecutor: the digest', () => {
  it('is the same for two plans of the same rows', async () => {
    const world = new World(30);
    const h = harness(world);
    const a = previewOf(await h.attempt('DRY_RUN'));
    h.newRun();
    const b = previewOf(await h.attempt('DRY_RUN'));
    expect(a.digest).toBe(b.digest);
  });

  it('differs after one supplier base changed', async () => {
    const world = new World(30);
    const h = harness(world);
    const a = previewOf(await h.attempt('DRY_RUN'));
    world.variant('M017', 1).base = '3.9511';
    h.newRun();
    const b = previewOf(await h.attempt('DRY_RUN'));
    expect(b.digest).not.toBe(a.digest);
  });

  it('an apply whose plan differs from the confirmed one fails before the first write', async () => {
    const world = new World(30);
    const h = harness(world);
    const dry = previewOf(await h.attempt('DRY_RUN'));
    // The ledger moves between the preview and the apply.
    world.variant('M017', 1).base = '3.9511';
    h.newRun();
    const result = await h.attempt('APPLY', { confirm_digest: dry.digest });

    expect(result.status).toBe('FAILED');
    expect(result.error).toMatch(/^REPRICE_PLAN_CHANGED: /);
    expect(h.writer.calls).toEqual([]);
    expect(h.writer.outcomes).toEqual([]);
    expect(world.appliedVersions).toEqual([]);
    expect(world.prices('M001')).toEqual(['0.00', '0.00', '0.00']);
    expect(world.issues.map((i) => i.code)).toEqual(['REPRICE_PLAN_CHANGED']);
    expect(blockOf(result).finished).toBe(false);
    expect(
      blockOf(result).guards.find((g) => g.code === 'REPRICE_PLAN_CHANGED'),
    ).toMatchObject({ blocking: true, confirmable: false });
  });

  it('an apply without a confirmed digest is refused', async () => {
    const world = new World(3);
    const h = harness(world);
    const result = await h.attempt('APPLY');
    expect(result.status).toBe('FAILED');
    expect(result.error).toMatch(/^PRICE_DRY_RUN_REQUIRED: /);
    expect(h.ledger.batches).toEqual([]);
    expect(h.writer.calls).toEqual([]);
  });
});

describe('RepriceExecutor: resume', () => {
  it('resumes the prices stage after the last finished batch and counts the whole run', async () => {
    const world = new World(60);
    let h = harness(world);
    const dry = previewOf(await h.attempt('DRY_RUN'));
    h.newRun();

    // Attempt 1: the process dies right after the first batch was committed.
    h = harness(world, {
      afterBatch: (i) => {
        if (i === 0) throw new RunLostError();
      },
    });
    await expect(
      h.attempt('APPLY', { confirm_digest: dry.digest }),
    ).rejects.toBeInstanceOf(RunLostError);
    expect(h.writer.calls).toHaveLength(25);
    expect(world.row.cursor).toEqual({
      stage: 'prices',
      after_code: 'M025',
      done: 25,
      total: 60,
    });
    expect(world.appliedVersions).toEqual([]);

    // Attempt 2: dies inside the second batch, after its second model.
    let written = 0;
    h = harness(world, {
      afterModel: () => {
        written += 1;
        if (written === 2) throw new RunLostError();
      },
    });
    await expect(
      h.attempt('APPLY', { confirm_digest: dry.digest }),
    ).rejects.toBeInstanceOf(RunLostError);
    expect(h.writer.calls).toEqual(['M026', 'M027']);
    // The plan stage is not run again once the run is writing.
    expect(h.ledger.counts).toBe(0);
    // The resume point did not move past the unfinished batch.
    expect(world.row.cursor).toMatchObject({
      stage: 'prices',
      after_code: 'M025',
    });

    // Attempt 3: runs to the end. The two models of the half batch plan as
    // unchanged and are not written twice.
    h = harness(world);
    const result = await h.attempt('APPLY', { confirm_digest: dry.digest });
    expect(result.error).toBeNull();
    expect(result.status).toBe('SUCCEEDED');
    expect(h.ledger.batches[0]).toBe('M025');
    expect(h.writer.calls).toHaveLength(33);
    expect(h.writer.calls[0]).toBe('M028');
    expect(world.appliedVersions).toEqual([1]);
    for (let i = 1; i <= 60; i++) {
      expect(world.prices(codeOf(i))).toEqual(SALE);
    }

    // The report counts what the three attempts did together.
    const block = blockOf(result);
    expect(block.changes.first_price).toBe(180);
    // The two models written by attempt 2 plan as unchanged in attempt 3:
    // they are not counted a second time.
    expect(block.changes).toEqual(dry.counts.variants);
    expect(block.variants.PRICED).toBe(180);
    expect(block.models.PRICE + block.models.UNCHANGED).toBe(60);
    expect(block.tx_ms.n).toBe(60);
    expect(block.finished).toBe(true);
    // The preview of the first attempt is still in the report.
    expect(previewOf(result).digest).toBe(dry.digest);
  });

  it('a runner that lost the run inside a model transaction stops', async () => {
    const world = new World(5);
    const h = harness(world);
    const dry = previewOf(await h.attempt('DRY_RUN'));
    h.newRun();
    h.writer.lost = true;
    await expect(
      h.attempt('APPLY', { confirm_digest: dry.digest }),
    ).rejects.toBeInstanceOf(RunLostError);
    expect(world.appliedVersions).toEqual([]);
    expect(h.revalidation.calls).toEqual([]);
  });

  it('a run that is no longer ours stops before it plans', async () => {
    const world = new World(5);
    const h = harness(world);
    world.check = () => 'lost';
    await expect(h.attempt('DRY_RUN')).rejects.toBeInstanceOf(RunLostError);
    expect(h.ledger.batches).toEqual([]);
  });
});

describe('RepriceExecutor: listing index and storefront cache', () => {
  const PUBLISHED = ['M002', 'M030'];

  it('one flush per run across two attempts (a shutdown hands the run back without one)', async () => {
    const world = new World(60, { published: PUBLISHED });
    let h = harness(world);
    const dry = previewOf(await h.attempt('DRY_RUN'));
    h.newRun();

    // Attempt 1: SIGTERM after the first batch (M002 is public and written).
    const stop = new AbortController();
    h = harness(world, {
      afterBatch: (i) => {
        if (i === 0) stop.abort('shutdown');
      },
    });
    const first = h.attempt(
      'APPLY',
      { confirm_digest: dry.digest },
      { signal: stop.signal },
    );
    await expect(first).rejects.toBeInstanceOf(SupplierError);
    await expect(first).rejects.toMatchObject({ shutdown: true });
    expect(h.writer.calls).toHaveLength(25);
    expect(h.revalidation.calls).toEqual([]);
    expect(h.index.calls).toEqual([]);
    const stored = (world.row.stats as RepriceRunStats).reprice!;
    expect(stored.public_dirty).toBe(true);
    expect(stored.prices_dirty).toBe(true);
    expect(stored.revalidated_at).toBeNull();

    // Attempt 2 finishes the run: one price rebuild, one flush.
    h = harness(world);
    const result = await h.attempt('APPLY', { confirm_digest: dry.digest });
    expect(result.status).toBe('SUCCEEDED');
    expect(h.revalidation.calls).toEqual(['store-1']);
    expect(h.index.calls).toEqual([['rebuildPrices', 'store-1']]);
    const block = blockOf(result);
    expect(block.revalidations).toBe(1);
    expect(block.index.price_rebuilds).toBe(1);
    expect(block.index.rebuild_calls).toBe(0);
    expect(block.index.rank_refreshes).toBe(0);
    const end = (result.stats as RepriceRunStats).reprice!;
    expect(end.public_dirty).toBe(false);
    expect(end.revalidated_at).toBe(new Date(1_700_000_000_000).toISOString());
  });

  it('a cancel after public writes still brings the index up to date and flushes once', async () => {
    const world = new World(60, { published: PUBLISHED });
    let h = harness(world);
    const dry = previewOf(await h.attempt('DRY_RUN'));
    h.newRun();
    h = harness(world, {
      afterBatch: (i) => {
        // The owner asks to cancel while the second batch is due.
        if (i === 0) world.check = () => 'cancelled';
      },
    });
    const result = await h.attempt('APPLY', { confirm_digest: dry.digest });

    expect(result.status).toBe('CANCELLED');
    expect(result.error).toBeNull();
    expect(h.writer.calls).toHaveLength(25);
    expect(world.appliedVersions).toEqual([]);
    expect(h.index.calls).toEqual([['rebuildPrices', 'store-1']]);
    expect(h.revalidation.calls).toEqual(['store-1']);
    expect(blockOf(result).revalidations).toBe(1);
    expect(blockOf(result).finished).toBe(false);
    expect((result.stats as RepriceRunStats).reprice!.public_dirty).toBe(false);
  });

  it('rebuilds index rows only for published products whose active variants changed', async () => {
    const world = new World(30, { published: PUBLISHED });
    // One variant of a published and of a draft model has no usable base.
    for (const code of ['M002', 'M003']) {
      world.variant(code, 2).base = null;
      world.variant(code, 2).price_state = 'zero';
    }
    const h = harness(world);
    const { preview, result } = await previewThenApply(world, h);

    expect(result.error).toBeNull();
    expect(preview.counts.variants.hidden).toBe(2);
    expect(preview.issues.PRICE_MISSING).toBe(2);
    expect(world.shopOf('M002').variants[2].is_active).toBe(false);
    expect(world.shopOf('M003').variants[2].is_active).toBe(false);
    // The hidden variant keeps its stored price: nothing is written as zero.
    expect(world.variant('M002', 2).last.sale_state).toBe('UNPRICED');
    expect(world.variant('M002', 2).sync_deactivated).toBe(true);
    // M030 is published too, but only its prices changed.
    expect(h.index.calls).toEqual([
      ['rebuildProducts', 'store-1', ['p-M002']],
      ['rebuildPrices', 'store-1'],
      ['refreshRanks', 'store-1'],
    ]);
    expect(h.revalidation.calls).toEqual(['store-1']);
    expect(blockOf(result).index).toEqual({
      rebuild_calls: 1,
      price_rebuilds: 1,
      rank_refreshes: 1,
      store_rebuilds: 0,
    });
    // The issue names the item code and the state word, never an amount.
    const missing = world.issues.filter((i) => i.code === 'PRICE_MISSING');
    expect(missing.map((i) => i.ref).sort()).toEqual(['M002-3', 'M003-3']);
    expect(missing[0].message).toContain('(zero)');
  });

  it('a failed batch rebuild is healed by one rebuild of the store at the end', async () => {
    const world = new World(30, { published: PUBLISHED });
    world.variant('M002', 2).base = null;
    world.variant('M002', 2).price_state = 'empty';
    const h = harness(world);
    h.index.fail = 'rebuildProducts';
    const { result } = await previewThenApply(world, h);

    expect(result.status).toBe('SUCCEEDED');
    expect(h.index.calls.map((c) => c[0])).toEqual([
      'rebuildProducts',
      'rebuildStore',
    ]);
    expect(blockOf(result).index.store_rebuilds).toBe(1);
    expect(h.revalidation.calls).toEqual(['store-1']);
  });

  it('an index that cannot be finalized fails the run and the rule set is not marked applied', async () => {
    const world = new World(30, { published: PUBLISHED });
    const h = harness(world);
    h.index.fail = 'rebuildPrices';
    const { result } = await previewThenApply(world, h);

    expect(result.status).toBe('FAILED');
    expect(result.error).toBe('INTERNAL_ERROR: Error');
    expect(world.appliedVersions).toEqual([]);
    // The storefront is still told once; the mark stays for the late sweep.
    expect(h.revalidation.calls).toEqual(['store-1']);
    expect((result.stats as RepriceRunStats).reprice!.public_dirty).toBe(true);
    expect(blockOf(result).finished).toBe(false);
  });

  it('a crash inside a batch that writes public rows ends in a store rebuild and one flush', async () => {
    const world = new World(30, { published: PUBLISHED });
    let h = harness(world);
    const dry = previewOf(await h.attempt('DRY_RUN'));
    h.newRun();
    h = harness(world, {
      afterModel: (code) => {
        if (code === 'M002') throw new RunLostError();
      },
    });
    await expect(
      h.attempt('APPLY', { confirm_digest: dry.digest }),
    ).rejects.toBeInstanceOf(RunLostError);
    // The mark was stored before the first public write of the batch.
    expect((world.row.stats as RepriceRunStats).reprice!.public_pending).toBe(
      true,
    );

    h = harness(world);
    const result = await h.attempt('APPLY', { confirm_digest: dry.digest });
    expect(result.status).toBe('SUCCEEDED');
    expect(h.index.calls).toEqual([['rebuildStore', 'store-1']]);
    expect(h.revalidation.calls).toEqual(['store-1']);
  });

  it('gives ended runs their missing index work and flush, once per store', async () => {
    const world = new World(1);
    const h = harness(world);
    world.ended = [
      { id: 'run-a', store_id: 'store-1' },
      { id: 'run-b', store_id: 'store-1' },
      { id: 'run-c', store_id: 'store-2' },
    ];
    expect(await h.executor.flushEndedRuns()).toBe(2);
    expect(h.index.calls).toEqual([
      ['rebuildStore', 'store-1'],
      ['rebuildStore', 'store-2'],
    ]);
    expect(h.revalidation.calls).toEqual(['store-1', 'store-2']);
    expect(world.cleared).toEqual(['run-a', 'run-b', 'run-c']);
  });

  it('keeps the mark of an ended run whose late flush failed', async () => {
    const world = new World(1);
    const h = harness(world);
    world.ended = [{ id: 'run-a', store_id: 'store-1' }];
    h.index.fail = 'rebuildStore';
    expect(await h.executor.flushEndedRuns()).toBe(0);
    expect(h.revalidation.calls).toEqual([]);
    expect(world.cleared).toEqual([]);
  });
});

describe('RepriceExecutor: guards', () => {
  it.each([
    [
      'the app is off',
      (w: World) => (w.gate = () => 'app_off'),
      'GUARD_APP_OFF',
    ],
    [
      'the store cannot be read',
      (w: World) => (w.storeFacts = null),
      'GUARD_STORE_UNREADABLE',
    ],
    [
      'the store sells in another currency than the run was queued for',
      (w: World) => (w.storeFacts = { ...w.storeFacts!, currency: 'EUR' }),
      'GUARD_STORE_UNREADABLE',
    ],
    [
      'the rule set version is gone',
      (w: World) => (w.ruleRow = null),
      'PRICE_RULE_INVALID',
    ],
    [
      'the rule set was edited after the run was queued',
      (w: World) =>
        (w.ruleRow = w.rowOf('DRAFT', { fingerprint: 'e'.repeat(64) })),
      'PRICE_RULE_INVALID',
    ],
    [
      'the rule set was discarded',
      (w: World) => (w.ruleRow = w.rowOf('DISCARDED')),
      'PRICE_RULE_INVALID',
    ],
    [
      'the stored rules no longer validate',
      (w: World) =>
        (w.ruleRow = w.rowOf('DRAFT', { rules: { v: 1, rules: 'broken' } })),
      'PRICE_RULE_INVALID',
    ],
    [
      'the set has no rule for the currency of the run',
      (w: World) => {
        w.ruleSet.rules = w.ruleSet.rules.filter((r) => r.currency !== 'SEK');
        w.ruleRow = w.rowOf('DRAFT');
      },
      'PRICE_RULE_INVALID',
    ],
  ])(
    'fails before anything is planned when %s',
    async (_name, breakIt, code) => {
      for (const mode of ['DRY_RUN', 'APPLY'] as const) {
        const world = new World(5);
        breakIt(world);
        const h = harness(world);
        const result = await h.attempt(mode, {
          confirm_digest: 'a'.repeat(64),
        });
        expect(result.status).toBe('FAILED');
        expect(result.error).toMatch(new RegExp(`^${code}: `));
        expect(h.ledger.batches).toEqual([]);
        expect(h.shop.reads).toBe(0);
        expect(h.writer.calls).toEqual([]);
        expect(world.issues.map((i) => i.code)).toContain(code);
      }
    },
  );

  it('a confirmable guard blocks an apply until it is accepted', async () => {
    const world = new World(5);
    const inputs: PriceGuardInput[] = [];
    // The real guards, with one count forced over its limit.
    const tuning: RepriceTuning = {
      pure: {
        evaluatePriceGuards: (input): PriceGuardResult[] => {
          inputs.push(input);
          return evaluatePriceGuards({
            ...input,
            policy: { ...input.policy, allow_below_cost: true },
            counts: { ...input.counts, below_cost: 3 },
          });
        },
      },
    };
    let h = harness(world, tuning);
    const dry = await h.attempt('DRY_RUN');
    // A dry run still succeeds: the preview says what must be accepted.
    expect(dry.status).toBe('SUCCEEDED');
    expect(previewOf(dry).blocking).toBe(false);
    expect(previewOf(dry).needs_accept).toEqual(['GUARD_BELOW_COST']);
    const digest = previewOf(dry).digest;

    h = harness(world, tuning);
    h.newRun();
    const refused = await h.attempt('APPLY', { confirm_digest: digest });
    expect(refused.status).toBe('FAILED');
    expect(refused.error).toMatch(/^GUARD_BELOW_COST: /);
    expect(h.writer.calls).toEqual([]);
    expect(world.issues.map((i) => i.code)).toEqual(['GUARD_BELOW_COST']);
    // No amount in the guard's issue or error.
    expect(JSON.stringify([world.issues, refused.error])).not.toMatch(/\d\.\d/);

    h = harness(world, tuning);
    h.newRun();
    const accepted = await h.attempt('APPLY', {
      confirm_digest: digest,
      accept: ['GUARD_BELOW_COST'],
    });
    expect(accepted.error).toBeNull();
    expect(accepted.status).toBe('SUCCEEDED');
    expect(h.writer.calls).toHaveLength(5);
    // The digest is judged on an apply only.
    expect(inputs.filter((i) => i.confirm_digest !== null).length).toBe(4);
  });

  it('a guard the owner cannot accept marks the preview as blocking', async () => {
    const world = new World(5);
    const h = harness(world, {
      pure: {
        evaluatePriceGuards: (input) =>
          evaluatePriceGuards({
            ...input,
            counts: { ...input.counts, below_cost: 1 },
          }),
      },
    });
    const dry = await h.attempt('DRY_RUN');
    expect(dry.status).toBe('SUCCEEDED');
    // `allow_below_cost` is off in the set: no accept can pass it.
    expect(previewOf(dry).blocking).toBe(true);
    expect(previewOf(dry).needs_accept).toEqual([]);
  });

  it('counts a band below cost of the margin check as below cost', async () => {
    const world = new World(5);
    world.tiers = DEFAULT_QUOTE_TIERS;
    const seen: { tiers: unknown; currency: string }[] = [];
    const fed: number[] = [];
    const guardInputs: PriceGuardInput[] = [];
    const h = harness(world, {
      pure: {
        createMarginCheck: (input) => {
          seen.push(input);
          return {
            add: (variants) => {
              fed.push(variants.length);
              // The rate of the rule the variants were priced with.
              for (const v of variants) expect(v.fx_rate).toBe('11.05');
            },
            block: () => ({
              ran: true,
              checked: 15,
              below_cost: 4,
              thin: 0,
              by_band: [],
              model_codes: ['M001'],
            }),
          };
        },
        evaluatePriceGuards: (input) => {
          guardInputs.push(input);
          return evaluatePriceGuards(input);
        },
      },
    });
    const dry = await h.attempt('DRY_RUN');
    expect(seen).toHaveLength(1);
    expect(seen[0].currency).toBe('SEK');
    expect(seen[0].tiers).toEqual(DEFAULT_QUOTE_TIERS);
    // One call per model, three priced variants each.
    expect(fed).toEqual([3, 3, 3, 3, 3]);
    const judged = guardInputs[guardInputs.length - 1];
    expect(judged.counts.below_cost).toBe(4);
    expect(previewOf(dry).margin.below_cost).toBe(4);
    expect(previewOf(dry).blocking).toBe(true);
  });

  it('stops when the app is switched off while the run writes', async () => {
    const world = new World(60, { published: ['M001'] });
    let h = harness(world);
    const dry = previewOf(await h.attempt('DRY_RUN'));
    h.newRun();
    h = harness(world, {
      afterBatch: () => {
        world.gate = () => 'app_off';
      },
    });
    const result = await h.attempt('APPLY', { confirm_digest: dry.digest });
    expect(result.status).toBe('FAILED');
    expect(result.error).toMatch(/^SUPPLIER_APP_OFF: /);
    expect(h.writer.calls).toHaveLength(25);
    expect(world.appliedVersions).toEqual([]);
    expect(world.issues.map((i) => i.code)).toContain('GUARD_APP_OFF');
    // The first batch wrote a public product: the storefront is told once.
    expect(h.revalidation.calls).toEqual(['store-1']);
  });

  it('refuses a run that does not record what it was queued with', async () => {
    const world = new World(2);
    const h = harness(world);
    const result = await h.executor.execute({
      run: {
        id: RUN_ID,
        connection_id: 'conn-1',
        store_id: 'store-1',
        kind: 'REPRICE',
        mode: 'DRY_RUN',
        options: { rule_set_version: 1 },
        cursor: null,
        stats: null,
        attempt: 1,
      },
      connection: { id: 'conn-1', store_id: 'store-1', connector_key: 'roly' },
      owner: OWNER,
      signal: new AbortController().signal,
      storeGate: () => Promise.resolve('ok'),
    });
    expect(result.status).toBe('FAILED');
    expect(result.error).toMatch(/^SUPPLIER_RUN_OPTIONS_INVALID: /);
    expect(world.commits).toEqual([]);
  });

  it('refuses a run whose options name another rule set than it was queued with', async () => {
    const world = new World(2);
    const h = harness(world);
    const result = await h.attempt('DRY_RUN', { rule_set_version: 2 });
    expect(result.error).toMatch(/^SUPPLIER_RUN_OPTIONS_INVALID: /);
    expect(h.ledger.batches).toEqual([]);
  });

  it('with unconfirmed shapes an apply is limited to a small allowlist; a preview is not', async () => {
    const world = new World(3);
    const h = harness(world);
    const documented = { queued: { shapes_source: 'documented' } };
    const dry = await h.attempt('DRY_RUN', {}, documented);
    expect(dry.status).toBe('SUCCEEDED');

    h.newRun();
    const whole = await h.attempt(
      'APPLY',
      { confirm_digest: previewOf(dry).digest },
      documented,
    );
    expect(whole.status).toBe('FAILED');
    expect(whole.error).toMatch(/^SUPPLIER_SHAPES_UNVERIFIED: /);
    expect(h.writer.calls).toEqual([]);

    h.newRun();
    const listDry = await h.attempt(
      'DRY_RUN',
      { model_codes: ['M001', 'M002'] },
      documented,
    );
    h.newRun();
    const list = await h.attempt(
      'APPLY',
      {
        model_codes: ['M001', 'M002'],
        confirm_digest: previewOf(listDry).digest,
      },
      documented,
    );
    expect(list.error).toBeNull();
    expect(h.writer.calls).toEqual(['M001', 'M002']);
    expect(world.prices('M003')).toEqual(['0.00', '0.00', '0.00']);
  });
});

describe('RepriceExecutor: one model, one transaction', () => {
  const lock: PriceWriteResult = { outcome: 'lock_timeout' };
  const moved: PriceWriteResult = { outcome: 'rows_moved' };

  it('retries a model once, 2 s after a lock timeout, from fresh rows', async () => {
    const world = new World(3);
    const h = harness(world);
    h.writer.script.set('M002', [lock]);
    const { result } = await previewThenApply(world, h);

    expect(result.status).toBe('SUCCEEDED');
    expect(h.writer.calls).toEqual(['M001', 'M002', 'M002', 'M003']);
    expect(h.ledger.reads).toEqual([['M002']]);
    expect(h.sleeps).toContain(2_000);
    expect(world.prices('M002')).toEqual(SALE);
    const block = blockOf(result);
    expect(block.retries).toBe(1);
    expect(block.lock_timeouts).toBe(0);
    expect(block.models.PRICE).toBe(3);
  });

  it('after a second lock timeout the model is left for the next run and the run goes on', async () => {
    const world = new World(3);
    const h = harness(world);
    h.writer.script.set('M002', [lock, lock]);
    const { result } = await previewThenApply(world, h);

    expect(result.status).toBe('SUCCEEDED');
    expect(world.prices('M002')).toEqual(['0.00', '0.00', '0.00']);
    expect(world.prices('M003')).toEqual(SALE);
    const block = blockOf(result);
    expect(block.lock_timeouts).toBe(1);
    expect(block.models.ERROR).toBe(1);
    expect(block.models.PRICE).toBe(2);
    expect(world.issues).toEqual([
      expect.objectContaining({ code: 'WRITE_LOCK_TIMEOUT', ref: 'M002' }),
    ]);
    // The run reached the end: the set is the applied one.
    expect(world.appliedVersions).toEqual([1]);
  });

  it('ten models in a row that cannot be written fail the run', async () => {
    const world = new World(30);
    const h = harness(world);
    const dry = previewOf(await h.attempt('DRY_RUN'));
    h.newRun();
    h.writer.always = lock;
    const result = await h.attempt('APPLY', { confirm_digest: dry.digest });

    expect(result.status).toBe('FAILED');
    expect(result.error).toMatch(/^WRITE_LOCK_TIMEOUT: 10 models in a row/);
    // Ten models, each tried twice.
    expect(h.writer.calls).toHaveLength(20);
    expect(blockOf(result).lock_timeouts).toBe(10);
    expect(world.appliedVersions).toEqual([]);
    // The resume point stays on the batch.
    expect(world.row.cursor).toMatchObject({
      stage: 'prices',
      after_code: null,
    });
  });

  it('a model whose rows moved is planned once more; a second miss is skipped with a warning', async () => {
    const world = new World(3);
    const h = harness(world);
    h.writer.script.set('M001', [moved]);
    h.writer.script.set('M002', [moved, moved]);
    const { result } = await previewThenApply(world, h);

    expect(result.status).toBe('SUCCEEDED');
    expect(h.writer.calls).toEqual(['M001', 'M001', 'M002', 'M002', 'M003']);
    // No wait before the second look: nobody held a lock.
    expect(h.sleeps).not.toContain(2_000);
    expect(world.prices('M001')).toEqual(SALE);
    expect(world.prices('M002')).toEqual(['0.00', '0.00', '0.00']);
    const block = blockOf(result);
    expect(block.rows_moved).toBe(1);
    expect(block.retries).toBe(1);
    expect(block.models.ERROR).toBe(1);
    expect(world.issues).toEqual([
      expect.objectContaining({ code: 'PRICE_ROWS_MOVED', ref: 'M002' }),
    ]);
  });

  it('a failed write is recorded with the class name of the error only', async () => {
    const world = new World(2);
    const h = harness(world);
    h.writer.script.set('M001', [
      { outcome: 'failed', code: 'PrismaClientKnownRequestError: 76.00 x' },
    ]);
    const { result } = await previewThenApply(world, h);

    expect(result.status).toBe('SUCCEEDED');
    expect(blockOf(result).models.ERROR).toBe(1);
    expect(world.issues).toHaveLength(1);
    expect(world.issues[0]).toMatchObject({
      code: 'WRITE_FAILED',
      ref: 'M001',
    });
    expect(world.issues[0].message).toContain(
      '(PrismaClientKnownRequestError7600x)',
    );
    expect(world.issues[0].message).not.toMatch(/\d\.\d/);
  });

  it('refuses a ledger batch that is not in key order instead of following it', async () => {
    const world = new World(5);
    const h = harness(world);
    h.ledger.scramble = true;
    const result = await h.attempt('DRY_RUN');
    expect(result.status).toBe('FAILED');
    expect(result.error).toBe('INTERNAL_ERROR: Error');
    expect(h.ledger.batches).toEqual([null]);
  });
});

describe('RepriceExecutor: privacy', () => {
  it('no supplier amount reaches the run row, the issues, the error or the report', async () => {
    const world = new World(30, { published: ['M004'] });
    world.tiers = DEFAULT_QUOTE_TIERS;
    world.variant('M005', 0).base = null;
    world.variant('M005', 0).price_state = 'empty';
    const h = harness(world);
    h.writer.script.set('M007', [{ outcome: 'lock_timeout' }]);
    const dry = await h.attempt('DRY_RUN');
    const dryRow = structuredClone(world.row);
    h.newRun();
    const result = await h.attempt('APPLY', {
      confirm_digest: previewOf(dry).digest,
    });
    expect(result.error).toBeNull();

    const everything = JSON.stringify([
      dry.report,
      dry.stats,
      dryRow,
      result.report,
      result.stats,
      result.error,
      world.row,
      world.issues,
      world.commits,
    ]);
    for (const secret of [...BASES, COST, DETAIL_AMOUNT]) {
      expect(everything).not.toContain(secret);
    }
    for (const key of [
      'sale_base',
      'cost',
      'price_detail',
      'pack_units',
      'box_units',
    ]) {
      expect(everything).not.toContain(`"${key}"`);
    }
    // The sale prices are there: public once applied.
    expect(everything).toContain(SALE[2]);
  });
});
