import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { SupplierConnectionService } from '../connection/supplier-connection.service';
import { ConnectorRegistry } from '../connectors/connector-registry';
import type {
  MediaSourcesQueryDto,
  UpdateMediaSettingsDto,
} from '../dto/media.dto';
import {
  ACTIVE_RUN_STATUSES,
  RUN_KIND_MEDIA,
  type MediaSettingsErrorCode,
} from '../supplier-sync.constants';
import {
  MEDIA_QUOTA_MB_OWNER_MAX,
  type MediaSourceStatus,
} from './media.constants';
import { mediaFileName } from './media-url';
import {
  resolveMediaSettings,
  type MediaSettings,
  type MediaSourceView,
  type MediaSummaryView,
} from './media.types';

const MB = 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Statuses the problems table lists when no status is asked for. */
const PROBLEM_STATUSES: MediaSourceStatus[] = [
  'FAILED',
  'SOURCE_GONE',
  'QUARANTINED',
];

const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
const num = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;

/** The answer of the summary and the settings routes: the view plus the saved numbers. */
export type MediaSummaryAnswer = MediaSummaryView & {
  settings: Pick<
    MediaSettings,
    'gallery_cap' | 'pause_ms' | 'daily_mb' | 'quota_mb' | 'recheck_days'
  >;
};

/**
 * Owner routes of the media settings (PHASE5-DESIGN 3, 17): the summary,
 * the problem list and the settings save. Reads and writes the app's own
 * rows only; no download, no storage call, no run is queued here. The
 * mode defaults to off; the permission record is the owner's dated
 * confirmation (who and when are set here, never taken from the request).
 * No answer holds a supplier address: a source is shown by its file name.
 */
@Injectable()
export class SupplierMediaService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly connection: SupplierConnectionService,
    private readonly connectors: ConnectorRegistry,
  ) {}

  private refused(
    status: HttpStatus,
    code: MediaSettingsErrorCode,
    message: string,
    field?: string,
  ): HttpException {
    return new HttpException(
      { code, message, ...(field ? { field } : {}) },
      status,
    );
  }

  private async rowOf(storeId: string) {
    await this.connection.assertIndependent(storeId);
    const row = await this.connection.findRow(storeId);
    const connector = row ? this.connectors.find(row.connector_key) : null;
    return row && connector ? { row, connector } : null;
  }

  async summary(storeId: string): Promise<MediaSummaryAnswer> {
    const loaded = await this.rowOf(storeId);
    const settings = resolveMediaSettings(loaded?.row.config ?? null);
    const base: MediaSummaryAnswer = {
      mode: settings.mode,
      permission: settings.permission,
      hosts_verified: false,
      stored: { files: 0, bytes: 0 },
      quota_bytes: settings.quota_mb * MB,
      fetched_24h_bytes: 0,
      daily_bytes: settings.daily_mb * MB,
      sources_by_status: {},
      reclaimable_bytes: 0,
      last_run: null,
      settings: {
        gallery_cap: settings.gallery_cap,
        pause_ms: settings.pause_ms,
        daily_mb: settings.daily_mb,
        quota_mb: settings.quota_mb,
        recheck_days: settings.recheck_days,
      },
    };
    if (!loaded) return base;
    const { row, connector } = loaded;
    const caps = connector.capabilities();
    const since = new Date(Date.now() - DAY_MS);
    const [stored, reclaimable, byStatus, recent, last] = await Promise.all([
      this.prisma.supplierMediaBlob.aggregate({
        where: { store_id: storeId, state: 'STORED' },
        _count: { _all: true },
        _sum: { bytes_total: true },
      }),
      this.prisma.supplierMediaBlob.aggregate({
        where: {
          store_id: storeId,
          state: 'STORED',
          unreferenced_at: { not: null },
        },
        _sum: { bytes_total: true },
      }),
      this.prisma.supplierMediaSource.groupBy({
        by: ['status'],
        where: { connection_id: row.id },
        _count: { _all: true },
      }),
      this.prisma.supplierSyncRun.findMany({
        where: {
          connection_id: row.id,
          kind: RUN_KIND_MEDIA,
          created_at: { gt: since },
        },
        select: { stats: true },
        take: 100,
      }),
      this.prisma.supplierSyncRun.findFirst({
        where: { connection_id: row.id, kind: RUN_KIND_MEDIA },
        orderBy: { created_at: 'desc' },
        select: { id: true, status: true, finished_at: true },
      }),
    ]);
    const sources: Partial<Record<MediaSourceStatus, number>> = {};
    for (const g of byStatus) {
      sources[g.status as MediaSourceStatus] = g._count._all;
    }
    return {
      ...base,
      hosts_verified:
        caps.mediaHosts.length > 0 && caps.mediaHostsSource === 'probe',
      stored: {
        files: stored._count._all,
        bytes: stored._sum.bytes_total ?? 0,
      },
      fetched_24h_bytes: recent.reduce(
        (sum, r) => sum + num(record(record(r.stats).media).bytes_downloaded),
        0,
      ),
      sources_by_status: sources,
      reclaimable_bytes: reclaimable._sum.bytes_total ?? 0,
      last_run: last
        ? {
            id: last.id,
            status: last.status,
            finished_at: last.finished_at
              ? last.finished_at.toISOString()
              : null,
          }
        : null,
    };
  }

  /** GET /media/sources: problem rows by file name only. */
  async sources(
    storeId: string,
    query: MediaSourcesQueryDto,
  ): Promise<{
    items: MediaSourceView[];
    total: number;
    page: number;
    limit: number;
  }> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const loaded = await this.rowOf(storeId);
    if (!loaded) return { items: [], total: 0, page, limit };
    const q = query.q?.trim();
    const where: Prisma.SupplierMediaSourceWhereInput = {
      connection_id: loaded.row.id,
      status: query.status ? query.status : { in: PROBLEM_STATUSES },
      ...(q ? { source_url: { contains: q, mode: 'insensitive' } } : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.supplierMediaSource.findMany({
        where,
        orderBy: [{ updated_at: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true,
          status: true,
          error_code: true,
          attempts: true,
          source_url: true,
        },
      }),
      this.prisma.supplierMediaSource.count({ where }),
    ]);
    return {
      items: rows.map((r) => ({
        id: r.id,
        model_codes: [],
        role: null,
        status: r.status as MediaSourceStatus,
        error_code: r.error_code,
        attempts: r.attempts,
        file_name: mediaFileName(r.source_url),
      })),
      total,
      page,
      limit,
    };
  }

  /**
   * PUT /media/settings. Refused while a run of the connection is queued or
   * running (the run executes from its snapshot, R3). One conditional
   * update on the row's `updated_at`: a concurrent save answers SUPPLIER_BUSY.
   */
  async update(
    userId: string,
    storeId: string,
    dto: UpdateMediaSettingsDto,
  ): Promise<MediaSummaryAnswer> {
    const loaded = await this.rowOf(storeId);
    if (!loaded) {
      throw new ConflictException({
        code: 'SUPPLIER_NOT_VERIFIED',
        message: 'Save the supplier connection first',
      });
    }
    const { row } = loaded;
    if (dto.quota_mb !== undefined && dto.quota_mb > MEDIA_QUOTA_MB_OWNER_MAX) {
      throw this.refused(
        HttpStatus.BAD_REQUEST,
        'SUPPLIER_MEDIA_SETTINGS_INVALID',
        'Invalid media setting: quota_mb',
        'quota_mb',
      );
    }
    if (
      dto.permission &&
      (dto.permission as { confirm?: unknown }).confirm !== true
    ) {
      throw this.refused(
        HttpStatus.BAD_REQUEST,
        'SUPPLIER_MEDIA_CONFIRMATION_REQUIRED',
        "Confirm that you hold the supplier's written permission",
        'permission',
      );
    }
    const active = await this.prisma.supplierSyncRun.count({
      where: { connection_id: row.id, status: { in: ACTIVE_RUN_STATUSES } },
    });
    if (active > 0) {
      throw this.refused(
        HttpStatus.CONFLICT,
        'SUPPLIER_RUN_ACTIVE',
        'A run of this connection is queued or running: save the settings after it',
      );
    }
    const fresh = await this.prisma.supplierConnection.findUnique({
      where: { id: row.id },
      select: { config: true, updated_at: true },
    });
    if (!fresh) {
      throw new ConflictException({
        code: 'SUPPLIER_NOT_VERIFIED',
        message: 'Save the supplier connection first',
      });
    }
    const config = { ...record(fresh.config) };
    const current = resolveMediaSettings(config);
    const nextMode = dto.media_mode ?? current.mode;
    if (dto.media_mode !== undefined) config.media_mode = dto.media_mode;
    if (dto.permission === null) {
      // The record goes only with the mode off: a mode that needs it must
      // be switched off first (the pilot runs without a record anyway).
      if (nextMode !== 'off') {
        throw this.refused(
          HttpStatus.BAD_REQUEST,
          'SUPPLIER_MEDIA_SETTINGS_INVALID',
          'Switch the picture mode off before the permission record is removed',
          'permission',
        );
      }
      delete config.media_permission;
    } else if (dto.permission) {
      config.media_permission = {
        allows: dto.permission.allows,
        reference: dto.permission.reference.trim(),
        confirmed_by: userId,
        confirmed_at: new Date().toISOString(),
      };
      if (!dto.permission.reference.trim()) {
        throw this.refused(
          HttpStatus.BAD_REQUEST,
          'SUPPLIER_MEDIA_SETTINGS_INVALID',
          'Invalid media setting: permission',
          'permission',
        );
      }
    }
    const numbers: Array<[keyof UpdateMediaSettingsDto, string]> = [
      ['gallery_cap', 'media_gallery_cap'],
      ['pause_ms', 'media_pause_ms'],
      ['daily_mb', 'media_daily_mb'],
      ['quota_mb', 'media_quota_mb'],
      ['recheck_days', 'media_recheck_days'],
    ];
    for (const [from, to] of numbers) {
      const v = dto[from];
      if (typeof v === 'number') config[to] = v;
    }
    const saved = await this.prisma.supplierConnection.updateMany({
      where: { id: row.id, updated_at: fresh.updated_at },
      data: { config: config as Prisma.InputJsonValue },
    });
    if (saved.count !== 1) {
      throw new ConflictException({
        code: 'SUPPLIER_BUSY',
        message:
          'Another change or a sync run is in progress. Try again in a moment.',
      });
    }
    // Guard: the stored settings must read back as saved.
    if (resolveMediaSettings(config).mode !== nextMode) {
      throw new BadRequestException({
        code: 'SUPPLIER_MEDIA_SETTINGS_INVALID',
        message: 'Invalid media setting: media_mode',
        field: 'media_mode',
      });
    }
    return this.summary(storeId);
  }
}
