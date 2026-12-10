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
import type {
  ConnectorCapabilities,
  SupplierConnector,
} from '../connectors/supplier-connector';
import {
  CONFIRMABLE_PRICE_GUARD_CODES,
  REPORT_KEY_REPRICE_PREVIEW,
  REPRICE_DRY_RUN_MAX_AGE_MS,
  SUPPLIER_CHANGE_PAUSE_MS,
  type RepriceRefusalCode,
} from '../pricing/pricing.constants';
import { RuleSetStore, type RuleSetRow } from '../pricing/pricing.types';
import { parseRuleSet } from '../pricing/rule-set';
import { StoreCurrencyReader } from '../pricing/store-currency.reader';
import { storageDriver } from '../../storage/storage.config';
import { loadDailyCalls, plannedScheduledCalls } from '../budget/daily-calls';
import { MEDIA_PURGE_MODES } from '../media/media.constants';
import {
  isMediaPilot,
  withinPilotBudget,
  permissionCovers,
  resolveMediaOptions,
  resolveMediaSettings,
  storedMediaQueued,
  type MediaQueuedSettings,
} from '../media/media.types';
import {
  clampStaleAfterH,
  resolveStockOptions,
  storedStockQueued,
  type StockQueuedSettings,
} from '../stock/stock.types';
import {
  resolveTextSettings,
  toTextQueued,
} from '../translate/translate.types';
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
  REPRICE_DIGEST_PATTERN,
  REPRICE_TRIGGERS,
  resolveApplyOptions,
  resolveRepriceOptions,
  RUN_KIND_CATALOG,
  RUN_KIND_IMPORT,
  RUN_KIND_MEDIA,
  RUN_KIND_REPRICE,
  RUN_KIND_STOCK,
  RUN_MODE_APPLY,
  RUN_MODE_DRY_RUN,
  RUN_STALE_MS,
  SHAPES_UNVERIFIED_MAX_MODELS,
  storedQueuedSettings,
  storedRepriceQueued,
  SUPPLIER_ORIGINS,
  type ApplyOptions,
  type ApplyRefusalCode,
  type MediaRefusalCode,
  type QueuedSettings,
  type RepriceOptions,
  type RepriceQueuedSettings,
  type RunOptions,
  type StockRefusalCode,
} from '../supplier-sync.constants';
import {
  resolveConfig,
  resolveRunOptions,
  RUN_VIEW_SELECT,
  toConnectionView,
  toRunView,
  type ConnectionRow,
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

/**
 * Options of a request that belong to one kind only. A request of the other
 * kind that carries one is refused: a price run never reads the supplier and
 * never publishes, an import never takes a digest or an accepted guard.
 */
const IMPORT_ONLY_OPTIONS = [
  'outlet',
  'langs',
  'model_limit',
  'stock_check',
  'source',
  'image_mode',
  'publish',
  'refresh_text',
] as const;
const REPRICE_ONLY_OPTIONS = [
  'rule_set_version',
  'trigger',
  'approve_held',
  'confirm_digest',
  'accept',
] as const;
/** Phase 4: the manual stock run's own option, and the import's short-list one. */
const STOCK_ONLY_OPTIONS = ['accept_guard'] as const;
const IMPORT_SHORT_LIST_OPTION = ['accept_short_list'] as const;
/** Phase 5: options of a MEDIA run only. */
const MEDIA_ONLY_OPTIONS = [
  'max_files',
  'recheck',
  'retry_failed',
  'purge',
  'sample_check',
] as const;
/** Kinds whose runs read the whole supplier catalogue into the ledger. */
const WHOLE_READ_KINDS = [RUN_KIND_IMPORT, RUN_KIND_CATALOG];

/**
 * Rule set statuses a price run may reference: the draft (a preview, then
 * its apply) and the applied set (a run after a supplier change). An earlier
 * set is copied into a new draft first ("use again").
 */
const RUNNABLE_RULE_SET_STATUSES: readonly string[] = ['DRAFT', 'APPLIED'];

/** The price options a plan depends on (the digest and `accept` are not among them). */
const repricePlanOptions = (o: RepriceOptions) => ({
  rule_set_version: o.rule_set_version,
  model_codes: o.model_codes ? [...o.model_codes].sort() : null,
  origin: o.origin,
  trigger: o.trigger,
  approve_held: o.approve_held,
});

/** The complete production read of the ledger a run may write or price from. */
export interface QualifiedLedgerRead {
  id: string;
}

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
    private readonly ruleSets: RuleSetStore,
    private readonly storeCurrency: StoreCurrencyReader,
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
    code:
      | ApplyRefusalCode
      | RepriceRefusalCode
      | StockRefusalCode
      | MediaRefusalCode,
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
    this.assertModelCodes(o.model_codes);
    return resolveApplyOptions(o);
  }

  /** The allowlist of a request: every entry a usable model code, or refused. */
  private assertModelCodes(raw: string[] | undefined): void {
    if (raw === undefined) return;
    const codes = normalizeModelCodes(raw);
    if (
      codes === null ||
      !Array.isArray(raw) ||
      raw.length > MAX_MODEL_CODES ||
      raw.some(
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

  /** Refuses a request that carries an option of the other run kind. */
  private assertNoOptionOf(
    raw: StartRunDto['options'],
    foreign: readonly string[],
  ): void {
    const sent = record(raw);
    for (const key of foreign) {
      // Null says "none", like an absent key: it carries nothing.
      if (sent[key] != null) throw this.optionInvalid(key);
    }
  }

  /**
   * The price options of a request, checked value by value (PHASE3-DESIGN
   * 7.1). Nothing is defaulted silently: a value the lenient reader of
   * stored options would drop is a refusal here. The digest and the accepted
   * guards belong to an apply only.
   */
  private readRepriceOptions(
    raw: StartRunDto['options'],
    apply: boolean,
  ): RepriceOptions {
    this.assertNoOptionOf(raw, IMPORT_ONLY_OPTIONS);
    // Null is "none" (the stored options spell an absent choice that way).
    const o = Object.fromEntries(
      Object.entries(raw ?? {}).filter(([, v]) => v != null),
    ) as NonNullable<StartRunDto['options']>;
    if (
      o.rule_set_version !== undefined &&
      !(Number.isSafeInteger(o.rule_set_version) && o.rule_set_version > 0)
    ) {
      throw this.optionInvalid('rule_set_version');
    }
    if (
      o.origin !== undefined &&
      !(SUPPLIER_ORIGINS as readonly string[]).includes(o.origin)
    ) {
      throw this.optionInvalid('origin');
    }
    if (
      o.trigger !== undefined &&
      !(REPRICE_TRIGGERS as readonly string[]).includes(o.trigger)
    ) {
      throw this.optionInvalid('trigger');
    }
    if (o.approve_held !== undefined && typeof o.approve_held !== 'boolean') {
      throw this.optionInvalid('approve_held');
    }
    this.assertModelCodes(o.model_codes);
    if (o.confirm_digest !== undefined) {
      if (
        !apply ||
        typeof o.confirm_digest !== 'string' ||
        !REPRICE_DIGEST_PATTERN.test(o.confirm_digest)
      ) {
        throw this.optionInvalid('confirm_digest');
      }
    }
    if (o.accept !== undefined) {
      if (
        !Array.isArray(o.accept) ||
        // A preview accepts nothing: only an empty list says the same.
        (!apply && o.accept.length > 0) ||
        new Set(o.accept).size !== o.accept.length ||
        o.accept.some(
          (c) =>
            !(CONFIRMABLE_PRICE_GUARD_CODES as readonly string[]).includes(c),
        )
      ) {
        throw this.optionInvalid('accept');
      }
    }
    return resolveRepriceOptions(o);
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
      // A price run never calls the supplier: it cannot be the read, and it
      // must not push the read out of the scanned window.
      // The nightly CATALOG apply reads the supplier like a manual import.
      where: { connection_id: connectionId, kind: { in: WHOLE_READ_KINDS } },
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
   * The read a price run prices from (PHASE3-DESIGN 7.9), and the one the
   * per-model look-up of the price screen reads: the same whole successful
   * read an import from the ledger needs, made against an environment whose
   * data may be written to the shop. Null: the ledger does not qualify.
   */
  async qualifiedLedgerRead(
    connectionId: string,
    caps: Pick<ConnectorCapabilities, 'writeEnvironments'>,
  ): Promise<QualifiedLedgerRead | null> {
    const read = await this.ledgerRead(connectionId);
    if (
      !read ||
      read.environment === null ||
      !caps.writeEnvironments.includes(read.environment)
    ) {
      return null;
    }
    return { id: read.id };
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
        // A price preview is not an import preview and must not hide one.
        kind: RUN_KIND_IMPORT,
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
   * Runs of one mode queued in the last 24 hours. `kind` null: every kind
   * (applies share one limit); a kind: that kind alone. Only runs a person
   * queued count: the scheduler's runs (created_by null) have their own
   * safety cap (PHASE4-DESIGN 5.3).
   */
  private recentRuns(
    connectionId: string,
    mode: string,
    kind: string | null,
  ): Promise<number> {
    return this.prisma.supplierSyncRun.count({
      where: {
        connection_id: connectionId,
        mode,
        ...(kind ? { kind } : {}),
        created_by: { not: null },
        created_at: { gt: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      },
    });
  }

  /** A connection on an admin hold queues no run (PHASE4-DESIGN 14.3). */
  private assertNotOnHold(row: ConnectionRow): void {
    if (row.hold_at) {
      throw this.refused(
        HttpStatus.CONFLICT,
        'SUPPLIER_ON_HOLD',
        'The platform has paused the supplier sync of this store for now',
      );
    }
  }

  /** The one-active-run rule as a refusal before the insert. */
  private async assertNoActiveRun(connectionId: string): Promise<void> {
    const active = await this.prisma.supplierSyncRun.count({
      where: {
        connection_id: connectionId,
        status: { in: ACTIVE_RUN_STATUSES },
      },
    });
    if (active > 0) throw this.runActive();
  }

  /** At most `perDay` manual runs of a kind and mode in 24 hours. */
  private async assertRunLimit(
    connectionId: string,
    mode: string,
    kind: string | null,
    perDay: number,
    message: string,
  ): Promise<void> {
    const recent = await this.recentRuns(connectionId, mode, kind);
    if (recent >= perDay) {
      throw this.refused(
        HttpStatus.TOO_MANY_REQUESTS,
        'SUPPLIER_RUN_LIMIT',
        message,
      );
    }
  }

  /**
   * Queues one stock run (PHASE4-DESIGN 3.1, 14.1): a check (DRY_RUN) or the
   * write (APPLY). It reads the supplier, so the login must be verified. A
   * manual APPLY needs a successful stock dry run of the last 24 hours with
   * the same warehouses (the phase 2 pattern). The run executes from the
   * snapshot recorded here.
   */
  private async startStock(
    userId: string,
    storeId: string,
    dto: StartRunDto,
    row: ConnectionRow,
    connector: SupplierConnector,
  ): Promise<RunView> {
    this.assertNoOptionOf(dto.options, [
      ...IMPORT_ONLY_OPTIONS,
      ...REPRICE_ONLY_OPTIONS,
      ...MEDIA_ONLY_OPTIONS,
      ...IMPORT_SHORT_LIST_OPTION,
      'model_codes',
      'origin',
    ]);
    const apply = dto.mode === RUN_MODE_APPLY;
    const sent = record(dto.options);
    if (
      sent.accept_guard != null &&
      (!apply || typeof sent.accept_guard !== 'boolean')
    ) {
      throw this.optionInvalid('accept_guard');
    }
    if (row.status !== 'ACTIVE') {
      throw new ConflictException({
        code: 'SUPPLIER_NOT_VERIFIED',
        message: 'Verify the supplier connection first',
      });
    }
    this.assertNotOnHold(row);
    const caps = connector.capabilities();
    const config = resolveConfig(row.config, caps);
    if (apply && !caps.writeEnvironments.includes(config.environment)) {
      throw this.envRefused();
    }
    await this.assertNoActiveRun(row.id);
    const mode = apply ? RUN_MODE_APPLY : RUN_MODE_DRY_RUN;
    await this.assertRunLimit(
      row.id,
      mode,
      apply ? null : RUN_KIND_STOCK,
      apply ? MAX_APPLY_RUNS_PER_DAY : MAX_DRY_RUNS_PER_DAY,
      apply
        ? `At most ${MAX_APPLY_RUNS_PER_DAY} imports and updates in 24 hours`
        : `At most ${MAX_DRY_RUNS_PER_DAY} stock checks in 24 hours`,
    );
    // The daily call cap of the connection (PHASE4-DESIGN 11.2).
    const budget = await loadDailyCalls(this.prisma, {
      connection_id: row.id,
      config: row.config,
      now: new Date(),
      planned: plannedScheduledCalls(RUN_KIND_STOCK, {
        langs: 1,
        warehouses: config.warehouses.length,
      }),
      reserved: 0,
    });
    if (!budget.allowed) {
      throw this.refused(
        HttpStatus.TOO_MANY_REQUESTS,
        'SUPPLIER_DAILY_BUDGET',
        'The supplier calls of the last 24 hours have reached the daily limit of this connection',
      );
    }
    const stockSchedule = await this.prisma.supplierSyncSchedule.findFirst({
      where: { connection_id: row.id, kind: RUN_KIND_STOCK },
      select: { settings: true },
    });
    const staleAfter = record(stockSchedule?.settings).stale_after_h;
    const settings: Omit<StockQueuedSettings, 'dry_run_id'> = {
      environment: config.environment,
      brand: config.brand,
      warehouses: config.warehouses,
      stock_absent_means: caps.stockAbsentMeans,
      stale_after_h: clampStaleAfterH(staleAfter),
      write_pause_ms: config.write_pause_ms ?? DEFAULT_WRITE_PAUSE_MS,
      shapes_source: caps.shapesSource,
    };
    // Read back through the snapshot reader, so the run sees what is stored.
    const normalized = storedStockQueued({
      queued: { ...settings, dry_run_id: null },
    });
    if (!normalized) throw this.optionInvalid('warehouses');
    let dryRunId: string | null = null;
    if (apply) {
      const dry = await this.prisma.supplierSyncRun.findFirst({
        where: {
          connection_id: row.id,
          kind: RUN_KIND_STOCK,
          mode: RUN_MODE_DRY_RUN,
          status: 'SUCCEEDED',
        },
        orderBy: { created_at: 'desc' },
        select: { id: true, options: true, finished_at: true },
      });
      const was = dry ? storedStockQueued(dry.options) : null;
      if (
        !dry ||
        !was ||
        dry.finished_at === null ||
        Date.now() - dry.finished_at.getTime() > DRY_RUN_MAX_AGE_MS ||
        was.environment !== normalized.environment ||
        canonicalJson(was.warehouses) !== canonicalJson(normalized.warehouses)
      ) {
        throw this.refused(
          HttpStatus.CONFLICT,
          'SUPPLIER_STOCK_DRY_RUN_REQUIRED',
          'Check the stock first: no stock check with these settings succeeded in the last 24 hours',
        );
      }
      dryRunId = dry.id;
    }
    const options = resolveStockOptions({
      accept_guard: apply && sent.accept_guard === true,
      trigger: 'manual',
    });
    return this.createRun({
      connection_id: row.id,
      store_id: storeId,
      kind: RUN_KIND_STOCK,
      mode,
      options: { ...options, queued: { ...normalized, dry_run_id: dryRunId } },
      created_by: userId,
    });
  }

  /**
   * Queues one media run (PHASE5-DESIGN 10.1, 10.2). No supplier login is
   * needed or read: the run plans from the ledger and downloads from the
   * connector's media hosts only. Default mode is off; beyond the bounded
   * pilot (an allowlist of at most 50 models on a store that is not LIVE)
   * the owner's permission record, confirmed hosts, object storage for a
   * copy and a successful media dry run are required.
   */
  private async startMedia(
    userId: string,
    storeId: string,
    dto: StartRunDto,
    row: ConnectionRow,
    connector: SupplierConnector,
  ): Promise<RunView> {
    this.assertNoOptionOf(dto.options, [
      ...IMPORT_ONLY_OPTIONS,
      ...REPRICE_ONLY_OPTIONS,
      ...STOCK_ONLY_OPTIONS,
      ...IMPORT_SHORT_LIST_OPTION,
    ]);
    const apply = dto.mode === RUN_MODE_APPLY;
    const sent = record(dto.options);
    if (
      sent.purge != null &&
      !(
        typeof sent.purge === 'string' &&
        (MEDIA_PURGE_MODES as readonly string[]).includes(sent.purge) &&
        (apply || sent.purge === 'none')
      )
    ) {
      throw this.optionInvalid('purge');
    }
    if (sent.sample_check === true && apply) {
      throw this.optionInvalid('sample_check');
    }
    if (
      sent.origin != null &&
      (typeof sent.origin !== 'string' ||
        !(SUPPLIER_ORIGINS as readonly string[]).includes(sent.origin))
    ) {
      throw this.optionInvalid('origin');
    }
    this.assertModelCodes(dto.options?.model_codes);
    this.assertNotOnHold(row);
    const options = resolveMediaOptions({ ...sent, trigger: 'manual' });
    if (!apply) options.sample_check = sent.sample_check !== false;
    else options.sample_check = false;
    const caps = connector.capabilities();
    const config = resolveConfig(row.config, caps);
    const media = resolveMediaSettings(row.config);
    const refuse = (code: MediaRefusalCode, message: string, field?: string) =>
      this.refused(HttpStatus.CONFLICT, code, message, field);

    if (media.mode === 'off' && options.purge === 'none') {
      throw refuse(
        'SUPPLIER_MEDIA_MODE_OFF',
        'Choose how supplier pictures are used in the media settings first',
      );
    }
    if (options.purge === 'all' && media.mode !== 'off') {
      throw this.optionInvalid('purge');
    }
    const store = await this.prisma.store.findUnique({
      where: { id: storeId },
      select: { status: true },
    });
    const on = media.mode !== 'off';
    // The pilot's 50 hold over the life of the connection: models that
    // already carry sync pictures outside the list count (withinPilotBudget).
    const pilotOutside =
      on && isMediaPilot(options) && !!store && store.status !== 'LIVE'
        ? await this.prisma.supplierModel.count({
            where: {
              connection_id: row.id,
              media_applied: { not: Prisma.DbNull },
              supplier_code: { notIn: [...(options.model_codes ?? [])] },
            },
          })
        : null;
    const pilot =
      withinPilotBudget(options, pilotOutside) &&
      !!store &&
      store.status !== 'LIVE';
    if (on && !permissionCovers(media.mode, media.permission) && !pilot) {
      throw refuse(
        'SUPPLIER_MEDIA_PERMISSION_REQUIRED',
        `Record the supplier's written permission first, or run a list of at most ${IMAGE_PILOT_MAX_MODELS} models on a store that is not live`,
      );
    }
    if (
      on &&
      (!caps.mediaHosts.length || (caps.mediaHostsSource !== 'probe' && !pilot))
    ) {
      throw refuse(
        'SUPPLIER_MEDIA_HOSTS_UNVERIFIED',
        `The supplier's picture addresses are not confirmed yet: only a list of at most ${IMAGE_PILOT_MAX_MODELS} models can run`,
      );
    }
    if (on && media.mode === 'copy' && !pilot) {
      let driver: string | null = null;
      try {
        driver = storageDriver();
      } catch {
        driver = null;
      }
      if (driver !== 's3') {
        throw refuse(
          'SUPPLIER_MEDIA_STORAGE_LOCAL',
          `Copied pictures beyond a list of ${IMAGE_PILOT_MAX_MODELS} models need the platform's object storage`,
        );
      }
    }
    // Every media run names the read it plans from (the run's snapshot
    // requires it), a purge with the mode off included.
    const ledger = await this.ledgerRead(row.id);
    if (!ledger) {
      throw refuse(
        'SUPPLIER_LEDGER_STALE',
        'The stored supplier data is not a complete read of the last 48 hours: read the catalogue again first',
      );
    }
    if (on) {
      if (
        ledger.environment === null ||
        !caps.writeEnvironments.includes(ledger.environment)
      ) {
        throw this.envRefused();
      }
      const imported = await this.prisma.supplierModel.count({
        where: {
          connection_id: row.id,
          store_id: storeId,
          product_id: { not: null },
          ...(options.model_codes
            ? { supplier_code: { in: options.model_codes } }
            : {}),
          ...(options.origin ? { origin: options.origin } : {}),
        },
      });
      if (imported === 0) {
        throw refuse(
          'SUPPLIER_MEDIA_NOTHING_IMPORTED',
          'None of the chosen models has been imported yet: import the products first',
        );
      }
    }
    await this.assertNoActiveRun(row.id);
    const mode = apply ? RUN_MODE_APPLY : RUN_MODE_DRY_RUN;
    await this.assertRunLimit(
      row.id,
      mode,
      RUN_KIND_MEDIA,
      apply ? MAX_APPLY_RUNS_PER_DAY : MAX_DRY_RUNS_PER_DAY,
      apply
        ? `At most ${MAX_APPLY_RUNS_PER_DAY} picture downloads in 24 hours`
        : `At most ${MAX_DRY_RUNS_PER_DAY} picture checks in 24 hours`,
    );
    const settings: Omit<MediaQueuedSettings, 'dry_run_id'> = {
      environment: ledger.environment ?? config.environment,
      mode: media.mode,
      permission: media.permission,
      pilot,
      gallery_cap: media.gallery_cap,
      pause_ms: media.pause_ms,
      daily_mb: media.daily_mb,
      quota_mb: media.quota_mb,
      recheck_days: media.recheck_days,
      write_pause_ms: config.write_pause_ms ?? DEFAULT_WRITE_PAUSE_MS,
      media_hosts: [...caps.mediaHosts],
      ledger_run_id: ledger.id,
    };
    let dryRunId: string | null = null;
    if (apply && on && !pilot) {
      const dry = await this.prisma.supplierSyncRun.findFirst({
        where: {
          connection_id: row.id,
          kind: RUN_KIND_MEDIA,
          mode: RUN_MODE_DRY_RUN,
          status: 'SUCCEEDED',
        },
        orderBy: { created_at: 'desc' },
        select: { id: true, options: true, finished_at: true },
      });
      const was = dry ? storedMediaQueued(dry.options) : null;
      if (
        !dry ||
        !was ||
        dry.finished_at === null ||
        Date.now() - dry.finished_at.getTime() > DRY_RUN_MAX_AGE_MS ||
        was.mode !== media.mode
      ) {
        throw refuse(
          'SUPPLIER_MEDIA_DRY_RUN_REQUIRED',
          'Run a picture check first: none with this mode succeeded in the last 24 hours',
        );
      }
      dryRunId = dry.id;
    }
    return this.createRun({
      connection_id: row.id,
      store_id: storeId,
      kind: RUN_KIND_MEDIA,
      mode,
      options: { ...options, queued: { ...settings, dry_run_id: dryRunId } },
      created_by: userId,
    });
  }

  /** The partial unique index "one active run per connection" as a refusal. */
  private async createRun(data: {
    connection_id: string;
    store_id: string;
    kind: string;
    mode: string;
    options: unknown;
    created_by: string;
  }): Promise<RunView> {
    try {
      const run = await this.prisma.supplierSyncRun.create({
        data: {
          ...data,
          status: 'QUEUED',
          options: data.options as Prisma.InputJsonValue,
        },
        select: RUN_VIEW_SELECT,
      });
      return toRunView(run);
    } catch (e) {
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === 'P2002'
      ) {
        throw this.runActive();
      }
      throw e;
    }
  }

  /**
   * The rule set a price run references: the named version, else the draft,
   * else the applied set. It must be one a run may use and still validate.
   */
  private async runRuleSet(
    connectionId: string,
    version: number | null,
  ): Promise<{
    row: RuleSetRow;
    rules: NonNullable<ReturnType<typeof parseRuleSet>>;
  }> {
    const row =
      version !== null
        ? await this.ruleSets.byVersion(connectionId, version)
        : ((await this.ruleSets.draft(connectionId)) ??
          (await this.ruleSets.applied(connectionId)));
    if (!row || !RUNNABLE_RULE_SET_STATUSES.includes(row.status)) {
      throw this.refused(
        HttpStatus.CONFLICT,
        'PRICE_RULE_SET_MISSING',
        row
          ? 'This version of the price rules is no longer in use: copy it into a new draft first'
          : 'Save the price rules first',
      );
    }
    const rules = parseRuleSet(row.rules);
    if (!rules) {
      throw this.refused(
        HttpStatus.CONFLICT,
        'PRICE_RULE_SET_INVALID',
        'The saved price rules are not valid any more: save them again',
      );
    }
    return { row, rules };
  }

  /**
   * The dry run that allows a price apply (PHASE3-DESIGN 7.5, 7.9): the
   * latest successful price dry run of the connection, at most 24 hours old,
   * of the same rule set, options, read and currency, whose digest is the
   * one the owner confirmed and whose guards are all accepted.
   */
  private async allowingRepriceDryRun(
    connectionId: string,
    options: RepriceOptions,
    settings: Omit<RepriceQueuedSettings, 'dry_run_id'>,
  ): Promise<string> {
    const refuse = (message: string) =>
      this.refused(HttpStatus.CONFLICT, 'PRICE_DRY_RUN_REQUIRED', message);
    if (options.confirm_digest === null) {
      throw refuse('Preview the prices first, then apply that preview');
    }
    const run = await this.prisma.supplierSyncRun.findFirst({
      where: {
        connection_id: connectionId,
        kind: RUN_KIND_REPRICE,
        mode: RUN_MODE_DRY_RUN,
        status: 'SUCCEEDED',
      },
      orderBy: { created_at: 'desc' },
      select: { id: true, options: true, report: true, finished_at: true },
    });
    if (
      !run ||
      run.finished_at === null ||
      Date.now() - run.finished_at.getTime() > REPRICE_DRY_RUN_MAX_AGE_MS
    ) {
      throw refuse('Preview the prices first: no preview of the last 24 hours');
    }
    const preview = record(record(run.report)[REPORT_KEY_REPRICE_PREVIEW]);
    const needsAccept = preview.needs_accept;
    if (
      preview.v !== 1 ||
      typeof preview.blocking !== 'boolean' ||
      typeof preview.digest !== 'string' ||
      !REPRICE_DIGEST_PATTERN.test(preview.digest) ||
      !Array.isArray(needsAccept) ||
      needsAccept.some((c) => typeof c !== 'string')
    ) {
      throw refuse('The last preview cannot be read: run a new one');
    }
    if (preview.blocking) {
      throw refuse(
        'The last preview holds a blocking check: resolve it and run a new preview',
      );
    }
    // What was confirmed on the preview is what gets written: the same rule
    // set (version and content), selection, trigger and held-price choice,
    // planned from the same read in the same currency.
    const ruleSet = record(preview.rule_set);
    const was = storedRepriceQueued(run.options);
    const same =
      ruleSet.version === settings.rule_set_version &&
      ruleSet.fingerprint === settings.rule_set_fingerprint &&
      canonicalJson(
        repricePlanOptions(
          resolveRepriceOptions(preview.options ?? record(run.options)),
        ),
      ) === canonicalJson(repricePlanOptions(options)) &&
      preview.ledger_run_id === settings.ledger_run_id &&
      preview.currency === settings.store_currency &&
      was !== null &&
      was.rule_set_version === settings.rule_set_version &&
      was.rule_set_fingerprint === settings.rule_set_fingerprint &&
      was.ledger_run_id === settings.ledger_run_id &&
      was.store_currency === settings.store_currency &&
      was.include_outlet === settings.include_outlet;
    if (!same) {
      throw refuse(
        'The price rules, the options or the supplier data differ from the last preview: run a new preview',
      );
    }
    if (preview.digest !== options.confirm_digest) {
      throw refuse(
        'This is not the preview that was confirmed: open the last preview and confirm it',
      );
    }
    if ((needsAccept as string[]).some((c) => !options.accept.includes(c))) {
      throw refuse(
        'The last preview holds a check that was not accepted: accept it in the confirmation or resolve it',
      );
    }
    return run.id;
  }

  /**
   * Queues one price run (PHASE3-DESIGN 7.1, 7.9): a preview, or the apply
   * of a confirmed preview. Ledger only: no supplier call and no login, so a
   * connection that must reconnect can still be repriced. Every check is a
   * coded refusal; nothing is executed and no price is written here.
   */
  private async startReprice(
    userId: string,
    storeId: string,
    dto: StartRunDto,
    row: ConnectionRow,
    connector: SupplierConnector,
  ): Promise<RunView> {
    const apply = dto.mode === RUN_MODE_APPLY;
    const caps = connector.capabilities();
    const requested = this.readRepriceOptions(dto.options, apply);
    const config = resolveConfig(row.config, caps);
    const { row: ruleSet, rules } = await this.runRuleSet(
      row.id,
      requested.rule_set_version,
    );
    const options: RepriceOptions = {
      ...requested,
      rule_set_version: ruleSet.version,
    };

    // The currency the store sells in: the prices of the run are in it.
    const currency = (await this.storeCurrency.read(storeId))?.currency;
    if (
      !currency ||
      !rules.rules.some((r) => r.currency === currency && r.scope === 'GLOBAL')
    ) {
      throw this.refused(
        HttpStatus.CONFLICT,
        'PRICE_STORE_CURRENCY',
        "The price rules hold no rule for the store's currency",
      );
    }

    const ledger = await this.qualifiedLedgerRead(row.id, caps);
    if (!ledger) {
      throw this.refused(
        HttpStatus.CONFLICT,
        'PRICE_LEDGER_NOT_QUALIFIED',
        "The stored supplier data is not a complete read of the supplier's real system from the last 48 hours: read the catalogue again first",
      );
    }
    const allowlist = options.model_codes?.length ?? null;
    if (
      apply &&
      caps.shapesSource !== 'probe' &&
      !(allowlist !== null && allowlist <= SHAPES_UNVERIFIED_MAX_MODELS)
    ) {
      throw this.refused(
        HttpStatus.CONFLICT,
        'SUPPLIER_SHAPES_UNVERIFIED',
        `The supplier's data shapes are not confirmed yet: only a list of at most ${SHAPES_UNVERIFIED_MAX_MODELS} models can be priced`,
      );
    }
    // Own table: the ledger models of the selection the import gave a product.
    const imported = await this.prisma.supplierModel.count({
      where: {
        connection_id: row.id,
        store_id: storeId,
        product_id: { not: null },
        ...(options.model_codes
          ? { supplier_code: { in: options.model_codes } }
          : {}),
        ...(options.origin ? { origin: options.origin } : {}),
      },
    });
    if (imported === 0) {
      throw this.refused(
        HttpStatus.CONFLICT,
        'PRICE_NOTHING_IMPORTED',
        'None of the chosen models has been imported yet: import the products first',
      );
    }

    const active = await this.prisma.supplierSyncRun.count({
      where: { connection_id: row.id, status: { in: ACTIVE_RUN_STATUSES } },
    });
    if (active > 0) throw this.runActive();
    const mode = apply ? RUN_MODE_APPLY : RUN_MODE_DRY_RUN;
    // Applies of both kinds share one limit (they write the shop). A price
    // preview makes no supplier call: it has its own count, so it never uses
    // up the supplier reads of the day, nor the other way round.
    const perDay = apply ? MAX_APPLY_RUNS_PER_DAY : MAX_DRY_RUNS_PER_DAY;
    const recent = await this.recentRuns(
      row.id,
      mode,
      apply ? null : RUN_KIND_REPRICE,
    );
    if (recent >= perDay) {
      throw this.refused(
        HttpStatus.TOO_MANY_REQUESTS,
        'SUPPLIER_RUN_LIMIT',
        apply
          ? `At most ${perDay} imports and price updates in 24 hours`
          : `At most ${perDay} price previews in 24 hours`,
      );
    }

    const configuredPause = config.write_pause_ms ?? DEFAULT_WRITE_PAUSE_MS;
    const settings: Omit<RepriceQueuedSettings, 'dry_run_id'> = {
      rule_set_version: ruleSet.version,
      rule_set_fingerprint: ruleSet.fingerprint,
      store_currency: currency,
      ledger_run_id: ledger.id,
      include_outlet: config.include_outlet,
      // A change that came from the supplier is applied slowly (7.4).
      write_pause_ms:
        options.trigger === 'supplier_change'
          ? Math.max(configuredPause, SUPPLIER_CHANGE_PAUSE_MS)
          : configuredPause,
      shapes_source: caps.shapesSource,
    };
    const queued: RepriceQueuedSettings = {
      ...settings,
      dry_run_id: apply
        ? await this.allowingRepriceDryRun(row.id, options, settings)
        : null,
    };

    // The run references the set from here on: no edit in place any more.
    // An edit that slipped in between the read above and the freeze shows as
    // another fingerprint; the run is then not queued.
    await this.ruleSets.freeze(row.id, ruleSet.version);
    const frozen = await this.ruleSets.byVersion(row.id, ruleSet.version);
    if (
      !frozen ||
      frozen.fingerprint !== ruleSet.fingerprint ||
      !RUNNABLE_RULE_SET_STATUSES.includes(frozen.status)
    ) {
      throw this.refused(
        HttpStatus.CONFLICT,
        'PRICE_RULE_SET_MISSING',
        'The price rules changed while the run was being queued: try again',
      );
    }
    return this.createRun({
      connection_id: row.id,
      store_id: storeId,
      kind: RUN_KIND_REPRICE,
      mode,
      options: { ...options, queued },
      created_by: userId,
    });
  }

  /**
   * Queues one run: a dry run, or an apply (PHASE2-DESIGN 9.2), of the kind
   * the request names. The checks an apply must pass are coded refusals;
   * nothing is executed here and no supplier call is made.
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
    // The kind decides everything below: a price run takes its own path and
    // can never be queued as an import. Any other word is refused outright.
    if (dto.kind === RUN_KIND_REPRICE) {
      this.assertNoOptionOf(dto.options, [
        ...STOCK_ONLY_OPTIONS,
        ...MEDIA_ONLY_OPTIONS,
        ...IMPORT_SHORT_LIST_OPTION,
      ]);
      this.assertNotOnHold(row);
      return this.startReprice(userId, storeId, dto, row, connector);
    }
    if (dto.kind === RUN_KIND_STOCK) {
      return this.startStock(userId, storeId, dto, row, connector);
    }
    if (dto.kind === RUN_KIND_MEDIA) {
      return this.startMedia(userId, storeId, dto, row, connector);
    }
    if (dto.kind !== RUN_KIND_IMPORT) throw this.optionInvalid('kind');
    this.assertNoOptionOf(dto.options, [
      ...REPRICE_ONLY_OPTIONS,
      ...STOCK_ONLY_OPTIONS,
      ...MEDIA_ONLY_OPTIONS,
    ]);
    const acceptShortList = record(dto.options).accept_short_list;
    if (acceptShortList != null && typeof acceptShortList !== 'boolean') {
      throw this.optionInvalid('accept_short_list');
    }
    this.assertNotOnHold(row);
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
      // Once a media mode is chosen the media run owns the pictures
      // (PHASE5-DESIGN 21, PHASE2 section 7).
      if (resolveMediaSettings(row.config).mode !== 'off') {
        throw this.refused(
          HttpStatus.CONFLICT,
          'SUPPLIER_IMAGE_MODE_REFUSED',
          'Supplier image addresses are switched off while a media mode is chosen',
          'image_mode',
        );
      }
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
    // Applies of both kinds share one limit; a dry run counts against the
    // dry runs of its own kind (a price preview reads no supplier).
    const recent = await this.recentRuns(
      row.id,
      mode,
      apply ? null : RUN_KIND_IMPORT,
    );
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
    // Phase 8 (a): the supplier's Swedish text as the source language, only
    // when the owner switched it on (in both modes, so the preview of a dry
    // run matches its apply).
    const text = toTextQueued(
      resolveTextSettings(row.config),
      config.source_langs,
    );
    if (text) settings.translation = text;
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
    return this.createRun({
      connection_id: row.id,
      store_id: storeId,
      kind: RUN_KIND_IMPORT,
      mode,
      options: {
        ...options,
        ...applyOptions,
        // A manual "the supplier really cut the catalogue" (PHASE4-DESIGN 9).
        ...(acceptShortList === true ? { accept_short_list: true } : {}),
        queued,
      },
      created_by: userId,
    });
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
