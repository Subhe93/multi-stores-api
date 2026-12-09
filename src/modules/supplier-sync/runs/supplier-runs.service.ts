import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { SupplierConnectionService } from '../connection/supplier-connection.service';
import { ConnectorRegistry } from '../connectors/connector-registry';
import type { IssuesQueryDto, RunsQueryDto, StartRunDto } from '../dto/run.dto';
import {
  ACTIVE_RUN_STATUSES,
  MAX_DRY_RUNS_PER_DAY,
  RUN_KIND_IMPORT,
  RUN_MODE_DRY_RUN,
  RUN_STALE_MS,
  type RunOptions,
} from '../supplier-sync.constants';
import {
  resolveConfig,
  resolveRunOptions,
  RUN_VIEW_SELECT,
  toConnectionView,
  toRunView,
  type IssueView,
  type RunView,
} from '../supplier-sync.views';

export interface Paged<T> {
  items: T[];
  total: number;
  page: number;
  limit: number;
}

/**
 * Dry runs from the owner's side: QUEUE and READ only (design 3.2). The live
 * API never executes a run and makes no supplier call here; the separate
 * runner process claims the QUEUED row. No work at load.
 */
@Injectable()
export class SupplierRunsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly connection: SupplierConnectionService,
    private readonly connectors: ConnectorRegistry,
  ) {}

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'SUPPLIER_RUN_NOT_FOUND',
      message: 'Run not found',
    });
  }

  private runActive(): ConflictException {
    return new ConflictException({
      code: 'SUPPLIER_RUN_ACTIVE',
      message: 'A run of this connection is already queued or running',
    });
  }

  /** Queues one dry run. */
  async start(
    userId: string,
    storeId: string,
    dto: StartRunDto,
  ): Promise<RunView> {
    await this.connection.assertIndependent(storeId);
    const row = await this.connection.findRow(storeId);
    const connector = row ? this.connectors.find(row.connector_key) : null;
    if (!row || !connector || row.status !== 'ACTIVE') {
      throw new ConflictException({
        code: 'SUPPLIER_NOT_VERIFIED',
        message: 'Verify the supplier connection first',
      });
    }
    const caps = connector.capabilities();
    const langs = dto.options?.langs;
    if (
      langs &&
      (new Set(langs).size !== langs.length ||
        langs.some((l) => !caps.languages.includes(l)))
    ) {
      throw new BadRequestException({
        code: 'SUPPLIER_RUN_OPTIONS_INVALID',
        message: 'Invalid run option: langs',
        field: 'langs',
      });
    }
    const config = resolveConfig(row.config, caps);
    // The login was verified against one environment; a row verified before
    // a switch cannot start a run (the save already resets the status, this
    // is the second lock).
    const verified = toConnectionView(row, caps).verify_info?.environment;
    if (verified && verified !== config.environment) {
      throw new ConflictException({
        code: 'SUPPLIER_NOT_VERIFIED',
        message: 'Verify the supplier connection first',
      });
    }
    const options: RunOptions = resolveRunOptions(dto.options ?? {}, config);

    const active = await this.prisma.supplierSyncRun.count({
      where: { connection_id: row.id, status: { in: ACTIVE_RUN_STATUSES } },
    });
    if (active > 0) throw this.runActive();
    const recent = await this.prisma.supplierSyncRun.count({
      where: {
        connection_id: row.id,
        mode: RUN_MODE_DRY_RUN,
        created_at: { gt: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      },
    });
    if (recent >= MAX_DRY_RUNS_PER_DAY) {
      throw new HttpException(
        {
          code: 'SUPPLIER_RUN_LIMIT',
          message: `At most ${MAX_DRY_RUNS_PER_DAY} dry runs in 24 hours`,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    try {
      const run = await this.prisma.supplierSyncRun.create({
        data: {
          connection_id: row.id,
          store_id: storeId,
          kind: RUN_KIND_IMPORT,
          mode: RUN_MODE_DRY_RUN,
          status: 'QUEUED',
          // With the settings the run is queued under: the record of which
          // environment and brand filled the ledger (a settings save is
          // refused while the run is active).
          options: {
            ...options,
            queued: {
              environment: config.environment,
              brand: config.brand,
              price_base: config.price_base,
              price_tier: config.price_tier,
            },
          } as unknown as Prisma.InputJsonValue,
          created_by: userId,
        },
        select: RUN_VIEW_SELECT,
      });
      return toRunView(run);
    } catch (e) {
      // The partial unique index "one active run per connection".
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === 'P2002'
      ) {
        throw this.runActive();
      }
      throw e;
    }
  }

  async list(storeId: string, query: RunsQueryDto): Promise<Paged<RunView>> {
    await this.connection.assertIndependent(storeId);
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where = { store_id: storeId };
    const [rows, total] = await Promise.all([
      this.prisma.supplierSyncRun.findMany({
        where,
        orderBy: { created_at: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        select: RUN_VIEW_SELECT,
      }),
      this.prisma.supplierSyncRun.count({ where }),
    ]);
    return { items: rows.map(toRunView), total, page, limit };
  }

  /** A run of another store answers 404. */
  async get(storeId: string, id: string): Promise<RunView> {
    await this.connection.assertIndependent(storeId);
    const run = await this.prisma.supplierSyncRun.findFirst({
      where: { id, store_id: storeId },
      select: RUN_VIEW_SELECT,
    });
    if (!run) throw this.notFound();
    return toRunView(run);
  }

  async report(storeId: string, id: string): Promise<unknown> {
    await this.connection.assertIndependent(storeId);
    const run = await this.prisma.supplierSyncRun.findFirst({
      where: { id, store_id: storeId },
      select: { status: true, report: true },
    });
    if (!run) throw this.notFound();
    if (
      run.report === null ||
      ACTIVE_RUN_STATUSES.includes(run.status as never)
    ) {
      throw new ConflictException({
        code: 'SUPPLIER_RUN_NOT_FINISHED',
        message: 'The run has no report yet',
      });
    }
    return run.report;
  }

  async issues(
    storeId: string,
    id: string,
    query: IssuesQueryDto,
  ): Promise<Paged<IssueView>> {
    await this.get(storeId, id);
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const where = {
      run_id: id,
      store_id: storeId,
      ...(query.level ? { level: query.level } : {}),
      ...(query.code ? { code: query.code } : {}),
    };
    const [items, total] = await Promise.all([
      this.prisma.supplierSyncIssue.findMany({
        where,
        orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true,
          level: true,
          code: true,
          supplier_ref: true,
          message: true,
          created_at: true,
        },
      }),
      this.prisma.supplierSyncIssue.count({ where }),
    ]);
    return { items, total, page, limit };
  }

  /**
   * QUEUED: cancelled at once. RUNNING: the runner stops between calls.
   * RUNNING without a heartbeat for 90 s (the hand-started runner was killed
   * or the machine restarted): cancelled at once too, otherwise the owner
   * could neither verify, replace the login nor start a run until an
   * operator started the runner again. A runner that is alive after all
   * notices on its next write (the run is no longer RUNNING under it).
   */
  async cancel(storeId: string, id: string): Promise<RunView> {
    await this.get(storeId, id);
    const now = new Date();
    const queued = await this.prisma.supplierSyncRun.updateMany({
      where: { id, store_id: storeId, status: 'QUEUED' },
      data: { status: 'CANCELLED', cancel_requested_at: now, finished_at: now },
    });
    let ended = queued.count;
    if (ended === 0) {
      const cutoff = new Date(now.getTime() - RUN_STALE_MS);
      const abandoned = await this.prisma.supplierSyncRun.updateMany({
        where: {
          id,
          store_id: storeId,
          status: 'RUNNING',
          OR: [{ heartbeat_at: null }, { heartbeat_at: { lt: cutoff } }],
        },
        data: {
          status: 'CANCELLED',
          claimed_by: null,
          cancel_requested_at: now,
          finished_at: now,
          error: 'RUN_ABANDONED: cancelled while no runner was executing it',
        },
      });
      ended = abandoned.count;
    }
    if (ended === 0) {
      await this.prisma.supplierSyncRun.updateMany({
        where: {
          id,
          store_id: storeId,
          status: 'RUNNING',
          cancel_requested_at: null,
        },
        data: { cancel_requested_at: now },
      });
    }
    return this.get(storeId, id);
  }
}
