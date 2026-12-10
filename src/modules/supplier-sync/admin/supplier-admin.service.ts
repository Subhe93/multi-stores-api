import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { runCallsOf, DAILY_WINDOW_MS } from '../budget/daily-calls';
import { ConnectorRegistry } from '../connectors/connector-registry';
import {
  ACTIVE_RUN_STATUSES,
  HOLD_NOTE_MAX,
  type AdminSyncErrorCode,
} from '../supplier-sync.constants';
import { resolveConfig } from '../supplier-sync.views';
import {
  SCHEDULE_KINDS,
  type AdminSyncConnectionView,
} from '../schedule/schedule.types';

/** Connections listed on one page of the admin overview. */
const ADMIN_LIST_MAX = 200;

const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
const mb = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0;

/**
 * The platform admin's overview of every supplier connection, with a stop
 * switch (PHASE4-DESIGN 14.3). Reads the app's own tables and the store
 * name; the hold writes two columns of the app's own connection row and
 * cancels the connection's waiting runs. No answer holds a credential, a
 * token, a cost or a price.
 */
@Injectable()
export class SupplierAdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly connectors: ConnectorRegistry,
  ) {}

  private refused(
    status: HttpStatus,
    code: AdminSyncErrorCode,
    message: string,
  ): HttpException {
    return new HttpException({ code, message }, status);
  }

  async list(): Promise<{ items: AdminSyncConnectionView[] }> {
    const rows = await this.prisma.supplierConnection.findMany({
      orderBy: { created_at: 'asc' },
      take: ADMIN_LIST_MAX,
      select: {
        id: true,
        store_id: true,
        connector_key: true,
        status: true,
        config: true,
        hold_at: true,
        hold_note: true,
      },
    });
    if (!rows.length) return { items: [] };
    const ids = rows.map((r) => r.id);
    const since = new Date(Date.now() - DAILY_WINDOW_MS);
    const [stores, schedules, runs, models, variants] = await Promise.all([
      this.prisma.store.findMany({
        where: { id: { in: [...new Set(rows.map((r) => r.store_id))] } },
        select: { id: true, name: true },
      }),
      this.prisma.supplierSyncSchedule.findMany({
        where: { connection_id: { in: ids } },
        select: {
          connection_id: true,
          kind: true,
          enabled: true,
          due_at: true,
          last_ok_at: true,
          fail_streak: true,
          last_error_code: true,
          throttle_level: true,
        },
      }),
      this.prisma.supplierSyncRun.findMany({
        where: { connection_id: { in: ids }, created_at: { gt: since } },
        select: { connection_id: true, stats: true },
        take: 5000,
      }),
      this.prisma.supplierModel.groupBy({
        by: ['connection_id'],
        where: { connection_id: { in: ids } },
        _count: { _all: true },
      }),
      this.prisma.supplierVariant.groupBy({
        by: ['connection_id'],
        where: { connection_id: { in: ids } },
        _count: { _all: true },
      }),
    ]);
    const items: AdminSyncConnectionView[] = [];
    for (const row of rows) {
      const connector = this.connectors.find(row.connector_key);
      const environment = connector
        ? resolveConfig(row.config, connector.capabilities()).environment
        : 'unknown';
      const last = await this.prisma.supplierSyncRun.findFirst({
        where: {
          connection_id: row.id,
          status: { notIn: ACTIVE_RUN_STATUSES },
        },
        orderBy: { created_at: 'desc' },
        select: { stats: true },
      });
      const mem = record(record(last?.stats).mem);
      items.push({
        connection_id: row.id,
        store_id: row.store_id,
        store_name: stores.find((s) => s.id === row.store_id)?.name ?? null,
        status: row.status,
        environment,
        schedules: SCHEDULE_KINDS.map((kind) => {
          const s = schedules.find(
            (x) => x.connection_id === row.id && x.kind === kind,
          );
          return {
            kind,
            enabled: s?.enabled ?? false,
            next_due_at: s?.enabled && s.due_at ? s.due_at.toISOString() : null,
            last_ok_at: s?.last_ok_at ? s.last_ok_at.toISOString() : null,
            fail_streak: s?.fail_streak ?? 0,
            last_error_code: s?.last_error_code ?? null,
            throttle_level: s?.throttle_level ?? 0,
          };
        }),
        calls_24h: runs
          .filter((r) => r.connection_id === row.id)
          .reduce((sum, r) => sum + runCallsOf(r.stats), 0),
        ledger: {
          models:
            models.find((m) => m.connection_id === row.id)?._count._all ?? 0,
          variants:
            variants.find((v) => v.connection_id === row.id)?._count._all ?? 0,
        },
        last_run_mem:
          last && Object.keys(mem).length
            ? {
                rss_max_mb: mb(mem.rss_max_mb),
                heap_max_mb: mb(mem.heap_max_mb),
              }
            : null,
        hold: row.hold_at
          ? { at: row.hold_at.toISOString(), note: row.hold_note ?? null }
          : null,
      });
    }
    return { items };
  }

  /**
   * Holds a connection: no scheduled run is queued, a manual run is
   * refused, a claimed run fails before any supplier call. Its QUEUED runs
   * are cancelled and a RUNNING one is asked to stop.
   */
  async hold(id: string, note: string): Promise<{ held: true }> {
    // eslint-disable-next-line no-control-regex
    const clean = note.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
    if (!clean || clean.length > HOLD_NOTE_MAX) {
      throw this.refused(
        HttpStatus.BAD_REQUEST,
        'SUPPLIER_HOLD_NOTE_INVALID',
        `Write a note of 1 to ${HOLD_NOTE_MAX} characters`,
      );
    }
    const now = new Date();
    const held = await this.prisma.supplierConnection.updateMany({
      where: { id },
      data: { hold_at: now, hold_note: clean },
    });
    if (held.count !== 1) {
      throw this.refused(
        HttpStatus.NOT_FOUND,
        'SUPPLIER_CONNECTION_NOT_FOUND',
        'Connection not found',
      );
    }
    await this.prisma.supplierSyncRun.updateMany({
      where: { connection_id: id, status: 'QUEUED' },
      data: { status: 'CANCELLED', cancel_requested_at: now, finished_at: now },
    });
    await this.prisma.supplierSyncRun.updateMany({
      where: {
        connection_id: id,
        status: 'RUNNING',
        cancel_requested_at: null,
      },
      data: { cancel_requested_at: now },
    });
    return { held: true };
  }

  async release(id: string): Promise<{ held: false }> {
    const done = await this.prisma.supplierConnection.updateMany({
      where: { id },
      data: { hold_at: null, hold_note: null },
    });
    if (done.count !== 1) {
      throw this.refused(
        HttpStatus.NOT_FOUND,
        'SUPPLIER_CONNECTION_NOT_FOUND',
        'Connection not found',
      );
    }
    return { held: false };
  }
}
