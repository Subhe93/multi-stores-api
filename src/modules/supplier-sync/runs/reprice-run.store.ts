import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  parseQuoteTiers,
  type QuoteTier,
} from '@multi-stores/core/quote-bands';
import { resolveStoreCurrency } from '../../../common/money/currency.util';
import { CATALOG_QUOTE_APP_KEY } from '../../../common/ports/catalog-mode.port';
import { PrismaService } from '../../../prisma/prisma.service';
import type {
  ApplyCursor,
  ApplyProgress,
  PlanIssue,
} from '../apply/apply.types';
import {
  PRICE_ISSUE_LEVEL,
  type PriceAction,
  type PriceIssueCode,
  type SaleState,
} from '../pricing/pricing.constants';
import type { RepriceCursor, RepriceProgress } from '../pricing/pricing.types';
import { RUN_KIND_REPRICE, RUN_MODE_APPLY } from '../supplier-sync.constants';
import { ApplyRunStore, type RunCheck } from './apply-run.store';
import {
  emptyActionCounts,
  emptySaleStateCounts,
  isPriceAction,
  isSaleState,
  type RepriceRunStats,
} from './reprice-report';

/** What the REPRICE executor needs of the store row. */
export interface RepriceStoreFacts {
  creator_id: string;
  /** Null when the store has no language row. */
  primary_locale: string | null;
  /** The currency the store sells in today, upper case. */
  currency: string;
}

/**
 * An issue of a REPRICE run: a code, a model or item code and a fixed text.
 * NEVER an amount, not even a sale price (PHASE3-DESIGN 13).
 */
export interface RepriceIssue {
  code: PriceIssueCode;
  /** Model code or item code; null for an issue of the whole run. */
  ref: string | null;
  /** Fixed text written by the code: codes, counts and state words only. */
  message: string;
}

/** The states a run ends in. */
const ENDED_STATUSES = ['SUCCEEDED', 'FAILED', 'CANCELLED'] as const;
/** Model codes per statement of the variant count. */
const CODE_CHUNK = 500;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Every database access of the REPRICE executor that is not a port of the
 * price side: the run row, the issues, the counts of the report and a few
 * read-only looks at the store.
 *
 * It WRITES only SupplierSyncRun and SupplierSyncIssue (through the import's
 * own ApplyRunStore, whose issue cap and claim check it reuses). It reads
 * the app's own tables with explicit selects that name no confidential
 * column, and three shop rows read-only: the store, the platform's default
 * currency, and the quote app's row for its band table.
 *
 * Provided only by SupplierRunnerModule.
 */
@Injectable()
export class RepriceRunStore {
  constructor(
    private readonly prisma: PrismaService,
    private readonly runs: ApplyRunStore,
  ) {}

  // -- Store ------------------------------------------------------------------

  /**
   * The creator and the currency of the store as they are NOW. The run was
   * queued with a currency; the executor refuses to price when the store no
   * longer sells in it.
   */
  async readStore(storeId: string): Promise<RepriceStoreFacts | null> {
    const store = await this.prisma.store.findUnique({
      where: { id: storeId },
      select: {
        creator_id: true,
        store_type: true,
        currency: true,
        language_config: { select: { primary_locale: true } },
      },
    });
    if (!store?.creator_id) return null;
    const platform = await this.prisma.platformConfig.findFirst({
      select: { default_currency: true },
    });
    return {
      creator_id: store.creator_id,
      primary_locale: store.language_config?.primary_locale ?? null,
      currency: resolveStoreCurrency(store, platform?.default_currency),
    };
  }

  /**
   * The store's quantity bands, read leniently from the quote app's row
   * (PHASE3-DESIGN 9.3). Null: the app is not in effect or its table is
   * unreadable; the margin check is then skipped.
   */
  async quoteTiers(storeId: string): Promise<QuoteTier[] | null> {
    const app = await this.prisma.storeApp.findUnique({
      where: {
        store_id_app_key: { store_id: storeId, app_key: CATALOG_QUOTE_APP_KEY },
      },
      select: { available: true, enabled: true, settings: true },
    });
    if (!app?.available || !app.enabled) return null;
    const settings = isObject(app.settings) ? app.settings : {};
    const tiers = parseQuoteTiers(settings.tiers);
    return tiers.length ? tiers : null;
  }

  listingStatus(storeId: string): Promise<string | null> {
    return this.runs.listingStatus(storeId);
  }

  hasPublishedSynced(
    creatorId: string,
    connectorKey: string,
  ): Promise<boolean> {
    return this.runs.hasPublishedSynced(creatorId, connectorKey);
  }

  // -- Run row ----------------------------------------------------------------

  checkRun(runId: string, owner: string): Promise<RunCheck> {
    return this.runs.checkRun(runId, owner);
  }

  /**
   * Issues, counters, the resume point and the heartbeat in one transaction
   * of the app's own tables. Throws RunLostError (and writes nothing) when
   * the run is no longer RUNNING under this runner.
   *
   * The import's store does the write: the same cap of issue rows per run,
   * the same order of levels. Its cursor and progress columns are JSON; the
   * REPRICE cursor is its own shape in the same column (design 7.6), hence
   * the two casts.
   */
  async commit(
    run: { id: string; store_id: string },
    owner: string,
    data: {
      stats: RepriceRunStats;
      issues: RepriceIssue[];
      cursor?: RepriceCursor;
      progress?: RepriceProgress;
    },
  ): Promise<void> {
    const issues = data.issues.map((issue) => ({
      level: PRICE_ISSUE_LEVEL[issue.code],
      code: issue.code,
      ref: issue.ref,
      message: issue.message,
    }));
    await this.runs.commit(run, owner, {
      stats: data.stats,
      issues: issues as unknown as PlanIssue[],
      cursor: data.cursor as unknown as ApplyCursor | undefined,
      progress: data.progress as unknown as ApplyProgress | undefined,
    });
  }

  // -- Counts of the report ---------------------------------------------------

  /**
   * Models of the run by their recorded outcome, and the variants of those
   * models by their sale state. Read from the ledger, so a resumed run
   * counts exactly (design 7.6).
   */
  async outcomeCounts(
    connectionId: string,
    runId: string,
  ): Promise<{
    models: Record<PriceAction, number>;
    variants: Record<SaleState, number>;
  }> {
    const models = emptyActionCounts();
    const variants = emptySaleStateCounts();
    const rows = await this.prisma.supplierModel.findMany({
      where: { connection_id: connectionId, price_run_id: runId },
      orderBy: { supplier_code: 'asc' },
      select: { supplier_code: true, price_action: true },
    });
    for (const row of rows) {
      if (isPriceAction(row.price_action)) models[row.price_action] += 1;
    }
    for (let i = 0; i < rows.length; i += CODE_CHUNK) {
      const codes = rows.slice(i, i + CODE_CHUNK).map((r) => r.supplier_code);
      const groups = await this.prisma.supplierVariant.groupBy({
        by: ['sale_state'],
        where: { connection_id: connectionId, model_code: { in: codes } },
        _count: { _all: true },
      });
      for (const g of groups) {
        if (isSaleState(g.sale_state)) variants[g.sale_state] += g._count._all;
      }
    }
    return { models, variants };
  }

  /** Rows of the pending list that wait for the owner. */
  pendingCount(connectionId: string): Promise<number> {
    return this.prisma.supplierPendingPrice.count({
      where: { connection_id: connectionId, status: 'PENDING' },
    });
  }

  // -- Ended runs that still owe the storefront a flush -----------------------

  /**
   * REPRICE applies that ended (since `since`) while their stats still say
   * public data was written and not revalidated: at most 20, latest first.
   */
  async endedWithPublicMark(
    since: Date,
  ): Promise<{ id: string; store_id: string }[]> {
    const rows = await this.prisma.supplierSyncRun.findMany({
      where: {
        kind: RUN_KIND_REPRICE,
        mode: RUN_MODE_APPLY,
        status: { in: [...ENDED_STATUSES] },
        finished_at: { gt: since },
      },
      orderBy: { finished_at: 'desc' },
      take: 20,
      select: { id: true, store_id: true, stats: true },
    });
    return rows
      .filter((row) => {
        const state =
          isObject(row.stats) && isObject(row.stats.reprice)
            ? row.stats.reprice
            : null;
        return (
          state !== null &&
          (state.public_dirty === true || state.public_pending === true)
        );
      })
      .map((row) => ({ id: row.id, store_id: row.store_id }));
  }

  /** Records that an ended run got its flush. Only an ended run is written. */
  async clearPublicMark(runId: string, at: Date): Promise<void> {
    const row = await this.prisma.supplierSyncRun.findUnique({
      where: { id: runId },
      select: { stats: true },
    });
    if (!row || !isObject(row.stats) || !isObject(row.stats.reprice)) return;
    const state = row.stats.reprice;
    const stats = {
      ...row.stats,
      reprice: {
        ...state,
        public_dirty: false,
        public_pending: false,
        prices_dirty: false,
        revalidated_at: at.toISOString(),
        revalidations:
          (typeof state.revalidations === 'number' ? state.revalidations : 0) +
          1,
      },
    };
    await this.prisma.supplierSyncRun.updateMany({
      where: { id: runId, status: { in: [...ENDED_STATUSES] } },
      data: { stats: stats as unknown as Prisma.InputJsonValue },
    });
  }
}
