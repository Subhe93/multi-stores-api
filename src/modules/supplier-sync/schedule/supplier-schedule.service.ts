import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { loadWindowRuns } from '../budget/daily-calls';
import { SupplierConnectionService } from '../connection/supplier-connection.service';
import { ConnectorRegistry } from '../connectors/connector-registry';
import type { SupplierConnector } from '../connectors/supplier-connector';
import type { UpdateScheduleDto } from '../dto/schedule.dto';
import {
  RUN_KIND_CATALOG,
  RUN_KIND_IMPORT,
  RUN_KIND_STOCK,
  RUN_MODE_APPLY,
  SYNC_JOB_NAME,
  resolveApplyOptions,
  resolveCallsPerDay,
  storedQueuedSettings,
  type ScheduleRefusalCode,
} from '../supplier-sync.constants';
import { resolveConfig, type ConnectionRow } from '../supplier-sync.views';
import { nextDue } from './next-due';
import {
  SCHEDULE_KINDS,
  isScheduleKind,
  parseScheduleSettings,
  resolveCatalogSchedule,
  resolveStockSchedule,
  type ScheduleKind,
  type ScheduleOverviewView,
  type ScheduleView,
} from './schedule.types';

/** Successful applies looked at to find a whole manual import. */
const WHOLE_APPLY_SCAN = 30;

/** Columns of a schedule row the owner screen shows (no state, no mail facts). */
const SCHEDULE_VIEW_SELECT = {
  id: true,
  kind: true,
  enabled: true,
  settings: true,
  due_at: true,
  last_ok_at: true,
  last_ok_run_id: true,
  last_failed_at: true,
  last_error_code: true,
  fail_streak: true,
  down_since: true,
  throttle_level: true,
} as const;

type ScheduleViewRow = Prisma.SupplierSyncScheduleGetPayload<{
  select: typeof SCHEDULE_VIEW_SELECT;
}>;

const iso = (d: Date | null | undefined): string | null =>
  d ? d.toISOString() : null;

/**
 * Owner routes of the schedules (PHASE4-DESIGN 5.1, 14.1): read both rows
 * and save one. A plain row write: no timer, no supplier call, nothing is
 * queued here (the runner's planner queues due runs). A schedule can be
 * switched on only when the connection is verified, writes to a real
 * environment, is not on hold, and the first run of the kind was started by
 * a person who looked at its report.
 */
@Injectable()
export class SupplierScheduleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly connection: SupplierConnectionService,
    private readonly connectors: ConnectorRegistry,
  ) {}

  private refused(
    status: HttpStatus,
    code: ScheduleRefusalCode,
    message: string,
    field?: string,
  ): HttpException {
    return new HttpException(
      { code, message, ...(field ? { field } : {}) },
      status,
    );
  }

  private async loadConnection(
    storeId: string,
  ): Promise<{ row: ConnectionRow; connector: SupplierConnector } | null> {
    await this.connection.assertIndependent(storeId);
    const row = await this.connection.findRow(storeId);
    const connector = row ? this.connectors.find(row.connector_key) : null;
    return row && connector ? { row, connector } : null;
  }

  /** A whole manual import (no allowlist, a write environment) succeeded. */
  private async wholeApplyDone(
    connectionId: string,
    writeEnvironments: readonly string[],
  ): Promise<boolean> {
    const runs = await this.prisma.supplierSyncRun.findMany({
      where: {
        connection_id: connectionId,
        kind: { in: [RUN_KIND_IMPORT, RUN_KIND_CATALOG] },
        mode: RUN_MODE_APPLY,
        status: 'SUCCEEDED',
      },
      orderBy: { created_at: 'desc' },
      take: WHOLE_APPLY_SCAN,
      select: { options: true },
    });
    return runs.some((r) => {
      const queued = storedQueuedSettings(r.options);
      return (
        resolveApplyOptions(r.options).model_codes === null &&
        queued !== null &&
        writeEnvironments.includes(queued.environment)
      );
    });
  }

  /** Why a schedule cannot be switched on now; null when it can. */
  private async blockedBy(
    kind: ScheduleKind,
    row: ConnectionRow,
    connector: SupplierConnector,
  ): Promise<ScheduleRefusalCode | null> {
    if (row.hold_at) return 'SUPPLIER_ON_HOLD';
    if (row.status !== 'ACTIVE') return 'SUPPLIER_NOT_VERIFIED';
    const caps = connector.capabilities();
    const config = resolveConfig(row.config, caps);
    if (!caps.writeEnvironments.includes(config.environment)) {
      return 'SUPPLIER_ENV_DEVELOPMENT';
    }
    if (kind === RUN_KIND_CATALOG) {
      if (caps.shapesSource !== 'probe') return 'SUPPLIER_SCHEDULE_NOT_READY';
      const done = await this.wholeApplyDone(row.id, caps.writeEnvironments);
      return done ? null : 'SUPPLIER_SCHEDULE_NOT_READY';
    }
    const stockApply = await this.prisma.supplierSyncRun.findFirst({
      where: {
        connection_id: row.id,
        kind: RUN_KIND_STOCK,
        mode: RUN_MODE_APPLY,
        status: 'SUCCEEDED',
        created_by: { not: null },
      },
      select: { id: true },
    });
    return stockApply ? null : 'SUPPLIER_SCHEDULE_NOT_READY';
  }

  private toView(
    kind: ScheduleKind,
    row: ScheduleViewRow | null,
    blocked: ScheduleRefusalCode | null,
  ): ScheduleView {
    const settings =
      kind === RUN_KIND_CATALOG
        ? resolveCatalogSchedule(row?.settings)
        : resolveStockSchedule(row?.settings);
    return {
      kind,
      enabled: row?.enabled ?? false,
      settings,
      next_due_at: row?.enabled ? iso(row.due_at) : null,
      last_ok_at: iso(row?.last_ok_at),
      last_ok_run_id: row?.last_ok_run_id ?? null,
      last_failed_at: iso(row?.last_failed_at),
      last_error_code: row?.last_error_code ?? null,
      fail_streak: row?.fail_streak ?? 0,
      down_since: iso(row?.down_since),
      throttle_level: row?.throttle_level ?? 0,
      blocked_by: blocked,
    };
  }

  /** GET /schedule: both rows, the calls of the last 24 h, the beacon, a hold. */
  async overview(storeId: string): Promise<ScheduleOverviewView> {
    const loaded = await this.loadConnection(storeId);
    const tick = await this.prisma.opsJobTick.aggregate({
      where: { job: SYNC_JOB_NAME },
      _max: { ticked_at: true },
    });
    const processSeenAt = iso(tick._max.ticked_at ?? null);
    if (!loaded) {
      return {
        schedules: SCHEDULE_KINDS.map((k) =>
          this.toView(k, null, 'SUPPLIER_NOT_VERIFIED'),
        ),
        calls_24h: { used: 0, cap: resolveCallsPerDay(null) },
        process_seen_at: processSeenAt,
        hold: null,
      };
    }
    const { row, connector } = loaded;
    const rows = await this.prisma.supplierSyncSchedule.findMany({
      where: { connection_id: row.id },
      select: SCHEDULE_VIEW_SELECT,
    });
    const schedules: ScheduleView[] = [];
    for (const kind of SCHEDULE_KINDS) {
      const found = rows.find((r) => r.kind === kind) ?? null;
      schedules.push(
        this.toView(kind, found, await this.blockedBy(kind, row, connector)),
      );
    }
    const runs = await loadWindowRuns(this.prisma, row.id, new Date());
    return {
      schedules,
      calls_24h: {
        used: runs.reduce((sum, r) => sum + r.calls, 0),
        cap: resolveCallsPerDay(row.config),
      },
      process_seen_at: processSeenAt,
      hold: row.hold_at
        ? { at: row.hold_at.toISOString(), note: row.hold_note ?? null }
        : null,
    };
  }

  /**
   * PUT /schedule/:kind: switches a schedule on or off and saves its
   * settings. The first slot is computed by the same pure function the
   * planner uses. Refused while the connection is on hold.
   */
  async update(
    storeId: string,
    rawKind: string,
    dto: UpdateScheduleDto,
  ): Promise<ScheduleView> {
    if (!isScheduleKind(rawKind)) {
      throw this.refused(
        HttpStatus.BAD_REQUEST,
        'SUPPLIER_SCHEDULE_KIND_INVALID',
        'Unknown schedule',
      );
    }
    const kind = rawKind;
    const parsed = parseScheduleSettings(kind, dto.settings);
    if (!parsed.ok) {
      throw new BadRequestException({
        code: 'SUPPLIER_SCHEDULE_SETTINGS_INVALID',
        // The field name only, never the value sent.
        message: `Invalid schedule setting: ${parsed.field}`,
        field: parsed.field,
      });
    }
    const loaded = await this.loadConnection(storeId);
    if (!loaded) {
      throw new ConflictException({
        code: 'SUPPLIER_NOT_VERIFIED',
        message: 'Verify the supplier connection first',
      });
    }
    const { row, connector } = loaded;
    // On hold every change is refused except switching a schedule off, so
    // what the owner wanted off stays off when the hold is released
    // (security review N1).
    if (row.hold_at && dto.enabled !== false) {
      throw this.refused(
        HttpStatus.CONFLICT,
        'SUPPLIER_ON_HOLD',
        'The platform has paused the supplier sync of this store for now',
      );
    }
    const blocked = dto.enabled
      ? await this.blockedBy(kind, row, connector)
      : null;
    if (blocked) {
      throw this.refused(
        HttpStatus.CONFLICT,
        blocked,
        blocked === 'SUPPLIER_SCHEDULE_NOT_READY'
          ? kind === RUN_KIND_CATALOG
            ? 'Run the first full import by hand and check its report before the nightly update can be switched on'
            : 'Update the stock by hand once and check its report before the stock schedule can be switched on'
          : 'The schedule cannot be switched on now',
      );
    }
    const now = new Date();
    const dueAt = dto.enabled
      ? nextDue({
          kind,
          settings: parsed.settings,
          connectionId: row.id,
          after: now,
          lastSlot: null,
        })
      : null;
    const settings = parsed.settings as unknown as Prisma.InputJsonValue;
    const saved = await this.prisma.supplierSyncSchedule.upsert({
      where: { connection_id_kind: { connection_id: row.id, kind } },
      create: {
        connection_id: row.id,
        store_id: storeId,
        kind,
        enabled: dto.enabled,
        settings,
        due_at: dueAt,
      },
      update: {
        enabled: dto.enabled,
        settings,
        due_at: dueAt,
        // A new slot starts with no try spent.
        slot_tries: 0,
      },
      select: SCHEDULE_VIEW_SELECT,
    });
    return this.toView(
      kind,
      saved,
      dto.enabled ? null : await this.blockedBy(kind, row, connector),
    );
  }
}
