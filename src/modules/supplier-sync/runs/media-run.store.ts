import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { pgSafeJson, pgSafeText } from '../connectors/normalize.util';
import {
  MEDIA_ISSUE_LEVEL,
  MEDIA_MODEL_ACTIONS,
  type MediaIssueCode,
  type MediaModelAction,
} from '../media/media.constants';
import {
  MEDIA_MODEL_SELECT,
  MEDIA_VARIANT_SELECT,
  type MediaApplied,
  type MediaBlobRow,
  type MediaCursor,
  type MediaModelRow,
  type MediaVariantRow,
} from '../media/media.types';
import {
  ISSUE_MESSAGE_MAX,
  MAX_ISSUES_PER_RUN,
  type IssueLevel,
} from '../supplier-sync.constants';
import type { ReadFacts } from './apply-guards';
import { readFactsOf, type RunCheck } from './apply-run.store';
import { RunLostError } from './dry-run.executor';
import type { RunStats } from './run-state';

/** Which ledger models a media run looks at (PHASE5-DESIGN 2). */
export interface MediaModelFilter {
  connection_id: string;
  store_id: string;
  /**
   * The whole successful production read the run plans from. Null in mode
   * off: every imported model that carries media of the run is planned
   * (its sync-owned references are removed).
   */
  ledger_run_id: string | null;
  model_codes: string[] | null;
  origin: string | null;
}

/** One issue of a media run: a code, a model code, counts. Never an address. */
export interface MediaIssue {
  code: MediaIssueCode | 'WRITE_FAILED' | 'INTERNAL_ERROR';
  /** Model code (or null). Never free text. */
  ref: string | null;
  /** Fixed text written by the code; at most a file name of an address. */
  message: string;
}

export interface MediaProgress {
  stage: string;
  done: number;
  total: number;
  files_done?: number;
  bytes_done?: number;
  budget_reached?: string | null;
}

export interface MediaOutcome {
  model_code: string;
  action: MediaModelAction;
  /** Ledger-only update of media_applied (the "two plans agree" counter). */
  applied?: MediaApplied | null;
}

const LEVEL_RANK: Record<IssueLevel, number> = { ERROR: 0, WARN: 1, INFO: 2 };
const REF_MAX = 128;

const levelOf = (code: MediaIssue['code']): IssueLevel =>
  (MEDIA_ISSUE_LEVEL as Record<string, IssueLevel>)[code] ?? 'ERROR';

/**
 * Database access of the media executor that is not a port: the run row,
 * its issues, the ledger models and variants of a batch, the per-model
 * outcome columns, and the own-table bookkeeping of sources and blobs
 * (retry, quarantine, re-check, LOST, unwanted and unreferenced marks).
 *
 * It WRITES only SupplierSyncRun, SupplierSyncIssue, SupplierModel (media
 * columns), SupplierMediaSource and SupplierMediaBlob. Shop tables are read
 * only: the store row. Raw SQL names the app's own tables only.
 *
 * Provided only by the runner module.
 */
@Injectable()
export class MediaRunStore {
  constructor(private readonly prisma: PrismaService) {}

  // -- Store and the read the ledger came from --------------------------------

  async readStore(
    storeId: string,
  ): Promise<{ creator_id: string; live: boolean } | null> {
    const store = await this.prisma.store.findUnique({
      where: { id: storeId },
      select: { creator_id: true, status: true },
    });
    if (!store?.creator_id) return null;
    return { creator_id: store.creator_id, live: store.status === 'LIVE' };
  }

  /**
   * Models of the connection that carry sync-owned pictures and are not in
   * `codes`: they count against the pilot's 50 (withinPilotBudget).
   */
  async mediaModelsOutside(
    connectionId: string,
    codes: readonly string[],
  ): Promise<number> {
    return this.prisma.supplierModel.count({
      where: {
        connection_id: connectionId,
        media_applied: { not: Prisma.DbNull },
        supplier_code: { notIn: [...codes] },
      },
    });
  }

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

  // -- Ledger -------------------------------------------------------------------

  private modelWhere(f: MediaModelFilter): Prisma.SupplierModelWhereInput {
    const seen: Prisma.SupplierModelWhereInput =
      f.ledger_run_id === null
        ? { media_applied: { not: Prisma.AnyNull } }
        : { state: 'ACTIVE', last_seen_run_id: f.ledger_run_id };
    return {
      connection_id: f.connection_id,
      store_id: f.store_id,
      product_id: { not: null },
      ...seen,
      ...(f.model_codes ? { supplier_code: { in: f.model_codes } } : {}),
      ...(f.origin ? { origin: f.origin } : {}),
    };
  }

  countModels(f: MediaModelFilter): Promise<number> {
    return this.prisma.supplierModel.count({ where: this.modelWhere(f) });
  }

  /** Imported models of the connection (whatever the run is limited to). */
  countImported(connectionId: string, storeId: string): Promise<number> {
    return this.prisma.supplierModel.count({
      where: {
        connection_id: connectionId,
        store_id: storeId,
        product_id: { not: null },
      },
    });
  }

  /** One batch in model code order (the cursor is one number). */
  modelBatch(
    f: MediaModelFilter,
    skip: number,
    take: number,
  ): Promise<MediaModelRow[]> {
    return this.prisma.supplierModel.findMany({
      where: this.modelWhere(f),
      orderBy: [{ supplier_code: 'asc' }, { id: 'asc' }],
      skip,
      take,
      select: MEDIA_MODEL_SELECT,
    });
  }

  async variantsOf(
    connectionId: string,
    modelCodes: string[],
  ): Promise<Map<string, MediaVariantRow[]>> {
    const out = new Map<string, MediaVariantRow[]>();
    if (!modelCodes.length) return out;
    const rows = await this.prisma.supplierVariant.findMany({
      where: { connection_id: connectionId, model_code: { in: modelCodes } },
      orderBy: [{ model_code: 'asc' }, { supplier_sku: 'asc' }],
      select: MEDIA_VARIANT_SELECT,
    });
    for (const row of rows) {
      const list = out.get(row.model_code) ?? [];
      list.push(row);
      out.set(row.model_code, list);
    }
    return out;
  }

  /** Outcome columns of models that were not written by the shop writer. */
  async markOutcomes(
    connectionId: string,
    storeId: string,
    runId: string,
    outcomes: MediaOutcome[],
  ): Promise<void> {
    const byAction = new Map<MediaModelAction, string[]>();
    for (const o of outcomes) {
      if (o.applied) {
        await this.prisma.supplierModel.updateMany({
          where: {
            connection_id: connectionId,
            store_id: storeId,
            supplier_code: o.model_code,
          },
          data: {
            media_applied: pgSafeJson(
              o.applied,
            ) as unknown as Prisma.InputJsonValue,
            last_media_run_id: runId,
            last_media_action: o.action,
          },
        });
        continue;
      }
      const list = byAction.get(o.action) ?? [];
      list.push(o.model_code);
      byAction.set(o.action, list);
    }
    for (const [action, codes] of byAction) {
      await this.prisma.supplierModel.updateMany({
        where: {
          connection_id: connectionId,
          store_id: storeId,
          supplier_code: { in: codes },
        },
        data: { last_media_run_id: runId, last_media_action: action },
      });
    }
  }

  /** Models of the run by their recorded outcome (a resumed run counts exactly). */
  async outcomeCounts(
    connectionId: string,
    runId: string,
  ): Promise<Record<MediaModelAction, number>> {
    const out = { WRITE: 0, UNCHANGED: 0, LOCKED: 0, WAITING: 0, ERROR: 0 };
    const groups = await this.prisma.supplierModel.groupBy({
      by: ['last_media_action'],
      where: { connection_id: connectionId, last_media_run_id: runId },
      _count: { _all: true },
    });
    for (const g of groups) {
      const a = g.last_media_action;
      if (a && (MEDIA_MODEL_ACTIONS as readonly string[]).includes(a)) {
        out[a as MediaModelAction] += g._count._all;
      }
    }
    return out;
  }

  // -- Sources and blobs (own tables) ------------------------------------------

  /** `retry_failed`: FAILED and SOURCE_GONE rows go back to PENDING. */
  async retryFailed(connectionId: string): Promise<number> {
    const res = await this.prisma.supplierMediaSource.updateMany({
      where: {
        connection_id: connectionId,
        status: { in: ['FAILED', 'SOURCE_GONE'] },
      },
      data: { status: 'PENDING', attempts: 0, error_code: null },
    });
    return res.count;
  }

  /** Poison file: a row found FETCHING again after two attempts. */
  async quarantine(sourceId: string): Promise<void> {
    await this.prisma.supplierMediaSource.update({
      where: { id: sourceId },
      data: { status: 'QUARANTINED', error_code: 'MEDIA_POISON' },
    });
  }

  /** A re-check that found the same content (304, or 200 with an equal hash). */
  async markChecked(sourceId: string): Promise<void> {
    await this.prisma.supplierMediaSource.update({
      where: { id: sourceId },
      data: { status: 'STORED', checked_at: new Date(), error_code: null },
    });
  }

  /** After a whole plan: rows this plan did not want count one more time. */
  async markUnwanted(connectionId: string, runId: string): Promise<number> {
    const res = await this.prisma.supplierMediaSource.updateMany({
      where: {
        connection_id: connectionId,
        OR: [{ wanted_run_id: { not: runId } }, { wanted_run_id: null }],
      },
      data: { unwanted_count: { increment: 1 } },
    });
    return res.count;
  }

  blobsByIds(ids: string[]): Promise<MediaBlobRow[]> {
    if (!ids.length) return Promise.resolve([]);
    return this.prisma.supplierMediaBlob.findMany({
      where: { id: { in: [...new Set(ids)] } },
      orderBy: { id: 'asc' },
    });
  }

  storedBlobs(
    storeId: string,
  ): Promise<Pick<MediaBlobRow, 'id' | 'key_base' | 'widths'>[]> {
    return this.prisma.supplierMediaBlob.findMany({
      where: { store_id: storeId, state: 'STORED' },
      orderBy: { id: 'asc' },
      select: { id: true, key_base: true, widths: true },
    });
  }

  /** Blobs whose main file is gone from storage: LOST; their sources fetch again. */
  async markLost(storeId: string, blobIds: string[]): Promise<number> {
    if (!blobIds.length) return 0;
    return this.prisma.$transaction(async (tx) => {
      const res = await tx.supplierMediaBlob.updateMany({
        where: { store_id: storeId, id: { in: blobIds }, state: 'STORED' },
        data: { state: 'LOST' },
      });
      await tx.supplierMediaSource.updateMany({
        where: { store_id: storeId, blob_id: { in: blobIds } },
        data: { status: 'PENDING', blob_id: null, error_code: 'MEDIA_LOST' },
      });
      return res.count;
    });
  }

  /**
   * Marks blobs of the store nothing points at any more (no wanted source
   * row and no model's media_applied names them) and clears the mark of
   * those referenced again. Own tables only.
   */
  async markUnreferenced(
    storeId: string,
  ): Promise<{ marked: number; cleared: number }> {
    const marked = await this.prisma.$executeRaw`
      UPDATE "SupplierMediaBlob" AS b
      SET "unreferenced_at" = NOW(), "updated_at" = NOW()
      WHERE b."store_id" = ${storeId}
        AND b."state" = 'STORED'
        AND b."unreferenced_at" IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM "SupplierMediaSource" s
          WHERE s."blob_id" = b."id" AND s."unwanted_count" = 0
        )
        AND NOT EXISTS (
          SELECT 1 FROM "SupplierModel" m
          WHERE m."store_id" = b."store_id"
            AND m."media_applied" IS NOT NULL
            AND strpos(m."media_applied"::text, b."key_base") > 0
        )`;
    const cleared = await this.prisma.$executeRaw`
      UPDATE "SupplierMediaBlob" AS b
      SET "unreferenced_at" = NULL, "updated_at" = NOW()
      WHERE b."store_id" = ${storeId}
        AND b."unreferenced_at" IS NOT NULL
        AND (
          EXISTS (
            SELECT 1 FROM "SupplierMediaSource" s
            WHERE s."blob_id" = b."id" AND s."unwanted_count" = 0
          )
          OR EXISTS (
            SELECT 1 FROM "SupplierModel" m
            WHERE m."store_id" = b."store_id"
              AND m."media_applied" IS NOT NULL
              AND strpos(m."media_applied"::text, b."key_base") > 0
          )
        )`;
    return { marked, cleared };
  }

  /** Counts per source status of the connection (report). */
  async sourceCounts(connectionId: string): Promise<Record<string, number>> {
    const groups = await this.prisma.supplierMediaSource.groupBy({
      by: ['status'],
      where: { connection_id: connectionId },
      _count: { _all: true },
    });
    const out: Record<string, number> = {};
    for (const g of groups) out[g.status] = g._count._all;
    return out;
  }

  /** The last successful MEDIA dry run's report (preview), when asked for. */
  async latestMediaDryRun(
    connectionId: string,
    runId: string,
  ): Promise<{ id: string; status: string } | null> {
    return this.prisma.supplierSyncRun.findFirst({
      where: {
        id: runId,
        connection_id: connectionId,
        kind: 'MEDIA',
        mode: 'DRY_RUN',
      },
      select: { id: true, status: true },
    });
  }

  // -- Run row --------------------------------------------------------------------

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
   * Issues, counters, the resume point and the heartbeat in one transaction
   * of the app's own tables. Throws RunLostError when the run is no longer
   * RUNNING under this runner.
   */
  async commit(
    run: { id: string; store_id: string },
    owner: string,
    data: {
      stats: RunStats;
      issues: MediaIssue[];
      cursor?: MediaCursor;
      progress?: MediaProgress;
    },
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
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
    });
  }

  /** At most 500 issue rows per run, ERROR before WARN before INFO. Everything is counted. */
  private async storeIssues(
    tx: Prisma.TransactionClient,
    run: { id: string; store_id: string },
    stats: RunStats,
    issues: MediaIssue[],
  ): Promise<void> {
    const rows = issues.map((i) => ({
      level: levelOf(i.code),
      code: i.code as string,
      supplier_ref: i.ref ? pgSafeText(String(i.ref)).slice(0, REF_MAX) : null,
      message: pgSafeText(i.message).slice(0, ISSUE_MESSAGE_MAX),
    }));
    if (!rows.length) return;
    const totals = stats.issues;
    for (const i of rows) {
      totals.total += 1;
      totals.by_level[i.level] = (totals.by_level[i.level] ?? 0) + 1;
      totals.by_code[i.code] = (totals.by_code[i.code] ?? 0) + 1;
    }
    rows.sort((a, b) => LEVEL_RANK[a.level] - LEVEL_RANK[b.level]);
    const free = Math.max(0, MAX_ISSUES_PER_RUN - totals.stored);
    const toStore = rows.slice(0, free);
    if (toStore.length) {
      await tx.supplierSyncIssue.createMany({
        data: toStore.map((issue) => ({
          run_id: run.id,
          store_id: run.store_id,
          ...issue,
        })),
      });
      totals.stored += toStore.length;
    }
  }
}
