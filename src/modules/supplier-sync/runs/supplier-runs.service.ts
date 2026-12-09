import {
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
import { REPORT_KEY_APPLY_PREVIEW } from '../apply/apply.constants';
import { canonicalJson } from '../connectors/normalize.util';
import {
  ACTIVE_RUN_STATUSES,
  APPLY_SOURCES,
  DEFAULT_WRITE_PAUSE_MS,
  DRY_RUN_MAX_AGE_MS,
  IMAGE_MODES,
  IMAGE_PILOT_MAX_MODELS,
  LEDGER_MAX_AGE_MS,
  MAX_APPLY_RUNS_PER_DAY,
  MAX_DRY_RUNS_PER_DAY,
  MAX_MODEL_CODES,
  MODEL_CODE_MAX,
  normalizeModelCodes,
  PUBLISH_MODES,
  resolveApplyOptions,
  RUN_KIND_IMPORT,
  RUN_MODE_APPLY,
  RUN_MODE_DRY_RUN,
  RUN_STALE_MS,
  SHAPES_UNVERIFIED_MAX_MODELS,
  storedQueuedSettings,
  SUPPLIER_ORIGINS,
  type ApplyOptions,
  type ApplyRefusalCode,
  type QueuedSettings,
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

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** Runs looked at to find the last read of the ledger. */
const LEDGER_READ_SCAN = 30;
/**
 * Values of `stats.missing_sweep` a whole read ends with: the sweep ran, or
 * it was skipped only because the settings differ from the read before
 * (runs/missing-sweep.ts checks the list itself before that reason).
 */
const WHOLE_READ_SWEEPS: readonly string[] = ['done', 'settings_changed'];

const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};

/** `options.queued.environment` of a run row, whatever its age. */
function storedQueuedEnvironment(rawOptions: unknown): string | null {
  const env = record(record(rawOptions).queued).environment;
  return typeof env === 'string' && env ? env : null;
}

/** The import options a plan depends on (`source` only says where it reads). */
const planOptions = (o: ApplyOptions) => ({
  model_codes: o.model_codes ? [...o.model_codes].sort() : null,
  origin: o.origin,
  image_mode: o.image_mode,
  publish: o.publish,
  refresh_text: o.refresh_text,
});

/**
 * The connection settings a plan depends on. The platform category is left
 * out on purpose: it is one column of a created product, and an owner who
 * chooses it after the dry run must not have to plan again.
 */
const planSettings = (
  s: Pick<
    QueuedSettings,
    'environment' | 'brand' | 'include_outlet' | 'source_langs'
  >,
) => ({
  environment: s.environment,
  brand: s.brand,
  include_outlet: s.include_outlet,
  source_langs: s.source_langs,
});

export interface Paged<T> {
  items: T[];
  total: number;
  page: number;
  limit: number;
}

/**
 * Runs from the owner's side: QUEUE and READ only (design 3.2). The live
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

  private refused(
    status: HttpStatus,
    code: ApplyRefusalCode,
    message: string,
    field?: string,
  ): HttpException {
    return new HttpException(
      { code, message, ...(field ? { field } : {}) },
      status,
    );
  }

  private optionInvalid(field: string): HttpException {
    return this.refused(
      HttpStatus.BAD_REQUEST,
      'SUPPLIER_RUN_OPTIONS_INVALID',
      // The option name only, never the value sent.
      `Invalid run option: ${field}`,
      field,
    );
  }

  /**
   * The import options of a request, checked value by value. Unlike the
   * lenient reader of stored options, nothing is defaulted silently: an
   * allowlist that would end up empty must never widen to "every model".
   */
  private readApplyOptions(raw: StartRunDto['options']): ApplyOptions {
    const o = raw ?? {};
    const outside = (value: string | undefined, list: readonly string[]) =>
      value !== undefined && !list.includes(value);
    if (outside(o.source, APPLY_SOURCES)) throw this.optionInvalid('source');
    if (outside(o.origin, SUPPLIER_ORIGINS)) throw this.optionInvalid('origin');
    if (outside(o.image_mode, IMAGE_MODES)) {
      throw this.optionInvalid('image_mode');
    }
    if (outside(o.publish, PUBLISH_MODES)) throw this.optionInvalid('publish');
    if (o.model_codes !== undefined) {
      const codes = normalizeModelCodes(o.model_codes);
      if (
        codes === null ||
        o.model_codes.length > MAX_MODEL_CODES ||
        o.model_codes.some(
          (c) =>
            typeof c !== 'string' ||
            c.trim() === '' ||
            c.trim().length > MODEL_CODE_MAX ||
            CONTROL_CHARS.test(c),
        )
      ) {
        throw this.optionInvalid('model_codes');
      }
    }
    return resolveApplyOptions(o);
  }

  /**
   * The read a run with `source: 'ledger'` writes from (PHASE2-DESIGN 9.1,
   * 21 R1 / R2): the LAST run of the connection that called the supplier.
   * It must have succeeded, read the whole list, and be at most 48 hours
   * old. A later partial or failed read moved `last_seen_run_id` on the
   * rows it saw, so an older whole read no longer describes the ledger.
   */
  private async ledgerRead(
    connectionId: string,
  ): Promise<{ id: string; environment: string | null } | null> {
    const rows = await this.prisma.supplierSyncRun.findMany({
      where: { connection_id: connectionId },
      orderBy: { created_at: 'desc' },
      take: LEDGER_READ_SCAN,
      select: {
        id: true,
        mode: true,
        status: true,
        options: true,
        stats: true,
        finished_at: true,
      },
    });
    for (const row of rows) {
      const stats = record(row.stats);
      const calls = record(stats.calls).total;
      // A run that made no supplier call did not touch the ledger rows.
      if (typeof calls !== 'number' || calls <= 0) continue;
      const options = record(row.options);
      const whole =
        row.status === 'SUCCEEDED' &&
        !(typeof options.model_limit === 'number' && options.model_limit > 0) &&
        // An apply that fetched under an allowlist may have read a part only.
        !(
          row.mode === RUN_MODE_APPLY &&
          resolveApplyOptions(options).model_codes !== null
        ) &&
        typeof stats.missing_sweep === 'string' &&
        WHOLE_READ_SWEEPS.includes(stats.missing_sweep) &&
        row.finished_at !== null &&
        Date.now() - row.finished_at.getTime() <= LEDGER_MAX_AGE_MS;
      if (!whole) return null;
      const read = record(stats.read);
      return {
        id: row.id,
        environment:
          typeof read.environment === 'string'
            ? read.environment
            : (storedQueuedEnvironment(row.options) ?? null),
      };
    }
    return null;
  }

  /**
   * The dry run that allows an apply (9.2): the latest successful dry run
   * of the connection, at most 24 hours old, planned with the same import
   * options and connection settings, whose preview holds no blocking guard.
   */
  private async allowingDryRun(
    connectionId: string,
    options: ApplyOptions,
    settings: Omit<QueuedSettings, 'dry_run_id'>,
    read: RunOptions,
    config: Parameters<typeof resolveRunOptions>[1],
  ): Promise<string> {
    const refuse = (message: string) =>
      this.refused(HttpStatus.CONFLICT, 'SUPPLIER_DRY_RUN_REQUIRED', message);
    const run = await this.prisma.supplierSyncRun.findFirst({
      where: {
        connection_id: connectionId,
        mode: RUN_MODE_DRY_RUN,
        status: 'SUCCEEDED',
      },
      orderBy: { created_at: 'desc' },
      select: { id: true, options: true, report: true, finished_at: true },
    });
    if (
      !run ||
      run.finished_at === null ||
      Date.now() - run.finished_at.getTime() > DRY_RUN_MAX_AGE_MS
    ) {
      throw refuse('Run a dry run first: none succeeded in the last 24 hours');
    }
    const preview = record(record(run.report)[REPORT_KEY_APPLY_PREVIEW]);
    if (preview.v !== 1 || typeof preview.blocking !== 'boolean') {
      throw refuse('The last dry run holds no import preview: run a new one');
    }
    if (preview.blocking) {
      throw refuse(
        'The preview of the last dry run holds a blocking check: resolve it and run a new dry run',
      );
    }
    // What was confirmed on the preview is what gets written: the same
    // allowlist, brand, image, publish and text options, the same settings.
    const planned = resolveApplyOptions(preview.options ?? record(run.options));
    const was = storedQueuedSettings(run.options);
    const sameOptions =
      canonicalJson(planOptions(planned)) ===
      canonicalJson(planOptions(options));
    const sameSettings =
      was !== null &&
      canonicalJson(planSettings(was)) ===
        canonicalJson(planSettings(settings));
    // An apply from the ledger writes the very read the preview was planned
    // from; one that fetches is its own read.
    const sameRead =
      options.source !== 'ledger' ||
      preview.ledger_run_id === settings.ledger_run_id;
    // The preview was planned from a read made with the same outlet choice
    // and languages the import reads with.
    const planRead = (o: RunOptions) => ({ outlet: o.outlet, langs: o.langs });
    const sameFetch =
      canonicalJson(planRead(resolveRunOptions(run.options, config))) ===
      canonicalJson(planRead(read));
    if (!sameOptions || !sameSettings || !sameRead || !sameFetch) {
      throw refuse(
        'The options or settings differ from the last dry run: run a dry run with them first',
      );
    }
    return run.id;
  }

  /**
   * Queues one run: a dry run, or an apply (PHASE2-DESIGN 9.2). The checks
   * an apply must pass are coded refusals; nothing is executed here and no
   * supplier call is made.
   */
  async start(
    userId: string,
    storeId: string,
    dto: StartRunDto,
  ): Promise<RunView> {
    await this.connection.assertIndependent(storeId);
    const row = await this.connection.findRow(storeId);
    const connector = row ? this.connectors.find(row.connector_key) : null;
    const notVerified = () =>
      new ConflictException({
        code: 'SUPPLIER_NOT_VERIFIED',
        message: 'Verify the supplier connection first',
      });
    if (!row || !connector) throw notVerified();
    const apply = dto.mode === RUN_MODE_APPLY;
    const caps = connector.capabilities();
    const applyOptions = this.readApplyOptions(dto.options);
    // Only an apply from the ledger makes no supplier call and needs no
    // login. Every other run reads the supplier first.
    const fetches = !(apply && applyOptions.source === 'ledger');
    if (fetches && row.status !== 'ACTIVE') throw notVerified();
    const langs = dto.options?.langs;
    if (
      langs &&
      (new Set(langs).size !== langs.length ||
        langs.some((l) => !caps.languages.includes(l)))
    ) {
      throw this.optionInvalid('langs');
    }
    const config = resolveConfig(row.config, caps);
    // The login was verified against one environment; a row verified before
    // a switch cannot start a run (the save already resets the status, this
    // is the second lock).
    const verified = toConnectionView(row, caps).verify_info?.environment;
    if (fetches && verified && verified !== config.environment) {
      throw notVerified();
    }
    // An import reads the supplier with the connection's own settings, the
    // ones it plans with: a read limited to some models, to another outlet
    // choice or to other languages would fill the ledger with something the
    // plan does not expect (text in one language only, outlet items switched
    // off). The values a client may still send are the settings themselves.
    if (apply) {
      const sent = dto.options ?? {};
      if (sent.model_limit !== undefined) {
        throw this.optionInvalid('model_limit');
      }
      if (
        sent.outlet !== undefined &&
        sent.outlet !== (config.include_outlet ? 'include' : 'exclude')
      ) {
        throw this.optionInvalid('outlet');
      }
      if (
        sent.langs !== undefined &&
        canonicalJson(sent.langs) !== canonicalJson(config.source_langs)
      ) {
        throw this.optionInvalid('langs');
      }
    }
    const options: RunOptions = resolveRunOptions(dto.options ?? {}, config);
    const allowlist = applyOptions.model_codes?.length ?? null;

    // Supplier image addresses: a bounded pilot only (section 7, R12). The
    // same answer for a dry run, whose preview is planned with the option.
    if (applyOptions.image_mode === 'supplier_url') {
      const store =
        allowlist !== null && allowlist <= IMAGE_PILOT_MAX_MODELS
          ? await this.prisma.store.findUnique({
              where: { id: storeId },
              select: { status: true },
            })
          : null;
      if (!store || store.status === 'LIVE') {
        throw this.refused(
          HttpStatus.CONFLICT,
          'SUPPLIER_IMAGE_MODE_REFUSED',
          `Supplier image addresses are allowed only for a list of at most ${IMAGE_PILOT_MAX_MODELS} models on a store that is not live`,
          'image_mode',
        );
      }
    }
    const platformCategoryId = config.platform_category_id ?? null;
    if (apply) {
      if (!caps.writeEnvironments.includes(config.environment)) {
        throw this.envRefused();
      }
      const category = platformCategoryId
        ? await this.prisma.category.findUnique({
            where: { id: platformCategoryId },
            select: { is_active: true },
          })
        : null;
      if (!category?.is_active) {
        throw this.refused(
          HttpStatus.CONFLICT,
          'SUPPLIER_PLATFORM_CATEGORY_REQUIRED',
          'Choose the platform category of the imported products in the connection settings first',
        );
      }
      if (
        caps.shapesSource !== 'probe' &&
        !(allowlist !== null && allowlist <= SHAPES_UNVERIFIED_MAX_MODELS)
      ) {
        throw this.refused(
          HttpStatus.CONFLICT,
          'SUPPLIER_SHAPES_UNVERIFIED',
          `The supplier's data shapes are not confirmed yet: only a list of at most ${SHAPES_UNVERIFIED_MAX_MODELS} models can be imported`,
        );
      }
    }

    const active = await this.prisma.supplierSyncRun.count({
      where: { connection_id: row.id, status: { in: ACTIVE_RUN_STATUSES } },
    });
    if (active > 0) throw this.runActive();
    const mode = apply ? RUN_MODE_APPLY : RUN_MODE_DRY_RUN;
    const perDay = apply ? MAX_APPLY_RUNS_PER_DAY : MAX_DRY_RUNS_PER_DAY;
    const recent = await this.prisma.supplierSyncRun.count({
      where: {
        connection_id: row.id,
        mode,
        created_at: { gt: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      },
    });
    if (recent >= perDay) {
      throw this.refused(
        HttpStatus.TOO_MANY_REQUESTS,
        'SUPPLIER_RUN_LIMIT',
        apply
          ? `At most ${perDay} imports in 24 hours`
          : `At most ${perDay} dry runs in 24 hours`,
      );
    }

    // A dry run always reads the supplier and plans its preview from that
    // read, whatever `source` says: only an apply writes from a stored read.
    let ledgerRunId: string | null = null;
    if (!fetches) {
      const read = await this.ledgerRead(row.id);
      if (!read) {
        throw this.refused(
          HttpStatus.CONFLICT,
          'SUPPLIER_LEDGER_STALE',
          'The stored supplier data is not a complete read of the last 48 hours: run with a new read from the supplier',
        );
      }
      // Never write shop data that was read from the test system (R2).
      if (
        read.environment === null ||
        !caps.writeEnvironments.includes(read.environment)
      ) {
        throw this.envRefused();
      }
      ledgerRunId = read.id;
    }
    // The settings the run is queued under: the record of which environment
    // and brand filled the ledger, and what an apply executes from (a
    // settings save is refused while the run is active, R3).
    const settings: Omit<QueuedSettings, 'dry_run_id'> = {
      environment: config.environment,
      brand: config.brand,
      price_base: config.price_base,
      price_tier: config.price_tier,
      include_outlet: config.include_outlet,
      source_langs: config.source_langs,
      platform_category_id: platformCategoryId,
      write_pause_ms: config.write_pause_ms ?? DEFAULT_WRITE_PAUSE_MS,
      shapes_source: caps.shapesSource,
      ledger_run_id: ledgerRunId,
    };
    const queued: QueuedSettings = {
      ...settings,
      dry_run_id: apply
        ? await this.allowingDryRun(
            row.id,
            applyOptions,
            settings,
            options,
            config,
          )
        : null,
    };
    try {
      const run = await this.prisma.supplierSyncRun.create({
        data: {
          connection_id: row.id,
          store_id: storeId,
          kind: RUN_KIND_IMPORT,
          mode,
          status: 'QUEUED',
          options: {
            ...options,
            ...applyOptions,
            queued,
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

  private envRefused(): HttpException {
    return this.refused(
      HttpStatus.CONFLICT,
      'SUPPLIER_ENV_DEVELOPMENT',
      "Products are imported from the supplier's real system only: switch the connection to it, verify, and read the catalogue again",
    );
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
