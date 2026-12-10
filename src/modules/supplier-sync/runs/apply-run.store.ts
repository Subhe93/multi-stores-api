import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  APPLY_ISSUE_LEVEL,
  LEDGER_MODEL_SELECT,
  LEDGER_VARIANT_SELECT,
  modelRef,
  TX_MAX_WAIT_MS,
  TX_TIMEOUT_MS,
  type LastApplyAction,
} from '../apply/apply.constants';
import {
  toLedgerModelView,
  toLedgerVariantView,
  type ApplyCursor,
  type ApplyProgress,
  type LedgerModelView,
  type LedgerVariantView,
  type PlanIssue,
} from '../apply/apply.types';
import { pgSafeJson, pgSafeText } from '../connectors/normalize.util';
import {
  ISSUE_MESSAGE_MAX,
  MAX_ISSUES_PER_RUN,
  RUN_MODE_APPLY,
  type IssueLevel,
} from '../supplier-sync.constants';
import type { ReadFacts } from './apply-guards';
import {
  emptyOutcomeCounts,
  isLastApplyAction,
  type ApplyRunStats,
} from './apply-report';
import { RunLostError } from './dry-run.executor';

/** Which ledger models a run looks at. */
export interface LedgerFilter {
  connection_id: string;
  store_id: string;
  /** The read the run writes from (R2). */
  ledger_run_id: string;
  model_codes: string[] | null;
  origin: string | null;
}

/** What the executor needs of the store row. */
export interface StoreFacts {
  creator_id: string;
  /** Null when the store has no language row. */
  primary_locale: string | null;
  /** The store is public (status LIVE). */
  live: boolean;
}

export type RunCheck = 'ok' | 'lost' | 'cancelled';

const LEVEL_RANK: Record<IssueLevel, number> = { ERROR: 0, WARN: 1, INFO: 2 };
const REF_MAX = 128;
/** Runs looked at to find the whole read before a given one. */
const PREVIOUS_READS = 20;

/** The states a run ends in. */
const ENDED_STATUSES = ['SUCCEEDED', 'FAILED', 'CANCELLED'] as const;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** `options.model_limit` of a run row: a positive number is a limit. */
export const hasModelLimit = (rawOptions: unknown): boolean =>
  isObject(rawOptions) &&
  typeof rawOptions.model_limit === 'number' &&
  rawOptions.model_limit > 0;

/**
 * What a run row says about the read it made, from its stats and options.
 * Null when the run made no read (an apply from the ledger has no `read`).
 */
export function readFactsOf(row: {
  status: string;
  options: unknown;
  stats: unknown;
}): ReadFacts | null {
  const stats = isObject(row.stats) ? row.stats : {};
  const read = isObject(stats.read) ? stats.read : null;
  if (!read) return null;
  const queued =
    isObject(row.options) && isObject(row.options.queued)
      ? row.options.queued
      : {};
  const text = (v: unknown) => (typeof v === 'string' && v ? v : null);
  return {
    succeeded: row.status === 'SUCCEEDED',
    whole: !hasModelLimit(row.options),
    sweep: text(stats.missing_sweep) ?? 'pending',
    listed:
      typeof stats.listed === 'number' && stats.listed > 0 ? stats.listed : 0,
    environment: text(read.environment) ?? text(queued.environment),
  };
}

/**
 * Every database access of the apply executor that is not a port of the
 * import writer: the ledger batches, the run row, the issues, and a few
 * read-only looks at the store.
 *
 * It WRITES only SupplierSyncRun and SupplierSyncIssue. The ledger is read
 * with the explicit selects of apply.constants.ts: no cost, no price and no
 * EAN column is named here (R14). Shop tables are read only (the store row,
 * one platform category, two scoped counts under the run's creator).
 *
 * Provided only by SupplierRunnerModule.
 */
@Injectable()
export class ApplyRunStore {
  constructor(private readonly prisma: PrismaService) {}

  // -- Store ------------------------------------------------------------------

  async readStore(storeId: string): Promise<StoreFacts | null> {
    const store = await this.prisma.store.findUnique({
      where: { id: storeId },
      select: {
        creator_id: true,
        status: true,
        language_config: { select: { primary_locale: true } },
      },
    });
    if (!store?.creator_id) return null;
    return {
      creator_id: store.creator_id,
      primary_locale: store.language_config?.primary_locale ?? null,
      live: store.status === 'LIVE',
    };
  }

  /** The platform category exists and is active. */
  async categoryActive(categoryId: string): Promise<boolean> {
    const row = await this.prisma.category.findUnique({
      where: { id: categoryId },
      select: { is_active: true },
    });
    return row?.is_active === true;
  }

  /** Active shop variants of the products this connector imported. */
  importedActiveVariants(
    creatorId: string,
    connectorKey: string,
  ): Promise<number> {
    return this.prisma.productVariant.count({
      where: {
        is_active: true,
        product: {
          creator_id: creatorId,
          external_ref: { startsWith: modelRef(connectorKey, '') },
        },
      },
    });
  }

  /** The store has a published product of this connector. */
  async hasPublishedSynced(
    creatorId: string,
    connectorKey: string,
  ): Promise<boolean> {
    const row = await this.prisma.product.findFirst({
      where: {
        creator_id: creatorId,
        status: 'PUBLISHED',
        external_ref: { startsWith: modelRef(connectorKey, '') },
      },
      select: { id: true },
    });
    return row !== null;
  }

  /** Status of the store's listing index; null when it was never built. */
  async listingStatus(storeId: string): Promise<string | null> {
    const row = await this.prisma.supplierListingState.findUnique({
      where: { store_id: storeId },
      select: { status: true },
    });
    return row?.status ?? null;
  }

  // -- Reads the ledger was filled by -----------------------------------------

  /** The read of a run of this connection; null when it is not one. */
  async readFacts(
    connectionId: string,
    runId: string,
  ): Promise<ReadFacts | null> {
    const row = await this.prisma.supplierSyncRun.findFirst({
      where: { id: runId, connection_id: connectionId },
      select: { status: true, options: true, stats: true },
    });
    return row ? readFactsOf(row) : null;
  }

  /**
   * The last finished whole read of the connection before the given run
   * (the run itself left out); null when there is none.
   */
  async previousWholeRead(
    connectionId: string,
    runId: string,
  ): Promise<ReadFacts | null> {
    const self = await this.prisma.supplierSyncRun.findFirst({
      where: { id: runId, connection_id: connectionId },
      select: { created_at: true },
    });
    const rows = await this.prisma.supplierSyncRun.findMany({
      where: {
        connection_id: connectionId,
        status: 'SUCCEEDED',
        id: { not: runId },
        ...(self ? { created_at: { lte: self.created_at } } : {}),
      },
      orderBy: { created_at: 'desc' },
      take: PREVIOUS_READS,
      select: { status: true, options: true, stats: true },
    });
    for (const row of rows) {
      const facts = readFactsOf(row);
      if (facts?.whole) return facts;
    }
    return null;
  }

  /**
   * Another run of the connection read the supplier after the given one
   * (a dry run, or an apply with its own fetch, that was started): ledger
   * rows may carry its id instead.
   */
  async fetchedAfter(
    connectionId: string,
    runId: string,
    exceptRunId: string,
  ): Promise<boolean> {
    const self = await this.prisma.supplierSyncRun.findFirst({
      where: { id: runId, connection_id: connectionId },
      select: { created_at: true },
    });
    if (!self) return true;
    const rows = await this.prisma.supplierSyncRun.findMany({
      where: {
        connection_id: connectionId,
        id: { notIn: [runId, exceptRunId] },
        created_at: { gt: self.created_at },
        attempt: { gt: 0 },
      },
      orderBy: { created_at: 'desc' },
      take: 50,
      select: { mode: true, options: true },
    });
    return rows.some(
      (r) =>
        r.mode !== RUN_MODE_APPLY ||
        !isObject(r.options) ||
        r.options.source !== 'ledger',
    );
  }

  // -- Ledger -----------------------------------------------------------------

  /**
   * The models a run looks at: those the qualifying read saw last, and
   * those that already have a product (a model the supplier dropped must
   * still be planned: its variants go inactive, its product is archived).
   * A row neither seen by that read nor imported is never read (R2).
   */
  private modelWhere(f: LedgerFilter): Prisma.SupplierModelWhereInput {
    return {
      connection_id: f.connection_id,
      store_id: f.store_id,
      ...(f.model_codes ? { supplier_code: { in: f.model_codes } } : {}),
      ...(f.origin ? { origin: f.origin } : {}),
      OR: [
        { last_seen_run_id: f.ledger_run_id },
        { product_id: { not: null } },
      ],
    };
  }

  async countModels(
    f: LedgerFilter,
  ): Promise<{ total: number; seen: number; imported: number }> {
    const where = this.modelWhere(f);
    const [total, seen, imported] = await Promise.all([
      this.prisma.supplierModel.count({ where }),
      this.prisma.supplierModel.count({
        where: { ...where, OR: undefined, last_seen_run_id: f.ledger_run_id },
      }),
      // Connection wide, whatever the run is limited to: the share guard
      // compares with everything that is imported.
      this.prisma.supplierModel.count({
        where: {
          connection_id: f.connection_id,
          store_id: f.store_id,
          product_id: { not: null },
        },
      }),
    ]);
    return { total, seen, imported };
  }

  /** One batch of models in a stable order (by id). */
  async modelBatch(
    f: LedgerFilter,
    skip: number,
    take: number,
  ): Promise<LedgerModelView[]> {
    const rows = await this.prisma.supplierModel.findMany({
      where: this.modelWhere(f),
      orderBy: { id: 'asc' },
      skip,
      take,
      select: LEDGER_MODEL_SELECT,
    });
    return rows.map(toLedgerModelView);
  }

  /** Every ledger variant of the given models, missing ones included. */
  async variantsOf(
    connectionId: string,
    modelCodes: string[],
  ): Promise<Map<string, LedgerVariantView[]>> {
    const out = new Map<string, LedgerVariantView[]>();
    if (!modelCodes.length) return out;
    const rows = await this.prisma.supplierVariant.findMany({
      where: { connection_id: connectionId, model_code: { in: modelCodes } },
      orderBy: [{ model_code: 'asc' }, { supplier_sku: 'asc' }],
      select: LEDGER_VARIANT_SELECT,
    });
    for (const row of rows) {
      const list = out.get(row.model_code) ?? [];
      list.push(toLedgerVariantView(row));
      out.set(row.model_code, list);
    }
    return out;
  }

  /** Models of the run by their recorded outcome (a resumed run counts exactly). */
  async outcomeCounts(
    connectionId: string,
    runId: string,
  ): Promise<Record<LastApplyAction, number>> {
    const out = emptyOutcomeCounts();
    const groups = await this.prisma.supplierModel.groupBy({
      by: ['last_apply_action'],
      where: { connection_id: connectionId, last_apply_run_id: runId },
      _count: { _all: true },
    });
    for (const g of groups) {
      if (isLastApplyAction(g.last_apply_action)) {
        out[g.last_apply_action] += g._count._all;
      }
    }
    return out;
  }

  // -- Run row ----------------------------------------------------------------

  async checkRun(runId: string, owner: string): Promise<RunCheck> {
    const row = await this.prisma.supplierSyncRun.findUnique({
      where: { id: runId },
      select: { cancel_requested_at: true, status: true, claimed_by: true },
    });
    if (!row || row.status !== 'RUNNING' || row.claimed_by !== owner) {
      return 'lost';
    }
    return row.cancel_requested_at !== null ? 'cancelled' : 'ok';
  }

  /**
   * APPLY runs (import, stock, media) that ended (since `since`) while their
   * stats still say the storefront cache is owed a flush: at most 20, latest
   * first. A stock run keeps its mark in `stats.stock_run`, a media run in
   * `stats.media` (PHASE4/PHASE5 designs); both are swept like an import.
   */
  async endedWithPublicMark(
    since: Date,
  ): Promise<{ id: string; store_id: string }[]> {
    const rows = await this.prisma.supplierSyncRun.findMany({
      where: {
        mode: RUN_MODE_APPLY,
        status: { in: [...ENDED_STATUSES] },
        finished_at: { gt: since },
      },
      orderBy: { finished_at: 'desc' },
      take: 20,
      select: { id: true, store_id: true, stats: true },
    });
    return rows
      .filter((row) => owesPublicFlush(row.stats))
      .map((row) => ({ id: row.id, store_id: row.store_id }));
  }

  /** Records that an ended run got its flush. Only an ended run is written. */
  async clearPublicMark(runId: string): Promise<void> {
    const row = await this.prisma.supplierSyncRun.findUnique({
      where: { id: runId },
      select: { stats: true },
    });
    if (!row) return;
    const stats = clearedPublicMarks(row.stats);
    if (!stats) return;
    await this.prisma.supplierSyncRun.updateMany({
      where: { id: runId, status: { in: [...ENDED_STATUSES] } },
      data: { stats: stats as unknown as Prisma.InputJsonValue },
    });
  }

  /**
   * Issues, counters, the resume point and the heartbeat in one transaction
   * of the app's own tables. Throws RunLostError (and writes nothing) when
   * the run is no longer RUNNING under this runner.
   */
  async commit(
    run: { id: string; store_id: string },
    owner: string,
    data: {
      stats: ApplyRunStats;
      issues: PlanIssue[];
      cursor?: ApplyCursor;
      progress?: ApplyProgress;
    },
  ): Promise<void> {
    // The limits of the model transactions (apply/tx.ts), not Prisma's
    // defaults (2 s to start, 5 s in all): this bookkeeping commit runs after
    // every model and batch, and a busy database that delays it for a few
    // seconds must not fail a run whose shop writes all went through.
    await this.prisma.$transaction(
      async (tx) => {
        await this.storeIssues(tx, run, data.stats, data.issues);
        const res = await tx.supplierSyncRun.updateMany({
          where: { id: run.id, status: 'RUNNING', claimed_by: owner },
          data: {
            stats: pgSafeJson(data.stats) as unknown as Prisma.InputJsonValue,
            issue_count: data.stats.issues.total,
            heartbeat_at: new Date(),
            ...(data.cursor
              ? { cursor: data.cursor as unknown as Prisma.InputJsonValue }
              : {}),
            ...(data.progress
              ? { progress: data.progress as unknown as Prisma.InputJsonValue }
              : {}),
          },
        });
        if (res.count !== 1) throw new RunLostError();
      },
      { maxWait: TX_MAX_WAIT_MS, timeout: TX_TIMEOUT_MS },
    );
  }

  /**
   * At most 500 issue rows per run, ERROR before WARN before INFO (the rule
   * of the dry run): when the table is full a more serious issue replaces a
   * less serious row. Everything is counted. The level is the one fixed for
   * the code; MODEL_EXCLUDED is a skip reason, not an issue.
   */
  private async storeIssues(
    tx: Prisma.TransactionClient,
    run: { id: string; store_id: string },
    stats: ApplyRunStats,
    issues: PlanIssue[],
  ): Promise<void> {
    const rows = issues
      .filter((i) => i.code !== 'MODEL_EXCLUDED')
      .map((i) => ({
        level: APPLY_ISSUE_LEVEL[i.code] ?? i.level,
        code: i.code as string,
        supplier_ref: i.ref
          ? pgSafeText(String(i.ref)).slice(0, REF_MAX)
          : null,
        message: pgSafeText(
          i.field ? `[${i.field}] ${i.message}` : i.message,
        ).slice(0, ISSUE_MESSAGE_MAX),
      }));
    if (!rows.length) return;
    const totals = stats.issues;
    for (const i of rows) {
      totals.total += 1;
      totals.by_level[i.level] = (totals.by_level[i.level] ?? 0) + 1;
      totals.by_code[i.code] = (totals.by_code[i.code] ?? 0) + 1;
    }
    rows.sort((a, b) => LEVEL_RANK[a.level] - LEVEL_RANK[b.level]);
    const scope = { run_id: run.id, store_id: run.store_id };
    const toStore: typeof rows = [];
    let free = Math.max(0, MAX_ISSUES_PER_RUN - totals.stored);
    for (const issue of rows) {
      if (free > 0) {
        free -= 1;
        toStore.push(issue);
        continue;
      }
      // Full: make room by dropping one row of a lower level, if any.
      const lower = (['INFO', 'WARN'] as IssueLevel[]).filter(
        (l) => LEVEL_RANK[l] > LEVEL_RANK[issue.level],
      );
      let evicted = false;
      for (const level of lower) {
        const victim = await tx.supplierSyncIssue.findFirst({
          where: { run_id: run.id, level },
          select: { id: true },
        });
        if (!victim) continue;
        await tx.supplierSyncIssue.delete({ where: { id: victim.id } });
        totals.stored -= 1;
        evicted = true;
        break;
      }
      // Nothing less serious is stored: the same holds for the rest.
      if (!evicted) break;
      await tx.supplierSyncIssue.create({ data: { ...scope, ...issue } });
      totals.stored += 1;
    }
    if (toStore.length) {
      await tx.supplierSyncIssue.createMany({
        data: toStore.map((issue) => ({ ...scope, ...issue })),
      });
      totals.stored += toStore.length;
    }
  }
}

/** Stats blocks that can owe a storefront flush, by run kind. */
const PUBLIC_MARK_BLOCKS = ['apply', 'stock_run', 'media'] as const;

/**
 * Whether an ended run's stats still owe a storefront flush: the import's
 * `apply.public_changed` / `apply.public_pending`, or the `public_pending`
 * of a stock run (`stock_run`) or a media run (`media`).
 */
export function owesPublicFlush(stats: unknown): boolean {
  if (!isObject(stats)) return false;
  return PUBLIC_MARK_BLOCKS.some((key) => {
    const block = stats[key];
    if (!isObject(block)) return false;
    return (
      block.public_pending === true ||
      (key === 'apply' && block.public_changed === true)
    );
  });
}

/**
 * The stats with every flush mark cleared (and the flush counted), or null
 * when no block holds a mark to clear. Other keys are kept as they are.
 */
export function clearedPublicMarks(
  stats: unknown,
): Record<string, unknown> | null {
  if (!isObject(stats)) return null;
  const out: Record<string, unknown> = { ...stats };
  let touched = false;
  for (const key of PUBLIC_MARK_BLOCKS) {
    const block = stats[key];
    if (!isObject(block)) continue;
    touched = true;
    if (key === 'apply') {
      out.apply = {
        ...block,
        public_changed: false,
        public_pending: false,
        revalidations:
          (typeof block.revalidations === 'number' ? block.revalidations : 0) +
          1,
      };
    } else if (block.public_pending === true) {
      out[key] = { ...block, public_pending: false, revalidated: true };
    }
  }
  return touched ? out : null;
}
