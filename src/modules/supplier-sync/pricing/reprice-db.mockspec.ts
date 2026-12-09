/*
 * Fixture of the database-backed specs of the REPRICE executor
 * (reprice.resume.db.spec.ts, reprice.index.db.spec.ts).
 *
 * Only ever used on a client opened by `openGuardedPrisma` (the throwaway
 * load-test database). It stands on the import's own fixture
 * (runs/apply-db.mockspec.ts): a store in SEK with the invented pilot
 * ledger, imported once (drafts, no price), then the invented pilot prices
 * written onto the ledger (testing/price-seed.mockspec.ts).
 *
 * The executor is the real one on the real ledger reader, shop reader,
 * price writer, rule set store and run store. Two things are replaced: the
 * storefront revalidation (a counter) and the listing index, which is the
 * runner's real graph behind a recorder of the calls.
 *
 * Run rows are created RUNNING and claimed, as the runner's claim leaves
 * them. Only one QUEUED or RUNNING run may exist per connection: every
 * helper that starts a run expects the one before it to be ended.
 *
 * INVENTED DATA: no amount of this fixture is a real supplier price. The
 * supplier-side amounts are never read here: only what a run wrote to the
 * shop rows and the sale columns of the ledger.
 */
import type { Prisma } from '@prisma/client';
import type { RevalidationService } from '../../../common/revalidation/revalidation.service';
import type { PrismaService } from '../../../prisma/prisma.service';
import { ApplyTx } from '../apply/tx';
import { buildListingIndexRebuild } from '../runner/listing-index.runner';
import { ApplyRunStore } from '../runs/apply-run.store';
import {
  CountingRevalidation,
  openApplyDb,
  type ApplyDb,
  type ApplyDbOptions,
} from '../runs/apply-db.mockspec';
import type { ExecuteResult } from '../runs/dry-run.executor';
import { RepriceRunStore } from '../runs/reprice-run.store';
import { RepriceExecutor, type RepriceTuning } from '../runs/reprice.executor';
import type { ClaimedRun } from '../runs/run-claim.service';
import {
  addPilotRuleSet,
  pilotRuleSet,
  removePilotPriceRows,
  seedPilotPrices,
  type PilotRuleKey,
} from '../testing/price-seed.mockspec';
import { LedgerPriceReader, LedgerPriceWriter } from './ledger-price.resolver';
import { ModelPriceWriter } from './price-writer';
import {
  REPORT_KEY_REPRICE,
  REPORT_KEY_REPRICE_PREVIEW,
} from './pricing.constants';
import type { RuleSetStatus } from './pricing.constants';
import {
  RepriceListingIndex,
  type RepricePreviewBlock,
  type RepriceReportBlock,
} from './pricing.types';
import { RunnerRepriceIndex } from './reprice-index.adapter';
import { ruleSetFingerprint } from './rule-set';
import { PrismaRuleSetStore } from './rule-set.store';
import { PrismaShopPriceReader } from './shop-price.reader';

/** Hooks a spec uses to stop a run at a chosen point. */
export type RepriceHooks = Pick<RepriceTuning, 'afterModel' | 'afterBatch'>;

export type IndexCall =
  | { op: 'rebuildProducts'; product_ids: string[] }
  | { op: 'rebuildPrices' }
  | { op: 'refreshRanks' }
  | { op: 'rebuildStore' };

/** The real index of the runner, with every call of a run recorded. */
export class RecordingRepriceIndex extends RepriceListingIndex {
  calls: IndexCall[] = [];

  constructor(private readonly real: RepriceListingIndex) {
    super();
  }

  async rebuildProducts(storeId: string, productIds: string[]): Promise<void> {
    this.calls.push({ op: 'rebuildProducts', product_ids: [...productIds] });
    await this.real.rebuildProducts(storeId, productIds);
  }

  async rebuildPrices(storeId: string): Promise<void> {
    this.calls.push({ op: 'rebuildPrices' });
    await this.real.rebuildPrices(storeId);
  }

  async refreshRanks(storeId: string): Promise<void> {
    this.calls.push({ op: 'refreshRanks' });
    await this.real.refreshRanks(storeId);
  }

  async rebuildStore(storeId: string): Promise<void> {
    this.calls.push({ op: 'rebuildStore' });
    await this.real.rebuildStore(storeId);
  }
}

/** What a price run left in the shop and in the sale columns of the ledger. */
export interface PriceSnapshot {
  /** By model reference, ascending. */
  products: {
    external_ref: string | null;
    status: string;
    base_price: string;
    variants: {
      external_ref: string | null;
      is_active: boolean;
      price_adjustment: string;
    }[];
  }[];
  /** By item code, ascending. */
  ledger: {
    supplier_sku: string;
    sale_amount: string | null;
    sale_state: string | null;
    sale_rule_version: number | null;
    sale_alt: unknown;
  }[];
  /** By model code, ascending: the outcome the last price run recorded. */
  models: { supplier_code: string; price_action: string | null }[];
}

export interface RepriceDb {
  db: ApplyDb;
  /** The import that created the shop rows the price runs work on. */
  imported: ExecuteResult;
  /** Storefront flushes the price runs asked for (not the import's). */
  revalidation: CountingRevalidation;
  index: RecordingRepriceIndex;
  /** Adds a rule set row of the pilot; the runs of that version use it. */
  addRuleSet(
    version: number,
    key: PilotRuleKey,
    status?: RuleSetStatus,
  ): Promise<void>;
  ruleSetStatus(version: number): Promise<string | null>;
  /** A RUNNING price run of the version, claimed by the fixture's runner. */
  newRun(
    mode: 'DRY_RUN' | 'APPLY',
    version: number,
    options?: Record<string, unknown>,
  ): Promise<ClaimedRun>;
  /** One attempt of the real executor on the run. */
  execute(
    run: ClaimedRun,
    hooks?: RepriceHooks,
    owner?: string,
  ): Promise<ExecuteResult>;
  /** A finished dry run and the digest of its preview. */
  preview(
    version: number,
    options?: Record<string, unknown>,
  ): Promise<{ result: ExecuteResult; digest: string }>;
  /** A dry run, then a RUNNING apply run that confirms its digest. */
  newApply(
    version: number,
    options?: Record<string, unknown>,
  ): Promise<ClaimedRun>;
  /** Dry run, apply run, one attempt, finished. */
  apply(
    version: number,
    options?: Record<string, unknown>,
  ): Promise<ExecuteResult>;
  /** Ends every run of the connection that is still QUEUED or RUNNING. */
  endOpenRuns(): Promise<void>;
  snapshot(): Promise<PriceSnapshot>;
  cleanup(): Promise<void>;
}

export const previewOf = (result: ExecuteResult): RepricePreviewBlock =>
  (result.report ?? {})[REPORT_KEY_REPRICE_PREVIEW] as RepricePreviewBlock;

export const repriceOf = (result: ExecuteResult): RepriceReportBlock =>
  (result.report ?? {})[REPORT_KEY_REPRICE] as RepriceReportBlock;

/**
 * The executed block of a report without the parts that differ from run to
 * run or from store to store: durations, ids, the confirmed digest (it
 * covers product ids) and the index work (a resumed run may do it another
 * way than an uninterrupted one).
 */
export function comparableReprice(
  result: ExecuteResult,
): Record<string, unknown> {
  const block = (repriceOf(result) ?? {}) as unknown as Record<string, unknown>;
  const {
    tx_ms: _tx,
    stage_ms: _stage,
    ledger_run_id: _read,
    options: _options,
    index: _index,
    ...rest
  } = block;
  return rest;
}

export async function openRepriceDb(
  ns: string,
  opts: ApplyDbOptions = {},
): Promise<RepriceDb> {
  const db = await openApplyDb(ns, opts);
  const prisma = db.prisma;
  const service = prisma as unknown as PrismaService;
  // A run of this namespace that died before its cleanup: the rows go with
  // the connection (cascade), this is for the case the connection stayed.
  await removePilotPriceRows(prisma, db.storeId);

  // The shop rows: one import from the ledger. It prices nothing.
  const imported = await db.apply();
  await seedPilotPrices(prisma, { connectionId: db.connectionId });

  const revalidation = new CountingRevalidation();
  const platformRevalidation = {
    revalidateStoreById: () => Promise.resolve(),
    revalidateStore: () => Promise.resolve(),
    flush: () => Promise.resolve(),
  } as unknown as RevalidationService;
  const index = new RecordingRepriceIndex(
    new RunnerRepriceIndex(
      buildListingIndexRebuild(service, platformRevalidation),
    ),
  );
  const fingerprints = new Map<number, string>();

  const executorWith = (hooks: RepriceHooks = {}) =>
    new RepriceExecutor(
      new RepriceRunStore(service, new ApplyRunStore(service)),
      new LedgerPriceReader(service),
      new PrismaShopPriceReader(service),
      new ModelPriceWriter(
        service,
        new ApplyTx(service),
        new LedgerPriceWriter(),
      ),
      new PrismaRuleSetStore(service),
      index,
      revalidation,
      { sleep: () => Promise.resolve(), ...hooks },
    );

  const addRuleSet: RepriceDb['addRuleSet'] = async (
    version,
    key,
    status = 'DRAFT',
  ) => {
    const ruleSet = pilotRuleSet(key);
    const fingerprint = ruleSetFingerprint(ruleSet);
    await addPilotRuleSet(prisma, {
      storeId: db.storeId,
      connectionId: db.connectionId,
      version,
      status,
      ruleSet,
      fingerprint,
    });
    fingerprints.set(version, fingerprint);
  };

  const ruleSetStatus: RepriceDb['ruleSetStatus'] = async (version) => {
    const row = await prisma.supplierPriceRuleSet.findUnique({
      where: {
        connection_id_version: { connection_id: db.connectionId, version },
      },
      select: { status: true },
    });
    return row?.status ?? null;
  };

  const newRun: RepriceDb['newRun'] = async (mode, version, options = {}) => {
    const fingerprint = fingerprints.get(version);
    if (!fingerprint) throw new Error(`No rule set of version ${version}`);
    const row = await prisma.supplierSyncRun.create({
      data: {
        connection_id: db.connectionId,
        store_id: db.storeId,
        kind: 'REPRICE',
        mode,
        status: 'RUNNING',
        claimed_by: db.owner,
        heartbeat_at: new Date(),
        started_at: new Date(),
        attempt: 1,
        options: {
          rule_set_version: version,
          model_codes: null,
          origin: null,
          trigger: 'manual',
          approve_held: false,
          confirm_digest: null,
          accept: [],
          ...options,
          queued: {
            rule_set_version: version,
            rule_set_fingerprint: fingerprint,
            store_currency: 'SEK',
            ledger_run_id: db.readRunId,
            include_outlet: false,
            write_pause_ms: 0,
            shapes_source: 'probe',
            dry_run_id: null,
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

  const execute: RepriceDb['execute'] = (run, hooks = {}, as = db.owner) =>
    executorWith(hooks).execute({
      run,
      connection: {
        id: db.connectionId,
        store_id: db.storeId,
        connector_key: 'roly',
      },
      owner: as,
      signal: new AbortController().signal,
      storeGate: () => Promise.resolve('ok'),
    });

  const preview: RepriceDb['preview'] = async (version, options = {}) => {
    const run = await newRun('DRY_RUN', version, options);
    const result = await execute(run);
    await db.finish(run, result);
    const digest = previewOf(result)?.digest;
    if (result.status !== 'SUCCEEDED' || typeof digest !== 'string') {
      // The code of the failure only: an error text names no amount, and
      // this keeps it that way in a spec's output too.
      throw new Error(
        `The dry run gave no preview (${(result.error ?? result.status).split(':')[0]})`,
      );
    }
    return { result, digest };
  };

  const newApply: RepriceDb['newApply'] = async (version, options = {}) => {
    const { digest } = await preview(version, options);
    return newRun('APPLY', version, { ...options, confirm_digest: digest });
  };

  const apply: RepriceDb['apply'] = async (version, options = {}) => {
    const run = await newApply(version, options);
    const result = await execute(run);
    await db.finish(run, result);
    return result;
  };

  const endOpenRuns: RepriceDb['endOpenRuns'] = async () => {
    await prisma.supplierSyncRun.updateMany({
      where: {
        connection_id: db.connectionId,
        status: { in: ['QUEUED', 'RUNNING'] },
      },
      data: { status: 'CANCELLED', claimed_by: null, finished_at: new Date() },
    });
  };

  const snapshot: RepriceDb['snapshot'] = async () => {
    const products = await prisma.product.findMany({
      where: { creator_id: db.creatorId, external_ref: { not: null } },
      orderBy: { external_ref: 'asc' },
      select: {
        external_ref: true,
        status: true,
        base_price: true,
        variants: {
          orderBy: { external_ref: 'asc' },
          select: {
            external_ref: true,
            is_active: true,
            price_adjustment: true,
          },
        },
      },
    });
    const ledger = await prisma.supplierVariant.findMany({
      where: { connection_id: db.connectionId },
      orderBy: { supplier_sku: 'asc' },
      select: {
        supplier_sku: true,
        sale_amount: true,
        sale_state: true,
        sale_rule_version: true,
        sale_alt: true,
      },
    });
    const models = await prisma.supplierModel.findMany({
      where: { connection_id: db.connectionId },
      orderBy: { supplier_code: 'asc' },
      select: { supplier_code: true, price_action: true },
    });
    return {
      products: products.map((p) => ({
        external_ref: p.external_ref,
        status: p.status,
        base_price: p.base_price.toFixed(2),
        variants: p.variants.map((v) => ({
          external_ref: v.external_ref,
          is_active: v.is_active,
          price_adjustment: v.price_adjustment.toFixed(2),
        })),
      })),
      ledger: ledger.map((v) => ({
        supplier_sku: v.supplier_sku,
        sale_amount: v.sale_amount === null ? null : v.sale_amount.toFixed(2),
        sale_state: v.sale_state,
        sale_rule_version: v.sale_rule_version,
        sale_alt: v.sale_alt,
      })),
      models,
    };
  };

  const cleanup: RepriceDb['cleanup'] = async () => {
    await removePilotPriceRows(prisma, db.storeId);
    await db.cleanup();
    await db.close();
  };

  return {
    db,
    imported,
    revalidation,
    index,
    addRuleSet,
    ruleSetStatus,
    newRun,
    execute,
    preview,
    newApply,
    apply,
    endOpenRuns,
    snapshot,
    cleanup,
  };
}
