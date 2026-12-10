import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { RUN_MODE_APPLY } from '../supplier-sync.constants';
import { loadDailyCalls } from '../budget/daily-calls';
import { mergeState, type OutcomePatch } from './outcome';
import {
  PLANNER_BATCH,
  type DailyCallsResult,
  type ScheduleKind,
  type ScheduleRow,
} from './schedule.types';

// Rows of SupplierSyncSchedule as the runner reads and writes them
// (plans/namez-business/PHASE4-DESIGN.md, 5.3, 5.4). Plain statements on the
// app's own tables; every write that could race another runner is a
// conditional update whose count tells who won.

/** The connection fields the planner checks before it queues. */
export interface PlannerConnection {
  id: string;
  store_id: string;
  connector_key: string;
  status: string;
  config: unknown;
  hold_at: Date | null;
}

/** Prisma's unique violation, also for the raw partial unique index. */
export function isUniqueViolation(e: unknown): boolean {
  if (e instanceof Prisma.PrismaClientKnownRequestError) {
    return e.code === 'P2002';
  }
  if (typeof e === 'object' && e !== null) {
    const o = e as { code?: unknown; message?: unknown };
    if (o.code === 'P2002' || o.code === '23505') return true;
    if (typeof o.message === 'string' && /\b23505\b|unique constraint/i.test(o.message)) {
      return true;
    }
  }
  return false;
}

@Injectable()
export class SupplierScheduleStore {
  constructor(private readonly prisma: PrismaService) {}

  /** Enabled rows whose slot is due, oldest first (one indexed read). */
  findDue(now: Date, take = PLANNER_BATCH): Promise<ScheduleRow[]> {
    return this.prisma.supplierSyncSchedule.findMany({
      where: { enabled: true, due_at: { lte: now } },
      orderBy: [{ due_at: 'asc' }, { id: 'asc' }],
      take,
    });
  }

  findRow(connectionId: string, kind: ScheduleKind): Promise<ScheduleRow | null> {
    return this.prisma.supplierSyncSchedule.findUnique({
      where: { connection_id_kind: { connection_id: connectionId, kind } },
    });
  }

  findRows(connectionId: string): Promise<ScheduleRow[]> {
    return this.prisma.supplierSyncSchedule.findMany({
      where: { connection_id: connectionId },
      orderBy: { kind: 'asc' },
    });
  }

  connection(id: string): Promise<PlannerConnection | null> {
    return this.prisma.supplierConnection.findUnique({
      where: { id },
      select: {
        id: true,
        store_id: true,
        connector_key: true,
        status: true,
        config: true,
        hold_at: true,
      },
    });
  }

  /**
   * Moves a slot whose `due_at` is still the value read. Count 0: another
   * runner moved it first.
   */
  async moveSlot(
    row: Pick<ScheduleRow, 'id' | 'due_at'>,
    data: Prisma.SupplierSyncScheduleUpdateManyMutationInput,
  ): Promise<boolean> {
    const res = await this.prisma.supplierSyncSchedule.updateMany({
      where: { id: row.id, enabled: true, due_at: row.due_at },
      data,
    });
    return res.count === 1;
  }

  /** Run rows of a connection and kind queued by the schedule since `since`. */
  countScheduledRuns(
    connectionId: string,
    kind: ScheduleKind,
    since: Date,
  ): Promise<number> {
    return this.prisma.supplierSyncRun.count({
      where: {
        connection_id: connectionId,
        kind,
        created_by: null,
        created_at: { gt: since },
      },
    });
  }

  /**
   * The run row of a taken slot. `active` when the partial unique index
   * refused it (a run of the connection is QUEUED or RUNNING).
   */
  async createRun(data: {
    connection_id: string;
    store_id: string;
    kind: ScheduleKind;
    options: Record<string, unknown>;
  }): Promise<{ id: string } | { active: true }> {
    try {
      const row = await this.prisma.supplierSyncRun.create({
        data: {
          connection_id: data.connection_id,
          store_id: data.store_id,
          kind: data.kind,
          mode: RUN_MODE_APPLY,
          status: 'QUEUED',
          options: data.options as Prisma.InputJsonValue,
          created_by: null,
        },
        select: { id: true },
      });
      return { id: row.id };
    } catch (e) {
      if (isUniqueViolation(e)) return { active: true };
      throw e;
    }
  }

  /** The update data of an outcome patch (state merged with the row's). */
  private patchData(
    row: Pick<ScheduleRow, 'state'>,
    patch: OutcomePatch,
    extra: Prisma.SupplierSyncScheduleUpdateManyMutationInput = {},
  ): Prisma.SupplierSyncScheduleUpdateManyMutationInput {
    const data: Prisma.SupplierSyncScheduleUpdateManyMutationInput = { ...extra };
    if (patch.slot_tries !== undefined) data.slot_tries = patch.slot_tries;
    if (patch.fail_streak !== undefined) data.fail_streak = patch.fail_streak;
    if (patch.down_since !== undefined) data.down_since = patch.down_since;
    if (patch.last_failed_at !== undefined) data.last_failed_at = patch.last_failed_at;
    if (patch.last_error_code !== undefined) data.last_error_code = patch.last_error_code;
    if (patch.mail_count !== undefined) data.mail_count = patch.mail_count;
    if (patch.last_mail_code !== undefined) data.last_mail_code = patch.last_mail_code;
    if (patch.throttle_level !== undefined) data.throttle_level = patch.throttle_level;
    if (patch.due_at !== undefined) data.due_at = patch.due_at;
    if (patch.state !== undefined) {
      data.state = mergeState(row.state, patch.state) as Prisma.InputJsonValue;
    }
    return data;
  }

  /**
   * Writes an outcome patch. Conditional on `updated_at` so a concurrent
   * owner save (settings, switch) is never overwritten with stale values:
   * count 0 means the caller re-reads and decides again.
   */
  async applyPatch(
    row: Pick<ScheduleRow, 'id' | 'updated_at' | 'state'>,
    patch: OutcomePatch,
    extra: Prisma.SupplierSyncScheduleUpdateManyMutationInput = {},
  ): Promise<boolean> {
    const res = await this.prisma.supplierSyncSchedule.updateMany({
      where: { id: row.id, updated_at: row.updated_at },
      data: this.patchData(row, patch, extra),
    });
    return res.count === 1;
  }

  /** An outcome patch on a slot whose `due_at` is still the value read. */
  async moveSlotWithPatch(
    row: Pick<ScheduleRow, 'id' | 'due_at' | 'state'>,
    patch: OutcomePatch,
  ): Promise<boolean> {
    const res = await this.prisma.supplierSyncSchedule.updateMany({
      where: { id: row.id, enabled: true, due_at: row.due_at },
      data: this.patchData(row, patch),
    });
    return res.count === 1;
  }

  /** The daily call budget of a scheduled run (no reserve: section 11.2). */
  dailyCalls(
    connection: Pick<PlannerConnection, 'id' | 'config'>,
    now: Date,
    planned: number,
  ): Promise<DailyCallsResult> {
    return loadDailyCalls(this.prisma, {
      connection_id: connection.id,
      config: connection.config,
      now,
      planned,
      reserved: 0,
    });
  }

  /**
   * The success stamp of a kind, for a row that may not exist yet (a manual
   * stock apply before any schedule was set up: the storefront's freshness
   * reads this row). A new row is created switched off.
   */
  async stampOk(input: {
    connection_id: string;
    store_id: string;
    kind: ScheduleKind;
    run_id: string;
    at: Date;
  }): Promise<void> {
    await this.prisma.supplierSyncSchedule.upsert({
      where: {
        connection_id_kind: {
          connection_id: input.connection_id,
          kind: input.kind,
        },
      },
      create: {
        connection_id: input.connection_id,
        store_id: input.store_id,
        kind: input.kind,
        enabled: false,
        last_ok_at: input.at,
        last_ok_run_id: input.run_id,
      },
      update: { last_ok_at: input.at, last_ok_run_id: input.run_id },
    });
  }

  /** Pulls a slot forward to `at` when it is later (new variants want stock). */
  async pullForward(rowId: string, at: Date): Promise<boolean> {
    const res = await this.prisma.supplierSyncSchedule.updateMany({
      where: { id: rowId, enabled: true, due_at: { gt: at } },
      data: { due_at: at },
    });
    return res.count === 1;
  }
}
