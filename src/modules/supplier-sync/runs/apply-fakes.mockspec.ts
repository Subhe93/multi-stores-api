/*
 * In-memory stand-ins for everything the apply executor calls, for its unit
 * specs: the run store, the seven ports of apply/apply.types.ts, the dry run
 * executor, the listing index and the revalidation. No database, no clock,
 * no supplier. The planner here is a script, not the real one: these specs
 * prove the executor (stages, guards, retry, resume, cache), not the plans.
 */
import {
  ApplyCollectionRules,
  ApplyCollectionWriter,
  ApplyPlanner,
  ApplyProductWriter,
  ApplyShopReader,
  PriceResolver,
  type ApplyCursor,
  type ApplyProgress,
  type ApplySettings,
  type AudienceDecision,
  type CollectionApplyResult,
  type CollectionIndex,
  type CollectionPlan,
  type CollectionState,
  type LedgerModelView,
  type LedgerVariantView,
  type ModelPlan,
  type ModelPrice,
  type ModelWriteResult,
  type PlanInput,
  type PlanIssue,
  type ShopProduct,
  type ShopState,
  type WriteScope,
} from '../apply/apply.types';
import type { LastApplyAction } from '../apply/apply.constants';
import { ConnectorRegistry } from '../connectors/connector-registry';
import {
  ApplyListingIndex,
  ApplyRevalidation,
  type ApplyTuning,
} from './apply-effects';
import type { ReadFacts } from './apply-guards';
import { emptyOutcomeCounts, type ApplyRunStats } from './apply-report';
import type {
  ApplyRunStore,
  LedgerFilter,
  RunCheck,
  StoreFacts,
} from './apply-run.store';
import { ApplyExecutor, type ApplyExecuteInput } from './apply.executor';
import {
  RunLostError,
  type DryRunExecutor,
  type ExecuteInput,
  type ExecuteResult,
} from './dry-run.executor';
import type { ClaimedRun } from './run-claim.service';
import { emptyRunStats, type RunStats } from './run-state';

export const STORE_ID = 'store-1';
export const CONNECTION_ID = 'conn-1';
export const CREATOR_ID = 'creator-1';
export const RUN_ID = 'run-apply';
export const READ_ID = 'run-read';
export const OWNER = 'runner#1';
export const CATEGORY_ID = 'platform-cat';

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

export function ledgerModel(
  code: string,
  over: Partial<LedgerModelView> = {},
): LedgerModelView {
  return {
    id: `m-${code}`,
    supplier_code: code,
    model_id: code,
    origin: 'roly',
    gender: null,
    family: null,
    state: 'ACTIVE',
    missing_count: 0,
    source_hash: 'h',
    variant_count: 1,
    last_seen_run_id: READ_ID,
    raw: {},
    product_id: null,
    applied_hash: null,
    applied: null,
    locks: null,
    applied_at: null,
    last_apply_run_id: null,
    last_apply_action: null,
    ...over,
  };
}

export function shopProduct(
  code: string,
  over: Partial<ShopProduct> = {},
): ShopProduct {
  return {
    id: `p-${code}`,
    external_ref: `sup:roly:model:${code}`,
    status: 'DRAFT',
    brand: 'Roly',
    mpn: code,
    base_price: '0',
    variant_option_config: [],
    primary_creator_category_id: null,
    translation: null,
    variants: [],
    link_ids: [],
    images: [],
    ...over,
  };
}

export function basePlan(
  code: string,
  over: Partial<ModelPlan> = {},
): ModelPlan {
  return {
    supplier_code: code,
    action: 'UNCHANGED',
    write: false,
    product_id: null,
    variants: { create: [], activate: [], deactivate: [], relink: [] },
    links: { add: [], remove: [] },
    locks_new: [],
    ledger: {},
    issues: [],
    preview: { before: null, after: null },
    ...over,
  };
}

const variantCreate = (code: string, i: number) => ({
  supplier_sku: `${code}-${i}`,
  external_ref: `sup:roly:variant:${code}-${i}`,
  options: {},
  price_adjustment: '0',
  is_active: true,
  sync_deactivated: false,
  recreated: false,
});

/** A CREATE plan with two variants and one link. */
export const createPlan = (code: string): ModelPlan =>
  basePlan(code, {
    action: 'CREATE',
    write: true,
    variants: {
      create: [variantCreate(code, 0), variantCreate(code, 1)],
      activate: [],
      deactivate: [],
      relink: [],
    },
    links: { add: ['col-brand'], remove: [] },
  });

/** The run store, in memory. */
export class FakeStore {
  models: LedgerModelView[] = [];
  variants = new Map<string, LedgerVariantView[]>();
  storeFacts: StoreFacts | null = {
    creator_id: CREATOR_ID,
    primary_locale: 'sv',
    live: false,
  };
  categoryOk = true;
  /** Read facts by run id (a ledger apply reads them from the run row). */
  reads = new Map<string, ReadFacts | null>();
  previous: ReadFacts | null = null;
  fetchedLater = false;
  activeVariants = 0;
  listing: string | null = 'READY';
  publishedSynced = false;
  check: RunCheck = 'ok';
  /** Answers of checkRun, consumed first when set. */
  checks: RunCheck[] = [];
  commits: {
    cursor?: ApplyCursor;
    progress?: ApplyProgress;
    stats: ApplyRunStats;
    issues: PlanIssue[];
  }[] = [];
  /** Outcomes recorded by the fake writer (last one per model wins). */
  outcomes = new Map<string, LastApplyAction>();
  /** Thrown by the next commit, once. */
  commitError: Error | null = null;
  batchReads: { skip: number; take: number }[] = [];

  private visible(f: LedgerFilter): LedgerModelView[] {
    return this.models.filter(
      (m) =>
        (!f.model_codes || f.model_codes.includes(m.supplier_code)) &&
        (!f.origin || m.origin === f.origin) &&
        (m.last_seen_run_id === f.ledger_run_id || m.product_id !== null),
    );
  }

  readStore = () => Promise.resolve(this.storeFacts);
  categoryActive = () => Promise.resolve(this.categoryOk);
  importedActiveVariants = () => Promise.resolve(this.activeVariants);
  hasPublishedSynced = () => Promise.resolve(this.publishedSynced);
  listingStatus = () => Promise.resolve(this.listing);
  readFacts = (_c: string, runId: string) =>
    Promise.resolve(this.reads.get(runId) ?? null);
  previousWholeRead = () => Promise.resolve(this.previous);
  fetchedAfter = () => Promise.resolve(this.fetchedLater);

  countModels = (f: LedgerFilter) => {
    const rows = this.visible(f);
    return Promise.resolve({
      total: rows.length,
      seen: rows.filter((m) => m.last_seen_run_id === f.ledger_run_id).length,
      imported: this.models.filter((m) => m.product_id !== null).length,
    });
  };

  modelBatch = (f: LedgerFilter, skip: number, take: number) => {
    this.batchReads.push({ skip, take });
    return Promise.resolve(this.visible(f).slice(skip, skip + take));
  };

  variantsOf = (_c: string, codes: string[]) => {
    const out = new Map<string, LedgerVariantView[]>();
    for (const code of codes) {
      const list = this.variants.get(code);
      if (list) out.set(code, list);
    }
    return Promise.resolve(out);
  };

  outcomeCounts = () => {
    const out = emptyOutcomeCounts();
    for (const action of this.outcomes.values()) out[action] += 1;
    return Promise.resolve(out);
  };

  checkRun = () => Promise.resolve(this.checks.shift() ?? this.check);

  /** Ended runs that still owe the storefront a flush. */
  ended: { id: string; store_id: string }[] = [];
  cleared: string[] = [];
  endedWithPublicMark = () => Promise.resolve([...this.ended]);
  clearPublicMark = (runId: string) => {
    this.cleared.push(runId);
    this.ended = this.ended.filter((r) => r.id !== runId);
    return Promise.resolve();
  };

  commit = (
    _run: unknown,
    _owner: string,
    data: {
      stats: ApplyRunStats;
      issues: PlanIssue[];
      cursor?: ApplyCursor;
      progress?: ApplyProgress;
    },
  ) => {
    if (this.commitError) {
      const e = this.commitError;
      this.commitError = null;
      return Promise.reject(e);
    }
    if (this.check === 'lost') return Promise.reject(new RunLostError());
    this.commits.push({ ...data, stats: clone(data.stats) });
    return Promise.resolve();
  };

  /** The last stored cursor and stats: what a later attempt starts from. */
  stored(): { cursor: ApplyCursor | null; stats: ApplyRunStats | null } {
    const withCursor = [...this.commits].reverse().find((c) => c.cursor);
    const last = this.commits[this.commits.length - 1];
    return {
      cursor: withCursor?.cursor ?? null,
      stats: last ? clone(last.stats) : null,
    };
  }

  issues(): PlanIssue[] {
    return this.commits.flatMap((c) => c.issues);
  }
}

export class FakeRules extends ApplyCollectionRules {
  plan: CollectionPlan = { items: [], targets: [], issues: [] };
  planCollections(): CollectionPlan {
    return this.plan;
  }
  previewIndex(): CollectionIndex {
    return { by_category: new Map(), by_rule: new Map() };
  }
  brandRule(): string | null {
    return null;
  }
  audience(): AudienceDecision {
    return { keys: [], unmapped_code: null };
  }
  wantedLinks(): { ids: string[]; issues: PlanIssue[] } {
    return { ids: [], issues: [] };
  }
}

/** Plans by a script; by default CREATE without a shop product, else UNCHANGED. */
export class FakePlanner extends ApplyPlanner {
  inputs: PlanInput[] = [];
  script: (input: PlanInput) => ModelPlan = (input) =>
    input.shop === null
      ? createPlan(input.model.supplier_code)
      : basePlan(input.model.supplier_code, { product_id: input.shop.id });
  plan(input: PlanInput): ModelPlan {
    this.inputs.push(input);
    return this.script(input);
  }
  /** The settings every plan was made with (they are the same object per attempt). */
  settings(): ApplySettings {
    return this.inputs[this.inputs.length - 1].settings;
  }
}

export class FakeShop extends ApplyShopReader {
  products = new Map<string, ShopProduct>();
  reads: string[][] = [];
  read(
    _scope: WriteScope,
    models: { supplier_code: string }[],
  ): Promise<ShopState> {
    this.reads.push(models.map((m) => m.supplier_code));
    const by_code = new Map<string, ShopProduct>();
    for (const m of models) {
      const p = this.products.get(m.supplier_code);
      if (p) by_code.set(m.supplier_code, p);
    }
    return Promise.resolve({ by_code, statements: 4 });
  }
}

type WriteAnswer =
  | Partial<Extract<ModelWriteResult, { ok: true }>>
  | { ok: false; code: 'WRITE_LOCK_TIMEOUT' | 'WRITE_FAILED' }
  | Error;

export class FakeWriter extends ApplyProductWriter {
  executed: ModelPlan[] = [];
  marked: { supplier_code: string; action: LastApplyAction }[][] = [];
  /** Answers per model code, consumed in order; none left = success. */
  answers = new Map<string, WriteAnswer[]>();

  constructor(
    private readonly store: FakeStore,
    private readonly shop: FakeShop,
  ) {
    super();
  }

  execute(_scope: WriteScope, plan: ModelPlan): Promise<ModelWriteResult> {
    this.executed.push(plan);
    const code = plan.supplier_code;
    const answer = this.answers.get(code)?.shift();
    if (answer instanceof Error) return Promise.reject(answer);
    if (answer && answer.ok === false) {
      return Promise.resolve({
        ok: false,
        supplier_code: code,
        code: answer.code,
        error_name: 'FakeError',
        ms: 5,
      });
    }
    // "Written": the next read finds the product, the ledger names it.
    const existing = this.shop.products.get(code);
    const product = existing ?? shopProduct(code);
    this.shop.products.set(code, product);
    const model = this.store.models.find((m) => m.supplier_code === code);
    if (model) model.product_id = product.id;
    this.store.outcomes.set(code, plan.action);
    const listed = existing?.status === 'PUBLISHED';
    return Promise.resolve({
      ok: true,
      supplier_code: code,
      action: plan.action,
      product_id: product.id,
      was_listed: listed,
      is_listed: listed,
      public_changed: listed,
      statements: 9,
      ms: 12,
      issues: [],
      ...(answer ?? {}),
    });
  }

  markOutcomes(
    _scope: WriteScope,
    outcomes: { supplier_code: string; action: LastApplyAction }[],
  ): Promise<void> {
    this.marked.push(outcomes);
    for (const o of outcomes) {
      // The rule of the real writer: an action this run recorded stays,
      // unless the new one is ERROR.
      if (!this.store.outcomes.has(o.supplier_code) || o.action === 'ERROR') {
        this.store.outcomes.set(o.supplier_code, o.action);
      }
    }
    return Promise.resolve();
  }

  renameOptionValues(): Promise<{ variants: number }> {
    return Promise.resolve({ variants: 0 });
  }
}

export class FakeCollections extends ApplyCollectionWriter {
  reads = 0;
  applied = 0;
  /** Errors thrown by `apply`, consumed in order. */
  errors: Error[] = [];
  result: Omit<CollectionApplyResult, 'index'> = {
    created: 0,
    updated: 0,
    adopted: 0,
    public_changed: false,
    statements: 0,
    issues: [],
  };
  readState(): Promise<CollectionState> {
    this.reads += 1;
    return Promise.resolve({ categories: [], auto: [], shop: new Map() });
  }
  apply(): Promise<CollectionApplyResult> {
    const error = this.errors.shift();
    if (error) return Promise.reject(error);
    this.applied += 1;
    const result = this.result;
    // A second call with the same state writes nothing.
    this.result = { ...result, created: 0, updated: 0, public_changed: false };
    return Promise.resolve({
      ...result,
      index: { by_category: new Map(), by_rule: new Map() },
    });
  }
}

export class FakePrices extends PriceResolver {
  resolve(): Promise<Map<string, ModelPrice>> {
    return Promise.resolve(new Map<string, ModelPrice>());
  }
}

export class FakeListing extends ApplyListingIndex {
  calls: string[] = [];
  rebuilt: string[][] = [];
  failBatch = false;
  rebuildProducts(_store: string, ids: string[]): Promise<void> {
    if (this.failBatch) return Promise.reject(new Error('index down'));
    this.calls.push('products');
    this.rebuilt.push(ids);
    return Promise.resolve();
  }
  refreshRanks(): Promise<void> {
    this.calls.push('ranks');
    return Promise.resolve();
  }
  rebuildStore(): Promise<void> {
    this.calls.push('store');
    return Promise.resolve();
  }
}

export class FakeRevalidation extends ApplyRevalidation {
  calls: string[] = [];
  storeChanged(storeId: string): Promise<void> {
    this.calls.push(storeId);
    return Promise.resolve();
  }
}

export class FakeDryRun {
  calls: ExecuteInput[] = [];
  /** Stats of the read the fake "made". */
  stats: RunStats = {
    ...emptyRunStats(),
    listed: 40,
    detailed: 40,
    variants: 80,
    missing_sweep: 'done',
    read: { environment: 'production', brand: 'roly', outlet: 'exclude' },
  };
  result: Partial<ExecuteResult> = {};
  error: Error | null = null;
  execute(input: ExecuteInput): Promise<ExecuteResult> {
    this.calls.push(input);
    if (this.error) return Promise.reject(this.error);
    return Promise.resolve({
      status: 'SUCCEEDED',
      error: null,
      stats: clone(this.stats),
      // What an apply report must never carry over.
      report: { counts: { price: { cost: { min: '1.00', max: '9.00' } } } },
      reportBytes: 60,
      ...this.result,
    });
  }
}

/** A whole production read that finished its sweep. */
export const goodRead = (over: Partial<ReadFacts> = {}): ReadFacts => ({
  succeeded: true,
  whole: true,
  sweep: 'done',
  listed: 40,
  environment: 'production',
  ...over,
});

export const queuedSettings = (over: Record<string, unknown> = {}) => ({
  environment: 'production',
  brand: 'roly',
  price_base: 'confidential',
  price_tier: 'box',
  include_outlet: false,
  source_langs: ['en-GB', 'nb-NO'],
  platform_category_id: CATEGORY_ID,
  write_pause_ms: 50,
  shapes_source: 'probe',
  ledger_run_id: READ_ID,
  dry_run_id: 'run-dry',
  ...over,
});

export interface Harness {
  store: FakeStore;
  dryRun: FakeDryRun;
  rules: FakeRules;
  planner: FakePlanner;
  shop: FakeShop;
  writer: FakeWriter;
  collections: FakeCollections;
  listing: FakeListing;
  revalidation: FakeRevalidation;
  executor: ApplyExecutor;
  sleeps: number[];
  tuning: ApplyTuning;
  abort: AbortController;
  gate: { value: string };
  /** The run row as claimed: options, and the cursor / stats of an earlier attempt. */
  run(over?: {
    options?: Record<string, unknown>;
    queued?: Record<string, unknown>;
    cursor?: unknown;
    stats?: unknown;
    mode?: string;
    id?: string;
  }): ApplyExecuteInput;
}

/** An executor on fakes, with `models` ledger models seen by the read. */
export function harness(models = 0): Harness {
  const store = new FakeStore();
  store.reads.set(READ_ID, goodRead());
  for (let i = 0; i < models; i++) {
    const code = `M${String(i).padStart(3, '0')}`;
    store.models.push(ledgerModel(code));
  }
  const dryRun = new FakeDryRun();
  const rules = new FakeRules();
  const planner = new FakePlanner();
  const shop = new FakeShop();
  const writer = new FakeWriter(store, shop);
  const collections = new FakeCollections();
  const listing = new FakeListing();
  const revalidation = new FakeRevalidation();
  const sleeps: number[] = [];
  const tuning: ApplyTuning = {
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    now: () => 0,
  };
  const abort = new AbortController();
  const gate = { value: 'ok' };
  const executor = new ApplyExecutor(
    store as unknown as ApplyRunStore,
    dryRun as unknown as DryRunExecutor,
    new ConnectorRegistry(),
    planner,
    rules,
    shop,
    writer,
    collections,
    new FakePrices(),
    listing,
    revalidation,
    tuning,
  );
  const run: Harness['run'] = (over = {}) => {
    const row: ClaimedRun = {
      id: over.id ?? RUN_ID,
      connection_id: CONNECTION_ID,
      store_id: STORE_ID,
      kind: 'IMPORT',
      mode: over.mode ?? 'APPLY',
      options: {
        outlet: 'exclude',
        langs: ['en-GB'],
        model_limit: null,
        stock_check: false,
        source: 'ledger',
        ...over.options,
        queued: queuedSettings(over.queued),
      },
      cursor: over.cursor ?? null,
      stats: over.stats ?? null,
      attempt: 1,
    };
    return {
      run: row,
      connection: {
        id: CONNECTION_ID,
        store_id: STORE_ID,
        connector_key: 'roly',
        // The LIVE row: an apply must not execute from it (R3).
        config: {
          environment: 'development',
          brand: 'stamina',
          include_outlet: true,
          platform_category_id: 'another-category',
          write_pause_ms: 1999,
        },
      },
      creds: { username: 'u', password: 'p' },
      owner: OWNER,
      signal: abort.signal,
      storeGate: () => Promise.resolve(gate.value),
    };
  };
  return {
    store,
    dryRun,
    rules,
    planner,
    shop,
    writer,
    collections,
    listing,
    revalidation,
    executor,
    sleeps,
    tuning,
    abort,
    gate,
    run,
  };
}
